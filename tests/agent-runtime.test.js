'use strict';

// T8a: the real path (Windows store, configured journal, simulator adapter, real
// HTTPS backends) behind the L58-2 gate, the configuration and the log port.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { MessageChannel } = require('node:worker_threads');
const { createAgent, simulationStore, scriptedTransport } = require('../src/agent');
const { parseAgentConfig, trainingPhysical } = require('../src/agent/config');
const { createRuntime } = require('../src/agent/runtime');
const { openJournal } = require('../src/agent/journal');
const { createLog, toPort } = require('../src/agent/log');
const { createSimulator } = require('../src/printing/simulator');

const origin = 'https://staging.example.com';
const printerId = randomUUID();
const agentToken = 'r'.repeat(43);
const registration = { agentId: randomUUID(), agentToken, sessionGeneration: 1 };
const zplPayload = '^XA^FDruntime secret label^FS^XZ';
// On Windows a TEMP directory never passes the real ACL probe (tested at the
// end of this file); elsewhere the default POSIX checks apply.
const probe = process.platform === 'win32' ? () => true : undefined;
const valid = { enabled: true, adapter: 'simulator', origins: { production: origin },
  simulatorAllowedEnvironments: ['staging'] };

// A private directory that is not directly under os.tmpdir().
function privateDirectory(t) {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'runtime-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const directory = join(base, 'TrazamarAgent', 'journal');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(base, 'TrazamarAgent'), 0o700);
  return directory;
}

function work() {
  const job = { id: randomUUID(), printerId, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1,
    leaseUntil: new Date(Date.now() + 30000).toISOString() };
  return { claim: { body: { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') } },
  start: { body: lease }, renew: { body: lease }, ack: { body: { ...job, status: 'simulated' } } };
}

// A Windows-store double: asynchronous like PowerShell, the journal key sealed elsewhere.
function windowsDouble(directory, key = randomBytes(32).toString('base64'), env = 'production') {
  const files = new Map([[env, { env, origin, installationId: randomUUID(), registration }]]);
  const id = randomUUID();
  return {
    writes: 0,
    async journal() { return { directory, key }; },
    identity: async () => id,
    read: async env => structuredClone(files.get(env) && { ...files.get(env), installationId: id }),
    take: async () => null,
    async write(env, value) { this.writes++; files.set(env, structuredClone(value)); },
  };
}

const heartbeat = environmentId => ({ body: { sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString(),
  ...(environmentId !== undefined && { environmentId }) } });
const discover = sequence => ({ body: { sessionGeneration: 1, sequence,
  devices: [{ nativeId: 'sim:1', printerId, bindingGeneration: 1 }] } });

async function runtime(t, { beats, config = valid, events = [], extra = {} } = {}) {
  // V1: on Windows the open journal's lock file cannot be removed; close before the directory goes.
  let agent;
  t.after(async () => { if (agent) { await agent.stop(); agent.close(); } });
  const directory = privateDirectory(t);
  const request = scriptedTransport({ [origin]: { agentToken, heartbeat: beats,
    discover: [1, 2, 3, 4].map(discover), ...work(), ...extra } });
  const store = windowsDouble(directory);
  agent = await createRuntime({ config, store, request, probe, logger: entry => events.push(entry) });
  const routes = () => request.history().map(row => row.url.split('/').pop());
  return { agent, routes, events, directory, store };
}

test('config: a valid block is normalized; enabled defaults to false', () => {
  assert.deepEqual(parseAgentConfig(valid), valid);
  const { enabled, ...rest } = valid;
  assert.equal(parseAgentConfig({ ...rest, simulatorAllowedEnvironments: [] }).enabled, false);
  assert.deepEqual(parseAgentConfig({ ...valid, origins: { training: 'https://localhost:8443' } }).origins,
    { training: 'https://localhost:8443' });
});

test('config: anything else fails closed naming the key, never the value', () => {
  const secret = 'https://user:pw@secret.example.com';
  for (const [field, raw] of [
    ['agent', null], ['agent', []], ['agent', 'x'], ['extra', { ...valid, extra: 1 }],
    ['enabled', { ...valid, enabled: 'true' }], ['adapter', { ...valid, adapter: 'zebra' }],
    ['adapter', { ...valid, adapter: undefined }], ['origins', { ...valid, origins: {} }],
    ['origins', { ...valid, origins: { staging: origin } }], ['origins', { ...valid, origins: { production: secret } }],
    ['origins', { ...valid, origins: { production: 'http://staging.example.com' } }],
    ['origins', { ...valid, origins: { production: origin + '/' } }],
    ['origins', { ...valid, origins: { production: origin, training: origin } }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: undefined }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: 'staging' }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: ['staging', 'staging'] }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: [''] }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: [' staging'] }],
    ['simulatorAllowedEnvironments', { ...valid, simulatorAllowedEnvironments: [7] }],
  ]) {
    assert.throws(() => parseAgentConfig(raw), error => error instanceof TypeError &&
      error.message === `Configuración del agente inválida: ${field}.` && !error.message.includes('pw'), field);
  }
});

test('TRAINING_PHYSICAL_ENABLED is on only for the exact string true', () => {
  assert.equal(trainingPhysical({ TRAINING_PHYSICAL_ENABLED: 'true' }), true);
  for (const value of [undefined, '', 'TRUE', 'True', '1', ' true', 'true ', 'yes']) {
    assert.equal(trainingPhysical({ TRAINING_PHYSICAL_ENABLED: value }), false, String(value));
  }
});

// L58-2: until the backend says which environment it is, nothing simulated reaches it.
test('gate: a heartbeat without environmentId (API 0b87754) keeps inventory and attempts off', async t => {
  const { agent, routes, events, store } = await runtime(t, { beats: heartbeat() });
  for (let i = 0; i < 2; i++) assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(store.writes, 0); // no sequence reserved while closed
  assert.equal(agent.bindings('production').size, 0);
  assert.equal(await agent.processOne('production', printerId), 'blocked');
  assert.deepEqual(routes(), ['heartbeat', 'heartbeat']);
  assert.deepEqual(events.filter(e => e.event === 'environment.gate'),
    [{ level: 'warn', event: 'environment.gate', env: 'production', reason: 'unknown' }]);
});

for (const environmentId of [null, 'production', 'Staging', 'staging2']) {
  test(`gate: backend environment ${environmentId} outside the allow-list keeps it off`, async t => {
    const { agent, routes, events } = await runtime(t, { beats: heartbeat(environmentId) });
    for (let i = 0; i < 2; i++) assert.deepEqual(await agent.tick(), { production: 'online' });
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(routes(), ['heartbeat', 'heartbeat']);
    assert.equal(events.find(e => e.event === 'environment.gate').reason, environmentId ? 'notAllowed' : 'unknown');
  });
}

// The first cycle of a process only learns the environment: the sequence
// reservation precedes every request, so the first report comes one cycle later.
test('gate: an allowed backend environment runs inventory and one simulated attempt', async t => {
  const { agent, routes, events } = await runtime(t, { beats: heartbeat('staging') });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(agent.bindings('production').size, 0);
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(agent.bindings('production').size, 1);
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.deepEqual(routes(), ['heartbeat', 'heartbeat', 'discover', 'claim', 'start', 'renew', 'ack']);
  assert.deepEqual(events.find(e => e.event === 'environment.gate'),
    { level: 'info', event: 'environment.gate', env: 'production', reason: 'allowed', environment: 'staging' });
});

test('gate: a backend that changes environment, or goes offline, closes it at once', async t => {
  for (const next of [heartbeat('production'), { status: 503 }, heartbeat()]) {
    const { agent, routes } = await runtime(t, { beats: [heartbeat('staging'), heartbeat('staging'), next] });
    await agent.tick();
    assert.deepEqual(await agent.tick(), { production: 'online' });
    assert.equal(agent.bindings('production').size, 1);
    await agent.tick();
    assert.equal(agent.bindings('production').size, 0);
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(routes(), ['heartbeat', 'heartbeat', 'discover', 'heartbeat']);
  }
});

test('gate: a recorded receipt is not replayed once the environment is no longer allowed', async t => {
  for (const next of [heartbeat('production'), { status: 503 }, heartbeat()]) {
    const { agent, routes } = await runtime(t, { beats: [heartbeat('staging'), heartbeat('staging'), next],
      extra: { ack: [{ lost: true }] } });
    await agent.tick();
    await agent.tick();
    assert.equal(await agent.processOne('production', printerId), 'pending');
    await agent.tick();
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(routes().filter(route => route === 'ack').length, 1);
  }
});

test('gate: blocked attempts are not resolved against a backend outside the allow-list', async t => {
  const { agent, routes } = await runtime(t, { beats: [heartbeat('staging'), heartbeat('staging'), heartbeat('production')],
    extra: { ack: { status: 409 } } });
  await agent.tick();
  await agent.tick();
  assert.equal(await agent.processOne('production', printerId), 'quarantined');
  await agent.tick();
  assert.ok(!routes().includes('attempts'), routes().join());
});

test('gate: a malformed environmentId is a malformed heartbeat (offline)', async t => {
  const other = { body: { ...heartbeat().body, other: 'staging' } };
  const both = { body: { ...heartbeat('staging').body, other: 'x' } };
  for (const beats of [7, true, {}, 'x'.repeat(129)].map(heartbeat).concat(other, both)) {
    const { agent, routes } = await runtime(t, { beats });
    assert.deepEqual(await agent.tick(), { production: 'offline' });
    assert.deepEqual(routes(), ['heartbeat']);
  }
});

// A-029 through the runtime: physical training (flag exactly 'true', no
// production) writes its claim reservation; simulated training never does (Z1).
test('runtime: TRAINING_PHYSICAL_ENABLED reaches the scheduler', async t => {
  const writes = {};
  for (const flag of ['true', 'TRUE', undefined]) {
    const directory = privateDirectory(t);
    const request = scriptedTransport({ [origin]: { agentToken, heartbeat: heartbeat('staging'),
      discover: [1, 2].map(discover), claim: { status: 204 } } });
    const agent = await createRuntime({ config: { ...valid, origins: { training: origin } },
      env: { TRAINING_PHYSICAL_ENABLED: flag }, store: windowsDouble(directory, undefined, 'training'), request, probe });
    await agent.tick();
    await agent.tick();
    const renames = t.mock.method(fs, 'renameSync');
    assert.equal(await agent.processOne('training', printerId), 'empty');
    writes[flag] = renames.mock.callCount();
    renames.mock.restore();
    await agent.stop();
    agent.close();
  }
  assert.deepEqual(writes, { true: 2, TRUE: 0, undefined: 0 });
});

test('runtime: an invalid config or sealed key opens nothing', async t => {
  const directory = privateDirectory(t);
  const request = scriptedTransport({});
  for (const [config, key] of [[{ ...valid, adapter: 'zebra' }, undefined],
    [valid, randomBytes(31).toString('base64')], [valid, 'not base64!'], [valid, 42]]) {
    const store = windowsDouble(directory, key);
    await assert.rejects(createRuntime({ config, store, request, probe }));
    assert.deepEqual(fs.readdirSync(directory), []);
  }
  assert.deepEqual(request.history(), []);
});

// D7 (T9b): a journal folder refused by the ACL probe is reported as unsafe (agent.failed reason=folderUnsafe).
// JD-A-106: a probe that could not decide (threw, or no boolean) is unchecked (reason=folderUnchecked).
test('runtime: a journal folder the ACL probe refuses fails with STORE_UNSAFE, an undecided probe with STORE_UNCHECKED; other failures carry no code', async t => {
  const directory = privateDirectory(t);
  for (const [refuse, code] of [[() => false, 'STORE_UNSAFE'], [() => { throw Error('acl'); }, 'STORE_UNCHECKED'],
    [() => { throw Object.assign(Error('timeout'), { code: 'STORE_UNCHECKED' }); }, 'STORE_UNCHECKED'],
    [() => 'true', 'STORE_UNCHECKED'], [() => undefined, 'STORE_UNCHECKED']]) {
    await assert.rejects(createRuntime({ config: valid, store: windowsDouble(directory), request: scriptedTransport({}),
      platform: 'win32', probe: refuse }), { code });
  }
  await assert.rejects(createRuntime({ config: valid, store: windowsDouble(directory, randomBytes(31).toString('base64')),
    request: scriptedTransport({}), platform: 'win32', probe: () => true }), error => error.code === undefined);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('runtime: the simulated printer serial is unique per installation', async t => {
  const reports = [];
  for (let i = 0; i < 2; i++) {
    const directory = privateDirectory(t);
    const request = scriptedTransport({ [origin]: { agentToken, heartbeat: heartbeat('staging'), discover: discover(1) } });
    const agent = await createRuntime({ config: valid, store: windowsDouble(directory), request, probe });
    await agent.tick();
    await agent.tick();
    await agent.stop();
    agent.close();
    reports.push(request.history().find(row => row.url.endsWith('/discover')).data.devices[0].serial);
  }
  assert.match(reports[0], /^SIM-[a-f\d]{8}$/);
  assert.notEqual(reports[0], reports[1]);
});

test('real mode: createAgent refuses a forged journal, a synthetic store or a missing gate', t => {
  const directory = privateDirectory(t);
  const journal = openJournal({ directory, key: randomBytes(32), configured: true, probe });
  const store = windowsDouble(directory);
  const discovery = { mode: 'simulator', adapter: createSimulator() };
  const base = { origins: { production: origin }, store, request: async () => {}, journal, discovery,
    simulatorAllowedEnvironments: ['staging'] };
  assert.doesNotThrow(() => createAgent(base));
  for (const change of [{ journal: { ...journal } }, { journal: null }, { discovery: undefined },
    { simulatorAllowedEnvironments: undefined }, { simulatorAllowedEnvironments: 'staging' },
    { store: simulationStore({}) }]) {
    assert.throws(() => createAgent({ ...base, ...change }), TypeError);
  }
  journal.close();
});

// Item 2: a configured journal directory outside os.tmpdir().
test('journal: a configured private directory opens; the tmpdir rule still applies otherwise', t => {
  const directory = privateDirectory(t);
  assert.throws(() => openJournal({ directory, key: randomBytes(32) }), /Diario simulado inválido/);
  openJournal({ directory, key: randomBytes(32), configured: true, probe }).close();
});

test('journal: POSIX keeps owner and mode checks for a configured directory', { skip: process.platform === 'win32' }, t => {
  const directory = privateDirectory(t);
  fs.chmodSync(directory, 0o750);
  assert.throws(() => openJournal({ directory, key: randomBytes(32), configured: true }), /Diario simulado inválido/);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('journal: on Windows a configured directory needs a passing ACL probe', t => {
  const directory = privateDirectory(t);
  const seen = [];
  for (const probe of [undefined, () => false, () => 'true', () => { throw Error('acl'); }]) {
    assert.throws(() => openJournal({ directory, key: randomBytes(32), configured: true, platform: 'win32',
      probe: probe && (dir => { seen.push(dir); return probe(); }) }), /Diario simulado inválido/);
  }
  assert.deepEqual(fs.readdirSync(directory), []);
  // Windows has no owner/mode bits: only the probe decides there.
  fs.chmodSync(directory, 0o777);
  openJournal({ directory, key: randomBytes(32), configured: true, platform: 'win32',
    probe: dir => { seen.push(dir); return true; } }).close();
  assert.ok(seen.length === 4 && seen.every(dir => dir === fs.realpathSync(directory)));
  assert.throws(() => openJournal({ directory: privateDirectory(t), key: randomBytes(32), configured: true,
    platform: 'win32', durable: true, probe: () => true }), /durable no disponible/);
});

// Item 5: events cross a worker boundary as plain data, never secrets.
test('log port: every event is structured-cloneable, JSON-safe and free of secrets', async t => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => { port1.close(); port2.close(); });
  const received = [];
  port2.on('message', message => received.push(message));
  const { agent } = await runtime(t, { beats: heartbeat('staging'), events: { push: toPort(port1) },
    extra: { ack: { status: 409 } } });
  await agent.tick();
  await agent.tick();
  assert.equal(await agent.processOne('production', printerId), 'quarantined');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(received.length >= 5, String(received.length));
  for (const message of received) {
    assert.deepEqual(Object.keys(message), ['type', 'entry']);
    assert.equal(message.type, 'agent.log');
    assert.deepEqual(JSON.parse(JSON.stringify(message)), message);
    const text = JSON.stringify(message);
    for (const secret of [agentToken, 'c'.repeat(43), 'runtime secret label']) assert.ok(!text.includes(secret), text);
    assert.ok(['info', 'warn', 'error'].includes(message.entry.level));
    assert.match(message.entry.event, /^[a-z]+\.[a-z]+$/);
  }
});

test('log: level and event names are fixed; anything else is dropped', () => {
  const entries = [];
  const log = createLog(entry => entries.push(entry));
  log('trace', 'attempt.claim');
  log('info', 'Bearer ' + agentToken);
  log('info', 'attempt.claim', { code: agentToken, reason: { nested: true } });
  // F3: debug passes; the service Logger drops it below its configured level.
  log('debug', 'attempt.claim', { http: 204 });
  assert.deepEqual(entries, [{ level: 'info', event: 'attempt.claim' }, { level: 'debug', event: 'attempt.claim', http: 204 }]);
});

// Windows-only pieces of item 2, structural elsewhere (real run on the test PC).
test('windows store: journal key operation and ACL probe', async t => {
  const store = require('../src/agent/windows-store');
  const source = fs.readFileSync(join(__dirname, '../src/agent/profile-store.ps1'), 'utf8');
  assert.equal(typeof store.journal, 'function');
  assert.equal(typeof store.aclProbe, 'function');
  const execute = source.slice(source.indexOf('function Execute('));
  assert.ok(execute.indexOf('Assert-Service') < execute.indexOf("'journal'"), 'journal op after Assert-Service');
  assert.match(source, /function Get-JournalKey\(\$file\)/);
  assert.match(source, /'TrazamarAgent:journal'/);
  if (process.platform !== 'win32') {
    t.diagnostic('Structural check only; DPAPI and ACL cases require Windows');
    return;
  }
  const { execFileSync } = require('node:child_process');
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const scratch = fs.mkdtempSync(join(tmpdir(), 'journal-key-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  // Only the key functions, in a private scratch root: never ProgramData.
  const pick = name => source.match(new RegExp(`^function ${name}\\([^\\n]+\\{[\\s\\S]*?^\\}`, 'm'))[0];
  const script = `$ErrorActionPreference = 'Stop'
    ${['Assert-Private', 'Find-File', 'Save-File', 'Get-JournalKey'].map(pick).join('\n')}
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $root = '${scratch}'
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]$sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $root -AclObject $acl
    $a = Get-JournalKey (Join-Path $root 'journal.dpapi')
    $b = Get-JournalKey (Join-Path $root 'journal.dpapi')
    [Console]::Write(([Convert]::ToBase64String($a) + ' ' + [Convert]::ToBase64String($b)))`;
  const encoded = text => ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')];
  const [a, b] = execFileSync(shell, encoded(script)).toString().split(' ');
  assert.equal(Buffer.from(a, 'base64').length, 32);
  assert.equal(a, b);
  const sealed = fs.readFileSync(join(scratch, 'journal.dpapi'));
  assert.ok(!sealed.includes(Buffer.from(a, 'base64')), 'key sealed, never plaintext');
  // ACL probe: a user-owned TEMP directory is refused; SYSTEM/Administrators only is accepted.
  const open = fs.mkdtempSync(join(tmpdir(), 'journal-acl-'));
  t.after(() => fs.rmSync(open, { recursive: true, force: true }));
  assert.equal(store.aclProbe(open), false);
  const locked = fs.mkdtempSync(join(tmpdir(), 'journal-acl-'));
  try {
    execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'
      $acl = New-Object Security.AccessControl.DirectorySecurity
      $acl.SetOwner([Security.Principal.SecurityIdentifier]'S-1-5-32-544')
      $acl.SetAccessRuleProtection($true, $false)
      foreach ($s in 'S-1-5-18','S-1-5-32-544') { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]$s, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))) }
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]'S-1-5-32-545', 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
      Set-Acl -LiteralPath '${locked}' -AclObject $acl`]);
  } catch {
    t.diagnostic('Cannot set the Administrators owner without elevation: accept case skipped');
    return;
  } finally { t.after(() => fs.rmSync(locked, { recursive: true, force: true })); }
  assert.equal(store.aclProbe(locked), true);
  execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', `$acl = Get-Acl -LiteralPath '${locked}'
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]'S-1-5-32-545', 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath '${locked}' -AclObject $acl`]);
  assert.equal(store.aclProbe(locked), false);
});
