'use strict';

const { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

// Nothing before the `sending` fence can have sent a byte; neither can an
// attempt whose recorded result is the proven non-send (`fail`).
function unsent(record) {
  return ['claim', 'starting'].includes(record.phase) || record.outcome?.action === 'fail';
}

// C6: on Windows an antivirus, indexer or backup agent briefly holds files
// open, and rename or fsync fail with EPERM/EBUSY/EACCES. Retry 4 times with a
// short blocking backoff (at most 150 ms in total, the commit is synchronous);
// any other error, or one that does not clear, fails as before.
const transient = ['EPERM', 'EBUSY', 'EACCES'];
const backoff = [10, 20, 40, 80];
const pause = new Int32Array(new SharedArrayBuffer(4));
function persist(operation) {
  for (let retry = 0; ; retry++) {
    try { return operation(); } catch (error) {
      if (retry === backoff.length || !transient.includes(error?.code)) throw error;
      Atomics.wait(pause, 0, 0, backoff[retry]);
    }
  }
}

// JD-A-012: finished-attempt marks only stop a replayed claim of an attempt
// already handled. BE04 replays a claim only for the same requestId, i.e. the
// latest attempts; keep the latest 1024 (about 56 KB) so commits stay small.
const retained = 1024;
function markFinished(state, key) {
  delete state.finished[key];
  state.finished[key] = true;
  const keys = Object.keys(state.finished);
  for (const old of keys.slice(0, Math.max(0, keys.length - retained))) delete state.finished[old];
}

// Node cannot fsync a directory on Windows (EPERM). Flush the file before the
// same-volume rename there too; recovery is conservative instead (X2).
function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { persist(() => fs.fsyncSync(fd)); } finally { fs.closeSync(fd); }
}

function temporary(dir, data) {
  const path = join(dir, `.writing-${randomUUID()}`);
  const fd = fs.openSync(path, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    persist(() => fs.fsyncSync(fd));
  } finally { fs.closeSync(fd); }
  return path;
}

// V1 (JD-A-102/JD-B-101): the owner holds an exclusive handle on `owner.lock`
// for its whole life (macOS O_EXLOCK, a flock; Windows a handle that shares
// nothing). The OS drops it whenever the owner ends: process exit or kill, power
// cut, or the end of its worker thread, even an abnormal one (Node closes the
// thread's fs descriptors, `trackUnmanagedFds`, runner.js). So a held lock is
// a live owner, process or thread (JOURNAL_BUSY), and a free one proves every
// earlier owner gone, whatever PID its record names: neither a PID reused after
// a power cut nor the service's own PID after a thread crash blocks. Other
// platforms (Linux) offer no exclusive open in Node: the journal does not open.
const exclusive = { darwin: 0x20 /* O_EXLOCK */ | fs.constants.O_NONBLOCK,
  win32: 0x10000000 /* UV_FS_O_EXLOCK */ }[process.platform];
function lock(dir) {
  if (exclusive === undefined) throw Error('Diario no disponible en esta plataforma.');
  try {
    return persist(() => fs.openSync(join(dir, 'owner.lock'), fs.constants.O_RDWR | fs.constants.O_CREAT | exclusive, 0o600));
  } catch (error) {
    if (['EAGAIN', 'EWOULDBLOCK', 'EBUSY'].includes(error?.code)) {
      throw Object.assign(Error('Diario ocupado.'), { code: 'JOURNAL_BUSY' });
    }
    throw error;
  }
}

// Generations are never removed or reused; the lock file is never deleted.
// Closing publishes a second link to *our* generation, then drops the lock.
function acquire(dir, key) {
  const handle = lock(dir);
  try {
    return publish(dir, key, handle);
  } catch (error) {
    fs.closeSync(handle);
    throw error;
  }
}

function publish(dir, key, handle) {
  const entries = fs.readdirSync(dir);
  let generation = 0;
  for (const entry of entries) {
    if (!entry.startsWith('owner-')) continue;
    const number = Number(entry.slice(6));
    if (!Number.isSafeInteger(number + 1) || number < 1 || entry !== `owner-${number}`) {
      throw Error('Generación inválida.');
    }
    generation = Math.max(generation, number);
  }
  const stamp = (number, pid) => createHmac('sha256', key)
    .update(JSON.stringify([dir, number, pid])).digest('hex');
  if (generation) {
    const path = join(dir, `owner-${generation}`);
    const owner = fs.lstatSync(path, { bigint: true });
    if (!owner.isFile() || owner.size > 128n) throw Error('Propietario inválido.');
    const { pid, mac } = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647 || mac !== stamp(generation, pid)) {
      throw Error('Propietario inválido.');
    }
    const released = fs.lstatSync(join(dir, `released-${generation}`), { bigint: true, throwIfNoEntry: false });
    // Without its release link the owner ended uncleanly; the lock proves it gone.
    if (released && (!released.isFile() || released.dev !== owner.dev || released.ino !== owner.ino)) {
      throw Error('Cierre inválido.');
    }
  } else if (entries.some(name => !name.startsWith('.writing-') && name !== 'owner.lock')) {
    throw Error('Directorio de simulación no vacío.');
  }
  const next = generation + 1;
  const path = join(dir, `owner-${next}`);
  const candidate = temporary(dir, JSON.stringify({ pid: process.pid, mac: stamp(next, process.pid) }));
  try { fs.linkSync(candidate, path); } finally { fs.unlinkSync(candidate); }
  return {
    first: !generation,
    release() {
      try { fs.linkSync(path, join(dir, `released-${next}`)); } finally { fs.closeSync(handle); }
    },
  };
}

function probeSafely(probe, dir) {
  try { return probe(dir) === true; } catch { return false; }
}

// Only journals opened here are accepted by the real path of createAgent.
const journals = new WeakSet();

// Only synthetic profiles in a private, caller-owned temporary directory.
// One authenticated snapshot covers identity, sequence fences and all proofs:
// neither a token nor a single attempt can be transplanted independently.
// X2 (JD-A-015): without a directory flush (Windows) a power loss can bring back
// an older snapshot, e.g. `starting` although `sending` and sendRaw followed.
// After a stop without the clean mark, such a `starting` is possibly sent.
// L48: `durable: true` on Windows is refused before any IO (it would retry the
// impossible directory fsync and close); only a test may inject `flushDirectory`.
// T8a: `configured: true` (the real path, docs/agent-config.md) lifts the
// tmpdir rule for that directory. POSIX keeps the owner/mode checks; Windows
// has neither, so `probe(dir)` must return exactly true (its ACL check: owner
// SYSTEM or Administrators, no write for anyone else) or nothing opens.
function openJournal({ directory, key, platform = process.platform, durable = platform !== 'win32',
  flushDirectory = syncDirectory, configured = false, probe }) {
  const windows = platform === 'win32';
  if (durable && windows && flushDirectory === syncDirectory) {
    throw Error('Diario durable no disponible en Windows.');
  }
  const dir = fs.realpathSync(directory);
  const flush = () => durable && flushDirectory(dir);
  const stat = fs.lstatSync(directory);
  const placed = configured === true ? !windows || (typeof probe === 'function' && probeSafely(probe, dir))
    : dirname(dir) === fs.realpathSync(tmpdir());
  if (!placed || !stat.isDirectory() ||
      (!windows && (stat.uid !== process.getuid() || stat.mode & 0o077)) ||
      !Buffer.isBuffer(key) || key.length !== 32) throw Error('Diario simulado inválido.');
  const path = join(dir, 'simulation.sealed');
  const secret = Buffer.from(key);
  const aad = Buffer.from(path);
  const owner = acquire(dir, secret);
  let state;
  let attached = false;
  let closed = false;
  let log = () => {};
  let recovered = [];

  function close() {
    if (!closed) {
      closed = true;
      secret.fill(0);
      owner.release();
    }
  }

  function check() {
    if (closed) throw Error('Diario cerrado.');
  }

  function commit() {
    check();
    try {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', secret, iv);
      cipher.setAAD(aad);
      const data = Buffer.concat([cipher.update(JSON.stringify(state)), cipher.final()]);
      const pending = temporary(dir, Buffer.concat([iv, cipher.getAuthTag(), data]));
      persist(() => fs.renameSync(pending, path));
      flush();
    } catch (error) {
      log('error', 'journal.error', { code: error?.code ?? 'unknown' });
      close(); // Never continue with a mutation that might not be on disk.
      throw error;
    }
  }

  try {
    flush();
    if (!owner.first) {
      const file = fs.lstatSync(path);
      if (!file.isFile() || file.nlink !== 1 || file.size <= 28) throw Error('Diario inválido.');
      const sealed = fs.readFileSync(path);
      const decipher = createDecipheriv('aes-256-gcm', secret, sealed.slice(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.slice(12, 28));
      state = JSON.parse(Buffer.concat([decipher.update(sealed.slice(28)), decipher.final()]).toString());
      if (!durable && state.clean !== true) {
        recovered = Object.values(state.attempts).filter(record => record.phase === 'starting');
        for (const record of recovered) record.phase = 'sending';
      }
      if (state.clean !== false || recovered.length) {
        state.clean = false;
        commit();
      }
    } else {
      state = { installationId: randomUUID(), profiles: {}, counters: {}, attempts: {}, finished: {}, clean: false };
      commit();
    }
  } catch {
    close();
    throw Error('Diario no disponible.');
  }

  // What the report says about a record's owner. A printer absent from the
  // report, or reported without printer under the same serial, nativeId and
  // generation (BE-03 answers so for an offline, disabled or unapproved
  // printer), is not a new owner: BE04 records results without it (AC10).
  // R1-002: BE04 accepts a result with its proof under any binding, so a new
  // generation alone voids only an unsent reservation.
  function change(record, observed) {
    const rows = observed.filter(row => row.printerId === record.printerId ||
      row.serial === record.serial || row.nativeId === record.nativeId);
    if (rows.length > 1) return 'ambiguous';
    const [row] = rows;
    if (!row) return null;
    if (row.status === 'conflict' || row.serial !== record.serial || row.nativeId !== record.nativeId ||
      ![null, record.printerId].includes(row.printerId)) return 'device';
    if (row.sessionGeneration !== record.sessionGeneration) return 'session';
    return row.bindingGeneration !== record.bindingGeneration && record.phase === 'claim' ? 'generation' : null;
  }

  // Fence only an attempt that may have sent bytes (`sending`, or a receipt
  // other than the proven non-send) whose session is gone (no `observed`) or
  // whose owner changed. Unsent attempts are never fenced: a reservation is
  // dropped on any change (claim) or when its session is gone; otherwise
  // processAttempt reports it as not sent.
  function quarantine(env, observed) {
    check();
    let changed = false;
    for (const [key, record] of Object.entries(state.attempts)) {
      if (record.env !== env || ['quarantined', 'uncertain'].includes(record.phase)) continue;
      const reason = observed ? change(record, observed) : 'session';
      if (!reason || (unsent(record) && observed && record.phase !== 'claim')) continue;
      const fields = { env, printerId: record.printerId, attemptId: record.proof?.attemptId, phase: record.phase, reason };
      if (unsent(record)) {
        if (record.proof) markFinished(state, `${env}:${record.proof.attemptId}`);
        delete state.attempts[key];
        log('info', 'journal.drop', fields);
      } else {
        record.phase = 'quarantined';
        log('warn', 'journal.quarantine', fields);
      }
      changed = true;
    }
    if (changed) commit();
  }

  // JD-B-102: the origin is this profile's, or nobody's.
  function bound(env, origin) {
    return Object.values(state.profiles).every(prior => (prior.env === env) === (prior.origin === origin));
  }
  // Records of this profile under another origin, or of another profile under this origin: they
  // belong to a backend this profile no longer (or not yet) talks to.
  function open(env, origin) {
    return Object.values(state.attempts).some(record => (record.env === env) !== (record.origin === origin));
  }

  function write(env, profile, registration) {
    check();
    // An origin must not gain a fresh counter or bypass a credential fence
    // by reopening the same journal under the other environment name.
    if (!bound(env, profile.origin)) {
      throw Object.assign(Error('El origen pertenece a otro perfil.'), { code: 'ORIGIN_TAKEN' });
    }
    const saved = structuredClone(profile);
    if (registration) {
      const { agentId, sessionGeneration } = registration;
      const scope = JSON.stringify([env, profile.origin, agentId, sessionGeneration]);
      const sequence = state.counters[scope] ?? 0;
      saved.sequence = Math.max(saved.sequence ?? 0, sequence);
      if (!Number.isSafeInteger(saved.sequence) || saved.sequence < 0) throw Error('Secuencia inválida.');
      state.counters[scope] = saved.sequence;
    }
    state.profiles[env] = saved;
    commit();
    return saved;
  }

  const journal = {
    close, check, quarantine, write,
    installationId: state.installationId,
    attach(logger) {
      check();
      if (attached) throw Error('El diario ya tiene propietario.');
      attached = true;
      if (logger) log = logger;
      for (const record of recovered) {
        log('warn', 'journal.recover', { env: record.env, printerId: record.printerId,
          attemptId: record.proof?.attemptId, phase: 'sending', reason: 'unclean' });
      }
    },
    // Written by a stop that drained every attempt; cleared before more work.
    mark(clean) {
      check();
      if (state.clean === clean) return;
      state.clean = clean;
      commit();
    },
    initialize(profile) {
      const { env, registration } = profile;
      if (!['production', 'training'].includes(env)) throw Error('Entorno inválido.');
      const prior = state.profiles[env];
      if (!prior) return write(env, profile, registration);
      if (prior.origin !== profile.origin || (registration && (
        registration.agentId !== prior.registration?.agentId ||
        registration.sessionGeneration !== prior.registration?.sessionGeneration ||
        registration.agentToken !== prior.registration?.agentToken))) {
        quarantine(env);
        return { env, origin: profile.origin, installationId: state.installationId };
      }
      return structuredClone(prior);
    },
    bound(env, origin) { check(); return bound(env, origin); },
    open(env, origin) { check(); return open(env, origin); },
    // JD-B-102: a profile moves to a new origin (a new code was delivered for it) only without open
    // records; another profile that held that origin loses it.
    rebind(env, origin) {
      check();
      if (open(env, origin)) throw Error('Registros abiertos de otro origen.');
      // F7 R3 (JD-B-203): `production` is sticky; dropping or moving a profile never makes this PC production-free.
      if (state.profiles.production) state.production = true;
      for (const [name, prior] of Object.entries(state.profiles)) {
        if (name !== env && prior.origin === origin) delete state.profiles[name];
      }
      state.profiles[env] = { env, origin, installationId: state.installationId };
      commit();
    },
    // A-029: a production profile was ever configured here (the sticky fact, or a journal written before it).
    hasProduction() { check(); return state.production === true || !!state.profiles.production; },
    // Z1 (D20): a simulated training record never touched the printer, so it
    // never holds the physical serial against production.
    reserved(serial, env, printerId) {
      check();
      return Object.values(state.attempts).some(record => record.serial === serial &&
        (record.env !== env || record.printerId !== printerId) &&
        !(env === 'production' && record.env === 'training' && (record.phase === 'claim' || record.simulated)));
    },
    pending(env, printerId) {
      check();
      return structuredClone(state.attempts[`${env}:${printerId}`]);
    },
    // Started attempts are reconciled with BE04 even without their printer.
    started(env) {
      check();
      return Object.values(state.attempts).filter(record => record.env === env &&
        ['starting', 'sending', 'receipt'].includes(record.phase)).map(record => record.printerId);
    },
    save(record, phase) {
      check();
      record.phase = phase;
      state.attempts[`${record.env}:${record.printerId}`] = structuredClone(record);
      commit();
      return phase;
    },
    finished(env, attemptId) {
      check();
      return !!state.finished[`${env}:${attemptId}`];
    },
    // Persistent blocks awaiting a BE04 or human resolution (U2).
    blocked(env) {
      check();
      return Object.values(state.attempts).filter(record => record.env === env && record.proof &&
        ['uncertain', 'quarantined'].includes(record.phase)).map(record => structuredClone(record));
    },
    // Release only still-blocked records of these attempts, in one commit. The
    // attempt stays finished: a replayed claim of it is never sent again.
    release(env, attemptIds) {
      check();
      let changed = false;
      for (const [key, record] of Object.entries(state.attempts)) {
        if (record.env !== env || !['uncertain', 'quarantined'].includes(record.phase) ||
            !attemptIds.includes(record.proof?.attemptId)) continue;
        markFinished(state, `${env}:${record.proof.attemptId}`);
        delete state.attempts[key];
        log('info', 'journal.release', { env, printerId: record.printerId, attemptId: record.proof.attemptId });
        changed = true;
      }
      if (changed) commit();
    },
    finish(record, status) {
      check();
      if (record.proof) markFinished(state, `${record.env}:${record.proof.attemptId}`);
      delete state.attempts[`${record.env}:${record.printerId}`];
      commit();
      return status;
    },
  };
  journals.add(journal);
  return journal;
}

module.exports = { openJournal, unsent, isJournal: value => journals.has(value) };
