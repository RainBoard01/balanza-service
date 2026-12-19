'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, rmSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport } = require('../src/agent');
const { createScheduler } = require('../src/agent/scheduler');
const { processAttempt } = require('../src/agent/attempt');
const { openJournal } = require('../src/agent/journal');
const { createSimulator } = require('../src/printing/simulator');
const { registration, printerId, zplPayload, origin, durable } = require('./fixtures/printing/restart');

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
    productionSequence = sequence, devices = [first], prod = {}, train = {}, faults = [], start = false, logger,
    physical, latency } = {}) => {
    store?.close();
    const profiles = {};
    const origins = {};
    const scripts = {};
    function profile(env, url, ids, overrides) {
      if (!ids) return;
      const agentToken = (env === 'production' ? 'p' : 't').repeat(43);
      profiles[env] = { origin: url, registration: { ...registration, agentToken } };
      origins[env] = url;
      // Like BE-03, an offline printer is reported without printer, same generation.
      const rows = devices.map(({ nativeId, status }, i) => ({ nativeId, printerId: status === 'offline' ? null : ids[i] ?? null,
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
    store = simulationStore(profiles, { directory, key, ...durable, latency });
    const agent = createAgent({ store, request, origins, discovery: { mode: 'simulator', adapter }, logger,
      trainingPhysicalEnabled: physical });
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

// S2 (A-017): simulated training never touches a physical adapter, so it runs
// on a PC with production too, also on a serial production reports unbound.
for (const [name, options] of [
  ['a shared serial', {}],
  ['a positive generation without printer', { devices: [first, second], production: [null, secondId], generations: [2] }],
]) test(`simulated training runs on a PC with production: ${name}`, async t => {
  const { agent, routes, adapter } = await setup(t)({ ...options, train: work(trainId) });
  assert.equal(await agent.processOne('training', trainId), 'simulated');
  assert.deepEqual(routes(), ['train:claim', 'train:start', 'train:renew', 'train:ack']);
  assert.equal(adapter.sendCount(), 1);
});

test('D20: a poll gives a shared serial to production first, then to training', async t => {
  const once = job => ({ ...job, claim: [job.claim, { status: 204 }] });
  const { agent, routes, adapter } = await setup(t)({ prod: once(work(printerId)), train: once(work(trainId)) });
  assert.deepEqual(await agent.poll(), ['simulated', 'simulated', 'empty', 'empty']);
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack',
    'train:claim', 'train:start', 'train:renew', 'train:ack', 'prod:claim', 'train:claim']);
  assert.equal(adapter.sendCount(), 2);
});

// A-029: training is physical (none exists yet: T8) only with
// TRAINING_PHYSICAL_ENABLED exactly true and where production is not
// configured and never registered; anything else is simulated (fail closed).
for (const [name, options, expected] of [
  ['no production, enabled', { enabled: true }, 'physical'],
  ['no production, flag forgotten', {}, 'simulated'],
  ['no production, flag truthy but not true', { enabled: 'true' }, 'simulated'],
  ['production configured', { enabled: true, configured: true }, 'simulated'],
  ['production registered before', { enabled: true, registered: true }, 'simulated'],
]) test(`training with ${name} -> ${expected}`, async () => {
  const inventories = new Map([['training', { bindings: () => new Map([[trainId, { serial: 'SIM-001' }]]) }]]);
  if (options.configured) inventories.set('production', { bindings: () => new Map() });
  const journal = { pending: () => undefined, reserved: () => false, hasProduction: () => !!options.registered };
  const processors = new Map([['training', (id, canStart, simulated) =>
    (canStart() ? (simulated ? 'simulated' : 'physical') : 'blocked')]]);
  const scheduler = createScheduler({ journal, inventories, processors, stopping: () => false,
    trainingPhysicalEnabled: options.enabled });
  assert.equal(await scheduler.processOne('training', trainId), expected);
});

// Z1 (JD-A-024, JD-B-012, R1-008): a simulated training record never touched the
// printer. Whatever it is left as, production takes the shared serial at once.
for (const [name, train, faults, state, next] of [
  ['a lost ACK', { ack: { lost: true } }, [], 'pending', {}],
  ['a 409 to its ACK (quarantined)', { ack: { status: 409 } }, [], 'quarantined', {}],
  ['an uncertain send', {}, ['partial'], 'uncertain', {}],
  ['an uncertain send, training profile removed', {}, ['partial'], 'uncertain', { trainees: null }],
]) test(`simulated training left with ${name} never blocks production`, async t => {
  const open = setup(t);
  const job = work(trainId);
  const initial = await open({ production: null, faults, train: { ...job, ...train } });
  assert.equal(await initial.agent.processOne('training', trainId), state);
  const later = await open({ prod: work(printerId), sequence: 2, productionSequence: 1, ...next });
  assert.equal(await later.agent.processOne('production', printerId), 'simulated');
  assert.equal(initial.adapter.sendCount() + later.adapter.sendCount(), 2);
});

// Physical training (opt-in, dedicated PC) keeps the reservation: its receipt is
// reconciled before production takes the serial. A-029 with the real journal:
// a production profile registered before keeps the same flag simulated.
for (const [name, registeredBefore, expected] of [['physical training', false, 'blocked'],
  ['the flag after production was registered', true, 'simulated']]) {
  test(`training already sent with ${name}: production ${expected}`, async t => {
    const open = setup(t);
    if (registeredBefore) await open({ trainees: null });
    const train = work(trainId);
    const initial = await open({ production: null, physical: true, train: { ...train, ack: { lost: true } } });
    assert.equal(await initial.agent.processOne('training', trainId), 'pending');
    assert.equal(initial.adapter.sendCount(), 1);
    const prod = work(printerId);
    const next = await open({ train, prod: { ...prod, claim: [prod.claim, { status: 204 }] }, physical: true, sequence: 2,
      productionSequence: registeredBefore ? 2 : 1 });
    assert.equal(await next.agent.processOne('production', printerId), expected);
    if (expected === 'blocked') {
      // Training reconciles first; its ended receipt hands the serial to production at once (D3).
      await next.agent.poll();
      assert.deepEqual(next.routes().slice(0, 5), ['train:ack', 'prod:claim', 'prod:start', 'prod:renew', 'prod:ack']);
    } else assert.equal(await next.agent.processOne('training', trainId), 'simulated');
    assert.ok(next.routes().includes('train:ack'));
    assert.deepEqual(next.routes().filter(route => route.startsWith('prod:')),
      ['prod:claim', 'prod:start', 'prod:renew', 'prod:ack', ...expected === 'blocked' ? ['prod:claim'] : []]);
    assert.equal(next.adapter.sendCount(), 1);
  });
}

// X4: an empty simulated training poll writes nothing; production still
// reserves before its claim.
test('an empty poll: no journal write for simulated training, two for production', async t => {
  const { agent } = await setup(t)();
  const renames = t.mock.method(fs, 'renameSync');
  assert.equal(await agent.processOne('training', trainId), 'empty');
  assert.equal(renames.mock.callCount(), 0);
  assert.equal(await agent.processOne('production', printerId), 'empty');
  assert.equal(renames.mock.callCount(), 2);
});

// R3-003/R4-3: the lease may lapse while the sending fence is published. C3:
// the lapse is measured on the monotonic clock from the reply's server Date.
for (const [name, fail, expected] of [['accepted', undefined, 'queued'], ['409', { status: 409 }, 'conflict']]) {
  test('lease lapsing after the sending fence: no bytes, pre-send fail ' + name, async t => {
    const prod = work(printerId, 'simulated', { lease: 5000 });
    const { agent, routes, adapter } = await setup(t)({
      prod: { ...prod, claim: [prod.claim, { status: 204 }], ...(fail && { fail }) } });
    publication(t, routes, 'prod:renew', { 1: stall(t, 10000) });
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
    t.mock.restoreAll();
    assert.equal(await agent.processOne('production', printerId), 'empty');
  });
}

// Run `fault` around the n-th journal publication after `route` was requested.
// After claim the first is `starting`; after renew, `sending` (L38: no
// credential writes around requests).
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

// The monotonic clock jumps `ms` once `route` was requested: a stall between
// that reply and the next check, with no publication in between.
function jump(t, routes, route, ms = 60000) {
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + (routes().includes(route) ? ms : 0));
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

// C3: a lease with less than the safety margin left (Date resolution + drift)
// is lapsed. The renew Date is a whole second: the 2 s margin is exact.
for (const [ms, expected, sends] of [[1500, 'simulated', 1], [2500, 'queued', 0]]) {
  test(`a renew lease 4 s after its Date, ${ms} ms later: ${expected} (2 s margin)`, async t => {
    const prod = work(printerId);
    const at = Date.UTC(2030, 0, 1);
    const renew = { body: { ...prod.renew.body, leaseUntil: new Date(at + 4000).toISOString() }, date: new Date(at).toUTCString() };
    const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, renew } });
    publication(t, routes, 'prod:renew', { 1: stall(t, ms) });
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), sends);
  });
}

// A-020: a reply without Date keeps the earlier, tighter bound.
for (const [name, options] of [['the start lease', { lease: 5000, renew: 60000 }], ['the job expiry', { expires: 5000 }]]) {
  test(`a renew without Date keeps ${name} as the deadline`, async t => {
    const prod = work(printerId, 'simulated', options);
    const { agent, routes, adapter } = await setup(t)({ prod: { ...prod, renew: { ...prod.renew, date: null } } });
    publication(t, routes, 'prod:renew', { 1: stall(t, 10000) });
    assert.equal(await agent.processOne('production', printerId), 'queued');
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  });
}

// JD-A-016: the deadline counts from when the request left (attempt.js deadline()).
test('a deadline is anchored when the renew left, not when its reply arrived', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId, 'simulated', { renew: 8000 }) });
  const now = performance.now.bind(performance);
  let skew = 0;
  // The renew request is 4 s in flight; the sending fence takes 3.5 s more.
  t.mock.method(performance, 'now', () => now() + (skew || (routes().includes('prod:renew') ? 4000 : 0)));
  publication(t, routes, 'prod:renew', { 1: write => { const result = write(); skew = 7500; return result; } });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.equal(adapter.sendCount(), 0);
});

// A-020: a proxy clock ahead vetoes every send locally; after two vetoes in a
// row new claims back off and say so, instead of burning each job's starts.
for (const [name, aheads, expected] of [
  ['two vetoes in a row', [true, true, true], ['queued', 'queued', 'clockSkew']],
  ['a send in between', [true, false, true], ['queued', 'simulated', 'queued']],
]) test(`a proxy clock 29 s ahead: ${name}`, async t => {
  const entries = [];
  const date = new Date(Date.now() + 29000).toUTCString();
  const prod = { claim: [] };
  for (const ahead of aheads) {
    const job = work(printerId);
    const dated = reply => (ahead ? { ...reply, date } : reply);
    prod.claim.push(dated(job.claim));
    for (const route of ['start', 'renew', 'ack', 'fail']) prod[`${job.claim.body.id}/${route}`] = dated(job[route]);
  }
  const { agent, adapter } = await setup(t)({ logger: entry => entries.push(entry), trainees: null, prod });
  const results = [];
  for (const _ of expected) results.push(await agent.processOne('production', printerId));
  assert.deepEqual(results, expected);
  assert.equal(adapter.sendCount(), aheads.filter(ahead => !ahead).length);
  const vetoes = entries.filter(entry => entry.event === 'attempt.veto').map(entry => entry.reason);
  assert.deepEqual(vetoes, expected.filter(result => result === 'queued').map(() => 'deadline'));
  assert.equal(entries.some(entry => entry.event === 'attempt.backoff'), expected.includes('clockSkew'));
});

// JD-A-027: vetoes at claim time (a lease already lapsed on the server clock)
// count toward the backoff too; a replayed receipt is never held by it.
test('two claim-time vetoes hold new claims but never a receipt replay', async t => {
  const [one, two, other] = [work(printerId, 'simulated', { lease: -5000 }), work(printerId, 'simulated', { lease: -5000 }),
    work(secondId)];
  const id = other.claim.body.id;
  const prod = { [`claim:${printerId}`]: [one.claim, two.claim], [`claim:${secondId}`]: other.claim,
    [`${id}/start`]: other.start, [`${id}/renew`]: other.renew, [`${id}/ack`]: [{ lost: true }, other.ack] };
  const { agent, routes, adapter } = await setup(t)({ devices: [first, second], production: [printerId, secondId],
    trainees: null, prod });
  assert.equal(await agent.processOne('production', secondId), 'pending');
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  assert.equal(await agent.processOne('production', printerId), 'clockSkew');
  assert.equal(await agent.processOne('production', secondId), 'simulated');
  assert.equal(routes().filter(route => route === 'prod:claim').length, 3);
  assert.equal(adapter.sendCount(), 1);
});

// JD-A-027 (M24): `failed` answers a fail receipt for good (e.g. the job's last
// start); otherwise the printer would stay pending, replaying the receipt.
test('a fail receipt answered failed ends the attempt and frees the printer', async t => {
  const prod = work(printerId);
  const { agent, adapter } = await setup(t)({ trainees: null, prod: { ...prod, claim: [prod.claim, { status: 204 }],
    start: { status: 503 }, fail: { body: { ...prod.fail.body, status: 'failed' } } } });
  assert.equal(await agent.processOne('production', printerId), 'failed');
  assert.equal(await agent.processOne('production', printerId), 'empty');
  assert.equal(adapter.sendCount(), 0);
});

// C5 (JD-A-004, JD-B-005): the veto is the earlier of the renew lease and the job expiry.
for (const [name, options] of [['the job expiry', { expires: 5000 }], ['the renew lease, not the start lease', { renew: 5000 }]]) {
  for (const skew of [0, 31000, -60000]) {
    test(`${name} lapsing on the monotonic clock vetoes the send (agent clock ${skew / 1000} s off)`, async t => {
      const prod = work(printerId, 'simulated', options);
      const { agent, routes, adapter } = await setup(t)({ prod });
      wallClock(t, skew);
      publication(t, routes, 'prod:renew', { 1: stall(t, 10000) });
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
    jump(t, routes, 'prod:renew');
    assert.equal(await agent.processOne('production', printerId), expected);
    assert.equal(adapter.sendCount(), 0);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  });
}

// JD-A-007: each ownership recheck after claim has its own observable effect.
test('ownership lost before the starting fence keeps only the unsent claim', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  jump(t, routes, 'prod:claim');
  assert.equal(await agent.processOne('production', printerId), 'pending');
  assert.deepEqual(routes(), ['prod:claim']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost at the starting fence never calls start', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  publication(t, routes, 'prod:claim', { 1: stall(t) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.deepEqual(routes(), ['prod:claim', 'prod:fail']);
  assert.equal(adapter.sendCount(), 0);
});

// JD-A-016: the ownership recheck alone, with time left on the lease.
test('ownership lost at the sending fence vetoes with 2 minutes left on the lease', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId, 'simulated', { lease: 120000 }) });
  publication(t, routes, 'prod:renew', { 1: stall(t, 40000) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost while the sending fence is published never sends', async t => {
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId) });
  publication(t, routes, 'prod:renew', { 1: stall(t) });
  assert.equal(await agent.processOne('production', printerId), 'queued');
  assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  assert.equal(adapter.sendCount(), 0);
});

test('ownership lost before the sending fence never publishes an ambiguous fence', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const first = await open({ prod });
  // Ownership lapses after renew; the second publication (after `receipt`, or
  // after an ambiguous `sending`) fails and closes the journal.
  jump(t, first.routes, 'prod:renew');
  publication(t, first.routes, 'prod:renew', { 2: () => { throw Error('No se pudo publicar.'); } });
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

// Z1: simulated training never holds the physical serial; production takes it
// first and the claimed training job waits (same requestId) until it is free.
test('shared serial: production goes first over a concurrent simulated training, never twice', async t => {
  const train = work(trainId);
  const { agent, routes, adapter } = await setup(t)({ prod: work(printerId), train });
  assert.deepEqual(await Promise.all([agent.processOne('training', trainId), agent.processOne('production', printerId),
    agent.processOne('production', printerId)]), ['pending', 'simulated', 'blocked']);
  assert.deepEqual(routes(), ['train:claim', 'prod:claim', 'prod:start', 'prod:renew', 'prod:ack']);
  assert.equal(await agent.processOne('training', trainId), 'simulated');
  assert.deepEqual(routes().slice(5), ['train:claim', 'train:start', 'train:renew', 'train:ack']);
  assert.equal(adapter.sendCount(), 2);
});

// X1: BE-03 reports an offline printer without printer, same generation.
test('poll replays a durable receipt for a printer reported offline', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const initial = await open({ prod: { ...prod, ack: { lost: true } } });
  assert.equal(await initial.agent.processOne('production', printerId), 'pending');
  const offline = await open({ devices: [{ ...first, status: 'offline' }], prod, sequence: 2 });
  await offline.agent.poll();
  assert.deepEqual(offline.routes(), ['prod:ack']);
  assert.equal(initial.adapter.sendCount() + offline.adapter.sendCount(), 1);
});

// JD-A-016: started() includes `starting`, so poll reconciles it without the printer.
test('poll reports a starting record whose printer left the inventory as not sent', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const initial = await open({ prod });
  // `starting` is durable; the `sending` publication fails.
  publication(t, initial.routes, 'prod:renew', { 1: () => { throw Error('No se pudo publicar.'); } });
  assert.equal(await initial.agent.processOne('production', printerId), 'pending');
  t.mock.restoreAll();
  const gone = await open({ devices: [], prod, sequence: 2 });
  await gone.agent.poll();
  assert.deepEqual(gone.routes(), ['prod:fail']);
  assert.equal(initial.adapter.sendCount() + gone.adapter.sendCount(), 0);
});

// JD-A-016: a recorded attempt is reconciled only under its owner (attempt.js).
for (const [name, session, patch, expected] of [
  ['another session', 2, null, 'quarantined'],
  ['another serial on the printer', 1, { serial: 'SIM-009' }, 'quarantined'],
  ['another port for the printer', 1, { nativeId: 'sim:9' }, 'quarantined'],
  ['a new binding generation only', 1, { bindingGeneration: 2 }, 'simulated'],
]) test(`a recorded receipt under ${name}: ${expected}`, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-'));
  const journal = openJournal({ directory, key: randomBytes(32), ...durable });
  t.after(() => {
    journal.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const job = work(printerId);
  const { id, attemptId, claimToken, createdAt, expiresAt } = job.claim.body;
  const owner = { env: 'production', origin, agentId: registration.agentId, sessionGeneration: 1, printerId,
    bindingGeneration: 1, serial: 'SIM-001', nativeId: 'sim:1' };
  journal.save({ ...owner, id, copies: 1, createdAt, expiresAt, proof: { attemptId, claimToken, bindingGeneration: 1 },
    outcome: { action: 'ack', fields: { result: 'simulated' } } }, 'receipt');
  const current = new Map(patch ? [[printerId, { ...owner, sequence: 1, ...patch }]] : []);
  const posts = [];
  const result = await processAttempt({ env: 'production', origin, printerId, journal,
    registration: { ...registration, sessionGeneration: session }, bindings: () => current,
    adapter: createSimulator({ devices: [first] }), uuid: value => /^[a-f\d-]{36}$/.test(value),
    json: response => response.json(), canStart: () => true,
    post: async route => { posts.push(route); return Response.json(job.ack.body); } });
  assert.equal(result, expected);
  assert.deepEqual(posts, expected === 'quarantined' ? [] : [`${id}/ack`]);
});

// JD-A-105 (X4): a simulated claim writes nothing before its reply, but a lost
// reply or one carrying a job may hold a job: its claim is written, so the next
// poll replays the same requestId (BE04 returns the same job, never a second one).
for (const [name, reply] of [['a lost reply', 'lost'], ['a reply with a job, not started', 'job']]) {
  test(`a simulated claim after ${name} is in the journal with its requestId`, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'scheduler-'));
    const journal = openJournal({ directory, key: randomBytes(32), ...durable });
    t.after(() => {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const job = work(trainId);
    const binding = { printerId: trainId, bindingGeneration: 1, serial: 'SIM-001', nativeId: 'sim:1', sessionGeneration: 1, sequence: 1 };
    const sent = [];
    let checks = 0;
    const result = await processAttempt({ env: 'training', origin: training, printerId: trainId, journal, registration,
      bindings: () => new Map([[trainId, binding]]), adapter: createSimulator({ devices: [first] }), simulated: true,
      uuid: value => /^[a-f\d-]{36}$/.test(value), json: response => response.json(), canStart: () => checks++ === 0,
      post: async (route, fields) => {
        sent.push({ route, requestId: fields.requestId });
        if (reply === 'lost') throw Error('reply lost');
        return Response.json(job.claim.body);
      } });
    assert.equal(result, 'pending');
    assert.deepEqual(sent.map(row => row.route), ['claim']);
    const record = journal.pending('training', trainId);
    assert.equal(record?.phase, 'claim');
    assert.equal(record.requestId, sent[0].requestId);
    assert.equal(record.simulated, true);
  });
}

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

test('a production media error does not defer replaying a receipt (AC10)', async t => {
  const open = setup(t);
  const prod = work(printerId);
  const initial = await open({ prod: { ...prod, ack: { lost: true } } });
  await initial.agent.poll();
  assert.equal(initial.adapter.sendCount(), 1);
  const media = await open({ devices: [{ ...first, status: 'error' }], prod, sequence: 2 });
  await media.agent.poll();
  assert.deepEqual(media.routes(), ['prod:ack']);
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
  try { assert.deepEqual(routes(), ['prod:claim', 'train:claim']); } finally { assert.equal(await agent.stop(), true); }
  await agent.poll();
  assert.equal(await agent.processOne('production', printerId), 'blocked');
  assert.deepEqual(routes(), ['prod:claim', 'train:claim']);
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
// The cycle withdraws the inventory when it starts; ask as soon as it
// republishes it (after the resolution check), before the cycle ends.
test('an attempt requested while a tick runs is blocked, even with the inventory published', async t => {
  const discover = [1, 2].map(sequence => ({ body: { sessionGeneration: 1, sequence,
    devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } }));
  const { agent, routes, adapter, calls } = await setup(t)({ prod: { ...work(printerId), discover }, trainees: null });
  const now = performance.now.bind(performance);
  let attempt;
  let visible;
  t.mock.method(performance, 'now', () => {
    // The first clock read after the second report is the resolution check.
    if (!attempt && calls().filter(call => call === 'discover').length === 2) {
      attempt = new Promise((resolve, reject) => {
        let left = 20;
        const check = () => {
          visible = agent.bindings('production').size;
          if (visible) resolve(agent.processOne('production', printerId));
          else if (--left) queueMicrotask(check);
          else reject(Error('El inventario no se publicó.'));
        };
        queueMicrotask(check);
      });
    }
    return now();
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

// JD-A-016: a cycle deferred by an attempt never runs once stop() was called.
test('a tick deferred by an attempt resolves blocked after stop', async t => {
  const { agent, calls } = await setup(t)({ prod: work(printerId), trainees: null });
  const json = Response.json;
  let ticking;
  let stopped;
  t.mock.method(Response, 'json', (body, init) => {
    if (!ticking && body.attemptId && !body.claimToken) {
      ticking = agent.tick();
      stopped = agent.stop();
    }
    return json(body, init);
  });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.deepEqual(await ticking, { production: 'blocked' });
  assert.equal(await stopped, true);
  assert.deepEqual(calls().slice(-4), ['claim', 'start', 'renew', 'ack']);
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

// X5 (JD-A-019, R1-006): two printers with staggered 20 s attempts. A deferred
// cycle admits no new attempt, so a heartbeat waits for one attempt at most.
test('two printers with overlapping 20 s attempts keep heartbeat gaps within 25 s', async t => {
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  const prod = { discover: Array.from({ length: 40 }, (_, i) => ({ body: { sessionGeneration: 1, sequence: i + 1,
    devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }, { nativeId: 'sim:2', printerId: secondId, bindingGeneration: 1 }] } })) };
  for (const [id, lead] of [[printerId, []], [secondId, [{ status: 204 }]]]) {
    const jobs = Array.from({ length: 6 }, () => work(id));
    prod[`claim:${id}`] = [...lead, ...jobs.map(job => ({ ...job.claim, delay: 20000 }))];
    for (const job of jobs) for (const route of ['start', 'renew', 'ack']) prod[`${job.claim.body.id}/${route}`] = job[route];
  }
  const { agent, adapter } = await setup(t)({ devices: [first, second], production: [printerId, secondId], trainees: null, prod });
  const clock = virtualTimers(t, flush);
  const beats = [0];
  const json = Response.json;
  t.mock.method(Response, 'json', (body, init) => {
    if (body.lastHeartbeatAt) beats.push(clock.now());
    return json(body, init);
  });
  agent.start();
  await flush();
  await clock.advance(120000);
  // Up to the end of the window: a heartbeat that never comes is a gap too.
  const gaps = [...beats.slice(1), clock.now()].map((at, i) => at - beats[i]);
  const stopped = agent.stop();
  await clock.advance(30000);
  await stopped;
  t.diagnostic(`heartbeat gaps ${gaps}`);
  assert.ok(Math.max(...gaps) <= 25000, `heartbeat gaps ${gaps}`);
  assert.ok(adapter.sendCount() >= 4, `sends ${adapter.sendCount()}`);
});

// D3 (T9b): a queue of `count` jobs for one printer, then an empty queue.
function queue(id, count, claim = {}) {
  const jobs = Array.from({ length: count }, () => work(id));
  const routes = { [`claim:${id}`]: [...jobs.map(job => ({ ...job.claim, ...claim })), { status: 204 }] };
  for (const job of jobs) for (const route of ['start', 'renew', 'ack']) routes[`${job.claim.body.id}/${route}`] = job[route];
  return routes;
}

// D3 (T9b): after an ack the printer claims its next job at once, until a 204,
// instead of one job per 15 s poll (10 boxes took 2.5 min).
test('D3: ten queued jobs on one printer are all sent right after start, well under one 15 s poll', async t => {
  const open = setup(t);
  const started = performance.now();
  const { agent, adapter, routes } = await open({ trainees: null, prod: queue(printerId, 10), start: true });
  try {
    assert.equal(adapter.sendCount(), 10);
    assert.ok(performance.now() - started < 5000, `took ${performance.now() - started} ms`);
    assert.equal(routes().filter(route => route === 'prod:claim').length, 11, 'drained until the 204');
  } finally { assert.equal(await agent.stop(), true); }
});

// D3 + D20: while training drains, production is asked first before each next
// training job.
test('D3: a production job queued while training drains goes before the next training job', async t => {
  const prodJob = work(printerId);
  const prod = { [`claim:${printerId}`]: [{ status: 204 }, prodJob.claim, { status: 204 }] };
  for (const route of ['start', 'renew', 'ack']) prod[`${prodJob.claim.body.id}/${route}`] = prodJob[route];
  const { agent, adapter, routes } = await setup(t)({ prod, train: queue(trainId, 2), start: true });
  try {
    assert.equal(adapter.sendCount(), 3);
    const order = routes().filter(route => route.endsWith(':ack') || route.endsWith(':claim'));
    assert.deepEqual(order, ['prod:claim', 'train:claim', 'train:ack', 'prod:claim', 'prod:ack', 'train:claim',
      'train:ack', 'prod:claim', 'train:claim']);
  } finally { assert.equal(await agent.stop(), true); }
});

// D3: only a finished job (ack, or a fail answered failed) drains; a proven
// non-send answered `queued` requeues the same job, so no immediate re-claim.
test('D3: a pre-send fail answered queued waits for the next poll', async t => {
  const [one, two] = [work(printerId), work(printerId)];
  const prod = { [`claim:${printerId}`]: [one.claim, two.claim, { status: 204 }], fail: one.fail };
  for (const job of [one, two]) for (const route of ['start', 'renew']) prod[`${job.claim.body.id}/${route}`] = job[route];
  const { agent, adapter, routes } = await setup(t)({ trainees: null, faults: ['preSend'], prod, start: true });
  try {
    assert.equal(adapter.sendCount(), 1);
    assert.equal(routes().filter(route => route === 'prod:claim').length, 1);
  } finally { assert.equal(await agent.stop(), true); }
});

// D3 + X5: two printers with jobs always queued (2 s per claim reply). Draining
// yields to a due cycle (a deferred cycle admits no new attempt), so the heartbeat
// waits for the attempts in flight only.
test('D3: continuous jobs on two printers drain and keep heartbeat gaps within 25 s', async t => {
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  const prod = { ...queue(printerId, 200, { delay: 2000 }), ...queue(secondId, 200, { delay: 3000 }),
    discover: Array.from({ length: 40 }, (_, i) => ({ body: { sessionGeneration: 1, sequence: i + 1,
      devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }, { nativeId: 'sim:2', printerId: secondId, bindingGeneration: 1 }] } })) };
  const { agent, adapter } = await setup(t)({ devices: [first, second], production: [printerId, secondId], trainees: null, prod });
  const clock = virtualTimers(t, flush);
  const beats = [0];
  const json = Response.json;
  t.mock.method(Response, 'json', (body, init) => {
    if (body.lastHeartbeatAt) beats.push(clock.now());
    return json(body, init);
  });
  agent.start();
  await flush();
  await clock.advance(120000);
  const gaps = [...beats.slice(1), clock.now()].map((at, i) => at - beats[i]);
  const stopped = agent.stop();
  await clock.advance(30000);
  await stopped;
  t.diagnostic(`heartbeat gaps ${gaps}; sends ${adapter.sendCount()}`);
  assert.ok(Math.max(...gaps) <= 25000, `heartbeat gaps ${gaps}`);
  // One job per printer per 15 s poll would be at most 18 in 120 s.
  assert.ok(adapter.sendCount() >= 40, `sends ${adapter.sendCount()}`);
});

// D9 (T9c): a drain cut by a cycle (X5: a deferred cycle admits no attempt,
// and a running one withdraws the inventory) waited for the next 15 s poll; 10
// jobs took 17-25 s on the PC. It resumes as soon as that cycle ends. Store
// operations take 1 s, like a slow PowerShell (3 per cycle).
for (const [name, lead, first, window] of [
  // The poll at 30 s meets the cycle the 30 s tick started.
  ['a poll meeting a running cycle', [{ status: 204 }, { status: 204 }], {}, [30000, 36000]],
  // The first job (claimed at 15 s, 6 s reply) defers the 20 s cycle (21-24 s).
  ['a job deferring the cycle', [{ status: 204 }], { delay: 6000 }, [21000, 27000]],
]) test(`D9: a drain cut by ${name} resumes when the cycle ends, not at the next poll`, async t => {
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  const jobs = queue(printerId, 10);
  const [job, ...claims] = jobs[`claim:${printerId}`];
  const prod = { ...jobs, [`claim:${printerId}`]: [...lead, { ...job, ...first }, ...claims],
    discover: Array.from({ length: 10 }, (_, i) => ({ body: { sessionGeneration: 1, sequence: i + 1,
      devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } })) };
  const { agent, adapter } = await setup(t)({ trainees: null, prod, latency: 1000 });
  const clock = virtualTimers(t, flush);
  const sent = [];
  const json = Response.json;
  t.mock.method(Response, 'json', (body, init) => {
    if (body.status === 'simulated') sent.push(clock.now());
    return json(body, init);
  });
  agent.start();
  await flush();
  await clock.advance(window[1] + 3000);
  t.diagnostic(`sends at ${sent.map(at => at / 1000)} s`);
  assert.equal(adapter.sendCount(), 10, `sends at ${sent}`);
  assert.ok(sent[0] >= window[0] && sent.at(-1) < window[1], `sends at ${sent}`);
  const stopped = agent.stop();
  await clock.advance(20000);
  assert.equal(await stopped, true);
});

// A-018.6: structured events, never a payload, token or credential.
test('attempt logs name each outcome and never carry a payload, token or credential', async t => {
  const entries = [];
  const prod = work(printerId);
  const { agent } = await setup(t)({ logger: entry => entries.push(entry), trainees: null,
    prod: { ...prod, claim: [prod.claim, { status: 401 }] } });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  const failing = await setup(t)({ logger: entry => entries.push(entry), trainees: null, prod: work(printerId) });
  publication(t, failing.routes, 'prod:claim', { 2: () => { throw Object.assign(Error('x'), { code: 'EIO' }); } });
  assert.equal(await failing.agent.processOne('production', printerId), 'pending');
  const events = entries.map(entry => entry.event);
  for (const event of ['attempt.claim', 'attempt.start', 'attempt.send', 'attempt.receipt', 'attempt.drop', 'journal.error']) {
    assert.ok(events.includes(event), `${event} in ${events}`);
  }
  assert.deepEqual(entries.find(entry => entry.event === 'journal.error'), { level: 'error', event: 'journal.error', code: 'EIO' });
  assert.equal(entries.find(entry => entry.event === 'attempt.send').outcome, 'accepted');
  const text = JSON.stringify(entries);
  for (const secret of [zplPayload, prod.claim.body.claimToken, 'p'.repeat(43), registration.agentToken]) {
    assert.ok(!text.includes(secret), 'a log line carries a secret');
  }
});

// F3 (T9a report): an empty poll (204) is debug, below the service log level
// (about 5,800 lines a day per printer at info); a claimed job stays info.
test('an empty claim poll logs at debug, a claimed job at info', async t => {
  const entries = [];
  const prod = work(printerId);
  const { agent } = await setup(t)({ logger: entry => entries.push(entry), trainees: null,
    prod: { ...prod, claim: [prod.claim, { status: 204 }] } });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(await agent.processOne('production', printerId), 'empty');
  assert.deepEqual(entries.filter(entry => entry.event === 'attempt.claim').map(({ level, status }) => [level, status]),
    [['info', 'claimed'], ['debug', undefined]]);
  assert.equal(entries.find(entry => entry.level === 'debug').http, 204);
});

test('the logger receives only named scalar fields, never a token-sized or free-text value', () => {
  const entries = [];
  const log = require('../src/agent/log').createLog(entry => entries.push(entry));
  log('info', 'attempt.claim', { env: 'production', status: 'p'.repeat(43), reason: 'with space', zplPayload,
    claimToken: 'abc', count: 2, http: 204, jobId: printerId });
  assert.deepEqual(entries, [{ level: 'info', event: 'attempt.claim', env: 'production', count: 2, http: 204, jobId: printerId }]);
  require('../src/agent/log').createLog(() => { throw Error('sink down'); })('info', 'x');
});

// T8a item 4: sendRaw is bounded (10 s abort, 11 s hard cap), below the 15 s
// drain. A timeout after bytes may have left is `uncertain`; only the adapter
// can prove no byte left (definitelyNotSent). Timers are scaled 1:200 here.
for (const [fault, action, state] of [['hang', 'uncertain', 'uncertain'], ['hangPreSend', 'fail', 'queued'],
  ['stuck', 'uncertain', 'uncertain']]) {
  test(`a sendRaw that does not answer (${fault}) is reported ${action}`, async t => {
    const real = setTimeout;
    const delays = [];
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      if (ms >= 10000 && ms <= 11000) delays.push(ms);
      return real(fn, ms >= 10000 && ms <= 11000 ? ms / 200 : ms, ...args);
    });
    const { agent, routes, adapter } = await setup(t)({ prod: work(printerId), trainees: null, faults: [fault] });
    assert.equal(await agent.processOne('production', printerId), state);
    assert.deepEqual(routes(), ['prod:claim', 'prod:start', 'prod:renew', `prod:${action}`]);
    assert.equal(adapter.sendCount(), 1);
    assert.deepEqual(delays.sort(), [10000, 11000]);
    assert.equal(await agent.stop(), true);
  });
}

test('a sendRaw that answers in time clears its timers and keeps its outcome', async t => {
  const timers = t.mock.method(globalThis, 'clearTimeout');
  const { agent, adapter } = await setup(t)({ prod: work(printerId), trainees: null });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(adapter.sendCount(), 1);
  assert.ok(timers.mock.callCount() >= 2);
});
