'use strict';

// U2 (C2, JD-A-003, JD-A-006): an `uncertain` or `quarantined` record blocks its
// printer only until BE04 shows that attempt resolved or no longer the job's.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport } = require('../src/agent');
const { createSimulator } = require('../src/printing/simulator');
const { registration, printerId, zplPayload, origin, durable } = require('./fixtures/printing/restart');

const training = 'https://training.test';
const trainId = randomUUID();
const device = { nativeId: 'sim:1', serial: 'SIM-001', status: 'ready' };
const code = '12345678';

function work(id, ack = { status: 'uncertain' }) {
  const job = { id: randomUUID(), printerId: id, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1,
    leaseUntil: new Date(Date.now() + 30000).toISOString() };
  const claim = { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') };
  return { job, attemptId: lease.attemptId, routes: { claim: [{ body: claim }, { status: 204 }],
    start: { body: lease }, renew: { body: lease }, ack: ack.lost ? ack : { body: { ...job, status: ack.status } } } };
}

const item = (w, patch = {}) => ({ attemptId: w.attemptId, found: true, jobId: w.job.id, status: 'uncertain',
  currentAttempt: true, resolution: null, ...patch });
const answer = (w, items, sessionGeneration = 1) => ({
  expected: { sessionGeneration, attemptIds: [w.attemptId] }, body: { items } });
const confirmed = w => answer(w, [item(w, { status: 'confirmed',
  resolution: { outcome: 'confirmed', resolvedAt: new Date().toISOString() } })]);

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'resolution-'));
  const key = randomBytes(32);
  let store;
  t.after(() => {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return async ({ production = printerId, trainee = null, sequence = 1, productionSequence = sequence, generation = 1,
    prod = {}, train = {}, heartbeat, relink, logger } = {}) => {
    store?.close();
    const profiles = {};
    const origins = {};
    const scripts = {};
    function profile(env, url, id, overrides) {
      if (id === null) return; // no such profile
      let agentToken = (env === 'production' ? 'p' : 't').repeat(43);
      let session = 1;
      const script = {};
      if (relink && env === 'production') {
        ({ agentToken, sessionGeneration: session } = relink);
        profiles[env] = { origin: url, code };
        script.register = { status: 201, body: relink };
      } else {
        profiles[env] = { origin: url, registration: { ...registration, agentToken } };
      }
      origins[env] = url;
      scripts[url] = Object.assign(script, {
        agentToken,
        heartbeat: heartbeat ?? { body: { sessionGeneration: session, lastHeartbeatAt: new Date().toISOString() } },
        discover: { body: { sessionGeneration: session, sequence: env === 'production' ? productionSequence : sequence, devices: [
          { nativeId: device.nativeId, printerId: id, bindingGeneration: generation },
        ] } },
        claim: { status: 204 }, ...overrides,
      });
    }
    profile('training', training, trainee, train);
    profile('production', origin, production, prod);
    const request = scriptedTransport(scripts);
    const adapter = createSimulator({ devices: [device] });
    store = simulationStore(profiles, { directory, key, ...durable });
    const agent = createAgent({ store, request, origins, discovery: { mode: 'simulator', adapter }, logger });
    const states = await agent.tick();
    const routes = () => request.history().map(row => (row.url.startsWith(origin) ? 'prod:' : 'train:') +
      row.url.split('/').pop());
    return { agent, adapter, states, routes, reads: () => routes().filter(route => route.endsWith(':attempts')) };
  };
}

async function uncertain(open, options = {}) {
  const w = work(printerId);
  const first = await open({ prod: w.routes, ...options });
  assert.equal(await first.agent.processOne('production', printerId), 'uncertain');
  assert.equal(first.adapter.sendCount(), 1);
  return w;
}

test('a human resolution in BE04 releases the printer; an unresolved attempt stays blocked', async t => {
  const open = setup(t);
  const w = await uncertain(open);
  const waiting = await open({ sequence: 2, prod: { attempts: answer(w, [item(w)]) } });
  assert.deepEqual(waiting.routes(), ['prod:heartbeat', 'prod:discover', 'prod:attempts']);
  assert.equal(await waiting.agent.processOne('production', printerId), 'uncertain');
  const resolved = await open({ sequence: 3, prod: { attempts: confirmed(w) } });
  assert.deepEqual(resolved.reads(), ['prod:attempts']);
  assert.equal(await resolved.agent.processOne('production', printerId), 'empty');
  assert.equal(resolved.adapter.sendCount(), 0);
  // Released for good: nothing left to read on the next start.
  const after = await open({ sequence: 4 });
  assert.deepEqual(after.reads(), []);
});

for (const [name, patch] of [
  ['requeued after lease loss', { status: 'queued', currentAttempt: false }],
  ['taken by another attempt', { status: 'claimed', currentAttempt: false }],
  ['failed by a person', { status: 'failed', resolution: { outcome: 'failed', resolvedAt: new Date().toISOString() } }],
  ['expired', { status: 'expired', currentAttempt: false }],
]) {
  test('a job that no longer holds this attempt releases it: ' + name, async t => {
    const open = setup(t);
    const w = await uncertain(open);
    const next = await open({ sequence: 2, prod: { attempts: answer(w, [item(w, patch)]) } });
    assert.equal(await next.agent.processOne('production', printerId), 'empty');
    assert.equal(next.adapter.sendCount(), 0);
  });
}

for (const [name, reply] of [
  ['not found', w => answer(w, [{ attemptId: w.attemptId, found: false }])],
  ['still printing', w => answer(w, [item(w, { status: 'printing' })])],
  ['claimed by this attempt', w => answer(w, [item(w, { status: 'claimed' })])],
  ['another job', w => answer(w, [item(w, { status: 'failed', jobId: randomUUID() })])],
  ['another attempt ID', w => answer(w, [item(w, { status: 'failed', attemptId: randomUUID() })])],
  ['unknown status', w => answer(w, [item(w, { status: 'done' })])],
  ['extra field', w => answer(w, [{ ...item(w, { status: 'failed' }), note: 'x' }])],
  ['missing field', w => { const row = item(w, { status: 'failed' }); delete row.currentAttempt; return answer(w, [row]); }],
  ['non-boolean currentAttempt', w => answer(w, [item(w, { status: 'failed', currentAttempt: 'false' })])],
  ['malformed resolution', w => answer(w, [item(w, { status: 'confirmed', resolution: { outcome: 'done' } })])],
  ['wrong item count', w => answer(w, [item(w, { status: 'failed' }), item(w, { status: 'failed' })])],
  ['extra top-level key', w => ({ ...answer(w, [item(w, { status: 'failed' })]),
    body: { items: [item(w, { status: 'failed' })], more: true } })],
  ['HTTP 409', () => ({ status: 409 })],
  ['HTTP 503', () => ({ status: 503 })],
  ['lost reply', () => ({ lost: true })],
]) {
  test('doubt keeps the block and backs off: ' + name, async t => {
    const open = setup(t);
    const w = await uncertain(open);
    const next = await open({ sequence: 2, prod: { attempts: [reply(w), confirmed(w)] } });
    assert.equal(await next.agent.processOne('production', printerId), 'uncertain');
    // Backoff: the next tick does not read again, so the queued confirmation is unused.
    await next.agent.tick();
    assert.deepEqual(next.reads(), ['prod:attempts']);
    assert.equal(await next.agent.processOne('production', printerId), 'uncertain');
    assert.equal(next.adapter.sendCount(), 0);
  });
}

// L38: a rejected credential on the read is persisted as a rejection (relink).
for (const status of [401, 403]) {
  test(`a ${status} to the resolution read persists the rejection and keeps the block`, async t => {
    const open = setup(t);
    const w = await uncertain(open);
    const next = await open({ sequence: 2, prod: { attempts: { status } } });
    assert.deepEqual(next.states, { production: 'relink' });
    assert.equal(await next.agent.processOne('production', printerId), 'uncertain');
    const after = await open({ sequence: 3, prod: { attempts: confirmed(w) } });
    assert.deepEqual(after.states, { production: 'relink' });
    assert.deepEqual(after.routes(), []);
  });
}

// L40/L43 (API 6423116): a late not-sent `fail` outside the window is kept as
// evidence and answered 200 `uncertain`: recorded, still blocked for a person.
test('a fail answered uncertain keeps the printer blocked until the human resolution', async t => {
  const open = setup(t);
  const w = work(printerId);
  const first = await open({ prod: { ...w.routes, renew: { status: 409 },
    fail: { body: { ...w.job, status: 'uncertain' } } } });
  assert.equal(await first.agent.processOne('production', printerId), 'uncertain');
  assert.equal(await first.agent.processOne('production', printerId), 'uncertain');
  assert.deepEqual(first.routes().slice(2), ['prod:claim', 'prod:start', 'prod:renew', 'prod:fail']);
  const waiting = await open({ sequence: 2, prod: { attempts: answer(w, [item(w)]) } });
  assert.deepEqual(waiting.routes(), ['prod:heartbeat', 'prod:discover', 'prod:attempts']);
  assert.equal(await waiting.agent.processOne('production', printerId), 'uncertain');
  const resolved = await open({ sequence: 3, prod: { attempts: confirmed(w) } });
  assert.equal(await resolved.agent.processOne('production', printerId), 'empty');
  assert.equal(first.adapter.sendCount() + waiting.adapter.sendCount() + resolved.adapter.sendCount(), 0);
});

test('the read follows a successful heartbeat and never replaces it', async t => {
  const open = setup(t);
  const w = await uncertain(open);
  const offline = await open({ sequence: 2, heartbeat: { status: 503 }, prod: { attempts: confirmed(w) } });
  assert.deepEqual(offline.routes(), ['prod:heartbeat']);
  assert.equal(await offline.agent.processOne('production', printerId), 'uncertain');
  const online = await open({ sequence: 2, prod: { attempts: confirmed(w) } });
  assert.deepEqual(online.routes(), ['prod:heartbeat', 'prod:discover', 'prod:attempts']);
});

test('a quarantined receipt clears only when BE04 shows the attempt resolved', async t => {
  const open = setup(t);
  const entries = [];
  const logger = entry => entries.push(entry);
  const w = work(printerId, { lost: true });
  const first = await open({ prod: w.routes });
  assert.equal(await first.agent.processOne('production', printerId), 'pending');
  // R1-002: under a new generation the receipt is replayed by proof; its rejection fences it.
  const moved = await open({ sequence: 2, generation: 2, logger, prod: { ack: { status: 409 } } });
  assert.equal(await moved.agent.processOne('production', printerId), 'quarantined');
  assert.deepEqual(moved.routes().slice(2), ['prod:ack']);
  const failed = await open({ sequence: 3, generation: 2, logger, prod: { attempts: answer(w, [item(w, {
    status: 'failed', resolution: { outcome: 'failed', resolvedAt: new Date().toISOString() } })]) } });
  assert.equal(await failed.agent.processOne('production', printerId), 'empty');
  assert.equal(failed.adapter.sendCount(), 0);
  // A-018.6: both ends of the block are logged with the attempt, nothing secret.
  const logged = entries.filter(entry => ['attempt.quarantine', 'journal.release'].includes(entry.event));
  assert.deepEqual(logged.map(({ event, attemptId }) => [event, attemptId]),
    [['attempt.quarantine', w.attemptId], ['journal.release', w.attemptId]]);
  assert.ok(!JSON.stringify(entries).includes('c'.repeat(43)));
});

// Z1: simulated training residue never blocks production on a shared serial;
// it blocks only its own training printer until the training backend resolves it.
test('simulated training residue blocks only training until the training backend resolves it', async t => {
  const open = setup(t);
  const w = work(trainId);
  const first = await open({ production: null, trainee: trainId, train: w.routes });
  assert.equal(await first.agent.processOne('training', trainId), 'uncertain');
  const waiting = await open({ sequence: 2, productionSequence: 1, trainee: trainId,
    train: { attempts: answer(w, [item(w)]) } });
  assert.equal(await waiting.agent.processOne('production', printerId), 'empty');
  assert.equal(await waiting.agent.processOne('training', trainId), 'uncertain');
  assert.deepEqual(waiting.reads(), ['train:attempts']);
  const resolved = await open({ sequence: 3, productionSequence: 2, trainee: trainId,
    train: { attempts: confirmed(w) } });
  assert.deepEqual(resolved.reads(), ['train:attempts']);
  assert.equal(await resolved.agent.processOne('training', trainId), 'empty');
});

test('after a relink the new session of the same installation releases the old attempt', async t => {
  const open = setup(t);
  const w = await uncertain(open);
  const session = { agentId: registration.agentId, agentToken: 'n'.repeat(43), sessionGeneration: 2 };
  const relinked = await open({ relink: session, prod: { attempts: answer(w, [item(w, {
    status: 'failed', resolution: { outcome: 'failed', resolvedAt: new Date().toISOString() } })], 2) } });
  assert.deepEqual(relinked.routes(), ['prod:register', 'prod:heartbeat', 'prod:discover', 'prod:attempts']);
  assert.equal(await relinked.agent.processOne('production', printerId), 'empty');
});

test('a relink to another agent identity never reads or releases the old attempt', async t => {
  const open = setup(t);
  const w = await uncertain(open);
  const session = { agentId: randomUUID(), agentToken: 'n'.repeat(43), sessionGeneration: 1 };
  const relinked = await open({ relink: session, prod: { attempts: confirmed(w) } });
  assert.deepEqual(relinked.reads(), []);
  assert.equal(await relinked.agent.processOne('production', printerId), 'uncertain');
});

// JD-A-016: release() marks the attempt finished (journal.js).
test('a released attempt stays finished: a replayed claim of it is never sent', async t => {
  const open = setup(t);
  const w = await uncertain(open);
  const resolved = await open({ sequence: 2, prod: { ...w.routes, claim: w.routes.claim[0], attempts: confirmed(w) } });
  assert.equal(await resolved.agent.processOne('production', printerId), 'conflict');
  assert.equal(resolved.adapter.sendCount(), 0);
});

// D10 (T9d): while a record waits for a person, an answered read ("still
// unresolved") is repeated soon, so a late resolution frees the printer within
// 20 s; only failed reads (transport, HTTP, malformed reply) back off up to 160 s.
// Virtual time: `performance.now` is the clock, each `tick` is one cycle.
async function schedule(t, { replies, step = 10000, until = 600000, release = false }) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Math, 'random', () => 0.999); // the longest jitter
  const open = setup(t);
  const w = work(printerId);
  // One inventory report per cycle, each confirmed, so the binding stays fresh.
  const discover = Array.from({ length: until / step + 2 }, (_, index) => ({ body: { sessionGeneration: 1,
    sequence: index + 1, devices: [{ nativeId: device.nativeId, printerId, bindingGeneration: 1 }] } }));
  const run = await open({ prod: { ...w.routes, discover, attempts: replies(w) } });
  assert.equal(await run.agent.processOne('production', printerId), 'uncertain');
  const reads = [];
  let freed;
  while (now < until) {
    now += step;
    await run.agent.tick();
    // The read ends its cycle (the transport keeps only the last 64 requests).
    if (run.routes().at(-1) === 'prod:attempts') reads.push(now);
    if (release && freed === undefined && await run.agent.processOne('production', printerId) === 'empty') freed = now;
  }
  assert.equal(run.adapter.sendCount(), 1);
  return { reads, freed, gaps: reads.slice(1).map((at, index) => at - reads[index]) };
}

const unresolved = (w, count) => Array.from({ length: count }, () => answer(w, [item(w)]));

// A tick every 10 s (the service timer), and one every 3 s (deferred cycles).
for (const step of [10000, 3000]) {
  test(`D10: a resolution 5 min after the doubt frees the printer within 20 s (cycle ${step / 1000} s)`, async t => {
    const resolvedAt = 300000 + 1;
    // Pass 1: never resolved, to learn when the agent reads; pass 2 answers
    // "confirmed" to the first read after the person resolved.
    const probe = await schedule(t, { step, replies: w => unresolved(w, 200) });
    const before = probe.reads.filter(at => at < resolvedAt).length;
    const { freed, gaps } = await schedule(t, { step, release: true, replies: w => [...unresolved(w, before), confirmed(w)] });
    assert.ok(freed !== undefined && freed - resolvedAt <= 20000, `freed at ${freed}, resolved at ${resolvedAt}`);
    // Within the API limit (attempts read 60/min per agent): never closer than 10 s.
    assert.ok(probe.gaps.every(gap => gap >= 10000 && gap <= 20000), JSON.stringify(probe.gaps));
    assert.ok(gaps.every(gap => gap >= 10000), JSON.stringify(gaps));
  });
}

test('D10: failed reads still back off up to 160 s; an answer returns to the short interval', async t => {
  const failures = w => [{ lost: true }, { status: 503 }, answer(w, [item(w), item(w)])];
  const { gaps } = await schedule(t, { until: 2500000, replies: w => [
    ...Array.from({ length: 9 }, (_, index) => failures(w)[index % 3]), ...unresolved(w, 10), { lost: true },
    ...unresolved(w, 50)] });
  // Reads 1-9 fail: growing waits (20, 40, 80, 160 s, x1.5) capped at 160 s x1.5.
  const failed = gaps.slice(0, 9);
  assert.ok(failed.every((gap, index) => index === 0 || gap >= failed[index - 1]), JSON.stringify(failed));
  assert.ok(failed.slice(3).every(gap => gap >= 160000 && gap <= 250000), JSON.stringify(failed));
  // Reads 10-19 are answered: the next read comes 10-20 s later.
  assert.ok(gaps.slice(9, 19).every(gap => gap >= 10000 && gap <= 20000), JSON.stringify(gaps.slice(9, 19)));
  // Read 20 fails once: its backoff starts over (20 s x1.5), not at 160 s.
  assert.ok(gaps[19] >= 20000 && gaps[19] <= 30000, JSON.stringify(gaps.slice(19, 21)));
  assert.ok(gaps.length >= 30 && gaps.slice(20).every(gap => gap >= 10000 && gap <= 20000), JSON.stringify(gaps.slice(20)));
});
