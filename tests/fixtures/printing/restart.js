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
// L48: Windows cannot fsync a directory. Tests of the POSIX durable recovery
// inject a no-op directory flush there (the journal refuses durable otherwise).
const durable = { durable: true, ...(process.platform === 'win32' && { flushDirectory: () => {} }) };
// Z2: these crash once `starting` landed, at any sequence; see run().
const later = ['resumedCrash', 'restartRace', 'crashLater'];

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
    start: scenario === 'lostStart' ? lost : { expected: proof, body: scenario === 'badLease' ? {} : lease,
      ...(scenario === 'stuckStop' && { delay: 2 ** 30 }) },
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
  // start() runs a second cycle with the next sequence.
  if (['resumedCrash', 'restartRace'].includes(scenario)) {
    const next = structuredClone(fixtures[origin].discover);
    next.body.sequence++;
    fixtures[origin].discover = [fixtures[origin].discover, next];
  }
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
  const logs = [];
  const agent = createAgent({ origins, request, store, discovery: { mode: 'simulator', adapter },
    logger: entry => entry.event.startsWith('attempt.') && logs.push(entry) });
  await agent.tick();
  if (require.main === module && ((sequence === 1 && ['crash', 'crashStarting', 'failClaim', 'failSending', 'failOutcome',
    'deny401', 'deny403'].includes(scenario)) || later.includes(scenario))) {
    // Intercept publication only inside this disposable child, after the
    // encrypted temporary file is complete but before it replaces the snapshot.
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (...args) => {
      const after = route => request.history().some(entry => entry.url.endsWith('/' + route));
      // The first publication after claim is `starting`: let it land, then
      // die before start leaves.
      if ((scenario === 'crashStarting' || later.includes(scenario)) && after('claim')) {
        rename(...args);
        fs.writeSync(1, JSON.stringify({ sends: adapter.sendCount() }));
        process.exit(0);
      }
      if (scenario === 'crash' && adapter.sendCount()) {
        fs.writeSync(1, JSON.stringify({ sends: adapter.sendCount() }));
        process.exit(0);
      }
      // The rejection after the 401/403 to ack cannot be written (L38).
      if (scenario.startsWith('deny') && after('ack')) throw Error('Escritura tras rechazo fallida.');
      if (scenario === 'failClaim' || (scenario === 'failSending' && after('renew')) ||
          (scenario === 'failOutcome' && adapter.sendCount())) throw Error('No se pudo publicar.');
      return rename(...args);
    };
  }
  if (require.main === module && scenario === 'crashInFlight') {
    // Die once BE04 answered start, before the reply reaches the agent.
    const json = Response.json;
    Response.json = (body, init) => {
      if (request.history().at(-1)?.url.endsWith('/start')) {
        require('node:fs').writeSync(1, JSON.stringify({ sends: adapter.sendCount() }));
        process.exit(0);
      }
      return json(body, init);
    };
  }
  if (scenario === 'idleCrash') { // tick only, never stop(): an unclean end
    require('node:fs').writeSync(1, '{}');
    process.exit(0);
  }
  // Z2: a clean stop, then start() again in the same process (awaited or
  // racing the stop's settlement); its poll claims and dies after `starting`.
  if (scenario === 'resumedCrash') await agent.stop();
  if (scenario === 'restartRace') agent.stop();
  if (['resumedCrash', 'restartRace'].includes(scenario)) await agent.start();
  if (require.main === module && scenario === 'stuckStop') {
    // `starting` landed and start hangs: stop() gives up (its 15 s deadline,
    // shortened in this disposable child) and the process is then killed.
    agent.processOne('production', printerId);
    while (!request.history().some(entry => entry.url.endsWith('/start'))) await new Promise(setImmediate);
    const wait = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => wait(fn, ms === 15000 ? 0 : ms, ...args);
    const stopped = await agent.stop();
    require('node:fs').writeSync(1, JSON.stringify({ stopped, sends: adapter.sendCount() }));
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
  return { result, training, routes, history, installationId, requestId, sends: adapter.sendCount(), logs };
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
  const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const { key, directory, scenario, sequence } = input;
  run({ directory, key: Buffer.from(key, 'hex'), ...(input.durable === true ? durable : { durable: input.durable }) },
    scenario, sequence).then(value => {
    process.stdout.write(JSON.stringify(value), () => process.exit(0));
  });
}
module.exports = { run, printerId, proof, registration, zplPayload, origin, durable };
