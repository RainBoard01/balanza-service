'use strict';

// T9a: the JSON contract between windows-store.js and profile-store.ps1, with a
// fake Windows PowerShell. Every operation must answer exactly one JSON value
// (`null` for a missing profile or inbox); anything else fails closed with a
// code the agent logs. The real powershell.exe side is
// tests/profile-store-json.test.ps1 (Windows PowerShell 5.1).
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createAgent } = require('../src/agent');

const origin = 'https://prod.invalid';
const installationId = randomUUID();

// A fresh windows-store bound to a fake execFile; `replies[operation]` is the
// stdout of that operation (a function gets the request), `null` a failed process.
function fakeStore(t, replies) {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  const systemRoot = process.env.SystemRoot;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  process.env.SystemRoot = 'C:\\Windows';
  const calls = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.match(file, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/, 'Windows PowerShell 5.1, never pwsh');
    return { stdin: { on() {}, end(input) {
      const request = JSON.parse(input);
      calls.push(request);
      const reply = typeof replies[request.operation] === 'function'
        ? replies[request.operation](request) : replies[request.operation];
      // `{ exit }`: the process ended with that code and no output.
      const failed = reply === null ? 1 : reply?.exit;
      setImmediate(() => failed ? callback(Object.assign(Error(`exit ${failed}`), { code: failed }), '') : callback(null, reply));
    } } };
  });
  const id = require.resolve('../src/agent/windows-store');
  delete require.cache[id];
  const store = require(id);
  delete require.cache[id];
  t.after(() => {
    Object.defineProperty(process, 'platform', platform);
    if (systemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = systemRoot;
  });
  return { store, calls };
}

test('windows store: empty stdout (Windows PowerShell 5.1 and $null) fails closed with STORE_EMPTY_OUTPUT', async t => {
  const { store } = fakeStore(t, { read: '', take: '', identity: '\r\n' });
  for (const operation of [() => store.read('production'), () => store.take('production'), () => store.identity()]) {
    await assert.rejects(operation, { code: 'STORE_EMPTY_OUTPUT' });
  }
});

test('windows store: invalid JSON, more than one value and a failed process have their own codes', async t => {
  const replies = { read: '{"env":', take: 'null null', identity: null, write: '\uFEFFtrue' };
  const { store } = fakeStore(t, replies);
  await assert.rejects(store.read('production'), { code: 'STORE_INVALID_JSON' });
  await assert.rejects(store.take('production'), { code: 'STORE_INVALID_JSON' });
  await assert.rejects(store.identity(), { code: 'STORE_UNAVAILABLE' });
  await assert.rejects(store.write('production', {}), { code: 'STORE_INVALID_JSON' });
});

// D7 (T9b): profile-store.ps1 exits 3 when %ProgramData%\\TrazamarAgent is missing and 4 when it is unsafe.
test('windows store: a missing or unsafe agent folder has its own code; other exits stay unavailable', async t => {
  const { store } = fakeStore(t, { journal: { exit: 3 }, identity: { exit: 4 }, read: { exit: 2 }, take: { exit: 1 } });
  await assert.rejects(store.journal(), { code: 'STORE_MISSING' });
  await assert.rejects(store.identity(), { code: 'STORE_UNSAFE' });
  await assert.rejects(store.read('production'), { code: 'STORE_UNAVAILABLE' });
  await assert.rejects(store.take('production'), { code: 'STORE_UNAVAILABLE' });
});

test('windows store: the literal null is a missing profile or inbox; other values pass through', async t => {
  const { store } = fakeStore(t, { read: 'null', take: 'null', identity: JSON.stringify(installationId), write: 'true' });
  assert.equal(await store.read('production'), null);
  assert.equal(await store.take('production'), null);
  assert.equal(await store.identity(), installationId);
  assert.equal(await store.write('production', {}), true);
});

// F2 (T9a report): each cycle state is logged with a fixed-shape reason when it
// changes, and again after an hour without change; never on every tick.
const state = (level, status, data = {}) => ({ level, event: 'agent.state', env: 'production', status, ...data });
const registration = { agentId: randomUUID(), agentToken: 'A'.repeat(43), sessionGeneration: 1 };
const heartbeat = () => Response.json({ sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString(), environmentId: null });

function agentOn(store, reply) {
  const entries = [];
  const routes = [];
  const agent = createAgent({ origins: { production: origin }, store, hostname: 'pc', logger: entry => entries.push(entry),
    request: async url => {
      const route = url.slice(origin.length);
      routes.push(route);
      return reply(route);
    } });
  return { agent, entries, routes };
}

function clock(t) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  return { advance: ms => { now += ms; } };
}

test('agent: a store error blocks the cycle and is logged once with its code; null lets the first link run', async t => {
  const saved = [];
  const replies = {
    identity: JSON.stringify(installationId), read: '', take: '',
    write: ({ value }) => { saved.push(value); return 'true'; },
  };
  const { store } = fakeStore(t, replies);
  const { agent, entries, routes } = agentOn(store, route =>
    route.endsWith('/register') ? Response.json(registration, { status: 201 }) : heartbeat());
  const empty = state('error', 'blocked', { reason: 'store', errorCode: 'STORE_EMPTY_OUTPUT' });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(entries, [empty], 'logged once per change, never stdout or a secret');
  replies.read = '{"env":';
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(entries.at(-1), { ...empty, errorCode: 'STORE_INVALID_JSON' });

  replies.read = 'null';
  replies.take = 'null';
  assert.deepEqual(await agent.tick(), { production: 'unlinked' });
  assert.deepEqual(await agent.tick(), { production: 'unlinked' });
  assert.deepEqual(entries.at(-1), state('warn', 'unlinked', { reason: 'noProfile' }));
  assert.deepEqual(routes, []);
  replies.take = JSON.stringify({ origin, code: '00001234' });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.deepEqual(routes, ['/api/print-agents/register', '/api/print-agents/heartbeat']);
  assert.deepEqual(saved.at(-1), { env: 'production', origin, installationId, registration });
  replies.read = '';
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(entries.slice(-3), [state('warn', 'unlinked', { reason: 'noProfile' }), state('info', 'online'), empty]);
  assert.equal(entries.length, 5);
});

test('agent: a rejection that cannot be stored is logged once and retried before any request', async t => {
  const profile = { env: 'production', origin, installationId, registration };
  const replies = { identity: JSON.stringify(installationId), read: JSON.stringify(profile), take: 'null', write: null };
  const { store, calls } = fakeStore(t, replies);
  const { agent, entries, routes } = agentOn(store, () => new Response(null, { status: 401 }));
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.equal(routes.length, 1, 'the rejected credential is never used again');
  assert.deepEqual(calls.filter(call => call.operation === 'write').map(call => call.value.revoked), ['heartbeat', 'heartbeat']);
  assert.deepEqual(entries, [state('error', 'blocked', { reason: 'store', errorCode: 'STORE_UNAVAILABLE' })]);
  replies.write = 'true';
  assert.deepEqual(await agent.tick(), { production: 'relink' });
  replies.read = JSON.stringify({ env: 'production', origin, installationId, revoked: 'heartbeat' });
  assert.deepEqual(await agent.tick(), { production: 'relink' });
  assert.equal(routes.length, 1);
  assert.deepEqual(entries.slice(1), [state('warn', 'relink', { reason: 'heartbeat' })]);
});

// A plain in-memory store: the reasons do not depend on the Windows store.
function memoryStore(profile, inbox) {
  return {
    identity: async () => installationId,
    read: async () => structuredClone(profile),
    take: async () => { const value = inbox; inbox = undefined; return value; },
    write: async (env, value) => { profile = structuredClone(value); },
  };
}

test('agent: an unreachable backend is logged when it starts, when the cause changes, hourly, and when it recovers', async t => {
  const time = clock(t);
  let reply = () => { throw new TypeError('fetch failed'); };
  const { agent, entries } = agentOn(memoryStore({ env: 'production', origin, installationId, registration }), route => reply(route));
  const unreachable = state('warn', 'offline', { reason: 'unreachable' });
  assert.deepEqual(await agent.tick(), { production: 'offline' });
  for (let i = 0; i < 20; i++) {
    time.advance(20000);
    assert.deepEqual(await agent.tick(), { production: 'offline' });
  }
  assert.deepEqual(entries, [unreachable]);
  time.advance(60 * 60000);
  await agent.tick();
  assert.deepEqual(entries, [unreachable, unreachable], 'reminder after an hour');
  reply = () => new Response('down', { status: 503 });
  time.advance(250000); // past the 160 s offline backoff (x1.5)
  await agent.tick();
  assert.deepEqual(entries.at(-1), state('warn', 'offline', { reason: 'http', http: 503 }));
  reply = () => Response.json({ sessionGeneration: 1 });
  time.advance(250000); // past the 160 s offline backoff (x1.5)
  await agent.tick();
  assert.deepEqual(entries.at(-1), state('warn', 'offline', { reason: 'response' }));
  reply = heartbeat;
  time.advance(250000); // past the 160 s offline backoff (x1.5)
  assert.deepEqual(await agent.tick(), { production: 'online' });
  time.advance(2 * 60 * 60000);
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.deepEqual(entries.slice(-1), [state('info', 'online')], 'online is not repeated');
  assert.equal(entries.length, 5);
});

test('agent: blocked and relink name their reason', async t => {
  const other = { env: 'production', origin: 'https://other.invalid', installationId, registration };
  const cases = [
    [memoryStore(other), 'blocked', 'error', { reason: 'profileMismatch' }],
    [memoryStore(undefined, { origin: 'https://other.invalid', code: '00001234' }), 'blocked', 'error', { reason: 'inbox' }],
    [memoryStore({ env: 'production', origin, installationId, registration, sequence: -1 }), 'blocked', 'error', { reason: 'sequence' }],
    [memoryStore({ env: 'production', origin, installationId, registration: { ...registration, agentToken: 'x' } }), 'blocked', 'error', { reason: 'session' }],
    [memoryStore(undefined, { origin, code: '00001234' }), 'relink', 'warn', { reason: 'register', http: 400 }],
    [memoryStore({ env: 'production', origin, installationId }), 'relink', 'warn', { reason: 'noSession' }],
  ];
  for (const [store, status, level, data] of cases) {
    const { agent, entries } = agentOn(store, () => new Response('{}', { status: 400 }));
    assert.deepEqual(await agent.tick(), { production: status });
    assert.deepEqual(entries, [state(level, status, data)], JSON.stringify(data));
  }
  const identity = { ...memoryStore(), identity: async () => 'not-a-uuid' };
  const { agent, entries } = agentOn(identity, heartbeat);
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(entries, [state('error', 'blocked', { reason: 'identity' })]);
});
