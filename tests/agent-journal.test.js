'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { randomBytes } = require('node:crypto');
const { simulationStore, loopbackTransport, createAgent, scriptedTransport } = require('../src/agent');
const { run, printerId, proof, registration, zplPayload, origin } = require('./fixtures/printing/restart');

function sandbox(t) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-journal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, key: randomBytes(32) };
}

function child(options, scenario, sequence) {
  const result = spawnSync(process.execPath, [require.resolve('./fixtures/printing/restart')], {
    input: JSON.stringify({ ...options, key: options.key.toString('hex'), scenario, sequence }), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const [scenario, action, state, sends] of [
  ['lostAck', 'ack', 'simulated', 1], ['lostStart', 'uncertain', 'uncertain', 0],
  ['partial', 'uncertain', 'uncertain', 1], ['preSend', 'fail', 'queued', 1],
]) test(`restart after ${scenario}: exact receipt only`, t => {
  const options = sandbox(t);
  const first = child(options, scenario, 1);
  assert.equal(first.sends, sends);
  assert.equal(first.result, 'pending');
  const next = child(options, scenario, 2);
  assert.equal(next.installationId, first.installationId);
  assert.match(next.installationId, /^[a-f0-9-]{36}$/);
  assert.equal(next.result, state);
  assert.equal(next.sends, 0);
  assert.deepEqual(next.routes, ['heartbeat', 'discover', action]);
  if (state === 'uncertain') assert.equal(child(options, scenario, 3).result, 'uncertain');
  const disk = readdirSync(options.directory).map(name => readFileSync(join(options.directory, name)).toString()).join('');
  for (const secret of [proof.claimToken, registration.agentToken, zplPayload]) {
    assert.ok(!disk.includes(secret) && !JSON.stringify([first, next]).includes(secret));
  }
});

test('one exclusive owner across processes, wrong key cannot reset journal', t => {
  const options = sandbox(t);
  const store = simulationStore({}, options);
  assert.throws(() => simulationStore({}, options));
  assert.deepEqual(child(options, 'locked', 1), { blocked: true });
  store.close();
  assert.throws(() => simulationStore({}, { ...options, key: randomBytes(32) }));
  simulationStore({}, options).close();
});

test('two simultaneous restart contenders cannot both succeed or release the winner', async t => {
  const options = sandbox(t);
  const prior = child(options, 'lostAck', 1);
  const racers = [1, 2].map(() => fork(require.resolve('./fixtures/printing/restart')));
  const exits = racers.map(proc => once(proc, 'exit'));
  try {
    const results = racers.map(proc => once(proc, 'message'));
    for (const proc of racers) proc.send({ directory: options.directory, key: options.key.toString('hex') });
    assert.deepEqual((await Promise.all(results)).map(([status]) => status).sort(), ['blocked', 'held']);
    assert.deepEqual(child(options, 'locked', 2), { blocked: true });
  } finally {
    for (const proc of racers) if (proc.connected) proc.disconnect();
    await Promise.all(exits);
  }
  const next = child(options, 'lostAck', 2);
  assert.equal(next.installationId, prior.installationId);
  assert.equal(next.result, 'simulated');
  assert.equal(next.sends, 0);
});

for (const [scenario, sends, last] of [
  ['failClaim', 0, 'discover'], ['failSending', 0, 'renew'], ['failOutcome', 1, 'renew'],
]) test(scenario + ': publication failure stops IO and recovery uses only the committed snapshot', t => {
  const options = sandbox(t);
  const first = child(options, scenario, 1);
  assert.equal(first.result, 'pending');
  assert.equal(first.sends, sends);
  assert.equal(first.routes.at(-1), last);
  const next = child(options, scenario, 2);
  assert.equal(next.installationId, first.installationId);
  assert.equal(next.result, scenario === 'failClaim' ? 'simulated' : 'uncertain');
  assert.equal(next.sends, scenario === 'failClaim' ? 1 : 0);
});

test('a failed credential restore after renew prevents send and blocks the next process', t => {
  const options = sandbox(t);
  const first = child(options, 'failRestore', 1);
  assert.equal(first.routes.at(-1), 'renew');
  assert.equal(first.sends, 0);
  const next = child(options, 'failRestore', 2);
  assert.deepEqual(next.routes, []);
  assert.equal(next.result, 'quarantined');
  assert.equal(next.sends, 0);
});

test('exit after send before outcome commit never re-enters the simulator', t => {
  const options = sandbox(t);
  assert.deepEqual(child(options, 'crash', 1), { sends: 1 });
  const next = child(options, 'crash', 2);
  assert.equal(next.result, 'uncertain');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'uncertain']);
  assert.equal(next.sends, 0);
});

test('observing a different generation permanently fences a proof even without a processor cycle', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  child(options, 'movedIdle', 2);
  const next = child(options, 'lostAck', 3);
  assert.equal(next.result, 'quarantined');
  assert.deepEqual(next.routes, ['heartbeat', 'discover']);
});

test('a single durable store cannot authorize two agents or dispatch without discovery', async t => {
  const store = simulationStore({ production: { origin, registration } }, sandbox(t));
  try {
    const config = { store, origins: { production: origin }, request: scriptedTransport({}) };
    const agent = createAgent(config);
    assert.throws(() => createAgent(config));
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(config.request.history(), []);
  } finally { store.close(); }
});

test('the same origin cannot switch profiles and reuse a discovery sequence', t => {
  const options = sandbox(t);
  child(options, 'empty', 1);
  assert.throws(() => simulationStore({ training: { origin, registration } }, options), /origen/i);
  assert.equal(child(options, 'empty', 2).result, 'empty');
});

test('media error defers a pending receipt without losing ownership', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  const error = child(options, 'media', 2);
  assert.equal(error.result, 'blocked');
  assert.deepEqual(error.routes, ['heartbeat', 'discover']);
  assert.equal(error.sends, 0);
  const ready = child(options, 'lostAck', 3);
  assert.equal(ready.result, 'simulated');
  assert.deepEqual(ready.routes, ['heartbeat', 'discover', 'ack']);
  assert.equal(ready.sends, 0);
});

test('an ambiguous serial permanently fences a pending receipt', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  const ambiguous = child(options, 'ambiguous', 2);
  assert.equal(ambiguous.result, 'quarantined');
  assert.deepEqual(ambiguous.routes, ['heartbeat', 'discover']);
  assert.equal(child(options, 'lostAck', 3).result, 'quarantined');
});

for (const status of [401, 403]) test('attempt ' + status + ' survives failed persistence after rejection', t => {
  const options = sandbox(t);
  const first = child(options, 'deny' + status, 1);
  assert.equal(first.routes.at(-1), 'ack');
  assert.equal(first.sends, 1);
  const restart = child(options, 'lostAck', 2);
  assert.deepEqual(restart.routes, []);
  assert.equal(restart.result, 'quarantined');
  assert.equal(restart.sends, 0);
});

test('lost claim reuses request ID, recovers once, sends one snapshot', t => {
  const options = sandbox(t);
  const first = child(options, 'lostClaim', 1);
  assert.equal(first.result, 'pending');
  const next = child(options, 'lostClaim', 2);
  assert.equal(next.requestId, first.requestId);
  assert.ok(next.requestId);
  assert.equal(next.sends, 1);
  assert.equal(next.result, 'simulated');
});

for (const scenario of ['moved', 'revoked', 'newSession', 'conflict', 'late']) {
  test(`${scenario} cannot clear ambiguity or send again`, t => {
    const options = sandbox(t);
    child(options, 'lostAck', 1);
    const next = child(options, scenario, 2);
    assert.equal(next.result, scenario === 'late' ? 'uncertain' : 'quarantined');
    assert.equal(next.sends, 0);
    if (!['late', 'conflict'].includes(scenario)) assert.ok(!next.routes.includes('ack'));
    assert.equal(child(options, scenario, 3).result, next.result);
  });
}

for (const [scenario, expected] of [['expired', 'expired'], ['badHash', 'quarantined'],
  ['physical', 'quarantined'], ['empty', 'empty'], ['badLease', 'pending']]) {
  test(`${scenario} never sends`, async t => {
    const result = await run(sandbox(t), scenario, 1);
    assert.equal(result.result, expected);
    assert.equal(result.sends, 0);
    assert.ok(!result.routes.includes('ack'));
  });
}

// R3-002/R4-2: renew happens before any byte; its 409 is a lost reservation.
test('a 409 on renew drops the unsent reservation without quarantining the printer', async t => {
  const options = sandbox(t);
  const first = await run(options, 'renewConflict', 1);
  assert.equal(first.result, 'conflict');
  assert.equal(first.sends, 0);
  assert.deepEqual(first.routes, ['heartbeat', 'discover', 'claim', 'start', 'renew']);
  const next = await run(options, 'empty', 2);
  assert.equal(next.result, 'empty');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'claim']);
});

test('training and production use separate session counters and attempts', async t => {
  const options = sandbox(t);
  const result = await run(options, 'both', 1);
  assert.equal(result.result, 'pending');
  assert.deepEqual(result.history.filter(row => row.data).map(row => row.data.sequence), [1, 1]);
  assert.equal(result.training, 'blocked');
  assert.equal(result.sends, 1);
  assert.equal(child(options, 'lostAck', 2).result, 'simulated');
});

test('loopback rejects arbitrary job IDs, administrative routes and URL variants', async () => {
  const base = 'https://127.0.0.1';
  const request = loopbackTransport(base);
  for (const route of ['bad/start', `${printerId}/resolve`, 'claim?x', `${printerId}/ack#`, '../print-jobs/claim']) {
    await assert.rejects(request(`${base}/api/print-jobs/${route}`, {}), /Destino local inválido/);
  }
});
