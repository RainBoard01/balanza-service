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
  const commands = [];
  t.mock.method(childProcess, 'execFile', (file, args, options, callback) => {
    assert.match(file, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/, 'Windows PowerShell 5.1, never pwsh');
    commands.push([file, ...args]);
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
  return { store, calls, commands };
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
  const { store } = fakeStore(t, { journal: { exit: 3 }, identity: { exit: 4 }, read: { exit: 2 }, take: { exit: 1 },
    write: { exit: 5 } });
  await assert.rejects(store.journal(), { code: 'STORE_MISSING' });
  await assert.rejects(store.identity(), { code: 'STORE_UNSAFE' });
  // Residual JD-A-106: exit 5, the folder could not be checked (retried, never «rename the folder»).
  await assert.rejects(store.write('production', {}), { code: 'STORE_UNCHECKED' });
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
    write: ({ value }) => { saved.push(value); return 'true'; }, result: 'true',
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
  // V2: the exchange's result is logged too (agent.link), never the code.
  const linked = { level: 'info', event: 'agent.link', env: 'production', status: 'linked', reason: 'register' };
  assert.deepEqual(entries.slice(-4), [state('warn', 'unlinked', { reason: 'noProfile' }), linked, state('info', 'online'), empty]);
  assert.equal(entries.length, 6);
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
    [memoryStore({ ...other, origin, installationId: randomUUID() }), 'blocked', 'error', { reason: 'profileMismatch' }],
    [memoryStore(other), 'blocked', 'error', { reason: 'originChanged' }],
    [memoryStore(undefined, { origin: 'https://other.invalid', code: '00001234' }), 'blocked', 'error', { reason: 'inbox' }],
    [memoryStore({ env: 'production', origin, installationId, registration, sequence: -1 }), 'blocked', 'error', { reason: 'sequence' }],
    [memoryStore({ env: 'production', origin, installationId, registration: { ...registration, agentToken: 'x' } }), 'blocked', 'error', { reason: 'session' }],
    [memoryStore(undefined, { origin, code: '00001234' }), 'relink', 'warn', { reason: 'register', http: 400 }],
    [memoryStore({ env: 'production', origin, installationId }), 'relink', 'warn', { reason: 'noSession' }],
  ];
  for (const [store, status, level, data] of cases) {
    const { agent, entries } = agentOn(store, () => new Response('{}', { status: 400 }));
    assert.deepEqual(await agent.tick(), { production: status });
    assert.deepEqual(entries.filter(e => e.event === 'agent.state'), [state(level, status, data)], JSON.stringify(data));
  }
  const identity = { ...memoryStore(), identity: async () => 'not-a-uuid' };
  const { agent, entries } = agentOn(identity, heartbeat);
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(entries, [state('error', 'blocked', { reason: 'identity' })]);
});

// D9 (T9c): profile-store.ps1 travels as -EncodedCommand. Windows refuses a
// command line over 32,767 characters; the full script already encodes to
// ~28,000. Comment-only lines and indentation are dropped before encoding.
test('D9: the store command line stays below 25,000 characters, and dropping comments keeps the script', async t => {
  const fs = require('node:fs');
  const source = fs.readFileSync(require.resolve('../src/agent/profile-store.ps1'), 'utf8');
  // What makes dropping lines and indentation safe: no here-string, no line continuation.
  assert.doesNotMatch(source, /@['"]\s*$/m);
  assert.doesNotMatch(source, /`\s*$/m);
  const windows = process.platform === 'win32';
  const { store, commands } = fakeStore(t, { read: 'null' });
  await store.read('production');
  const command = commands[0];
  assert.deepEqual(command.slice(1, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
  const length = command.join(' ').length;
  t.diagnostic(`command line ${length} characters`);
  assert.ok(length < 25000, `command line ${length} characters`);
  const sent = Buffer.from(command.at(-1), 'base64').toString('utf16le');
  assert.ok(sent.includes('function Assert-Service {') && !/^\s*#/m.test(sent));
  if (!windows) {
    t.diagnostic('Structural check only; the PowerShell 5.1 token comparison runs on Windows');
    return;
  }
  // Windows: the PowerShell 5.1 parser sees the same tokens, comments and line breaks aside.
  const { mkdtempSync, writeFileSync, rmSync } = fs;
  const { join } = require('node:path');
  const scratch = mkdtempSync(join(require('node:os').tmpdir(), 'store-compact-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  writeFileSync(join(scratch, 'full.ps1'), source);
  writeFileSync(join(scratch, 'sent.ps1'), sent);
  const script = `$ErrorActionPreference = 'Stop'
    foreach ($name in 'full.ps1', 'sent.ps1') {
      $tokens = $null; $errors = $null
      [void][Management.Automation.Language.Parser]::ParseFile((Join-Path '${scratch}' $name), [ref]$tokens, [ref]$errors)
      if ($errors.Count) { throw 'parse' }
      ($tokens | Where-Object { 'Comment', 'NewLine', 'EndOfInput' -notcontains $_.Kind } | ForEach-Object { "$($_.Kind) $($_.Text)" }) -join "\`n"
      '-----'
    }`;
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = childProcess.execFileSync(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')]).toString().replace(/\r/g, '');
  const [full, compact] = output.split('-----\n');
  assert.ok(full.split('\n').length > 1000, 'tokens read');
  assert.equal(compact, full);
});

// D9: in memory after the first read; read again after a failed write or a
// rejection. An inbox is taken only when its file exists (any doubt asks
// PowerShell); the profile cache never serves another environment.
test('D9: cached store reads once, re-reads after a failed write or a rejection, takes only an existing inbox', async t => {
  const profile = { env: 'production', origin, installationId, registration, sequence: 4 };
  const replies = {
    journal: JSON.stringify({ directory: 'C:\\ProgramData\\TrazamarAgent\\journal', key: 'k' }),
    read: () => JSON.stringify(profile), take: 'null', write: 'true',
  };
  const { store, calls } = fakeStore(t, replies);
  let inbox = 'ENOENT';
  const stats = [];
  const cached = store.cached({ stat: async file => {
    stats.push(file);
    if (inbox) throw Object.assign(Error('stat'), { code: inbox });
    return {};
  } });
  const operations = () => calls.splice(0).map(call => `${call.operation}:${call.env ?? ''}`);
  assert.equal(await cached.take('production'), null);
  assert.deepEqual(operations(), ['take:production'], 'agent folder unknown: PowerShell decides');
  await cached.journal();
  operations();
  assert.deepEqual(await cached.read('production'), profile);
  const copy = await cached.read('production');
  copy.sequence = 99;
  assert.deepEqual(await cached.read('production'), profile, 'a returned copy never changes the cache');
  assert.equal(await cached.take('production'), null);
  assert.deepEqual(stats, ['C:\\ProgramData\\TrazamarAgent\\production.inbox']);
  assert.deepEqual(operations(), ['read:production']);
  for (const code of [undefined, 'EPERM']) {
    inbox = code;
    assert.equal(await cached.take('training'), null);
  }
  assert.deepEqual(operations(), ['take:training', 'take:training'], 'an existing file or a doubt asks PowerShell');
  inbox = 'ENOENT';
  const next = { ...profile, sequence: 104, extra: undefined };
  assert.equal(await cached.write('production', next), true);
  assert.deepEqual(await cached.read('production'), { ...profile, sequence: 104 }, 'what a read would return');
  assert.deepEqual(operations(), ['write:production']);
  replies.write = null;
  await assert.rejects(cached.write('production', profile), { code: 'STORE_UNAVAILABLE' });
  assert.deepEqual(await cached.read('production'), profile);
  replies.write = 'true';
  await cached.write('production', { env: 'production', origin, installationId, revoked: 'heartbeat' });
  await cached.read('production');
  await cached.read('training');
  assert.deepEqual(operations(), ['write:production', 'read:production', 'write:production', 'read:production',
    'read:training']);
});

// V2 / JD-B-102: the link result and the archive are their own operations; an archive drops the cached profile.
test('windows store: link result and archive reach profile-store.ps1; an archived profile is read again', async t => {
  const profile = { env: 'production', origin, installationId, registration };
  const replies = { read: () => JSON.stringify(profile), archive: 'true', result: 'true' };
  const { store, calls } = fakeStore(t, replies);
  const cached = store.cached();
  await cached.read('production');
  const value = { profile: 'production', status: 'rejected', reason: 'code', at: new Date(0).toISOString() };
  assert.equal(await cached.result('production', value), true);
  assert.equal(await cached.archive('production'), true);
  replies.read = 'null';
  assert.equal(await cached.read('production'), null);
  assert.deepEqual(calls.map(call => [call.operation, call.env, call.value]),
    [['read', 'production', undefined], ['result', 'production', value], ['archive', 'production', undefined],
      ['read', 'production', undefined]]);
  replies.archive = null;
  await assert.rejects(cached.archive('production'), { code: 'STORE_UNAVAILABLE' });
});

// D9 (T9c): each 10 s cycle spawned 3 powershell.exe (read, take, sequence
// write; ~4.4 s on Windows PowerShell 5.1). Now a normal online cycle spawns
// none: the profile is in memory, the inbox file is absent and the report
// sequence comes from a reserved block. A restart continues above the block.
test('D9: real path: a normal online cycle spawns no PowerShell; sequences stay above every reservation', async t => {
  const fs = require('node:fs');
  const { join } = require('node:path');
  const { createRuntime } = require('../src/agent/runtime');
  const platform = process.platform;
  const base = fs.mkdtempSync(join(fs.realpathSync(require('node:os').tmpdir()), 'store-cycle-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const directory = join(base, 'TrazamarAgent', 'journal');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(base, 'TrazamarAgent'), 0o700);
  let disk = { env: 'production', origin, installationId, registration };
  const written = [];
  const { store, calls } = fakeStore(t, {
    journal: JSON.stringify({ directory, key: Buffer.alloc(32, 7).toString('base64') }),
    identity: JSON.stringify(installationId), read: () => JSON.stringify(disk), take: 'null',
    write: ({ value }) => { disk = value; written.push(value.sequence); return 'true'; },
  });
  const printerId = randomUUID();
  const sequences = [];
  const request = async (url, { body }) => {
    const data = JSON.parse(body);
    if (url.endsWith('/heartbeat')) {
      return Response.json({ sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString(), environmentId: 'pruebas' });
    }
    assert.ok(url.endsWith('/discover'), url);
    // Reserved durably before use, and never reused.
    assert.ok(data.sequence <= Math.max(...written) && data.sequence > (sequences.at(-1) ?? 0), `sequence ${data.sequence}`);
    sequences.push(data.sequence);
    return Response.json({ sessionGeneration: 1, sequence: data.sequence,
      devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] });
  };
  const config = { enabled: true, adapter: 'simulator', origins: { production: origin }, simulatorAllowedEnvironments: ['pruebas'] };
  const stat = async () => { throw Object.assign(Error('stat'), { code: 'ENOENT' }); };
  const perCycle = [];
  for (let run = 0; run < 2; run++) {
    const agent = await createRuntime({ config, store: store.cached({ stat }), request, platform, probe: () => true, logger: () => {} });
    try {
      for (let i = 0; i < 12; i++) {
        calls.length = 0;
        assert.deepEqual(await agent.tick(), { production: 'online' });
        perCycle.push(calls.map(call => call.operation).join('+') || '0');
      }
      assert.equal(agent.bindings('production').size, 1);
    } finally {
      await agent.stop();
      agent.close();
    }
  }
  t.diagnostic(`PowerShell per cycle: ${perCycle.join(' ')}`);
  // Startup cycle: identity and read; second cycle: the block; then nothing.
  const run = ['identity+read', 'write', ...Array(10).fill('0')];
  assert.deepEqual(perCycle, [...run, ...run]);
  assert.deepEqual(written, [100, 200]);
  assert.deepEqual(sequences, [...Array.from({ length: 11 }, (_, i) => i + 1), ...Array.from({ length: 11 }, (_, i) => i + 101)]);
});

// JD-A-106: the ACL probe answers false only on Assert-InstallPath's own verdict
// (exit 4); PowerShell missing, timed out or failing otherwise, a missing guard
// or no Windows throw STORE_UNCHECKED (retried, never «rename the folder»).
test('windows store: the ACL probe is false only on the guard verdict; anything that prevents the check is STORE_UNCHECKED', t => {
  const fs = require('node:fs');
  if (process.platform !== 'win32') {
    assert.throws(() => require('../src/agent/windows-store').aclProbe('/tmp/x'), { code: 'STORE_UNCHECKED' });
  }
  const outcomes = [];
  const scripts = [];
  t.mock.method(childProcess, 'execFileSync', (file, args) => {
    assert.match(file, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
    scripts.push(Buffer.from(args.at(-1), 'base64').toString('utf16le'));
    const outcome = outcomes.shift();
    if (outcome) throw Object.assign(Error('powershell'), { status: null, signal: null, ...outcome });
    return null;
  });
  const { store } = fakeStore(t, {});
  const root = 'C:\\ProgramData\\TrazamarAgent\\journal';
  assert.equal(store.aclProbe(root), true);
  assert.match(scripts[0], /catch \{ if \("\$_" -in 'install link','install owner','install acl','writable install'\) \{ exit 4 \}; throw \}/);
  outcomes.push({ status: 4 });
  assert.equal(store.aclProbe(root), false);
  for (const outcome of [{ status: 1 }, { code: 'ETIMEDOUT', signal: 'SIGTERM' }, { code: 'ENOENT' }, { status: 4, signal: 'SIGTERM' }]) {
    outcomes.push(outcome);
    assert.throws(() => store.aclProbe(root), { code: 'STORE_UNCHECKED' }, JSON.stringify(outcome));
  }
  assert.throws(() => store.aclProbe(undefined), { code: 'STORE_UNCHECKED' });
  // A profile-store.ps1 without the guard: never checked, never true.
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => String(file).endsWith('profile-store.ps1') ? 'no guard here' : read(file, ...rest));
  const id = require.resolve('../src/agent/windows-store');
  delete require.cache[id];
  const bare = require(id);
  delete require.cache[id];
  const calls = scripts.length;
  assert.throws(() => bare.aclProbe(root), { code: 'STORE_UNCHECKED' });
  assert.equal(scripts.length, calls);
});
