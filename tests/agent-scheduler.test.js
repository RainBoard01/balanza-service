'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, rmSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport } = require('../src/agent');
const { createSimulator } = require('../src/printing/simulator');
const { registration, printerId, zplPayload, origin } = require('./fixtures/printing/restart');

const training = 'https://training.test';
const trainId = randomUUID();
const secondId = randomUUID();
const first = { nativeId: 'sim:1', serial: 'SIM-001', status: 'ready' };
const second = { nativeId: 'sim:2', serial: 'SIM-002', status: 'ready' };
const jobRoutes = history => history.filter(row => row.url.includes('/print-jobs/'))
  .map(row => (row.url.startsWith(origin) ? 'prod:' : 'train:') + row.url.split('/').pop());

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-'));
  const key = randomBytes(32);
  let store;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return async ({ production = [printerId], trainees = [trainId], sequence = 1, generations = [],
    productionSequence = sequence, devices = [first], prod = {}, train = {}, faults = [], start = false } = {}) => {
    store?.close();
    const profiles = {};
    const origins = {};
    const scripts = {};
    function profile(env, url, ids, overrides) {
      if (!ids) return;
      const agentToken = (env === 'production' ? 'p' : 't').repeat(43);
      profiles[env] = { origin: url, registration: { ...registration, agentToken } };
      origins[env] = url;
      const rows = devices.map(({ nativeId }, i) => ({ nativeId, printerId: ids[i] ?? null,
        bindingGeneration: env === 'production' && generations[i] !== undefined ? generations[i] : ids[i] ? 1 : 0 }));
      scripts[url] = {
        agentToken,
        heartbeat: { body: { sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString() } },
        discover: { body: { sessionGeneration: 1, sequence: env === 'production' ? productionSequence : sequence, devices: rows } },
        claim: { status: 204 }, ...overrides,
      };
    }
    profile('training', training, trainees, train);
    profile('production', origin, production, prod);
    const request = scriptedTransport(scripts);
    const adapter = createSimulator({ devices, faults });
    store = simulationStore(profiles, { directory, key });
    const agent = createAgent({ store, request, origins, discovery: { mode: 'simulator', adapter } });
    if (start) await agent.start();
    else await agent.tick();
    return { agent, adapter, routes: () => jobRoutes(request.history()) };
  };
}

function work(id, status = 'simulated') {
  const job = { id: randomUUID(), printerId: id, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1,
    leaseUntil: new Date(Date.now() + 30000).toISOString() };
  const claim = { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') };
  return { claim: { body: claim }, start: { body: lease }, renew: { body: lease },
    ack: { body: { ...job, status } }, uncertain: { body: { ...job, status: 'uncertain' } },
    fail: { body: { ...job, status: 'queued' } } };
}

// R1-001/R4-1: production ownership must be remembered even when the report
// cannot bind it (ambiguous serial, or a positive generation without printer).
for (const [name, before] of [
  ['positive generation without printer', { devices: [first, second], production: [null, secondId], generations: [2] }],
  ['ambiguous serial', { devices: [first, { ...first, nativeId: 'sim:3' }, second],
    production: [printerId, null, secondId] }],
]) test(name + ': a later unbound report of that serial does not admit training', async t => {
  const open = setup(t);
  await open({ ...before, trainees: null });
  const moved = await open({ devices: [{ ...first, nativeId: 'sim:4' }, second], production: [null, secondId],
    trainees: [trainId, null], train: work(trainId), productionSequence: 2 });
  assert.equal(await moved.agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(moved.routes(), []);
  assert.equal(moved.adapter.sendCount(), 0);
});

test('a serial never owned by production stays a dedicated training device after a move', async t => {
  const open = setup(t);
  await open({ devices: [first, second], production: [null, secondId], trainees: null });
  const moved = await open({ devices: [{ ...first, nativeId: 'sim:4' }, second], production: [null, secondId],
    trainees: [trainId, null], train: work(trainId), productionSequence: 2 });
  assert.equal(await moved.agent.processOne('training', trainId), 'simulated');
  assert.equal(moved.adapter.sendCount(), 1);
});

// R3-003/R4-3: the lease may lapse while the sending fence is published.
for (const [name, fail, expected] of [['accepted', undefined, 'queued'], ['409', { status: 409 }, 'conflict']]) {
  test('lease lapsing after the sending fence: no bytes, pre-send fail ' + name, async t => {
    const prod = work(printerId);
    const { agent, routes, adapter } = await setup(t)({
      prod: { ...prod, claim: [prod.claim, { status: 204 }], ...(fail && { fail }) } });
    const now = Date.now;
    let skew = 0;
    t.mock.method(Date, 'now', () => now.call(Date) + skew);
    const rename = fs.renameSync;
    let afterRenew = 0;
    // After renew: first the credential restore, then the sending fence.
    t.mock.method(fs, 'renameSync', (...args) => {
      const result = rename(...args);
      if (routes().includes('prod:renew') && ++afterRenew === 2) skew = 120000;
      return result;
    });
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
    t.mock.restoreAll();
    assert.equal(await agent.processOne('production', printerId), 'empty');
  });
}

test('shared serial: training-first concurrent calls cannot bypass production or duplicate a claim', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId), train: work(trainId) });
  assert.deepEqual(await Promise.all([agent.processOne('training', trainId), agent.processOne('production', printerId),
    agent.processOne('production', printerId)]), ['blocked', 'simulated', 'blocked']);
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack']);
  assert.equal(adapter.sendCount(), 1);
});

for (const [name, prod, expected] of [
  ['204', {}, ['prod:claim']], ['lost claim', { claim: { lost: true } }, ['prod:claim']],
  ['offline', { heartbeat: { lost: true } }, []], ['unknown ownership', { discover: { lost: true } }, []],
]) test(name + ' is not clearance for training', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod, train: work(trainId) });
  await agent.poll();
  assert.equal(await agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(routes(), expected);
  assert.equal(adapter.sendCount(), 0);
});

test('restarts cannot hide an uncertain serial by changing printer UUID or omitting production', async t => {
  const open = setup(t);
  const initial = await open({ prod: work(printerId), faults: ['partial'] });
  assert.equal(await initial.agent.processOne('production', printerId), 'uncertain');
  const changed = await open({ production: [secondId], prod: work(secondId), sequence: 2 });
  await changed.agent.poll();
  assert.deepEqual(changed.routes(), []);
  const omitted = await open({ production: null, train: work(trainId), sequence: 3 });
  assert.equal(await omitted.agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(omitted.routes(), []);
});

test('distinct serials progress concurrently; only configured simulator IDs can send', async t => {
  const { agent, routes, adapter } = await setup(t)({ devices: [first, second], production: [printerId, null],
    trainees: [null, trainId], prod: work(printerId), train: work(trainId) });
  assert.equal(await adapter.getStatus('sim:2'), 'ready');
  assert.equal(await adapter.getStatus('sim:3'), 'unknown');
  await agent.poll();
  assert.deepEqual(routes().slice(0, 2), ['prod:claim', 'train:claim']);
  assert.equal(adapter.sendCount(), 2);
  assert.ok(routes().includes('train:ack') && routes().includes('prod:ack'));
});

test('different serials in one profile can both reserve before either finishes', async t => {
  const { agent, routes } = await setup(t)({ devices: [first, second], production: [printerId, secondId] });
  assert.deepEqual(await Promise.all([agent.processOne('production', printerId),
    agent.processOne('production', secondId)]), ['empty', 'empty']);
  assert.deepEqual(routes(), ['prod:claim', 'prod:claim']);
});

test('training already sent: restart reconciles its exact receipt before production takes the serial', async t => {
  const open = setup(t);
  const train = work(trainId);
  const initial = await open({ production: null, train: { ...train, ack: { lost: true } } });
  assert.equal(await initial.agent.processOne('training', trainId), 'pending');
  assert.equal(initial.adapter.sendCount(), 1);
  const next = await open({ train, prod: work(printerId), sequence: 2, productionSequence: 1 });
  assert.equal(await next.agent.processOne('production', printerId), 'blocked');
  await next.agent.poll();
  assert.deepEqual(next.routes(), ['train:ack']);
  assert.equal(next.adapter.sendCount(), 0);
  await next.agent.poll();
  assert.equal(next.routes().at(-1), 'prod:ack');
  assert.equal(next.adapter.sendCount(), 1);
});

test('a peer rejection cannot be undone by the last concurrent response', async t => {
  const open = setup(t);
  const config = { devices: [first, second], production: [printerId, secondId], trainees: null };
  const initial = await open({ ...config, prod: { claim: [{ status: 401 }, { status: 204 }] } });
  await initial.agent.poll();
  assert.deepEqual(initial.routes(), ['prod:claim', 'prod:claim']);
  const restarted = await open({ ...config, sequence: 2 });
  await restarted.agent.poll();
  assert.equal(restarted.agent.bindings('production').size, 0);
  assert.deepEqual(restarted.routes(), []);
});

test('production media error and subsequent withdrawal do not turn a shared device into a dedicated one', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const initial = await open({ prod: { ...prod, ack: { lost: true } } });
  await initial.agent.poll();
  assert.equal(initial.adapter.sendCount(), 1);
  const media = await open({ devices: [{ ...first, status: 'error' }], sequence: 2 });
  await media.agent.poll();
  assert.deepEqual(media.routes(), []);
  const ready = await open({ prod, sequence: 3 });
  await ready.agent.poll();
  assert.deepEqual(ready.routes(), ['prod:ack']);
  const changed = await open({ devices: [first, second], sequence: 4, production: [null, secondId] });
  assert.equal(await changed.agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(changed.routes(), []);
});

test('stop drains a started training job without admitting another claim', async t => {
  const train = work(trainId);
  const { agent, routes, adapter } = await setup(t)({ production: null, train });
  const json = Response.json;
  let drain;
  t.mock.method(Response, 'json', (body, init) => {
    if (!drain && body.attemptId && !body.claimToken) drain = agent.stop();
    return json(body, init);
  });
  assert.equal(await agent.processOne('training', trainId), 'simulated');
  assert.equal(await drain, true);
  assert.equal(await agent.processOne('training', trainId), 'blocked');
  assert.equal(adapter.sendCount(), 1);
  assert.deepEqual(routes(), ['train:claim', 'train:start', 'train:renew', 'train:ack']);
});

test('start selects production even with training listed first, stop prevents more work', async t => {
  const { agent, routes } = await setup(t)({ start: true });
  try { assert.deepEqual(routes(), ['prod:claim']); } finally { assert.equal(await agent.stop(), true); }
  await agent.poll();
  assert.equal(await agent.processOne('production', printerId), 'blocked');
  assert.deepEqual(routes(), ['prod:claim']);
});
