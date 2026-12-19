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
    return { agent, adapter, routes: () => jobRoutes(request.history()),
      calls: () => request.history().map(row => row.url.split('/').pop()) };
  };
}

// Deadlines are on the server clock: the scripted transport dates every reply
// with the real wall clock, whatever the test does to the agent's Date.now.
function work(id, status = 'simulated', { lease: duration = 30000, renew = duration, expires } = {}) {
  const at = ms => new Date(Date.now() + ms).toISOString();
  const job = { id: randomUUID(), printerId: id, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: expires ? at(expires) : new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1, leaseUntil: at(duration) };
  const claim = { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') };
  return { claim: { body: claim }, start: { body: lease }, renew: { body: { ...lease, leaseUntil: at(renew) } },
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

// C4 (JD-A-010, JD-B-004): BE-03 answers printer null + generation 0 only for a
// serial it cannot bind (duplicate or conflicting): it is production-owned too.
test('a serial production reports unbound with generation 0 never admits training', async t => {
  const open = setup(t);
  await open({ devices: [first, second], production: [null, secondId], trainees: null });
  const moved = await open({ devices: [{ ...first, nativeId: 'sim:4' }, second], production: [null, secondId],
    trainees: [trainId, null], train: work(trainId), productionSequence: 2 });
  assert.equal(await moved.agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(moved.routes(), []);
  assert.equal(moved.adapter.sendCount(), 0);
});

test('a conflicting serial reported with generation 0 alongside production printers never admits training', async t => {
  const { agent, routes, adapter } = await setup(t)({ devices: [first, second], production: [printerId, null],
    trainees: [null, trainId], train: work(trainId) });
  assert.equal(await agent.processOne('training', trainId), 'blocked');
  assert.deepEqual(routes(), []);
  assert.equal(adapter.sendCount(), 0);
});

// R3-003/R4-3: the lease may lapse while the sending fence is published. C3:
// the lapse is measured on the monotonic clock from the reply's server Date.
for (const [name, fail, expected] of [['accepted', undefined, 'queued'], ['409', { status: 409 }, 'conflict']]) {
  test('lease lapsing after the sending fence: no bytes, pre-send fail ' + name, async t => {
    const prod = work(printerId, 'simulated', { lease: 5000 });
    const { agent, routes, adapter } = await setup(t)({
      prod: { ...prod, claim: [prod.claim, { status: 204 }], ...(fail && { fail }) } });
    publication(t, routes, 'prod:renew', { 2: stall(t, 10000) });
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
    t.mock.restoreAll();
    assert.equal(await agent.processOne('production', printerId), 'empty');
  });
}

// Run `fault` around the n-th journal publication after `route` was requested.
// After claim: credential restore, `starting`; after renew: restore, `sending`.
function publication(t, routes, route, faults) {
  const rename = fs.renameSync;
  let count = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    const fault = routes().includes(route) && faults[++count];
    return fault ? fault(() => rename(...args)) : rename(...args);
  });
}

// The monotonic clock jumps `ms` after the write, as in a real stall. The
// default closes the inventory window (30 s); 10 s keeps it open.
function stall(t, ms = 60000) {
  const now = performance.now.bind(performance);
  let skew = 0;
  t.mock.method(performance, 'now', () => now() + skew);
  return write => {
    const result = write();
    skew = ms;
    return result;
  };
}

// The agent's wall clock runs `skew` ms off the server's.
function wallClock(t, skew) {
  const now = Date.now;
  t.mock.method(Date, 'now', () => now.call(Date) + skew);
}

// C3 (JD-A-009, JD-B-002): BE04 deadlines are never compared with the local wall clock.
for (const skew of [31000, -31000, 60000, -60000]) {
  test(`agent clock ${skew / 1000} s off the server: a claim proceeds and sends once`, async t => {
    const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
    wallClock(t, skew);
    assert.equal(await agent.processOne('production', printerId), 'simulated');
    assert.equal(adapter.sendCount(), 1);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack']);
  });
}

test('without a server Date the agent never vetoes on its wall clock', async t => {
  const prod = work(printerId);
  const undated = reply => ({ ...reply, date: null });
  const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, claim: undated(prod.claim),
    start: undated(prod.start), renew: undated(prod.renew) } });
  wallClock(t, 60000);
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(adapter.sendCount(), 1);
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack']);
});

// C3: a lease with less than the safety margin left (Date resolution + drift) is lapsed.
test('a renew lease within the 2 s safety margin vetoes the send', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId, 'simulated', { renew: 5000 }) });
  publication(t, routes, 'prod:renew', { 2: stall(t, 4500) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.equal(adapter.sendCount(), 0);
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
});

// C5 (JD-A-004, JD-B-005): the veto is the earlier of the renew lease and the job expiry.
for (const [name, options] of [['the job expiry', { expires: 5000 }], ['the renew lease, not the start lease', { renew: 5000 }]]) {
  for (const skew of [0, 31000, -60000]) {
    test(`${name} lapsing on the monotonic clock vetoes the send (agent clock ${skew / 1000} s off)`, async t => {
      const prod = work(printerId, 'simulated', options);
      const { agent, routes, adapter } = await setup(t)({ prod });
      wallClock(t, skew);
      publication(t, routes, 'prod:renew', { 2: stall(t, 10000) });
      assert.equal(await agent.processOne('production', printerId), 'queued');
      assert.equal(adapter.sendCount(), 0);
      assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
    });
  }
}

// C1/A-004: every interruption before the `sending` fence is a proven non-send.
for (const [name, overrides, expectedRoutes, expected] of [
  ['start 503', { start: { status: 503 } }, ['claim', 'start', 'fail'], 'queued'],
  ['lost start', { start: { lost: true } }, ['claim', 'start', 'fail'], 'queued'],
  ['renew 503', { renew: { status: 503 } }, ['claim', 'start', 'renew', 'fail'], 'queued'],
  ['lost renew', { renew: { lost: true } }, ['claim', 'start', 'renew', 'fail'], 'queued'],
  ['invalid renew lease', { renew: { body: {} } }, ['claim', 'start', 'renew', 'fail'], 'queued'],
  ['lost renew, fail 409', { renew: { lost: true }, fail: { status: 409 } }, ['claim', 'start', 'renew', 'fail'], 'conflict'],
  ['start 409', { start: { status: 409 } }, ['claim', 'start'], 'conflict'],
]) test(name + ' before the sending fence never escalates', async t => {
  const prod = work(printerId);
  const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, claim: [prod.claim, { status: 204 }], ...overrides } });
  assert.equal(await agent.processOne('production', printerId), expected);
  assert.equal(adapter.sendCount(), 0);
  assert.deepEqual(routes(), expectedRoutes.map(route => 'prod:' + route));
  assert.equal(await agent.processOne('production', printerId), 'empty');
});

for (const [name, fail, expected] of [['accepted', undefined, 'queued'], ['409', { status: 409 }, 'conflict']]) {
  test('the inventory window closing before the renew lease reports definitelyNotSent: ' + name, async t => {
    const prod = work(printerId);
    const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, ...(fail && { fail }) } });
    publication(t, routes, 'prod:renew', { 1: stall(t) });
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  });
}

// JD-A-007: each ownership recheck after claim has its own observable effect.
test('ownership lost before the starting fence keeps only the unsent claim', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  publication(t, routes, 'prod:claim', { 1: stall(t) });
  assert.equal(await agent.processOne('production', printerId), 'pending');
  assert.deepEqual(routes(), ['prod:claim']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost at the starting fence never calls start', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  publication(t, routes, 'prod:claim', { 2: stall(t) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.deepEqual(routes(), ['prod:claim', 'prod:fail']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost while the sending fence is published never sends', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  publication(t, routes, 'prod:renew', { 2: stall(t) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost before the sending fence never publishes an ambiguous fence', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const first = await open({ prod });
  // Then the next two publications: the second one fails and closes the journal.
  publication(t, first.routes, 'prod:renew', { 1: stall(t), 3: () => { throw Error('No se pudo publicar.'); } });
  assert.equal(await first.agent.processOne('production', printerId), 'pending');
  t.mock.restoreAll();
  const next = await open({ prod, sequence: 2 });
  assert.equal(await next.agent.processOne('production', printerId), 'queued');
  assert.deepEqual(next.routes(), ['prod:fail']);
  assert.equal(first.adapter.sendCount() + next.adapter.sendCount(), 0);
});

test('a claim replaying a finished attempt is dropped without a second send', async t => {
  const prod = work(printerId);
  const { agent, routes, adapter } = await setup(t)({
    prod: { ...prod, claim: [prod.claim, prod.claim], ack: [prod.ack, prod.ack] } });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  assert.equal(adapter.sendCount(), 1);
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack', 'prod:claim']);
});

test('a claim whose lease already lapsed on the server clock never starts', async t => {
  const prod = work(printerId);
  const claim = { body: { ...prod.claim.body, leaseUntil: new Date(Date.now() - 1000).toISOString() } };
  const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, claim } });
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  assert.deepEqual(routes(), ['prod:claim']);
  assert.equal(adapter.sendCount(), 0);
});

// JD-A-002: BE04 records results without the printer (AC10).
test('poll replays a durable receipt for a printer missing from the inventory', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const initial = await open({ prod: { ...prod, ack: { lost: true } } });
  assert.equal(await initial.agent.processOne('production', printerId), 'pending');
  const gone = await open({ devices: [], prod, sequence: 2 });
  await gone.agent.poll();
  assert.deepEqual(gone.routes(), ['prod:ack']);
  assert.equal(initial.adapter.sendCount() + gone.adapter.sendCount(), 1);
});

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
  const [one, two] = [work(printerId), work(secondId)];
  const prod = Object.fromEntries(Object.keys(one).map(key => [key, [one[key], two[key]]]));
  const { agent, routes, adapter } = await setup(t)({ devices: [first, second], production: [printerId, secondId],
    trainees: null, prod });
  assert.equal(await adapter.getStatus('sim:2'), 'ready');
  assert.equal(await adapter.getStatus('sim:3'), 'unknown');
  await agent.poll();
  assert.deepEqual(routes().slice(0, 2), ['prod:claim', 'prod:claim']);
  assert.equal(adapter.sendCount(), 2);
  assert.equal(routes().filter(route => route === 'prod:ack').length, 2);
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
  // The receipt is replayed despite the media error (AC10).
  const media = await open({ devices: [{ ...first, status: 'error' }], prod, sequence: 2 });
  await media.agent.poll();
  assert.deepEqual(media.routes(), ['prod:ack']);
  const changed = await open({ devices: [first, second], sequence: 3, production: [null, secondId] });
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

// JD-A-007: D20 rechecks inside the attempt and the stopping check in canStart.
test('stopping while the printer status is read: no claim', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  const result = agent.processOne('production', printerId);
  const stopped = agent.stop();
  assert.equal(await result, 'blocked');
  assert.equal(await stopped, true);
  assert.deepEqual(routes(), []);
  assert.equal(adapter.sendCount(), 0);
});

test('stopping while the claim reply is read: no start, the reservation stays unsent', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  const json = Response.json;
  let stopped;
  t.mock.method(Response, 'json', (body, init) => {
    if (!stopped && body.claimToken) stopped = agent.stop();
    return json(body, init);
  });
  assert.equal(await agent.processOne('production', printerId), 'pending');
  assert.equal(await stopped, true);
  assert.deepEqual(routes(), ['prod:claim']);
  assert.equal(adapter.sendCount(), 0);
});

// JD-A-007: an inventory cycle and an attempt never overlap.
// The cycle withdraws the inventory when it starts; ask right after it
// republishes it (its last write), before the cycle ends.
test('an attempt requested while a tick runs is blocked, even with the inventory published', async t => {
  const discover = [1, 2].map(sequence => ({ body: { sessionGeneration: 1, sequence,
    devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } }));
  const { agent, routes, adapter, calls } = await setup(t)({ prod: { ...work(printerId), discover }, trainees: null });
  const rename = fs.renameSync;
  let attempt;
  let visible;
  t.mock.method(fs, 'renameSync', (...args) => {
    const result = rename(...args);
    if (!attempt && calls().filter(call => call === 'discover').length === 2) {
      attempt = new Promise(resolve => queueMicrotask(() => queueMicrotask(() => {
        visible = agent.bindings('production').size;
        resolve(agent.processOne('production', printerId));
      })));
    }
    return result;
  });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(await attempt, 'blocked');
  assert.equal(visible, 1);
  assert.deepEqual(routes(), []);
  assert.equal(adapter.sendCount(), 0);
});

// JD-A-008: a tick meeting an attempt is deferred, never dropped.
test('a tick requested during an attempt runs right after it', async t => {
  const { agent, calls } = await setup(t)({ prod: work(printerId), trainees: null });
  const json = Response.json;
  let ticking;
  t.mock.method(Response, 'json', (body, init) => {
    if (!ticking && body.claimToken) ticking = agent.tick();
    return json(body, init);
  });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.deepEqual(await ticking, { production: 'online' });
  assert.deepEqual(calls().slice(-6), ['claim', 'start', 'renew', 'ack', 'heartbeat', 'discover']);
});

// Virtual setTimeout/setInterval driven by `advance` (Node 18's MockTimers
// misfires intervals and never fires timeouts here).
function virtualTimers(t, flush) {
  let now = 0;
  let order = 0;
  const timers = new Map();
  function add(fn, ms, every) {
    const id = { ref: () => id, unref: () => id };
    timers.set(id, { at: now + ms, fn, every, order: order++ });
    return id;
  }
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => add(fn, ms));
  t.mock.method(globalThis, 'setInterval', (fn, ms) => add(fn, ms, ms));
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  t.mock.method(globalThis, 'clearInterval', id => timers.delete(id));
  return {
    now: () => now,
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const [id, timer] = [...timers].filter(([, x]) => x.at <= end)
          .sort(([, a], [, b]) => a.at - b.at || a.order - b.order)[0] ?? [];
        if (!timer) break;
        now = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

test('heartbeats keep their cadence over 95 s of 15 s polls with long attempts', async t => {
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  const jobs = Array.from({ length: 10 }, () => work(printerId));
  const column = key => jobs.map(job => job[key]);
  const discover = Array.from({ length: 30 }, (_, i) => ({ body: { sessionGeneration: 1, sequence: i + 1,
    devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } }));
  const { agent, adapter } = await setup(t)({ trainees: null, prod: { discover,
    claim: jobs.map(job => ({ ...job.claim, delay: 12000 })), start: column('start'), renew: column('renew'),
    ack: column('ack') } });
  const clock = virtualTimers(t, flush);
  const beats = [0];
  const json = Response.json;
  t.mock.method(Response, 'json', (body, init) => {
    if (body.lastHeartbeatAt) beats.push(clock.now());
    return json(body, init);
  });
  agent.start();
  await flush();
  await clock.advance(96000);
  const stopped = agent.stop();
  await clock.advance(15000);
  assert.equal(await stopped, true);
  const gaps = beats.slice(1).map((at, i) => at - beats[i]);
  t.diagnostic(`heartbeat gaps ${gaps}`);
  assert.ok(Math.max(...gaps) <= 20000, `heartbeat gaps ${gaps}`);
  assert.ok(beats.length >= 10, `heartbeats at ${beats}`);
  assert.ok(adapter.sendCount() >= 3, `sends ${adapter.sendCount()}`);
});

// JD-A-007: a 401/403 to an attempt request withdraws the published inventory.
for (const status of [401, 403]) {
  test(`an attempt ${status} clears the published inventory at once`, async t => {
    const { agent } = await setup(t)({ prod: { claim: { status } } });
    assert.equal(agent.bindings('production').size, 1);
    assert.equal(await agent.processOne('production', printerId), 'conflict');
    assert.equal(agent.bindings('production').size, 0);
  });
}

// JD-A-007: an unsent training reservation never holds the serial against production.
test('a training reservation in claim phase does not block production on its serial', async t => {
  const open = setup(t);
  const train = work(trainId);
  const initial = await open({ production: null, train: { ...train, claim: { lost: true } } });
  assert.equal(await initial.agent.processOne('training', trainId), 'pending');
  const next = await open({ prod: work(printerId), train, sequence: 2, productionSequence: 1 });
  assert.equal(await next.agent.processOne('production', printerId), 'simulated');
  assert.equal(initial.adapter.sendCount() + next.adapter.sendCount(), 1);
});
