'use strict';

const { createHash } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport } = require('../../../src/agent');
const { createSimulator } = require('../../../src/printing/simulator');

const origin = 'https://prod.test';
const printerId = 'aaaaaaaa-1234-1234-1234-123456789abc';
const registration = { agentId: 'bbbbbbbb-1234-1234-1234-123456789abc', sessionGeneration: 1, agentToken: 't'.repeat(43) };
const zplPayload = '^XA^FDsynthetic label^FS^XZ';
const proof = { attemptId: 'cccccccc-1234-1234-1234-123456789abc', bindingGeneration: 1, claimToken: 'p'.repeat(43) };
const lost = { lost: true };

function script(scenario, sequence, session) {
  const { sessionGeneration } = session;
  const expiresAt = new Date(scenario === 'expired' ? 1000 : Date.UTC(2099, 0)).toISOString();
  const job = {
    id: 'dddddddd-1234-1234-1234-123456789abc', printerId, mode: scenario === 'physical' ? 'physical' : 'simulation',
    copies: 1, createdAt: new Date(0).toISOString(), expiresAt,
  };
  const lease = { id: job.id, attemptId: proof.attemptId, bindingGeneration: 1, leaseUntil: new Date(Date.now() + 30000).toISOString() };
  const claim = { ...job, ...lease, ...proof, status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(scenario === 'badHash' ? 'wrong' : zplPayload).digest('hex') };
  const pending = sequence === 1 && ['lostAck', 'partial', 'preSend', 'both'].includes(scenario);
  const receipt = (status, fields) => ({ expected: { ...proof, ...fields },
    ...(pending ? lost : { body: { ...job, status } }) });
  return {
    agentToken: session.agentToken,
    heartbeat: scenario === 'revoked' ? { status: 401 } : { body: { sessionGeneration, lastHeartbeatAt: new Date().toISOString() } },
    discover: { body: { sessionGeneration, sequence, devices: [
      { printerId, nativeId: 'sim:1', bindingGeneration: ['moved', 'movedIdle'].includes(scenario) ? 2 : 1 },
    ] } },
    claim: scenario === 'empty' ? { status: 204 } : scenario === 'lostClaim' && sequence === 1 ? lost : { body: claim },
    start: scenario === 'lostStart' ? lost : { expected: proof, body: scenario === 'badLease' ? {} : lease },
    renew: scenario === 'renewConflict' ? { status: 409 } : { expected: proof, body: lease },
    ack: scenario === 'conflict' ? { status: 409 } : receipt(scenario === 'late' ? 'uncertain' : 'simulated', { result: 'simulated' }),
    uncertain: receipt('uncertain', { errorCode: scenario === 'partial' ? 'PARTIAL_SEND' : 'TRANSPORT_UNKNOWN' }),
    fail: receipt('queued', { errorCode: 'TRANSPORT_PRE_SEND', outcome: 'definitelyNotSent' }),
  };
}

async function run(options, scenario, sequence) {
  const session = scenario === 'newSession' ? { ...registration, sessionGeneration: 2 } : registration;
  const profiles = { production: { origin, registration: session } };
  const fixtures = { [origin]: script(scenario, sequence, session) };
  if (scenario === 'ambiguous') {
    fixtures[origin].discover.body.devices.push({ printerId: null, nativeId: 'sim:2', bindingGeneration: 0 });
  }
  if (scenario.startsWith('deny')) fixtures[origin].ack = { status: Number(scenario.slice(4)) };
  if (scenario === 'renewConflictFail') Object.assign(fixtures[origin], { renew: { status: 409 }, fail: { status: 409 } });
  if (scenario === 'unplugged') fixtures[origin].discover.body.devices = [];
  // BE-03 answers printer null with the same generation for an offline or a
  // disabled/unapproved printer (inventory.js replace()).
  const [row] = fixtures[origin].discover.body.devices;
  if (['offline', 'disabled', 'swapped'].includes(scenario)) row.printerId = null;
  if (scenario === 'stolen') row.printerId = 'eeeeeeee-1234-1234-1234-123456789abc';
  if (scenario === 'both') {
    const training = { ...registration, agentToken: 'u'.repeat(43) };
    profiles.training = { origin: 'https://train.test', registration: training };
    fixtures[profiles.training.origin] = script('normal', 1, training);
  }
  const origins = Object.fromEntries(Object.entries(profiles).map(([env, item]) => [env, item.origin]));
  const request = scriptedTransport(fixtures);
  const devices = scenario === 'ambiguous' ? ['sim:1', 'sim:2'].map(nativeId => ({
    nativeId, serial: 'SIM-001', status: 'ready',
  })) : scenario === 'offline' ? [{ nativeId: 'sim:1', serial: 'SIM-001', status: 'offline' }]
    : scenario === 'swapped' ? [{ nativeId: 'sim:1', serial: 'SIM-009', status: 'ready' }] : undefined;
  const adapter = createSimulator({ devices, faults: ['partial', 'preSend'].includes(scenario) ? [scenario] : [] });
  if (scenario === 'media') adapter.setMediaReady(false);
  if (scenario === 'unplugged') adapter.setConnected(false);
  let store;
  try { store = simulationStore(profiles, options); } catch (error) {
    if (scenario === 'locked') return { blocked: true };
    throw error;
  }
  const agent = createAgent({ origins, request, store, discovery: { mode: 'simulator', adapter } });
  await agent.tick();
  if (require.main === module && ['crash', 'crashStarting', 'failClaim', 'failSending', 'failOutcome', 'failRestore', 'deny401', 'deny403'].includes(scenario) && sequence === 1) {
    // Intercept publication only inside this disposable child, after the
    // encrypted temporary file is complete but before it replaces the fence.
    const fs = require('node:fs');
    const rename = fs.renameSync;
    let restoredRenewal = false;
    let afterClaim = 0;
    fs.renameSync = (...args) => {
      // After claim: credential restore, `starting` fence, then the credential
      // removal before start. Die there: `starting` is durable, start never left.
      if (scenario === 'crashStarting' && request.history().some(entry => entry.url.endsWith('/claim')) &&
          ++afterClaim === 3) {
        fs.writeSync(1, JSON.stringify({ sends: adapter.sendCount() }));
        process.exit(0);
      }
      if (scenario === 'crash' && adapter.sendCount()) {
        fs.writeSync(1, JSON.stringify({ sends: adapter.sendCount() }));
        process.exit(0);
      }
      if (scenario.startsWith('deny') && request.history().some(entry => entry.url.endsWith('/ack'))) {
        throw Error('Escritura tras rechazo fallida.');
      }
      const renewed = request.history().some(entry => entry.url.endsWith('/renew'));
      // Renew now restores the credential before the sending fence. Keep
      // this fault at the original pre-send publication, not that restore.
      if (scenario === 'failSending' && renewed && !restoredRenewal) {
        restoredRenewal = true;
        return rename(...args);
      }
      if (scenario === 'failClaim' || (['failSending', 'failRestore'].includes(scenario) && renewed) ||
          (scenario === 'failOutcome' && adapter.sendCount())) throw Error('No se pudo publicar.');
      return rename(...args);
    };
  }
  if (scenario === 'idleCrash') { // tick only, never stop(): an unclean end
    require('node:fs').writeSync(1, '{}');
    process.exit(0);
  }
  const result = ['movedIdle', 'idle'].includes(scenario) ? null : await agent.processOne('production', printerId);
  const training = profiles.training && await agent.processOne('training', printerId);
  const history = request.history();
  const routes = history.map(entry => entry.url.split('/').pop());
  const installationId = store.status('production').installationId;
  const requestId = history.find(entry => entry.url.endsWith('/claim'))?.requestId;
  await agent.stop();
  if (require.main !== module) store.close();
  return { result, training, routes, history, installationId, requestId, sends: adapter.sendCount() };
}

if (require.main === module && process.send) {
  process.once('message', ({ directory, key }) => {
    let store;
    try { store = simulationStore({}, { directory, key: Buffer.from(key, 'hex') }); } catch {
      process.send('blocked');
      return;
    }
    process.send('held');
    process.once('message', () => store.close());
  });
} else if (require.main === module) {
  const { key, directory, durable, scenario, sequence } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  run({ directory, key: Buffer.from(key, 'hex'), durable }, scenario, sequence).then(value => {
    process.stdout.write(JSON.stringify(value), () => process.exit(0));
  });
}
module.exports = { run, printerId, proof, registration, zplPayload, origin };
