'use strict';

// F6b: «Vincular» on the real path (createRuntime with a Windows-store double and
// a configured journal). V2 (JD-B-104, JD-A-107): a delivered code replaces
// nothing until /register answers 201, and the Link phase gets the true result.
// JD-B-102: a profile whose configured origin changed is blocked (originChanged)
// and moves to the new origin only with a new code and no open record of the old one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { scriptedTransport } = require('../src/agent');
const { createRuntime } = require('../src/agent/runtime');
const { openJournal } = require('../src/agent/journal');
const { createScheduler } = require('../src/agent/scheduler');

const origin = 'https://staging.example.com';
const other = 'https://review.example.com';
const printerId = randomUUID();
const agentToken = 'r'.repeat(43);
const registration = { agentId: randomUUID(), agentToken, sessionGeneration: 1 };
const renewed = { agentId: registration.agentId, agentToken: 's'.repeat(43), sessionGeneration: 2 };
const code = '12345678';
const delivery = 'ab'.repeat(16);
const probe = process.platform === 'win32' ? () => true : undefined;
const config = origins => ({ enabled: true, adapter: 'simulator', origins, simulatorAllowedEnvironments: ['staging'] });
const beat = (sessionGeneration = 1) => ({ body: { sessionGeneration, lastHeartbeatAt: new Date().toISOString(),
  environmentId: 'staging' } });
const zplPayload = '^XA^FDlink^FS^XZ';

function work() {
  const job = { id: randomUUID(), printerId, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1,
    leaseUntil: new Date(Date.now() + 30000).toISOString() };
  return { claim: { body: { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') } },
  start: { body: lease }, renew: { body: lease }, ack: [{ lost: true }] };
}

// One station: the protected folder (profiles, inbox, link results, archives) and its journal.
// V1: on Windows an open journal's lock file cannot be removed; every agent closes before the directory goes.
function station(t, profiles) {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'link-'));
  const agents = [];
  t.after(async () => {
    for (const agent of agents) {
      await agent.stop();
      agent.close();
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  const directory = join(base, 'TrazamarAgent', 'journal');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(base, 'TrazamarAgent'), 0o700);
  const key = randomBytes(32).toString('base64');
  const id = randomUUID();
  const files = new Map(Object.entries(profiles).map(([env, profile]) => [env, { env, installationId: id, ...profile }]));
  // `fail`: the next archive, or the next write of a credential, throws once (a crash window after a 201).
  const failOnce = step => {
    if (stationStore.fail !== step) return;
    stationStore.fail = undefined;
    throw Object.assign(Error('Escritura fallida.'), { code: 'STORE_UNAVAILABLE' });
  };
  const stationStore = {
    agents, files, inbox: new Map(), results: [], archived: [], writes: [], directory, key,
    async journal() { return { directory, key }; },
    identity: async () => id,
    read: async env => structuredClone(files.get(env)),
    async take(env) {
      const value = this.inbox.get(env);
      this.inbox.delete(env);
      return value ?? null;
    },
    async write(env, value) {
      if (value.registration) failOnce('write');
      this.writes.push(structuredClone(value));
      files.set(env, structuredClone(value));
    },
    async archive(env) {
      failOnce('archive');
      this.archived.push(structuredClone(files.get(env)));
      files.delete(env);
    },
    async result(env, value) { this.results.push({ env, ...structuredClone(value) }); },
  };
  return stationStore;
}

async function run(store, origins, script, env = {}) {
  const events = [];
  const request = scriptedTransport(script);
  const agent = await createRuntime({ config: config(origins), store, request, probe, env, logger: entry => events.push(entry) });
  store.agents.push(agent);
  const routes = () => request.history().map(row => `${new URL(row.url).origin === origin ? 'A' : 'B'}:${row.url.split('/').pop()}`);
  return { agent, events, request, routes, async end() { await agent.stop(); agent.close(); } };
}

// A receipt whose ACK was lost: an open record of the backend at `origin`.
async function openRecord(t, store, env = 'production') {
  const first = await run(store, { [env]: origin }, { [origin]: { agentToken, heartbeat: beat(),
    discover: [1, 2].map(sequence => ({ body: { sessionGeneration: 1, sequence,
      devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } })), ...work() } });
  await first.agent.tick();
  await first.agent.tick();
  assert.equal(await first.agent.processOne(env, printerId), 'pending');
  await first.end();
}

const secretFree = value => !JSON.stringify(value).includes(code) && !/[rs]{43}/.test(JSON.stringify(value));

for (const [reply, status, reason, http] of [[{ status: 409 }, 'alreadyLinked', 'register', 409],
  [{ status: 401 }, 'rejected', 'code', 401], [{ status: 403 }, 'rejected', 'code', 403],
  [{ status: 429 }, 'failed', 'http', 429], [{ lost: true }, 'failed', 'unreachable'],
  [{ status: 201, body: { ...renewed, agentToken: '' } }, 'failed', 'response', 201]]) {
  test(`V2: a code answered ${reply.status ?? 'nothing'} keeps the working session and its records (${status})`, async t => {
    const store = station(t, { production: { origin, registration } });
    await openRecord(t, store);
    store.inbox.set('production', { origin, code, delivery });
    const writes = store.writes.length;
    const { agent, events, routes, request } = await run(store, { production: origin },
      { [origin]: { agentToken, register: reply, heartbeat: beat() } });
    assert.deepEqual(await agent.tick(), { production: 'online' });
    assert.deepEqual(await agent.tick(), { production: 'online' });
    assert.deepEqual(routes().filter(route => route === 'A:register').length, 1); // the code is never repeated
    assert.ok(request.history().filter(row => row.url.endsWith('/heartbeat')).every(row => row.options.authenticated));
    assert.deepEqual(store.files.get('production').registration, registration);
    // Only sequence reservations (D9), each with the same credential: nothing overwrote it.
    assert.ok(store.writes.slice(writes).every(value => value.registration?.agentToken === agentToken));
    assert.ok(!events.some(e => ['journal.quarantine', 'journal.drop'].includes(e.event)), JSON.stringify(events));
    assert.equal(store.results.length, 1);
    const [result] = store.results;
    assert.ok(Number.isFinite(Date.parse(result.at)));
    assert.deepEqual({ ...result, at: undefined }, { env: 'production', profile: 'production', status, reason,
      at: undefined, delivery });
    assert.ok(secretFree(store.results) && secretFree(events));
    assert.deepEqual(events.filter(e => e.event === 'agent.link'),
      [{ level: 'warn', event: 'agent.link', env: 'production', status, reason, ...(http && { http }) }]);
    // The record is still the old session's receipt: its ACK is resent with the kept credential (no reply here).
    assert.equal(await agent.processOne('production', printerId), 'pending');
    assert.equal(routes().at(-1), 'A:ack');
    assert.ok(request.history().at(-1).options.authenticated);
  });
}

test('V2: a 201 replaces the credential and only then fences the old session\'s records', async t => {
  const store = station(t, { production: { origin, registration } });
  await openRecord(t, store);
  store.inbox.set('production', { origin, code, delivery });
  const { agent, events } = await run(store, { production: origin },
    { [origin]: { agentToken: renewed.agentToken, register: { status: 201, body: renewed }, heartbeat: beat(2) } });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.deepEqual(store.files.get('production').registration, renewed);
  const fenced = events.findIndex(e => e.event === 'journal.quarantine');
  assert.ok(fenced >= 0, JSON.stringify(events));
  assert.ok(fenced < events.findIndex(e => e.event === 'agent.link'));
  assert.deepEqual(store.results.map(r => [r.status, r.reason, r.delivery]), [['linked', 'register', delivery]]);
  assert.ok(secretFree(store.results));
});

test('V2: an unlinked profile keeps the recovery mark; a refused code is reported and needs a new one', async t => {
  const store = station(t, {});
  store.inbox.set('production', { origin, code });
  const { agent, routes } = await run(store, { production: origin }, { [origin]: { register: { status: 401 } } });
  assert.deepEqual(await agent.tick(), { production: 'relink' });
  assert.deepEqual(await agent.tick(), { production: 'relink' });
  assert.deepEqual(routes(), ['A:register']);
  assert.deepEqual(store.files.get('production'), { env: 'production', origin, installationId: await store.identity() });
  assert.deepEqual(store.results.map(r => [r.status, r.reason, 'delivery' in r]), [['rejected', 'code', false]]);
});

test('V2: a malformed delivery is consumed once and reported; the session goes on', async t => {
  const store = station(t, { production: { origin, registration } });
  store.inbox.set('production', { origin: other, code, delivery });
  const { agent, routes } = await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.deepEqual(routes(), ['A:heartbeat']);
  assert.deepEqual(store.results.map(r => [r.status, r.reason]), [['failed', 'inbox']]);
});

test('JD-B-102: a changed origin blocks the profile once logged, without requests or a crash', async t => {
  const store = station(t, { production: { origin, registration } });
  await openRecord(t, store);
  const { agent, events, routes } = await run(store, { production: other }, { [other]: {} });
  for (let i = 0; i < 3; i++) assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(routes(), []);
  assert.deepEqual(events.filter(e => e.event === 'agent.state'),
    [{ level: 'error', event: 'agent.state', env: 'production', status: 'blocked', reason: 'originChanged' }]);
  assert.equal(store.files.get('production').origin, origin);
});

test('JD-B-102: a code for the new origin is refused while the old origin has open records', async t => {
  const store = station(t, { production: { origin, registration } });
  await openRecord(t, store);
  store.inbox.set('production', { origin: other, code, delivery });
  const { agent, routes } = await run(store, { production: other }, { [other]: { register: { status: 201, body: renewed } } });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(routes(), []);
  assert.equal(store.inbox.size, 0);
  assert.deepEqual(store.archived, []);
  assert.deepEqual(store.files.get('production').registration, registration);
  assert.deepEqual(store.results.map(r => [r.status, r.reason, r.delivery]), [['failed', 'openRecords', delivery]]);
});

test('JD-B-102: without open records the old profile is archived and the new origin linked, also after a restart', async t => {
  const store = station(t, { production: { origin, registration } });
  await (await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
  store.inbox.set('production', { origin: other, code, delivery });
  const script = { [other]: { agentToken: renewed.agentToken, register: { status: 201, body: renewed }, heartbeat: beat(2) } };
  const moved = await run(store, { production: other }, script);
  assert.deepEqual(await moved.agent.tick(), { production: 'online' });
  assert.deepEqual(moved.routes(), ['B:register', 'B:heartbeat']);
  assert.deepEqual(store.archived.map(p => [p.origin, p.registration]), [[origin, registration]]);
  assert.deepEqual(store.files.get('production'), { env: 'production', origin: other,
    installationId: await store.identity(), registration: renewed });
  assert.deepEqual(store.results.map(r => [r.status, r.reason]), [['linked', 'register']]);
  await moved.end();
  const again = await run(store, { production: other }, { [other]: { agentToken: renewed.agentToken, heartbeat: beat(2) } });
  assert.deepEqual(await again.agent.tick(), { production: 'online' });
  assert.ok(!again.events.some(e => e.reason === 'originChanged'));
});

test('JD-B-102: an origin moved from training to production starts blocked, then links with a code', async t => {
  const store = station(t, { training: { origin, registration } });
  await (await run(store, { training: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
  const blocked = await run(store, { production: origin }, { [origin]: {} });
  assert.deepEqual(await blocked.agent.tick(), { production: 'blocked' });
  assert.equal(blocked.events.find(e => e.event === 'agent.state').reason, 'originChanged');
  await blocked.end();
  store.inbox.set('production', { origin, code, delivery });
  const linked = await run(store, { production: origin },
    { [origin]: { agentToken: renewed.agentToken, register: { status: 201, body: renewed }, heartbeat: beat(2) } });
  assert.deepEqual(await linked.agent.tick(), { production: 'online' });
  assert.deepEqual(store.results.map(r => [r.env, r.status]), [['production', 'linked']]);
  await linked.end();
  const again = await run(store, { production: origin }, { [origin]: { agentToken: renewed.agentToken, heartbeat: beat(2) } });
  assert.deepEqual(await again.agent.tick(), { production: 'online' });
});

// F7 R1 (JD-B-201, JD-A-203): a code for a changed origin moves nothing until /register answers 201. JD-A-202 (a):
// the new origin's script knows the old token; none of its requests may carry it.
const refusals = [[{ status: 401 }, 'rejected', 'code'], [{ status: 409 }, 'alreadyLinked', 'register'],
  [{ lost: true }, 'failed', 'unreachable'], [{ status: 429 }, 'failed', 'http'],
  [{ status: 201, body: { ...renewed, agentToken: '' } }, 'failed', 'response']];
for (const [reply, status, reason] of refusals) {
  test(`R1: a code for the new origin answered ${reply.status ?? 'nothing'} changes nothing (${status})`, async t => {
    const store = station(t, { production: { origin, registration } });
    await (await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
    const before = structuredClone(store.files.get('production'));
    const writes = store.writes.length;
    store.inbox.set('production', { origin: other, code, delivery });
    const moved = await run(store, { production: other }, { [other]: { agentToken, register: reply, heartbeat: beat() } });
    assert.deepEqual(await moved.agent.tick(), { production: 'blocked' });
    assert.deepEqual(await moved.agent.tick(), { production: 'blocked' });
    assert.deepEqual(moved.routes(), ['B:register']);
    assert.ok(!moved.request.history().some(row => row.options.authenticated), 'old token sent to the new origin');
    assert.deepEqual(store.files.get('production'), before);
    assert.equal(store.writes.length, writes);
    assert.deepEqual(store.archived, []);
    assert.deepEqual(store.results.map(r => [r.status, r.reason, r.delivery]), [[status, reason, delivery]]);
    assert.ok(moved.events.filter(e => e.event === 'agent.state').every(e => e.reason === 'originChanged'), JSON.stringify(moved.events));
    await moved.end();
    // Back to the old server: the old session and its journal binding work as before, without a code.
    const back = await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } });
    assert.deepEqual(await back.agent.tick(), { production: 'online' });
    assert.ok(back.request.history().every(row => row.options.authenticated));
  });
}

test('R1: an origin moved between profiles keeps the old profile until a 201 (409: revoke it first)', async t => {
  const store = station(t, { training: { origin, registration } });
  await (await run(store, { training: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
  store.inbox.set('production', { origin, code, delivery });
  const moved = await run(store, { production: origin }, { [origin]: { agentToken, register: { status: 409 }, heartbeat: beat() } });
  assert.deepEqual(await moved.agent.tick(), { production: 'blocked' });
  assert.deepEqual(moved.routes(), ['A:register']);
  assert.deepEqual([...store.files.keys()], ['training']);
  assert.deepEqual(store.archived, []);
  assert.deepEqual(store.results.map(r => [r.env, r.status]), [['production', 'alreadyLinked']]);
  await moved.end();
  const back = await run(store, { training: origin }, { [origin]: { agentToken, heartbeat: beat() } });
  assert.deepEqual(await back.agent.tick(), { training: 'online' });
});

// R1 crash windows after a 201 (here a store failure at that step): rebind, then archive, then the new credential.
for (const [step, between] of [['archive', 'blocked'], ['write', 'unlinked']]) {
  test(`R1: a failure after the 201 at ${step} is reported and a new code recovers`, async t => {
    const store = station(t, { production: { origin, registration } });
    await (await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
    store.inbox.set('production', { origin: other, code, delivery });
    store.fail = step;
    const first = await run(store, { production: other }, { [other]: { register: { status: 201, body: renewed } } });
    assert.deepEqual(await first.agent.tick(), { production: 'relink' });
    assert.deepEqual(store.results.map(r => [r.status, r.reason]), [['failed', 'store']]);
    assert.deepEqual(store.archived.map(p => p.origin), step === 'archive' ? [] : [origin]);
    await first.end();
    const again = await run(store, { production: other },
      { [other]: { agentToken: renewed.agentToken, register: { status: 201, body: renewed }, heartbeat: beat(2) } });
    assert.deepEqual(await again.agent.tick(), { production: between });
    store.inbox.set('production', { origin: other, code, delivery });
    assert.deepEqual(await again.agent.tick(), { production: 'online' });
    assert.deepEqual(store.archived.map(p => p.origin), [origin]);
    assert.deepEqual(store.files.get('production'), { env: 'production', origin: other,
      installationId: await store.identity(), registration: renewed });
    assert.ok(!again.request.history().some(row => new URL(row.url).origin !== other));
  });
}

// R1: the journal moves first; if it cannot (a failed commit closes it), the old profile is not archived.
test('R1: a journal failure at rebind after the 201 archives nothing', async t => {
  const store = station(t, { production: { origin, registration } });
  await (await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
  const before = structuredClone(store.files.get('production'));
  store.inbox.set('production', { origin: other, code, delivery });
  const moved = await run(store, { production: other }, { [other]: { register: { status: 201, body: renewed, delay: 50 } } });
  const cycle = moved.agent.tick();
  await new Promise(resolve => setTimeout(resolve, 20));
  moved.agent.close();
  await cycle;
  assert.deepEqual(moved.routes(), ['B:register']);
  assert.deepEqual(store.archived, []);
  assert.deepEqual(store.files.get('production'), before);
  assert.deepEqual(store.results.map(r => [r.status, r.reason]), [['failed', 'store']]);
});

// JD-A-202 (c): rebind refuses on its own, whatever its caller checked before.
function scratchJournal(t) {
  const directory = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'rebind-'));
  const key = randomBytes(32);
  const journals = [];
  t.after(() => {
    for (const journal of journals) journal.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    const journal = openJournal({ directory, key: Buffer.from(key) });
    journals.push(journal);
    return journal;
  };
}

test('JD-A-202: rebind itself refuses while a record of another origin or profile is open', t => {
  const journal = scratchJournal(t)();
  journal.initialize({ env: 'production', origin, installationId: journal.installationId });
  journal.save({ env: 'production', printerId, origin, serial: 'SIM-1' }, 'sending');
  assert.throws(() => journal.rebind('production', other), /abiertos/);
  assert.throws(() => journal.rebind('training', origin), /abiertos/);
  assert.equal(journal.bound('production', origin), true);
  assert.equal(journal.bound('training', origin), false);
});

// F7 R3 (JD-B-203, JD-A-204): a PC that ever had production never counts as production-free (A-029), even after
// production's origin moved to training (rebind) and across a reopen; physical training stays simulated.
test('R3: moving production\'s origin to training keeps hasProduction; physical training stays simulated', async t => {
  const open = scratchJournal(t);
  const journal = open();
  journal.initialize({ env: 'production', origin, installationId: journal.installationId });
  journal.rebind('training', origin);
  assert.equal(journal.bound('training', origin), true);
  assert.equal(journal.hasProduction(), true);
  journal.close();
  const reopened = open();
  assert.equal(reopened.hasProduction(), true);
  reopened.rebind('production', other);
  reopened.rebind('training', other);
  assert.equal(reopened.hasProduction(), true);
  const inventories = new Map([['training', { bindings: () => new Map([[printerId, { serial: 'SIM-1' }]]) }]]);
  const processors = new Map([['training', (id, canStart, simulated) => (simulated ? 'simulated' : 'physical')]]);
  const scheduler = createScheduler({ journal: reopened, inventories, processors, stopping: () => false,
    trainingPhysicalEnabled: true });
  assert.equal(await scheduler.processOne('training', printerId), 'simulated');
});

test('R3: on the real path, training linked to production\'s former origin keeps attempts simulated', async t => {
  const store = station(t, { production: { origin, registration } });
  await (await run(store, { production: origin }, { [origin]: { agentToken, heartbeat: beat() } })).end();
  store.inbox.set('training', { origin, code, delivery });
  const moved = await run(store, { training: origin }, { [origin]: { agentToken: renewed.agentToken,
    register: { status: 201, body: renewed }, heartbeat: beat(2),
    discover: [1, 2].map(sequence => ({ body: { sessionGeneration: 2, sequence,
      devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } })), ...work() } },
  { TRAINING_PHYSICAL_ENABLED: 'true' });
  assert.deepEqual(await moved.agent.tick(), { training: 'online' });
  await moved.agent.tick();
  assert.equal(await moved.agent.processOne('training', printerId), 'pending');
  await moved.end();
  const journal = openJournal({ directory: store.directory, key: Buffer.from(store.key, 'base64'), configured: true, probe });
  try {
    assert.equal(journal.hasProduction(), true);
    assert.equal(journal.pending('training', printerId).simulated, true);
  } finally { journal.close(); }
});

test('JD-B-102: a moved origin with open records of its old profile is refused the same way', async t => {
  const store = station(t, { training: { origin, registration } });
  await openRecord(t, store, 'training');
  store.inbox.set('production', { origin, code, delivery });
  const { agent, routes } = await run(store, { production: origin }, { [origin]: { register: { status: 201, body: renewed } } });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(routes(), []);
  assert.deepEqual(store.results.map(r => [r.status, r.reason]), [['failed', 'openRecords']]);
});
