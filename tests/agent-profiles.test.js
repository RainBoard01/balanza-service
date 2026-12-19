'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { version } = require('../package.json');
const { createAgent } = require('../src/agent');

const production = 'https://prod.invalid';
const training = 'https://training.invalid';
const registration = { agentId: randomUUID(), agentToken: 'A'.repeat(43), sessionGeneration: 1 };
const ok = () => Response.json({ sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString() });
const enrolled = data => Response.json(data, { status: 201 });

test('ProgramData volume is checked before vault access', async t => {
  const source = await fs.readFile(path.join(__dirname, '../src/agent/profile-store.ps1'), 'utf8');
  const guard = source.match(/^function Assert-FixedVolume\([^\n]+\{[\s\S]*?^\}/m)?.[0];
  assert.ok(guard, 'missing fixed-volume guard');
  const execute = source.slice(source.indexOf('function Execute('));
  const beforeVault = execute.slice(0, execute.indexOf('$root = Join-Path'));
  assert.match(beforeVault, /Assert-FixedVolume \(\[IO\.DriveInfo\]::new\(\$parent\.Root\.FullName\)\)/);
  assert.match(guard, /-not \$drive\.IsReady/);
  assert.match(guard, /\$drive\.DriveType -ne \[IO\.DriveType\]::Fixed/);
  if (process.platform !== 'win32') {
    t.diagnostic('Structural check only; synthetic PowerShell cases require Windows');
    return;
  }

  // Run only the isolated predicate, never the service entry point or a real drive lookup.
  const script = `${guard}
    $ErrorActionPreference = 'Stop'
    foreach ($kind in [Enum]::GetValues([IO.DriveType])) {
      foreach ($ready in @($true, $false)) {
        $accepted = $true
        try { Assert-FixedVolume ([pscustomobject]@{ IsReady = $ready; DriveType = $kind }) }
        catch { $accepted = $false }
        if ($accepted -ne ($ready -and $kind -eq [IO.DriveType]::Fixed)) { exit 1 }
      }
    }`;
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  require('node:child_process').execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script]);
});

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-'));
  t.after(() => fs.rm(dir, { recursive: true }));
  const inbox = new Map();
  const calls = [];
  const store = {
    async identity() {
      const file = path.join(dir, 'uuid');
      try { await fs.writeFile(file, randomUUID(), { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      return fs.readFile(file, 'utf8');
    },
    async take(env) {
      const value = inbox.get(env);
      inbox.delete(env);
      return value;
    },
    async read(env) {
      try { return JSON.parse(await fs.readFile(path.join(dir, env), 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    },
    write: (env, value) => fs.writeFile(path.join(dir, env), JSON.stringify(value)),
  };
  function agent(reply, origins = { production }) {
    return createAgent({ origins, store, hostname: 'test-pc', request: async (url, options) => {
      calls.push({ url, ...options, data: JSON.parse(options.body) });
      return reply(url, options);
    } });
  }
  inbox.set('production', { origin: production, code: '00001234' });
  return { agent, calls, inbox, store };
}

test('both profiles share the failed identity lookup and its next retry', async t => {
  const { agent, store, calls, inbox } = await fixture(t);
  const identity = store.identity;
  let attempts = 0;
  store.identity = async () => {
    if (++attempts === 1) throw Error('temporary');
    return identity();
  };
  const service = agent(url => url.endsWith('/register') ? enrolled(registration) : ok(), { production, training });
  for (const expected of [{ production: 'blocked', training: 'blocked' }, { production: 'online', training: 'unlinked' }]) {
    const pair = await Promise.all([service.tick(), service.tick()]);
    assert.deepEqual(pair, [expected, expected]);
    if (expected.production === 'blocked') {
      assert.equal(attempts, 1);
      assert.equal(inbox.size, 1);
      assert.equal(calls.length, 0);
    }
  }
  assert.equal(attempts, 2);
  assert.equal(calls.length, 2);
});

test('missing or malformed heartbeat generation preserves the session through backoff', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { agent, calls } = await fixture(t);
  const invalid = [undefined, null, '2', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    return invalid.length ? Response.json({ sessionGeneration: invalid.shift(), lastHeartbeatAt: new Date().toISOString() }) : ok();
  });
  const total = invalid.length;
  for (let i = 0; i < total; i++) {
    assert.deepEqual(await service.tick(), { production: 'offline' });
    now += 10000;
    assert.deepEqual(await service.tick(), { production: 'offline' });
    assert.equal(calls.length, i + 2);
    now += 240000;
  }
  assert.deepEqual(await service.tick(), { production: 'online' });
  assert.equal(calls.at(-1).headers.Authorization, `Bearer ${registration.agentToken}`);
});

// L38: the credential stays in the store; a cycle without a report writes nothing.
test('normal and transient cycles keep the stored credential without writing', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { agent, calls, store } = await fixture(t);
  const write = store.write;
  let writes = 0;
  store.write = (...args) => {
    writes++;
    return write(...args);
  };
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    return calls.length === 2 ? new Response(null, { status: 503 }) : ok();
  });
  assert.deepEqual(await service.tick(), { production: 'offline' });
  assert.equal(writes, 2); // the code-exchange marker, then the registration
  now += 250000;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await service.tick(), { production: 'online' });
    now += 10000;
  }
  assert.equal(writes, 2);
  assert.equal(calls.length, 5);
  assert.deepEqual((await store.read('production')).registration, registration);
});

// Crash points around a heartbeat: the next process uses the stored credential.
test('a crash during or after a heartbeat needs no relink', async t => {
  const { agent, calls } = await fixture(t);
  let signal;
  const inFlight = new Promise(resolve => { signal = resolve; });
  agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    signal();
    return new Promise(() => {});
  }).tick();
  await inFlight;
  assert.equal(calls.length, 2);
  assert.deepEqual(await agent(ok).tick(), { production: 'online' }); // crash during, then after
  assert.deepEqual(await agent(ok).tick(), { production: 'online' });
  assert.equal(calls.length, 4);
  for (const call of calls.slice(1)) assert.equal(call.headers.Authorization, `Bearer ${registration.agentToken}`);
});

test('shutdown rejects new cycles until outstanding work finishes even after timeout', async t => {
  const { agent, calls } = await fixture(t);
  const intervals = new Set();
  t.mock.method(global, 'setInterval', run => intervals.add(run) && run);
  t.mock.method(global, 'clearInterval', run => intervals.delete(run));
  let signal, resume;
  const inFlight = new Promise(resolve => { signal = resolve; });
  const pause = new Promise(resolve => { resume = resolve; });
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    signal();
    return pause.then(ok);
  }, { production, training });
  const tick = service.start();
  await inFlight;
  const deadlines = [];
  t.mock.method(global, 'setTimeout', fire => deadlines.push(fire));
  t.mock.method(global, 'clearTimeout', () => {});
  const drain = service.stop();
  const repeated = service.stop();
  const during = [service.start(), service.tick()];
  try {
    assert.equal(intervals.size, 0);
    assert.equal(deadlines.length, 1);
    assert.equal(repeated, drain);
    deadlines[0]();
    assert.equal(await drain, false);
    assert.equal(service.stop(), drain);
    const blocked = { production: 'blocked', training: 'blocked' };
    for (const cycle of [...during, service.start(), service.tick()]) assert.deepEqual(await cycle, blocked);
    assert.equal(intervals.size, 0);
    assert.equal(calls.length, 2);
  } finally {
    resume();
    await tick;
    await Promise.all(during);
  }
  assert.equal(await service.stop(), true);
  assert.deepEqual(await service.start(), { production: 'online', training: 'unlinked' });
  assert.equal(intervals.size, 1);
  assert.equal(await service.stop(), true);
  assert.equal(intervals.size, 0);
  assert.equal(calls.length, 3);
});

for (const timeout of [false, true]) {
  test(`stop drains an in-flight heartbeat, timeout=${timeout}`, async t => {
    const { agent, calls } = await fixture(t);
    let signal, resume;
    const inFlight = new Promise(resolve => { signal = resolve; });
    const pause = new Promise(resolve => { resume = resolve; });
    const service = agent(url => {
      if (url.endsWith('/register')) return enrolled(registration);
      signal();
      return pause.then(ok);
    });
    const tick = service.start();
    await inFlight;
    let deadline;
    t.mock.method(global, 'setTimeout', (fire, ms) => (deadline = { fire, ms }));
    const clear = t.mock.method(global, 'clearTimeout', () => {});
    const drain = service.stop();
    try {
      assert.equal(deadline?.ms, 15000);
      if (timeout) {
        deadline.fire();
        assert.equal(await drain, false);
      }
    } finally { resume(); }
    assert.deepEqual(await tick, { production: 'online' });
    if (!timeout) assert.equal(await drain, true);
    assert.equal(clear.mock.calls[0].arguments[0], deadline);
    assert.equal(await service.stop(), true);
    assert.equal(calls.length, 2);
  });
}

// A service manager kills the process after stop() timed out (15 s) with a
// heartbeat in flight: the next process needs no relink.
test('a stop that times out mid-request leaves the credential usable', async t => {
  const { agent, calls } = await fixture(t);
  let signal;
  const inFlight = new Promise(resolve => { signal = resolve; });
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    signal();
    return new Promise(() => {});
  });
  service.start();
  await inFlight;
  let deadline;
  t.mock.method(global, 'setTimeout', fire => (deadline = fire));
  t.mock.method(global, 'clearTimeout', () => {});
  const drain = service.stop();
  deadline();
  assert.equal(await drain, false);
  t.mock.restoreAll();
  assert.deepEqual(await agent(ok).tick(), { production: 'online' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.Authorization, `Bearer ${registration.agentToken}`);
});

test('same installation, independent concurrent sessions and restart without re-registration', async t => {
  const { agent, inbox, calls } = await fixture(t);
  inbox.set('training', { origin: training, code: '00000002' });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const service = agent(url => {
    if (url.endsWith('/heartbeat')) return ok();
    if (url.startsWith(production)) return pending;
    release(enrolled(registration));
    return enrolled({ ...registration, agentId: randomUUID(), agentToken: 'B'.repeat(43) });
  }, { production, training });
  const [first, second] = await Promise.all([service.tick(), service.tick()]);
  assert.deepEqual(first, { production: 'online', training: 'online' });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 4);
  const installationId = calls[0].data.installationId;
  assert.match(installationId, /^[a-f0-9-]{36}$/);
  for (const call of calls) {
    const prod = call.url.startsWith(production);
    const register = call.url.endsWith('/register');
    assert.equal(call.url, `${prod ? production : training}/api/print-agents/${register ? 'register' : 'heartbeat'}`);
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal instanceof AbortSignal);
    assert.equal(call.headers['Content-Length'], String(Buffer.byteLength(call.body)));
    assert.equal(call.headers.Authorization, register ? undefined : `Bearer ${(prod ? 'A' : 'B').repeat(43)}`);
    assert.deepEqual(call.data, register ? {
      installationId, hostname: 'test-pc', version, protocolVersion: 1, code: prod ? '00001234' : '00000002',
    } : { version, sessionGeneration: 1 });
  }
  assert.deepEqual(await agent(ok).tick(), { production: 'online' });
  assert.equal(calls.length, 5);
  assert.equal(calls[4].headers.Authorization, `Bearer ${registration.agentToken}`);
});

for (const status of [401, 403, 409]) {
  test(`heartbeat ${status} stops only this profile across restarts`, async t => {
    const { agent, calls } = await fixture(t);
    const service = agent(url => url.endsWith('/register') ? enrolled(registration) : new Response(null, { status }));
    assert.deepEqual(await service.tick(), { production: 'relink' });
    assert.deepEqual(await agent(ok).tick(), { production: 'relink' });
    assert.equal(calls.length, 2);
  });
}

const rejectWith = rejection => (rejection === 'generation'
  ? Response.json({ sessionGeneration: 2, lastHeartbeatAt: new Date().toISOString() })
  : new Response(null, { status: rejection }));

// L38: a rejection is persisted (no secret) before anything continues. If that
// write fails the profile is blocked, the credential is not used again in this
// process and every cycle retries the write before any request.
for (const rejection of [401, 403, 409, 'generation']) {
  test(`an unwritable ${rejection} rejection blocks and is retried before any request`, async t => {
    const { agent, calls, store } = await fixture(t);
    const write = store.write;
    let failing = false;
    let tries = 0;
    store.write = async (env, value) => {
      if (!failing) return write(env, value);
      tries++;
      throw Error('storage unavailable');
    };
    const service = agent(url => {
      if (url.endsWith('/register')) return enrolled(registration);
      failing = true;
      return rejectWith(rejection);
    });
    assert.deepEqual(await service.tick(), { production: 'blocked' });
    assert.deepEqual(await service.tick(), { production: 'blocked' });
    assert.equal(tries, 2);
    assert.equal(calls.length, 2);
    failing = false;
    assert.deepEqual(await service.tick(), { production: 'relink' });
    const saved = await store.read('production');
    assert.equal(saved.registration, undefined);
    assert.equal(saved.revoked, 'heartbeat');
    assert.ok(!JSON.stringify(saved).includes(registration.agentToken));
    assert.deepEqual(await agent(ok).tick(), { production: 'relink' });
    assert.equal(calls.length, 2);
  });

  test(`a crash after ${rejection} before the rejection lands: the next start is rejected again and persists it`, async t => {
    const { agent, calls, store } = await fixture(t);
    const write = store.write;
    let crashed = false;
    let signal;
    const writing = new Promise(resolve => { signal = resolve; });
    store.write = (env, value) => {
      if (!crashed) return write(env, value);
      signal(value);
      return new Promise(() => {});
    };
    agent(url => {
      if (url.endsWith('/register')) return enrolled(registration);
      crashed = true;
      return rejectWith(rejection);
    }).tick();
    assert.equal((await writing).revoked, 'heartbeat');
    assert.equal(calls.length, 2);
    store.write = write;
    assert.equal((await store.read('production')).registration.agentToken, registration.agentToken);
    assert.deepEqual(await agent(() => rejectWith(rejection)).tick(), { production: 'relink' });
    assert.equal((await store.read('production')).registration, undefined);
    assert.deepEqual(await agent(ok).tick(), { production: 'relink' }); // after the rejection landed
    assert.equal(calls.length, 3);
  });
}

// JD-A-027: once the rejection is durable it no longer fences this process: a
// new code delivered by an administrator relinks without a restart.
test('after a persisted rejection a new code relinks in the same process', async t => {
  const { agent, inbox, store } = await fixture(t);
  const next = { ...registration, agentToken: 'B'.repeat(43), sessionGeneration: 2 };
  let denied = false;
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(denied ? next : registration);
    if (!denied) {
      denied = true;
      return new Response(null, { status: 401 });
    }
    return Response.json({ sessionGeneration: 2, lastHeartbeatAt: new Date().toISOString() });
  });
  assert.deepEqual(await service.tick(), { production: 'relink' });
  assert.equal((await store.read('production')).revoked, 'heartbeat');
  inbox.set('production', { origin: production, code: '00005678' });
  assert.deepEqual(await service.tick(), { production: 'online' });
  assert.deepEqual((await store.read('production')).registration, next);
});

test('an unwritable store does not stop heartbeats with the stored credential; a peer is independent', async t => {
  const { agent, calls, store, inbox } = await fixture(t);
  const setup = agent(url => url.endsWith('/register') ? enrolled(registration) : new Response(null, { status: 503 }));
  assert.deepEqual(await setup.tick(), { production: 'offline' });
  inbox.set('training', { origin: training, code: '00000002' });
  const write = store.write;
  store.write = (env, value) => {
    if (env === 'production') throw Error('storage unavailable');
    return write(env, value);
  };
  const service = agent(url => url.endsWith('/register')
    ? enrolled({ ...registration, agentToken: 'B'.repeat(43) }) : ok(), { production, training });
  assert.deepEqual(await service.tick(), { production: 'online', training: 'online' });
  const beats = calls.filter(c => c.url === `${production}/api/print-agents/heartbeat`);
  assert.equal(beats.length, 2);
  assert.equal(beats[1].headers.Authorization, `Bearer ${registration.agentToken}`);
  assert.equal(calls.length, 5);
});

for (const failure of ['lost', 'save', 'invalid']) {
  test(`${failure} registration requires a new inbox entry, same UUID`, async t => {
    const { agent, calls, store, inbox } = await fixture(t);
    const write = store.write;
    if (failure === 'save') store.write = (env, value) => {
      if (value.registration) throw Error(registration.agentToken);
      return write(env, value);
    };
    const service = agent(() => {
      if (failure === 'lost') throw Error('00001234');
      return enrolled(failure === 'invalid' ? { ...registration, agentToken: '' } : registration);
    });
    assert.deepEqual(await service.tick(), { production: 'relink' });
    store.write = write;
    assert.deepEqual(await agent(ok).tick(), { production: 'relink' });
    assert.equal(calls.length, 1);
    inbox.set('production', { origin: production, code: '87654321' });
    const recovered = agent(url => url.endsWith('/register') ? enrolled(registration) : ok());
    assert.deepEqual(await recovered.tick(), { production: 'online' });
    assert.equal(calls[1].data.installationId, calls[0].data.installationId);
    assert.equal(calls[1].data.code, '87654321');
  });
}

test('bad origins never consume codes; neither codes nor stored sessions follow a changed origin', async t => {
  const { agent, calls, inbox } = await fixture(t);
  for (const origins of [{ production, training: production }, { production: 'http://prod.invalid' },
    { production: 'https://x@y.invalid' }, { production: production + '/path' }]) {
    assert.equal((await agent(ok, origins).tick()).production, 'blocked');
    assert.equal(inbox.size, 1);
  }
  assert.deepEqual(await agent(ok, { production: training }).tick(), { production: 'blocked' });
  assert.equal(calls.length, 0);
  inbox.set('production', { origin: production, code: '12345678' });
  await agent(url => url.endsWith('/register') ? enrolled(registration) : ok()).tick();
  assert.deepEqual(await agent(ok, { production: training }).tick(), { production: 'blocked' });
  assert.equal(calls.length, 2);
});

test('identity and ACL failures do not escape, and an unreadable profile leaves its peer usable', async t => {
  const { agent, store, calls, inbox } = await fixture(t);
  const identity = store.identity;
  store.identity = () => { throw Error('private'); };
  assert.deepEqual(await agent(ok).tick(), { production: 'blocked' });
  assert.equal(inbox.size, 1);
  store.identity = identity;
  store.read = env => { if (env === 'training') throw Error('DPAPI'); };
  const service = agent(url => url.endsWith('/register') ? enrolled(registration) : ok(), { production, training });
  assert.deepEqual(await service.tick(), { production: 'online', training: 'blocked' });
  assert.equal(calls.length, 2);
});

test('no plaintext fallback outside the service', { skip: process.platform === 'win32' }, async () => {
  let calls = 0;
  const agent = createAgent({ origins: { production }, request() { calls++; } });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.equal(calls, 0);
});

test('one 10 s timer, no enrollment until explicit code, stop cancels future ticks', async t => {
  const { agent, calls, inbox } = await fixture(t);
  inbox.clear();
  const scheduled = [];
  const interval = t.mock.method(global, 'setInterval', (run, ms) => {
    scheduled.push({ run, ms });
    return scheduled[0];
  });
  const clear = t.mock.method(global, 'clearInterval', () => {});
  const service = agent(ok);
  assert.deepEqual(await service.start(), { production: 'unlinked' });
  await service.start();
  assert.equal(interval.mock.callCount(), 1);
  assert.equal(scheduled[0].ms, 10000);
  inbox.set('production', { origin: production, code: '123' });
  assert.deepEqual(await scheduled[0].run(), { production: 'blocked' });
  assert.equal(calls.length, 0);
  service.stop();
  assert.equal(clear.mock.calls[0].arguments[0], scheduled[0]);
});

test('heartbeat backs off independently with capped jitter, resets after recovery and stops', async t => {
  const { agent, calls, inbox } = await fixture(t);
  inbox.set('training', { origin: training, code: '00000002' });
  let now = 0;
  let jitter = 0.5;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Math, 'random', () => jitter);
  const timers = new Set();
  t.mock.method(global, 'setInterval', run => timers.add(run) && run);
  t.mock.method(global, 'clearInterval', run => timers.delete(run));
  const failures = [429, 503, 503, 429, 503, 200, 429, 200];
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(url.startsWith(production) ? registration
      : { ...registration, agentToken: 'B'.repeat(43) });
    if (url.startsWith(training)) return ok();
    const status = failures.shift();
    return status === 200 ? ok() : new Response(null, { status });
  }, { production, training });
  const beats = origin => calls.filter(c => c.url === `${origin}/api/print-agents/heartbeat`).length;
  assert.deepEqual(await service.start(), { production: 'offline', training: 'online' });
  let peer = 1;
  async function check(time, count, state = 'offline') {
    now = time;
    const pair = await Promise.all([service.tick(), service.tick()]);
    assert.deepEqual(pair[0], { production: state, training: 'online' });
    assert.deepEqual(pair[1], pair[0]);
    assert.equal(beats(training), ++peer);
    assert.equal(beats(production), count);
  }
  await check(10000, 1);
  let count = 1;
  let deadline = 0;
  for (const delay of [25000, 50000, 100000, 200000, 200000]) {
    deadline += delay;
    await check(deadline - 1, count);
    count++;
    await check(deadline, count, count === 6 ? 'online' : 'offline');
  }
  jitter = 0;
  await check(now + 10000, 7);
  await check(now + 19999, 7);
  await check(now + 1, 8, 'online');
  assert.equal(calls.filter(c => c.url.endsWith('/register')).length, 2);
  service.stop();
  assert.equal(timers.size, 0);
});

test('temporary outage does not drop token; mismatched generation stops session', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { agent, calls } = await fixture(t);
  const service = agent(url => {
    if (url.endsWith('/register')) return enrolled(registration);
    if (calls.length === 2) throw Error(registration.agentToken);
    if (calls.length === 3) return ok();
    return Response.json({ sessionGeneration: 2, lastHeartbeatAt: new Date().toISOString() });
  });
  for (const production of ['offline', 'online', 'relink', 'relink']) {
    assert.deepEqual(await service.tick(), { production });
    if (production === 'offline') {
      now += 10000;
      assert.deepEqual(await service.tick(), { production: 'offline' });
      assert.equal(calls.length, 2);
    }
    now += 20000;
  }
  assert.equal(calls.length, 4);
});
