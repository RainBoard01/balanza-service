'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport, loopbackTransport } = require('../src/agent');
const { createSimulator } = require('../src/printing/simulator');

const production = 'https://prod.invalid';
const training = 'https://training.invalid';
const printerId = randomUUID();
const ready = { nativeId: 'sim:1', serial: 'SIM-001', model: 'ZT411 simulada', status: 'ready' };
const online = { production: 'online' };

function ack(body) {
  return { ...body, devices: body.devices.map(({ nativeId }) => ({ nativeId, printerId, bindingGeneration: 4 })) };
}

function fixture(origins = { production }, replies = {}, storage = {}) {
  const profiles = {};
  const adapter = createSimulator();
  const script = {};
  for (const [env, origin] of Object.entries(origins)) {
    const agentToken = env[0].repeat(43);
    const sessionGeneration = env === 'production' ? 7 : 2;
    profiles[env] = { origin, registration: { agentId: randomUUID(), agentToken, sessionGeneration }, ...storage[env] };
    script[origin] = {
      agentToken,
      heartbeat: { body: { sessionGeneration, lastHeartbeatAt: new Date().toISOString() } },
      discover: replies[env] ?? [1, 2, 3].map(step => ({
        body: ack({ sessionGeneration, sequence: (profiles[env].sequence ?? 0) + step, devices: [ready] }),
      })),
    };
  }
  const store = simulationStore(profiles);
  const request = scriptedTransport(script);
  const f = { adapter, store, request,
    get reports() { return request.history().filter(r => r.url.endsWith('/discover')); },
    get beats() { return request.history().filter(r => r.url.endsWith('/heartbeat')); },
  };
  f.agent = (discovery = { mode: 'simulator', adapter }) => createAgent({ origins, store, discovery, request });
  return f;
}

test('simulator rejects wrapped Windows storage and forged stores before IO', () => {
  const { store, adapter, request } = fixture();
  const windowsStore = require('../src/agent/windows-store');
  let calls = 0;
  const wrapper = Object.fromEntries(Object.keys(windowsStore).map(key => [key, (...args) => {
    calls++;
    return windowsStore[key](...args);
  }]));
  for (const candidate of [wrapper, { ...store }, new Proxy(store, {}), Object.create(store),
    { ...store, write: wrapper.write }]) {
    assert.throws(() => createAgent({ store: candidate, request, origins: { production },
      discovery: { mode: 'simulator', adapter } }), TypeError);
  }
  assert.equal(calls, 0);
  assert.deepEqual(request.history(), []);
  assert.ok(Object.isFrozen(store));
  assert.throws(() => simulationStore(wrapper));
  assert.deepEqual(Object.keys(store), ['status', 'relink']);
  assert.deepEqual(store.status('production'), { sequence: undefined, linked: true });
  assert.throws(() => { store.write = wrapper.write; }, TypeError);
  assert.throws(() => Object.defineProperty(store, 'read', { value: wrapper.read }), TypeError);
});

test('simulator rejects an arbitrary forwarding wrapper before IO', () => {
  const { store, adapter } = fixture();
  let calls = 0;
  const request = () => { calls++; };
  assert.throws(() => createAgent({ store, request, origins: { production },
    discovery: { mode: 'simulator', adapter } }), TypeError);
  assert.equal(calls, 0);
});

test('transport provenance is immutable and local TLS is pinned to one numeric origin', () => {
  const { store, adapter, request: scripted } = fixture();
  const config = { store, origins: { production }, discovery: { mode: 'simulator', adapter } };
  assert.ok(Object.isFrozen(scripted));
  assert.throws(() => scriptedTransport({ [production]: { discover: [() => {}] } }));
  for (const request of [scripted.bind(null), new Proxy(scripted, {}), (...args) => scripted(...args)]) {
    assert.throws(() => createAgent({ ...config, request }), TypeError);
  }
  const origin = 'https://127.0.0.1:8443';
  const request = loopbackTransport(origin);
  assert.ok(Object.isFrozen(request));
  assert.doesNotThrow(() => createAgent({ ...config, origins: { production: origin }, request }));
  for (const other of [production, 'https://localhost', 'https://company.com', 'http://127.0.0.1',
    'https://127.0.0.1@company.com', 'https://127.0.0.1:8443/path']) {
    assert.throws(() => loopbackTransport(other), TypeError);
  }
  for (const other of [production, 'https://127.0.0.1:9443']) {
    assert.throws(() => createAgent({ ...config, origins: { production: other }, request }), TypeError);
  }
});

test('simulator rejects default services and non-test origins before any IO', () => {
  const { store, request } = fixture();
  const config = { origins: { production }, discovery: { mode: 'simulator', adapter: createSimulator() } };
  for (const options of [{}, { request }, { store }, { store, request: globalThis.fetch },
    { store: require('../src/agent/windows-store'), request }, { store: null, request },
    { store, request: null }, ...['https://company.com', 'https://foo.invalid.company.com',
      'https://localhost.company.com', 'https://127.0.0.1@company.com', 'http://localhost', 'not-a-url']
      .map(training => ({ store, request, origins: { production, training } }))]) {
    assert.throws(() => createAgent({ ...config, ...options }), {
      name: 'TypeError', message: 'La simulación requiere un entorno de prueba aislado.',
    });
  }
  assert.deepEqual(store.status('production'), { sequence: undefined, linked: true });
  assert.deepEqual(request.history(), []);
});

test('simulator allows canonical HTTPS test and loopback origins with injected services', async () => {
  for (const production of ['https://agent.test', 'https://localhost:8443', 'https://127.0.0.1', 'https://[::1]']) {
    const f = fixture({ production });
    assert.deepEqual(await f.agent().tick(), online);
    assert.equal(f.reports[0].url, production + '/api/print-agents/discover');
  }
});

test('explicit simulation only; unknown modes and untrusted adapters never run', async () => {
  const f = fixture();
  let calls = 0;
  const adapter = { discover() { calls++; } };
  for (const config of [null, { adapter }, { mode: 'raw', adapter: f.adapter }, { mode: 'simulator', adapter }]) {
    assert.deepEqual(await f.agent(config).tick(), online);
  }
  assert.equal(calls, 0);
  assert.equal(f.reports.length, 0);
});

test('full authenticated snapshot, isolated binding copies, coalesced ticks, error and withdrawal', async () => {
  const f = fixture({ production }, { production: [[ready], [ready], []].map((devices, i) => ({
    body: ack({ devices, sessionGeneration: 7, sequence: i + 1 }),
  })) });
  const agent = f.agent();
  assert.deepEqual(await Promise.all([agent.tick(), agent.tick()]), [online, online]);
  assert.equal(f.reports.length, 1);
  const [{ url, data, options }] = f.reports;
  assert.equal(url, production + '/api/print-agents/discover');
  assert.equal(options.authenticated, true);
  assert.equal(options.headers.Authorization, undefined);
  assert.equal(options.redirect, 'error');
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['Content-Length'], String(Buffer.byteLength(options.body)));
  assert.deepEqual(data, { sessionGeneration: 7, sequence: 1, devices: [ready] });
  const bindings = agent.bindings('production');
  assert.deepEqual(bindings.get(printerId), { nativeId: ready.nativeId, serial: ready.serial,
    sessionGeneration: 7, bindingGeneration: 4, sequence: 1 });
  bindings.get(printerId).serial = 'changed';
  bindings.clear();
  assert.equal(agent.bindings('production').get(printerId).serial, ready.serial);
  assert.equal(agent.bindings('training').size, 0);
  f.adapter.setMediaReady(false);
  await agent.tick();
  assert.equal(f.reports[1].data.devices[0].status, 'error');
  assert.equal(agent.bindings('production').size, 0);
  f.adapter.setConnected(false);
  await agent.tick();
  assert.deepEqual(f.reports[2].data, { sessionGeneration: 7, sequence: 3, devices: [] });
  assert.equal(agent.bindings('production').size, 0);
});

test('lost response, disabled intervening cycle and restart never replay the sequence', async () => {
  const f = fixture({ production }, { production: [{ lost: true }, { lost: true }] });
  assert.deepEqual(await f.agent().tick(), online);
  assert.deepEqual(await f.agent(null).tick(), online);
  assert.deepEqual(await f.agent().tick(), online);
  assert.deepEqual(f.reports.map(r => r.data.sequence), [1, 2]);
});

test('agent recreation resumes independent profile counters without exposing credentials', async () => {
  const f = fixture({ production, training }, {}, { production: { sequence: 1 } });
  for (const step of [1, 2]) {
    const agent = f.agent();
    assert.deepEqual(await agent.tick(), { production: 'online', training: 'online' });
    assert.equal(agent.bindings('production').get(printerId).sequence, step + 1);
    assert.equal(agent.bindings('training').get(printerId).sequence, step);
    assert.equal(await agent.stop(), true);
    assert.deepEqual(f.store.status('production'), { sequence: step + 1, linked: true });
    assert.deepEqual(f.store.status('training'), { sequence: step, linked: true });
  }
  const sequences = origin => f.reports.filter(r => r.url.startsWith(origin)).map(r => r.data.sequence);
  assert.deepEqual(sequences(production), [2, 3]);
  assert.deepEqual(sequences(training), [1, 2]);
});

test('reservation precedes POST; an unwritable rejection publishes no binding and stops the credential', async () => {
  const denied = fixture({ production }, {}, { production: { failWrite: 'reserve' } });
  assert.deepEqual(await denied.agent().tick(), { production: 'blocked' });
  assert.deepEqual(denied.request.history(), []);
  assert.deepEqual(denied.store.status('production'), { sequence: undefined, linked: true });
  // L38: the reservation keeps the credential; a 401 to discover is persisted
  // as a rejection first. Unwritable: blocked, and no further request.
  const f = fixture({ production }, { production: [{ status: 401 }] }, { production: { failWrite: 'reject' } });
  const agent = f.agent();
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(f.store.status('production'), { sequence: 1, linked: true });
  assert.equal(agent.bindings('production').size, 0);
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.equal(f.beats.length + f.reports.length, 2);
});

test('exhaustion blocks all requests even with discovery disabled', async () => {
  const sequence = Number.MAX_SAFE_INTEGER;
  const f = fixture({ production }, {}, { production: { sequence } });
  assert.deepEqual(await f.agent(null).tick(), { production: 'blocked' });
  assert.deepEqual(f.request.history(), []);
  assert.deepEqual(f.store.status('production'), { sequence, linked: true });
});

test('final sequence blocks heartbeat during inventory backoff', async t => {
  t.mock.method(performance, 'now', () => 0);
  const sequence = Number.MAX_SAFE_INTEGER;
  const f = fixture({ production }, { production: [{ status: 503 }] }, { production: { sequence: sequence - 1 } });
  const agent = f.agent();
  assert.deepEqual(await agent.tick(), online);
  assert.equal(f.reports[0].data.sequence, sequence);
  const before = f.request.history();
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(f.request.history(), before);
  assert.deepEqual(f.store.status('production'), { sequence, linked: true });
});

test('fresh registration replaces an exhausted counter', async () => {
  const installationId = randomUUID();
  let saved = { installationId, origin: production, env: 'production', sequence: Number.MAX_SAFE_INTEGER };
  const store = {
    identity: () => installationId, read: () => saved, write: (_, value) => { saved = value; },
    take: () => ({ origin: production, code: '12345678' }),
  };
  const registration = { agentId: randomUUID(), agentToken: 'p'.repeat(43), sessionGeneration: 8 };
  const request = scriptedTransport({ [production]: {
    register: { status: 201, body: registration },
    heartbeat: { body: { sessionGeneration: 8, lastHeartbeatAt: new Date().toISOString() } },
  } });
  assert.deepEqual(await createAgent({ origins: { production }, store, request, hostname: 'test' }).tick(), online);
  assert.deepEqual(saved.registration, registration);
  assert.equal(saved.sequence, undefined);
});

test('corrupt or exhausted sequence never wraps or sends', async () => {
  for (const sequence of [null, -1, '2', 1.5, Number.MAX_SAFE_INTEGER]) {
    const f = fixture({ production }, {}, { production: { sequence } });
    assert.deepEqual(await f.agent().tick(), { production: 'blocked' });
    assert.deepEqual(f.store.status('production'), { sequence, linked: true });
    assert.equal(f.beats.length + f.reports.length, 0);
  }
});

test('independent discovery backoff does not suppress heartbeat or peer reports', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Math, 'random', () => 0);
  const f = fixture({ production, training }, { production: [
    { status: 503 }, { body: ack({ sequence: 2, sessionGeneration: 7, devices: [ready] }) },
  ] });
  const agent = f.agent();
  for (now of [0, 19999, 20000]) {
    assert.deepEqual(await agent.tick(), { production: 'online', training: 'online' });
    assert.equal(agent.bindings('production').size, now < 20000 ? 0 : 1);
    assert.equal(agent.bindings('training').size, 1);
  }
  assert.equal(f.beats.length, 6);
  const sequences = origin => f.reports.filter(r => r.url.startsWith(origin)).map(r => r.data.sequence);
  assert.deepEqual(sequences(production), [1, 2]);
  assert.deepEqual(sequences(training), [1, 2, 3]);
  for (const { url, options, data } of f.reports.filter(r => r.url.startsWith(training))) {
    assert.equal(options.authenticated, true);
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(url, training + '/api/print-agents/discover');
    assert.equal(data.sessionGeneration, 2);
  }
});

test('factory adapter cannot redirect discovery and accepts only copied synthetic data', async () => {
  const f = fixture();
  let calls = 0;
  const redirect = () => { calls++; };
  const devices = [{ ...ready }];
  const adapter = createSimulator({ devices });
  devices[0].serial = 'changed';
  const agent = f.agent({ mode: 'simulator', adapter });
  assert.throws(() => { adapter.discover = redirect; }, TypeError);
  assert.throws(() => Object.defineProperty(adapter, 'discover', { value: redirect }), TypeError);
  assert.throws(() => createSimulator({ devices: redirect }));
  assert.deepEqual(await agent.tick(), online);
  assert.equal(calls, 0);
  assert.deepEqual(f.reports[0].data.devices, [ready]);
});

test('invalid snapshots never become partial reports or withdrawals', async () => {
  const f = fixture();
  for (const devices of [null, [ready, ready], [ready, { ...ready, nativeId: ' bad' }],
    [{ ...ready, model: '^XA' }], [{ ...ready, serial: '\n' }], [{ ...ready, status: 'installed' }],
    Array(101).fill(ready), Array.from({ length: 100 }, (_, i) => ({ ...ready, nativeId: i + '魚'.repeat(250) }))]) {
    const adapter = createSimulator({ devices });
    assert.deepEqual(await f.agent({ mode: 'simulator', adapter }).tick(), online);
  }
  await f.adapter.close();
  assert.deepEqual(await f.agent().tick(), online);
  assert.equal(f.reports.length, 0);
});

test('no routing from Windows name, port, duplicate serial, unknown state or null approval', async () => {
  const devices = [
    { nativeId: 'USB001', model: 'Windows', status: 'ready', extra: 'private' },
    ready, { ...ready, nativeId: 'sim:2', serial: ' SIM-001 ' },
    { ...ready, nativeId: 'sim:3', status: 'unknown', serial: 'unique' },
    { ...ready, nativeId: 'sim:4', serial: 'pending' },
  ];
  const result = ack({ devices, sessionGeneration: 7, sequence: 1 });
  for (const row of result.devices) row.printerId = row.nativeId === 'sim:4' ? null : randomUUID();
  const f = fixture({ production }, { production: [{ body: result }] });
  const agent = f.agent({ mode: 'simulator', adapter: createSimulator({ devices }) });
  await agent.tick();
  assert.deepEqual(f.reports[0].data.devices[0], { nativeId: 'USB001', model: 'Windows', status: 'ready', serial: null });
  assert.equal(agent.bindings('production').size, 0);
});

test('stale, oversized, incomplete or ambiguous acknowledgements invalidate prior bindings', async () => {
  for (const mutate of [r => r.sequence++, r => r.sessionGeneration++, r => r.devices.pop(),
    r => r.devices[0].nativeId = 'other', r => r.devices[0].bindingGeneration = -1,
    r => r.devices[0].printerId = 'name', r => r.devices.push(r.devices[0]), r => r.extra = 'x'.repeat(70000)]) {
    const replies = [1, 2].map(sequence => ({ body: ack({ devices: [ready], sessionGeneration: 7, sequence }) }));
    mutate(replies[1].body);
    const f = fixture({ production }, { production: replies });
    const agent = f.agent();
    await agent.tick();
    assert.equal(agent.bindings('production').size, 1);
    await agent.tick();
    assert.equal(agent.bindings('production').size, 0);
  }
});

// JD-A X3: after a power cut the sequence reservation may be lost and an old
// sequence repeated. API 0b87754 answers 409 INVENTORY_SEQUENCE_STALE with
// lastSequence: continue after it, keeping the credential (L38).
test('discover 409 INVENTORY_SEQUENCE_STALE continues after lastSequence without a relink', async () => {
  const devices = [ready];
  const stale = { status: 409, body: { code: 'INVENTORY_SEQUENCE_STALE', message: 'm', requestId: randomUUID(), lastSequence: 41 } };
  const f = fixture({ production }, { production: [stale, { body: ack({ sessionGeneration: 7, sequence: 42, devices }) }] });
  const agent = f.agent();
  assert.deepEqual(await agent.tick(), online);
  assert.equal(agent.bindings('production').size, 0);
  assert.deepEqual(f.store.status('production'), { sequence: 41, linked: true });
  assert.deepEqual(await agent.tick(), online);
  assert.equal(agent.bindings('production').size, 1);
  assert.deepEqual(f.reports.map(r => r.data.sequence), [1, 42]);
  assert.deepEqual(f.store.status('production'), { sequence: 42, linked: true });
});

// A session or generation conflict keeps the relink rule (credential erased).
test('discover 409 CONFLICT relinks', async () => {
  const conflict = { status: 409, body: { code: 'CONFLICT', message: 'm', requestId: randomUUID() } };
  const f = fixture({ production }, { production: [conflict] });
  assert.deepEqual(await f.agent().tick(), { production: 'relink' });
  assert.deepEqual(f.store.status('production'), { sequence: 1, linked: false });
  assert.deepEqual(await f.agent().tick(), { production: 'relink' });
  assert.equal(f.reports.length, 1);
});

// Fallback, only without any code (no API answers so; a proxy might): jump
// 1000 forward like U6, keeping the credential.
for (const [name, reply] of [['no body', { status: 409 }], ['a body without code', { status: 409, body: { message: 'm' } }]]) {
  test(`discover 409 with ${name} jumps 1000 without a relink`, async () => {
    const f = fixture({ production }, { production: [reply, { body: ack({ sessionGeneration: 7, sequence: 1002, devices: [ready] }) }] });
    const agent = f.agent();
    assert.deepEqual(await agent.tick(), online);
    assert.deepEqual(f.store.status('production'), { sequence: 1001, linked: true });
    assert.deepEqual(await agent.tick(), online);
    assert.deepEqual(f.reports.map(r => r.data.sequence), [1, 1002]);
  });
}

// Another code, or a stale reply without a usable lastSequence: transient, nothing written.
for (const body of [{ code: 'OTHER' }, { code: 'INVENTORY_SEQUENCE_STALE' }, { code: 'INVENTORY_SEQUENCE_STALE', lastSequence: -1 },
  { code: 'INVENTORY_SEQUENCE_STALE', lastSequence: '41' }, { code: 'INVENTORY_SEQUENCE_STALE', lastSequence: 2 ** 53 }]) {
  test(`discover 409 ${JSON.stringify(body)} is transient: no jump, no relink`, async () => {
    const f = fixture({ production }, { production: [{ status: 409, body }] });
    assert.deepEqual(await f.agent().tick(), online);
    assert.deepEqual(f.store.status('production'), { sequence: 1, linked: true });
  });
}

for (const status of [401, 403]) {
  test(`discover ${status} leaves a durable relink fence`, async () => {
    const f = fixture({ production }, { production: [{ status }] });
    assert.deepEqual(await f.agent().tick(), { production: 'relink' });
    assert.deepEqual(await f.agent().tick(), { production: 'relink' });
    assert.equal(f.beats.length, 1);
    assert.equal(f.reports.length, 1);
  });
}

test('synthetic codes are bound to their origin, consumed once and replaced only explicitly', async () => {
  const code = '00001234';
  const store = simulationStore({ production: { origin: production, code } });
  const registration = { agentId: randomUUID(), agentToken: 'p'.repeat(43), sessionGeneration: 7 };
  const request = scriptedTransport({ [production]: {
    agentToken: registration.agentToken,
    register: [{ lost: true }, { status: 201, body: registration }],
    heartbeat: { body: { sessionGeneration: 7, lastHeartbeatAt: new Date().toISOString() } },
    discover: { body: ack({ devices: [ready], sequence: 1, sessionGeneration: 7 }) },
  } });
  const agent = origin => createAgent({ origins: { production: origin }, store, request,
    discovery: { mode: 'simulator', adapter: createSimulator() } });
  assert.throws(() => store.relink('production', production, '12345678'), TypeError);
  // JD-B-102: under another origin the delivery is consumed and reported, never sent; it is delivered again.
  assert.deepEqual(await agent(training).tick(), { production: 'blocked' });
  assert.deepEqual(request.history(), []);
  store.relink('production', production, code);
  for (let i = 0; i < 2; i++) assert.deepEqual(await agent(production).tick(), { production: 'relink' });
  assert.equal(request.history().length, 1);
  assert.throws(() => store.relink('production', training, '12345678'), TypeError);
  assert.throws(() => store.relink('production', production, 'bad'), TypeError);
  store.relink('production', production, '12345678');
  assert.deepEqual(await agent(production).tick(), online);
  assert.deepEqual(store.status('production'), { sequence: 1, linked: true });
  const history = request.history();
  assert.equal(history.filter(r => r.url.endsWith('/register')).length, 2);
  assert.equal(history.at(-1).options.authenticated, true);
  for (const secret of [code, '12345678', registration.agentToken]) assert.ok(!JSON.stringify(history).includes(secret));
});

test('scripted response queues are independent and only the latest 64 requests are retained', async () => {
  const shared = [{ status: 503 }];
  const f = fixture({ production, training }, { production: shared, training: shared });
  const agent = f.agent();
  assert.deepEqual(await agent.tick(), { production: 'online', training: 'online' });
  assert.equal(shared.length, 1);
  for (let i = 0; i < 33; i++) await agent.tick();
  assert.equal(f.request.history().length, 64);
  assert.equal(f.reports.length, 0);
});

test('aliased successful scripts supply a separate response to both profiles', async () => {
  const shared = [{ status: 200, body: { sessionGeneration: 7, lastHeartbeatAt: new Date().toISOString() } }];
  const request = scriptedTransport({ [production]: { heartbeat: shared }, [training]: { heartbeat: shared } });
  const registration = { agentId: randomUUID(), agentToken: 'p'.repeat(43), sessionGeneration: 7 };
  const store = simulationStore({ production: { origin: production, registration },
    training: { origin: training, registration: { ...registration, agentId: randomUUID(), agentToken: 't'.repeat(43) } } });
  const agent = createAgent({ origins: { production, training }, store, request });
  assert.deepEqual(await agent.tick(), { production: 'online', training: 'online' });
  assert.equal(shared.length, 1);
});

for (const duplicate of ['nativeId', 'printerId']) {
  test(`same-cardinality duplicate ${duplicate} invalidates the entire acknowledgement`, async () => {
    const devices = [ready, { ...ready, serial: 'SIM-002', nativeId: 'sim:2' }];
    const body = ack({ devices, sequence: 1, sessionGeneration: 7 });
    body.devices[1].printerId = randomUUID();
    const invalid = structuredClone(body);
    invalid.sequence++;
    invalid.devices[1][duplicate] = invalid.devices[0][duplicate];
    const f = fixture({ production }, { production: [{ body }, { body: invalid }] });
    const agent = f.agent({ mode: 'simulator', adapter: createSimulator({ devices }) });
    await agent.tick();
    assert.equal(agent.bindings('production').size, 2);
    await agent.tick();
    assert.equal(agent.bindings('production').size, 0);
  });
}

test('stop blocks explicit ticks until start; expired snapshots cannot route', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const f = fixture();
  const agent = f.agent();
  await agent.tick();
  now = 30000;
  assert.equal(agent.bindings('production').size, 0);
  await agent.stop();
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.equal(f.beats.length, 1);
  try {
    assert.deepEqual(await agent.start(), online);
    assert.equal(agent.bindings('production').size, 1);
  } finally { await agent.stop(); }
  assert.equal(agent.bindings('production').size, 0);
});
