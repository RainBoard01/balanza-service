'use strict';

// T8b: the agent runs in a worker_thread inside BalanzaService (L58). The runner
// starts it only with config.agent.enabled === true and a valid block, forwards
// its fixed-shape entries to the service log, restarts a crashed thread with a
// capped backoff and, on shutdown, waits for the drain before terminating it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const Logger = require('../src/logger');
const { createRunner } = require('../src/agent/runner');
const { serve } = require('../src/agent/worker');
const { openJournal } = require('../src/agent/journal');
const { randomBytes } = require('node:crypto');

const fake = join(__dirname, 'fixtures', 'agent-worker-fake.js');
const block = mode => ({ enabled: true, adapter: 'simulator', origins: { production: `https://${mode}.example.com` },
  simulatorAllowedEnvironments: ['staging'] });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function collector() {
  const lines = [];
  const logger = {};
  for (const level of ['debug', 'info', 'warn', 'error']) logger[level] = text => lines.push({ level, text });
  return { lines, logger, texts: () => lines.map(line => line.text), count: text => lines.filter(line => line.text.includes(text)).length };
}

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timeout');
    await sleep(10);
  }
}

function runner(t, config, timing = {}, filename = fake) {
  const log = collector();
  const instance = createRunner({ config, logger: log.logger, filename, timing: { first: 40, max: 80, ...timing } });
  t.after(() => instance.stop());
  return { ...log, runner: instance };
}

test('off by default: no block, enabled not exactly true or an invalid block never start a thread', async t => {
  for (const config of [{}, { agent: null }, { agent: { ...block('ok'), enabled: false } }, { agent: { ...block('ok'), enabled: 'true' } }]) {
    const { runner: instance, lines, count } = runner(t, config);
    assert.equal(instance.start(), false);
    await sleep(150);
    assert.equal(count('fake.created'), 0);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, 'info');
    assert.match(lines[0].text, /^\[agente\] .*desactivado/);
    await instance.stop();
  }
  // Invalid block with enabled true: the key is named, never the value; weighing is not involved.
  const { runner: instance, lines, count } = runner(t, { agent: { ...block('ok'), token: 'secret-value' } });
  assert.equal(instance.start(), false);
  await sleep(150);
  assert.equal(count('fake.created'), 0);
  assert.deepEqual(lines.map(line => line.level), ['warn']);
  assert.match(lines[0].text, /Configuracion del agente invalida: token\./);
  assert.doesNotMatch(lines[0].text, /secret-value/);
});

test('start and stop: entries reach the service log; stop awaits agent.stop() then close() and the thread ends', async t => {
  const { runner: instance, texts, count } = runner(t, { agent: block('drain') });
  assert.equal(instance.start(), true);
  await until(() => count('fake.started'));
  assert.deepEqual(texts().slice(0, 2), ['[agente] fake.created reason=drain', '[agente] fake.started']);
  const started = Date.now();
  await instance.stop();
  assert.ok(Date.now() - started >= 250, 'waited for the drain');
  const tail = texts().slice(2);
  assert.deepEqual(tail, ['[agente] fake.stopping', '[agente] fake.closed', '[agente] agent.stopped outcome=drained']);
  await sleep(200);
  assert.equal(count('fake.created'), 1, 'no restart after a requested stop');
  assert.equal(await instance.stop(), undefined, 'stop is idempotent');
});

test('a stop that never drains is cut at the stop timeout: the thread is terminated, never waited for', async t => {
  const { runner: instance, lines, count } = runner(t, { agent: block('hang') }, { stopTimeout: 400 });
  instance.start();
  await until(() => count('fake.started'));
  const started = Date.now();
  await instance.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 380 && elapsed < 2000, `elapsed ${elapsed}`);
  assert.equal(count('fake.closed'), 0);
  assert.ok(lines.some(line => line.level === 'warn' && /se corta el hilo/.test(line.text)));
});

test('a crashed thread is logged without its message and restarted; a requested stop ends the restarts', async t => {
  const { runner: instance, lines, count } = runner(t, { agent: block('crash') });
  instance.start();
  await until(() => count('fake.created') >= 2);
  assert.ok(lines.some(line => line.level === 'warn' && /el hilo termino \(codigo 1\); reintento en 40 ms/.test(line.text)));
  assert.ok(!lines.some(line => /boom|secret/.test(line.text)), 'error text never logged');
  await instance.stop();
  const created = count('fake.created');
  await sleep(300);
  assert.equal(count('fake.created'), created);
});

test('a failed creation restarts with a doubling delay capped at the maximum; stop during the wait cancels it', async t => {
  const { runner: instance, lines, count } = runner(t, { agent: block('throw') });
  instance.start();
  await until(() => count('reintento en') >= 3);
  const delays = lines.filter(line => /reintento en/.test(line.text)).map(line => Number(line.text.match(/reintento en (\d+) ms/)[1]));
  assert.deepEqual(delays.slice(0, 3), [40, 80, 80]);
  assert.ok(lines.some(line => line.level === 'error' && line.text === '[agente] agent.failed reason=create'));
  assert.ok(!lines.some(line => /secret|user:/.test(line.text)));
  await instance.stop();
  const created = count('fake.created');
  await sleep(250);
  assert.equal(count('fake.created'), created);
});

test('a stop requested while the thread is still creating the agent never starts it and still closes it', async t => {
  const { runner: instance, texts, count } = runner(t, { agent: block('slow') });
  instance.start();
  await until(() => count('fake.created'));
  await instance.stop();
  assert.equal(count('fake.started'), 0);
  assert.deepEqual(texts().slice(1), ['[agente] fake.stopping', '[agente] fake.closed', '[agente] agent.stopped outcome=drained']);
});

test('the thread blocking for 600 ms (journal, PowerShell) never blocks the scale thread', async t => {
  const { runner: instance, count } = runner(t, { agent: block('busy') });
  instance.start();
  await until(() => count('fake.created'));
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; }, 10);
  await until(() => count('fake.started'));
  await sleep(700);
  clearInterval(timer);
  assert.ok(worst < 300, `main thread gap ${worst} ms`);
});

test('the real worker.js: without the Windows service store the creation fails closed, is logged and retried', async t => {
  const { runner: instance, lines, count } = runner(t, { agent: block('real') }, { first: 5000 }, join(__dirname, '..', 'src', 'agent', 'worker.js'));
  assert.equal(instance.start(), true);
  await until(() => count('reintento en'), 20000);
  assert.ok(lines.some(line => line.text === '[agente] agent.failed reason=create'), JSON.stringify(lines));
  await instance.stop();
});

// JD-A-105: the main thread filters the thread's entries again (runner.js): a
// thread that posts raw entries never reaches the service log with a field,
// value, level or event name the fixed shape does not allow.
test('entries posted by the thread pass the fixed-shape filter again on the main thread', async t => {
  const { runner: instance, texts, count } = runner(t, { agent: block('leak') });
  instance.start();
  await until(() => count('fake.started'));
  await instance.stop();
  const leaked = texts().filter(text => /fake\.(leak|trace)|Bearer|secret/.test(text));
  assert.deepEqual(leaked, ['[agente] fake.leak code=ok']);
});

// V1 (JD-A-102/JD-B-101): the real worker.js and runtime.js with an injected
// store. Each thread dies of an uncaught exception 300 ms after start, inside the
// service's own process (same PID): every restart opens the journal again.
test('V1: a thread that dies 300 ms after start never keeps the journal from the next thread', async t => {
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'balanza-v1-'));
  const directory = join(base, 'TrazamarAgent', 'journal');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(base, 'TrazamarAgent'), 0o700);
  const key = randomBytes(32);
  Object.assign(process.env, { AGENT_TEST_JOURNAL: directory, AGENT_TEST_KEY: key.toString('base64') });
  t.after(() => {
    delete process.env.AGENT_TEST_JOURNAL;
    delete process.env.AGENT_TEST_KEY;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const { runner: instance, lines, count } = runner(t, { agent: block('real') }, {},
    join(__dirname, 'fixtures', 'agent-worker-runtime.js'));
  instance.start();
  await until(() => count('fixture.opened') >= 3 || count('agent.failed'), 20000);
  await instance.stop();
  assert.ok(count('fixture.opened') >= 3, JSON.stringify(lines));
  assert.equal(count('agent.failed'), 0, JSON.stringify(lines));
  assert.ok(count('el hilo termino (codigo 1)') >= 2, JSON.stringify(lines));
  // The same journal throughout (never a new one), and free once the runner stopped.
  const owners = fs.readdirSync(directory).filter(name => name.startsWith('owner-')).length;
  assert.ok(owners >= 3, String(owners));
  openJournal({ directory, key, configured: true, probe: () => true }).close();
});

// D7 (T9b): NSSM's log files show accented characters broken; every agent line is ASCII.
test('D7: every agent line is ASCII, whatever the message or the error', async t => {
  const all = [];
  for (const [config, timing, stop] of [[{}, {}], [{ agent: { ...block('ok'), token: 'x' } }, {}],
    [{ agent: block('crash') }, {}, 'fake.created'], [{ agent: block('hang') }, { stopTimeout: 100 }, 'fake.started']]) {
    const { runner: instance, lines, count } = runner(t, config, timing);
    instance.start();
    if (stop) await until(() => count(stop) >= (stop === 'fake.created' ? 2 : 1));
    await instance.stop();
    all.push(...lines.map(line => line.text));
  }
  assert.ok(all.some(text => /Configuracion del agente invalida/.test(text)) && all.some(text => /termino/.test(text))
    && all.some(text => /se corta el hilo/.test(text)), JSON.stringify(all));
  assert.deepEqual(all.filter(text => !/^[\x20-\x7e]*$/.test(text)), []);
});

// D7: agent.failed names why the agent could not be created with a fixed reason.
// JD-A-106: a probe that could not decide is folderUnchecked; V1: a live owner is journalBusy.
test('D7: a failed creation logs folderMissing, folderUnsafe, folderUnchecked, journalBusy or create', async () => {
  for (const [code, reason] of [['STORE_MISSING', 'folderMissing'], ['STORE_UNSAFE', 'folderUnsafe'],
    ['STORE_UNCHECKED', 'folderUnchecked'], ['JOURNAL_BUSY', 'journalBusy'],
    ['STORE_UNAVAILABLE', 'create'], [undefined, 'create'], ['constructor', 'create']]) {
    const port = new EventEmitter();
    const posted = [];
    port.postMessage = message => posted.push(message);
    await assert.rejects(serve(port, {}, () => { throw Object.assign(Error('C:\\ProgramData\\x'), { code }); }));
    assert.deepEqual(posted, [{ type: 'agent.log', entry: { level: 'error', event: 'agent.failed', reason } }]);
  }
});

// D5 (T9b): NSSM writes stderr (console.warn/error) to error.log, which the
// scale's COM errors fill and rotate in hours. Agent lines go to stdout
// (service.log) through the service Logger, with their own level label and
// level filter; the scale's own lines keep their streams.
test('D5: agent warnings and errors reach stdout and the log file at their level; scale lines are unchanged', async t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'balanza-d5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const streams = { log: [], debug: [], warn: [], error: [] };
  for (const method of Object.keys(streams)) t.mock.method(console, method, text => streams[method].push(text));
  const file = join(dir, 'balanza.log');
  const logger = new Logger({ level: 'info', file });
  assert.equal(createRunner({ config: { agent: { ...block('ok'), token: 'x' } }, logger }).start(), false);
  const failing = createRunner({ config: { agent: block('throw') }, logger, filename: fake, timing: { first: 5000 } });
  failing.start();
  await until(() => streams.log.some(text => text.includes('agent.failed')));
  await failing.stop();
  logger.warn('balanza sin datos');
  logger.error('Error: COM1');
  assert.deepEqual(streams.warn.map(text => text.replace(/^\[[^\]]+\] /, '')), ['[WARN] balanza sin datos']);
  assert.deepEqual(streams.error.map(text => text.replace(/^\[[^\]]+\] /, '')), ['[ERROR] Error: COM1']);
  const agent = streams.log.filter(text => text.includes('[agente]')).map(text => text.replace(/^\[[^\]]+\] /, ''));
  assert.ok(agent.includes('[WARN] [agente] Configuracion del agente invalida: token. El agente no se inicia; la balanza sigue.'), JSON.stringify(agent));
  assert.ok(agent.includes('[ERROR] [agente] agent.failed reason=create'), JSON.stringify(agent));
  assert.ok(agent.includes('[INFO] [agente] fake.created reason=throw'), JSON.stringify(agent));
  const written = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(text => text.replace(/^\[[^\]]+\] /, ''));
  for (const text of [...agent, '[WARN] balanza sin datos']) assert.ok(written.includes(text), text);
  // The service level still filters agent lines: at error, a warning is dropped.
  streams.log.length = 0;
  createRunner({ config: { agent: { ...block('ok'), token: 'x' } }, logger: new Logger({ level: 'error' }) }).start();
  assert.deepEqual([streams.log, streams.warn.length, streams.error.length], [[], 1, 1]);
});

// The additive lines of src/index.js: the scale server listens and keeps answering while the agent
// thread fails; SIGTERM waits for the agent before the usual shutdown (POSIX signals only).
test('BalanzaService starts the agent after listen and a failing agent never stops weighing', async t => {
  const dir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'balanza-t8b-'));
  const port = await new Promise(resolve => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
  });
  fs.writeFileSync(join(dir, 'config.json'), JSON.stringify({
    serial: { port: join(dir, 'no-such-port'), baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1 },
    server: { port, host: '127.0.0.1' }, websocket: { enabled: true, heartbeatInterval: 30000 }, parser: {},
    logging: { enabled: true, level: 'info' }, agent: block('real'),
  }));
  const child = spawn(process.execPath, [join(__dirname, '..', 'src', 'index.js')], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  // Windows refuses to delete the child's working directory while it runs: end it first.
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await until(() => output.includes('agent.failed reason=create'), 20000);
  assert.ok(output.indexOf('Servidor iniciado') < output.indexOf('[agente]'), output);
  const health = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/health`, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
  });
  assert.equal(health, 200);
  // Shutdown: the agent drains before the usual teardown, all inside NSSM's 20 s window.
  const source = fs.readFileSync(join(__dirname, '..', 'src', 'index.js'), 'utf8');
  const shutdown = source.slice(source.indexOf('async function gracefulShutdown'));
  assert.ok(shutdown.indexOf('setTimeout(() => process.exit(1), 19500).unref();') < shutdown.indexOf('await agentRunner.stop();'));
  assert.ok(shutdown.indexOf('await agentRunner.stop();') < shutdown.indexOf('serialReader.disconnect();'));
  if (process.platform === 'win32') return;
  child.kill('SIGTERM');
  const { code } = await Promise.race([exited, sleep(10000).then(() => ({ code: 'timeout' }))]);
  assert.equal(code, 0, output);
  assert.ok(output.indexOf('Cerrando servicio') < output.indexOf('Servidor cerrado'));
});

test('the shipped config.json carries the documented agent block, disabled; enabling it is the only change validation needs', async t => {
  const shipped = JSON.parse(fs.readFileSync(join(__dirname, '..', 'config.json'), 'utf8'));
  const docs = fs.readFileSync(join(__dirname, '..', 'docs', 'agent-config.md'), 'utf8');
  const example = JSON.parse(docs.split('## Bloque `agent`')[1].match(/```json\n([\s\S]+?)\n```/)[1]);
  assert.deepEqual(shipped.agent, example.agent);
  assert.equal(shipped.agent.enabled, false);
  assert.doesNotThrow(() => require('../src/agent/config').parseAgentConfig({ ...shipped.agent, enabled: true }));
  const { runner: instance, lines } = runner(t, shipped);
  assert.equal(instance.start(), false);
  assert.match(lines[0].text, /agent\.enabled no es true: desactivado/);
});
