'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const { mkdtempSync, readdirSync, readFileSync, rmSync } = fs;
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHmac, randomBytes } = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { simulationStore, loopbackTransport, createAgent, scriptedTransport } = require('../src/agent');
const { openJournal } = require('../src/agent/journal');
const { createLog } = require('../src/agent/log');
const { run, printerId, proof, registration, zplPayload, origin, durable } = require('./fixtures/printing/restart');

function sandbox(t) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-journal-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Recovery differs where the directory cannot be flushed (X2): be explicit.
  return { directory, key: randomBytes(32), ...durable };
}

function child(options, scenario, sequence) {
  const result = spawnSync(process.execPath, [require.resolve('./fixtures/printing/restart')], {
    input: JSON.stringify({ ...options, key: options.key.toString('hex'), scenario, sequence }), encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

for (const [scenario, action, state, sends] of [
  ['lostAck', 'ack', 'simulated', 1],
  ['partial', 'uncertain', 'uncertain', 1], ['preSend', 'fail', 'queued', 1],
]) test(`restart after ${scenario}: exact receipt only`, t => {
  const options = sandbox(t);
  const first = child(options, scenario, 1);
  assert.equal(first.sends, sends);
  assert.equal(first.result, 'pending');
  const next = child(options, scenario, 2);
  assert.equal(next.installationId, first.installationId);
  assert.match(next.installationId, /^[a-f0-9-]{36}$/);
  assert.equal(next.result, state);
  assert.equal(next.sends, 0);
  assert.deepEqual(next.routes, ['heartbeat', 'discover', action]);
  if (state === 'uncertain') assert.equal(child(options, scenario, 3).result, 'uncertain');
  const disk = readdirSync(options.directory).map(name => readFileSync(join(options.directory, name)).toString()).join('');
  for (const secret of [proof.claimToken, registration.agentToken, zplPayload]) {
    assert.ok(!disk.includes(secret) && !JSON.stringify([first, next]).includes(secret));
  }
});

test('one exclusive owner across processes, wrong key cannot reset journal', t => {
  const options = sandbox(t);
  const store = simulationStore({}, options);
  assert.throws(() => simulationStore({}, options));
  assert.deepEqual(child(options, 'locked', 1), { blocked: true });
  store.close();
  assert.throws(() => simulationStore({}, { ...options, key: randomBytes(32) }));
  simulationStore({}, options).close();
});

test('two simultaneous restart contenders cannot both succeed or release the winner', async t => {
  const options = sandbox(t);
  const prior = child(options, 'lostAck', 1);
  const racers = [1, 2].map(() => fork(require.resolve('./fixtures/printing/restart')));
  const exits = racers.map(proc => once(proc, 'exit'));
  try {
    const results = racers.map(proc => once(proc, 'message'));
    for (const proc of racers) proc.send({ directory: options.directory, key: options.key.toString('hex') });
    assert.deepEqual((await Promise.all(results)).map(([status]) => status).sort(), ['blocked', 'held']);
    assert.deepEqual(child(options, 'locked', 2), { blocked: true });
  } finally {
    for (const proc of racers) if (proc.connected) proc.disconnect();
    await Promise.all(exits);
  }
  const next = child(options, 'lostAck', 2);
  assert.equal(next.installationId, prior.installationId);
  assert.equal(next.result, 'simulated');
  assert.equal(next.sends, 0);
});

// V1 (JD-A-102/JD-B-101): ownership is an OS lock held for the owner's life,
// never a PID. An unreleased owner whose PID is alive again (reused after a
// power cut, or the service's own PID after a thread crash) does not block.
test('V1: an unreleased owner naming a live PID does not block once its holder is gone', t => {
  const options = sandbox(t);
  const prior = child(options, 'idle', 1); // never closes: no release link
  const dir = fs.realpathSync(options.directory);
  const names = readdirSync(dir).filter(name => name.startsWith('owner-'));
  assert.deepEqual(names, ['owner-1']);
  const mac = createHmac('sha256', options.key).update(JSON.stringify([dir, 2, process.pid])).digest('hex');
  fs.writeFileSync(join(dir, 'owner-2'), JSON.stringify({ pid: process.pid, mac }));
  const next = child(options, 'idle', 2);
  assert.equal(next.installationId, prior.installationId);
  assert.ok(readdirSync(dir).includes('owner-3'));
});

// V1: two threads of one process never both hold the journal; the second is
// refused while the first lives and opens once that thread died uncaught.
test('V1: a second thread is refused with JOURNAL_BUSY while the first holds the journal', async t => {
  const { directory, key } = sandbox(t);
  const options = { directory, key, durable: false };
  const holder = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
    const { openJournal } = require(workerData.module);
    openJournal({ ...workerData.options, key: Buffer.from(workerData.key, 'hex') });
    parentPort.postMessage('held');
    parentPort.once('message', () => { throw Error('boom'); });`, { eval: true,
    workerData: { module: require.resolve('../src/agent/journal'), options: { directory, durable: false }, key: key.toString('hex') } });
  holder.on('error', () => {});
  const exited = new Promise(resolve => holder.on('exit', resolve)); // events.once would reject on 'boom'
  assert.equal((await once(holder, 'message'))[0], 'held');
  assert.throws(() => openJournal(options), { code: 'JOURNAL_BUSY', message: 'Diario ocupado.' });
  assert.deepEqual(child({ ...options, durable: false }, 'locked', 1), { blocked: true });
  holder.postMessage('die');
  await exited;
  openJournal(options).close();
});

for (const [scenario, sends, last] of [
  ['failClaim', 0, 'discover'], ['failSending', 0, 'renew'], ['failOutcome', 1, 'renew'],
]) test(scenario + ': publication failure stops IO and recovery uses only the committed snapshot', t => {
  const options = sandbox(t);
  const first = child(options, scenario, 1);
  assert.equal(first.result, 'pending');
  assert.equal(first.sends, sends);
  assert.equal(first.routes.at(-1), last);
  const next = child(options, scenario, 2);
  assert.equal(next.installationId, first.installationId);
  // A failed `sending` publication leaves `starting` durable: no byte left (C1).
  assert.equal(next.result, { failClaim: 'simulated', failSending: 'queued', failOutcome: 'uncertain' }[scenario]);
  assert.equal(next.sends, scenario === 'failClaim' ? 1 : 0);
});

// L38: the credential stays stored during requests. A crash while start is in
// flight needs no relink; the stored credential is used on the next start.
test('a crash while start is in flight keeps the credential: no relink, reported not sent', t => {
  const options = sandbox(t);
  assert.deepEqual(child(options, 'crashInFlight', 1), { sends: 0 });
  const next = child(options, 'crashStarting', 2);
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'fail']);
  assert.equal(next.result, 'queued');
  assert.equal(next.sends, 0);
});

// C1 (JD-A-001/JD-B-001): nothing before the `sending` fence can have sent a byte.
test('a lost start reply reports definitelyNotSent at once, never uncertain', t => {
  const first = child(sandbox(t), 'lostStart', 1);
  assert.equal(first.result, 'queued');
  assert.deepEqual(first.routes, ['heartbeat', 'discover', 'claim', 'start', 'fail']);
  assert.equal(first.sends, 0);
});

// Moved (R1-002): BE04 accepts the result with its proof under a new generation.
for (const [later, routes, state] of [['crashStarting', ['heartbeat', 'discover', 'fail'], 'queued'],
  ['moved', ['heartbeat', 'discover', 'fail'], 'queued'], ['unplugged', ['heartbeat', 'discover', 'fail'], 'queued'],
  ['offline', ['heartbeat', 'discover', 'fail'], 'queued']]) {
  test(`a crash after the starting fence recovers as definitelyNotSent (${later})`, t => {
    const options = sandbox(t);
    assert.deepEqual(child(options, 'crashStarting', 1), { sends: 0 });
    const next = child(options, later, 2);
    assert.equal(next.result, state);
    assert.deepEqual(next.routes, routes);
    assert.equal(next.sends, 0);
  });
}

test('a new session drops an unsent start instead of quarantining it', t => {
  const options = sandbox(t);
  child(options, 'crashStarting', 1);
  const next = child(options, 'newSession', 2);
  assert.notEqual(next.result, 'quarantined');
  assert.ok(!next.routes.includes('fail') && !next.routes.includes('uncertain'));
  assert.equal(next.sends, 0);
});

// JD-A-002: a printer missing from the inventory is not a new owner.
for (const [first, action, state] of [['lostAck', 'ack', 'simulated'], ['crash', 'uncertain', 'uncertain']]) {
  test(`an unplugged printer still replays the ${action} report`, t => {
    const options = sandbox(t);
    child(options, first, 1);
    const next = child(options, 'unplugged', 2);
    assert.equal(next.result, state);
    assert.deepEqual(next.routes, ['heartbeat', 'discover', action]);
    assert.equal(next.sends, 0);
  });
}

test('an unplugged printer keeps an unsent reservation without quarantine', t => {
  const options = sandbox(t);
  const first = child(options, 'lostClaim', 1);
  const gone = child(options, 'unplugged', 2);
  assert.equal(gone.result, 'blocked');
  assert.deepEqual(gone.routes, ['heartbeat', 'discover']);
  const back = child(options, 'lostClaim', 3);
  assert.equal(back.requestId, first.requestId);
  assert.equal(back.result, 'simulated');
  assert.equal(back.sends, 1);
});

test('exit after send before outcome commit never re-enters the simulator', t => {
  const options = sandbox(t);
  assert.deepEqual(child(options, 'crash', 1), { sends: 1 });
  const next = child(options, 'crash', 2);
  assert.equal(next.result, 'uncertain');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'uncertain']);
  assert.equal(next.sends, 0);
  // D6 (T9b): a recovery, never logged as a send of this process.
  assert.deepEqual(next.logs.filter(entry => ['attempt.send', 'attempt.recover'].includes(entry.event)),
    [{ level: 'warn', event: 'attempt.recover', env: 'production', printerId, jobId: 'dddddddd-1234-1234-1234-123456789abc',
      attemptId: proof.attemptId, outcome: 'possiblySent', reason: 'uncleanStop' }]);
});

// R1-002: BE04 accepts a result with its proof whatever the current binding.
test('a different generation keeps a receipt and replays it by proof', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  child(options, 'movedIdle', 2);
  const next = child(options, 'moved', 3);
  assert.equal(next.result, 'simulated');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'ack']);
  assert.equal(next.sends, 0);
});

// X1 (JD-A-013, R1-001): BE-03 answers printer null with the same generation
// for an offline or disabled printer. That is not a new owner (AC10).
for (const scenario of ['offline', 'disabled']) {
  for (const [first, action, state] of [['lostAck', 'ack', 'simulated'], ['crash', 'uncertain', 'uncertain'],
    ['preSend', 'fail', 'queued']]) {
    test(`a printer reported ${scenario} still replays the ${action} receipt`, t => {
      const options = sandbox(t);
      child(options, first, 1);
      const next = child(options, scenario, 2);
      assert.equal(next.result, state);
      assert.deepEqual(next.routes, ['heartbeat', 'discover', action]);
      assert.equal(next.sends, 0);
    });
  }
}

// Only a real change fences a possibly sent attempt.
for (const [scenario, name] of [['stolen', 'its serial under another printer'],
  ['swapped', 'another serial on its port'], ['ambiguous', 'its serial twice']]) {
  test(`a report with ${name} quarantines a pending receipt`, t => {
    const options = sandbox(t);
    child(options, 'lostAck', 1);
    const next = child(options, scenario, 2);
    assert.equal(next.result, 'quarantined');
    assert.deepEqual(next.routes, ['heartbeat', 'discover', 'attempts']);
    assert.equal(next.sends, 0);
  });
}

// JD-A-016: a crash after `sending` is possibly sent; a real change fences it.
test('a sending record under an ambiguous serial is quarantined, never reported', t => {
  const options = sandbox(t);
  child(options, 'crash', 1);
  const next = child(options, 'ambiguous', 2);
  assert.equal(next.result, 'quarantined');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'attempts']);
});

// X2 (JD-A-015, R1-003): without a durable directory flush a power loss may
// bring back `starting` after sendRaw ran: after an unclean stop it is doubt.
test('without a directory flush, starting after an unclean stop is reported uncertain', t => {
  const options = { ...sandbox(t), durable: false };
  assert.deepEqual(child(options, 'crashStarting', 1), { sends: 0 });
  const next = child(options, 'crashStarting', 2);
  assert.equal(next.result, 'uncertain');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'uncertain']);
  assert.equal(next.sends, 0);
  // D6 (T9b): nothing was sent by this process, so no attempt.send line.
  assert.deepEqual(next.logs.map(({ level, event, outcome, reason }) => [level, event, outcome, reason]), [
    ['warn', 'attempt.recover', 'possiblySent', 'uncleanStop'], ['info', 'attempt.receipt', undefined, undefined]]);
});

for (const [middle, routes, state] of [['idle', ['heartbeat', 'discover', 'fail'], 'queued'],
  ['idleCrash', ['heartbeat', 'discover', 'uncertain'], 'uncertain']]) {
  test(`without a directory flush, starting after ${middle === 'idle' ? 'a clean' : 'an unclean'} stop is ${state}`, t => {
    const options = sandbox(t);
    child(options, 'crashStarting', 1);
    child(options, middle, 2);
    const next = child({ ...options, durable: false }, 'crashStarting', 3);
    assert.equal(next.result, state);
    assert.deepEqual(next.routes, routes);
    assert.equal(next.sends, 0);
  });
}

// Z2 (JD-A-025, JD-B-013): the clean mark exists only between a drained stop
// and the next start or open. Each case leaves `starting` after a stop that was
// not clean; without a directory flush it is reported uncertain, never failed.
for (const [name, steps] of [
  ['start() after a clean stop clears the mark', [['resumedCrash', 1]]],
  ['a start() racing the clean stop never sees it written', [['restartRace', 1]]],
  ['opening the journal clears the mark', [['idle', 1], ['crashLater', 2]]],
]) test(`Z2: ${name}`, t => {
  const options = { ...sandbox(t), durable: false };
  let sequence = 0;
  for (const [scenario, reports] of steps) {
    const result = child(options, scenario, sequence + 1);
    sequence += reports + (['resumedCrash', 'restartRace'].includes(scenario) ? 1 : 0);
    if (scenario !== 'idle') assert.deepEqual(result, { sends: 0 });
  }
  const next = child(options, 'crashStarting', sequence + 1);
  assert.equal(next.result, 'uncertain');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'uncertain']);
  assert.equal(next.sends, 0);
});

test('Z2: a stop that times out writes no clean mark', t => {
  const options = { ...sandbox(t), durable: false };
  assert.deepEqual(child(options, 'stuckStop', 1), { stopped: false, sends: 0 });
  const next = child(options, 'crashStarting', 2);
  assert.equal(next.result, 'uncertain');
  assert.deepEqual(next.routes, ['heartbeat', 'discover', 'uncertain']);
});

test('Z2: stop() returns false when the clean mark cannot be written', async t => {
  const store = simulationStore({ production: { origin, registration } }, { ...sandbox(t), durable: false });
  t.after(() => store.close());
  const agent = createAgent({ store, origins: { production: origin }, request: scriptedTransport({}) });
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' }); });
  assert.equal(await agent.stop(), false);
});

// L48: Windows cannot fsync a directory; asking for durability there is refused
// at once, before any IO, instead of a blocking retry and a closed journal.
test('durable: true on Windows is refused before any IO', t => {
  const { directory, key } = sandbox(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    assert.throws(() => openJournal({ directory, key, durable: true }), /durable no disponible en Windows/);
  } finally { Object.defineProperty(process, 'platform', platform); }
  assert.deepEqual(readdirSync(directory), []);
});

test('without a directory flush, an in-process interruption stays definitelyNotSent', t => {
  const first = child({ ...sandbox(t), durable: false }, 'lostStart', 1);
  assert.equal(first.result, 'queued');
  assert.deepEqual(first.routes, ['heartbeat', 'discover', 'claim', 'start', 'fail']);
});

test('a single durable store cannot authorize two agents or dispatch without discovery', async t => {
  const store = simulationStore({ production: { origin, registration } }, sandbox(t));
  try {
    const config = { store, origins: { production: origin }, request: scriptedTransport({}) };
    const agent = createAgent(config);
    assert.throws(() => createAgent(config));
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(config.request.history(), []);
  } finally { store.close(); }
});

test('the same origin cannot switch profiles and reuse a discovery sequence', t => {
  const options = sandbox(t);
  child(options, 'empty', 1);
  assert.throws(() => simulationStore({ training: { origin, registration } }, options), /origen/i);
  assert.equal(child(options, 'empty', 2).result, 'empty');
});

test('media error does not defer replaying a durable receipt (AC10)', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  const error = child(options, 'media', 2);
  assert.equal(error.result, 'simulated');
  assert.deepEqual(error.routes, ['heartbeat', 'discover', 'ack']);
  assert.equal(error.sends, 0);
});

test('an ambiguous serial permanently fences a pending receipt', t => {
  const options = sandbox(t);
  child(options, 'lostAck', 1);
  const ambiguous = child(options, 'ambiguous', 2);
  assert.equal(ambiguous.result, 'quarantined');
  assert.deepEqual(ambiguous.routes, ['heartbeat', 'discover', 'attempts']);
  assert.equal(child(options, 'lostAck', 3).result, 'quarantined');
});

// L38: a rejection that could not be written leaves the credential, which the
// backend rejects again on the next start; that rejection is persisted before
// anything else and the credential is never used again (never resurrected).
for (const status of [401, 403]) test('attempt ' + status + ' with an unwritable rejection is rejected again and relinks', t => {
  const options = sandbox(t);
  const first = child(options, 'deny' + status, 1);
  assert.equal(first.routes.at(-1), 'ack');
  assert.equal(first.sends, 1);
  const rejected = child(options, 'revoked', 2);
  assert.deepEqual(rejected.routes, ['heartbeat']);
  assert.equal(rejected.result, 'quarantined');
  const restart = child(options, 'lostAck', 3);
  assert.deepEqual(restart.routes, []);
  assert.equal(restart.result, 'quarantined');
  assert.equal(rejected.sends + restart.sends, 0);
});

test('lost claim reuses request ID, recovers once, sends one snapshot', t => {
  const options = sandbox(t);
  const first = child(options, 'lostClaim', 1);
  assert.equal(first.result, 'pending');
  const next = child(options, 'lostClaim', 2);
  assert.equal(next.requestId, first.requestId);
  assert.ok(next.requestId);
  assert.equal(next.sends, 1);
  assert.equal(next.result, 'simulated');
});

for (const scenario of ['revoked', 'newSession', 'conflict', 'late']) {
  test(`${scenario} cannot clear ambiguity or send again`, t => {
    const options = sandbox(t);
    child(options, 'lostAck', 1);
    const next = child(options, scenario, 2);
    assert.equal(next.result, scenario === 'late' ? 'uncertain' : 'quarantined');
    assert.equal(next.sends, 0);
    if (!['late', 'conflict'].includes(scenario)) assert.ok(!next.routes.includes('ack'));
    assert.equal(child(options, scenario, 3).result, next.result);
  });
}

// An invalid snapshot is dropped before `starting`: no byte, no quarantine (C1).
for (const [scenario, expected] of [['expired', 'expired'], ['badHash', 'conflict'],
  ['physical', 'conflict'], ['empty', 'empty'], ['badLease', 'queued']]) {
  test(`${scenario} never sends`, async t => {
    const result = await run(sandbox(t), scenario, 1);
    assert.equal(result.result, expected);
    assert.equal(result.sends, 0);
    assert.ok(!result.routes.includes('ack'));
  });
}

// R3-002/R4-2 + B-006: renew happens before any byte; its 409 is a lost
// reservation, reported as not sent so BE04 can requeue a printing job.
for (const [scenario, expected] of [['renewConflict', 'queued'], ['renewConflictFail', 'conflict']]) {
  test(`a 409 on renew reports definitelyNotSent (${expected}) without quarantining the printer`, async t => {
    const options = sandbox(t);
    const first = await run(options, scenario, 1);
    assert.equal(first.result, expected);
    assert.equal(first.sends, 0);
    assert.deepEqual(first.routes, ['heartbeat', 'discover', 'claim', 'start', 'renew', 'fail']);
    const next = await run(options, 'empty', 2);
    assert.equal(next.result, 'empty');
    assert.deepEqual(next.routes, ['heartbeat', 'discover', 'claim']);
  });
}

test('training and production use separate session counters and attempts', async t => {
  const options = sandbox(t);
  const result = await run(options, 'both', 1);
  assert.equal(result.result, 'pending');
  assert.deepEqual(result.history.filter(row => row.data).map(row => row.data.sequence), [1, 1]);
  assert.equal(result.training, 'blocked');
  assert.equal(result.sends, 1);
  assert.equal(child(options, 'lostAck', 2).result, 'simulated');
});

test('loopback rejects arbitrary job IDs, administrative routes and URL variants', async () => {
  const base = 'https://127.0.0.1';
  const request = loopbackTransport(base);
  for (const route of ['bad/start', `${printerId}/resolve`, 'claim?x', `${printerId}/ack#`, '../print-jobs/claim']) {
    await assert.rejects(request(`${base}/api/print-jobs/${route}`, {}), /Destino local inválido/);
  }
});

// C6 (JD-A-011, JD-B-007): Windows briefly locks files (antivirus, indexer).
function flaky(t, method, failures, code) {
  const original = fs[method];
  let calls = 0;
  t.mock.method(fs, method, (...args) => {
    if (++calls <= failures) throw Object.assign(Error(code), { code });
    return original(...args);
  });
  return () => calls;
}

for (const method of ['renameSync', 'fsyncSync']) {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    test(`a transient ${code} on ${method} is retried and the commit lands`, t => {
      const options = sandbox(t);
      flaky(t, method, 2, code);
      const store = simulationStore({ production: { origin, registration } }, options);
      t.mock.restoreAll();
      store.close();
      const reopened = simulationStore({ production: { origin, registration } }, options);
      assert.deepEqual(reopened.status('production'), store.status('production'));
      assert.equal(reopened.status('production').linked, true);
      reopened.close();
    });
  }
}

for (const [code, calls] of [['EPERM', 5], ['ENOSPC', 1]]) {
  test(`a ${code} rename that does not clear fails safe after ${calls} attempt(s)`, t => {
    const options = sandbox(t);
    const before = simulationStore({}, options);
    before.close();
    const count = flaky(t, 'renameSync', Infinity, code);
    assert.throws(() => simulationStore({ production: { origin, registration } }, options));
    assert.equal(count(), calls);
    t.mock.restoreAll();
    const after = simulationStore({}, options);
    assert.deepEqual(after.status('production'), before.status('production'));
    assert.equal(after.status('production').linked, false);
    after.close();
  });
}

// JD-A-012: finished-attempt marks keep a bounded window (the latest 1024).
test('finished-attempt marks are pruned oldest first beyond 1024', t => {
  const journal = openJournal(sandbox(t));
  t.mock.method(fs, 'fsyncSync', () => {}); // durability is not under test here
  const ids = Array.from({ length: 1026 }, () => require('node:crypto').randomUUID());
  for (const attemptId of ids) {
    journal.finish({ env: 'production', printerId, proof: { attemptId } }, 'simulated');
  }
  assert.equal(journal.finished('production', ids[0]), false);
  assert.equal(journal.finished('production', ids[1]), false);
  assert.equal(journal.finished('production', ids[2]), true);
  assert.equal(journal.finished('production', ids.at(-1)), true);
  journal.close();
});

// JD-A-016: each ownership field alone. A record of each phase meets a report
// row that differs in one field; a new generation voids only a reservation.
const owned = { env: 'production', origin, agentId: registration.agentId, sessionGeneration: 1, printerId,
  bindingGeneration: 1, serial: 'SIM-001', nativeId: 'sim:1' };
const row = { printerId, nativeId: 'sim:1', serial: 'SIM-001', status: 'ready', sessionGeneration: 1, bindingGeneration: 1 };
for (const [name, patch, receipt, claim] of [
  ['same terms', {}, 'receipt', 'claim'],
  ['printer null, same generation', { printerId: null }, 'receipt', 'claim'],
  ['bindingGeneration', { bindingGeneration: 2 }, 'receipt', undefined],
  ['sessionGeneration', { sessionGeneration: 2 }, 'quarantined', undefined],
  ['serial', { serial: 'SIM-009' }, 'quarantined', undefined],
  ['nativeId', { nativeId: 'sim:9' }, 'quarantined', undefined],
  ['printerId', { printerId: 'eeeeeeee-1234-1234-1234-123456789abc' }, 'quarantined', undefined],
  ['conflict status', { status: 'conflict' }, 'quarantined', undefined],
]) {
  test(`a report row differing in ${name} only: receipt ${receipt}, reservation ${claim ?? 'dropped'}`, t => {
    const journal = openJournal(sandbox(t));
    const entries = [];
    journal.attach(createLog(entry => entries.push(entry)));
    try {
      journal.save({ ...owned, id: printerId, proof, outcome: { action: 'ack', fields: {} } }, 'receipt');
      journal.save({ ...owned, env: 'training', requestId: printerId }, 'claim');
      journal.quarantine('production', [{ ...row, ...patch }]);
      journal.quarantine('training', [{ ...row, ...patch }]);
      assert.equal(journal.pending('production', printerId)?.phase, receipt);
      assert.equal(journal.pending('training', printerId)?.phase, claim);
      assert.equal(entries.some(entry => entry.event === 'journal.quarantine' && entry.attemptId === proof.attemptId),
        receipt === 'quarantined');
    } finally { journal.close(); }
  });
}
