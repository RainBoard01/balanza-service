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

function flushDirectory(dir) {
  // Node cannot open a directory fd on Windows. Flush the file before the
  // same-volume rename there too; this simulation targets process crashes.
  if (process.platform === 'win32') return;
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

// Generations are never removed or reused. Even a contender suspended after
// observing a dead PID must win the same no-replace link as every other peer.
// Closing publishes a second link to *our* generation, never unlinks a lock.
function acquire(dir, key) {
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
    if (released) {
      if (!released.isFile() || released.dev !== owner.dev || released.ino !== owner.ino) {
        throw Error('Cierre inválido.');
      }
    } else {
      try {
        process.kill(pid, 0);
        throw Error('Diario ocupado.');
      } catch (error) {
        // A live/reused PID, access denial or any ambiguous result blocks IO.
        if (error.code !== 'ESRCH') throw error;
      }
    }
  } else if (entries.some(name => !name.startsWith('.writing-'))) {
    throw Error('Directorio de simulación no vacío.');
  }
  const next = generation + 1;
  const path = join(dir, `owner-${next}`);
  const candidate = temporary(dir, JSON.stringify({ pid: process.pid, mac: stamp(next, process.pid) }));
  try { fs.linkSync(candidate, path); } finally { fs.unlinkSync(candidate); }
  return {
    first: !generation,
    release() { fs.linkSync(path, join(dir, `released-${next}`)); },
  };
}

// Only synthetic profiles in a private, caller-owned temporary directory.
// One authenticated snapshot covers identity, sequence fences and all proofs:
// neither a token nor a single attempt can be transplanted independently.
function openJournal({ directory, key }) {
  const dir = fs.realpathSync(directory);
  const stat = fs.lstatSync(directory);
  if (dirname(dir) !== fs.realpathSync(tmpdir()) || !stat.isDirectory() ||
      (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) ||
      !Buffer.isBuffer(key) || key.length !== 32) throw Error('Diario simulado inválido.');
  const path = join(dir, 'simulation.sealed');
  const secret = Buffer.from(key);
  const aad = Buffer.from(path);
  const owner = acquire(dir, secret);
  let state;
  let attached = false;
  let closed = false;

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
      flushDirectory(dir);
    } catch (error) {
      close(); // Never continue with a mutation that might not be on disk.
      throw error;
    }
  }

  try {
    flushDirectory(dir);
    if (!owner.first) {
      const file = fs.lstatSync(path);
      if (!file.isFile() || file.nlink !== 1 || file.size <= 28) throw Error('Diario inválido.');
      const sealed = fs.readFileSync(path);
      const decipher = createDecipheriv('aes-256-gcm', secret, sealed.slice(0, 12));
      decipher.setAAD(aad);
      decipher.setAuthTag(sealed.slice(12, 28));
      state = JSON.parse(Buffer.concat([decipher.update(sealed.slice(28)), decipher.final()]).toString());
    } else {
      state = { installationId: randomUUID(), profiles: {}, counters: {}, attempts: {}, finished: {} };
      commit();
    }
  } catch {
    close();
    throw Error('Diario no disponible.');
  }

  // Fence only an attempt that may have sent bytes (`sending`, or a receipt
  // other than the proven non-send) whose owner changed or cannot be verified:
  // its session is gone (no `bindings`), or the report shows its printer, serial
  // or nativeId under other terms. A printer absent from the report is not a new
  // owner: BE04 records results without it (AC10). Unsent attempts are never
  // fenced: a reservation is dropped on any change (claim) or when its session
  // is gone; otherwise processAttempt reports it as not sent.
  function quarantine(env, bindings, observed = []) {
    check();
    let changed = false;
    for (const [key, record] of Object.entries(state.attempts)) {
      if (record.env !== env || ['quarantined', 'uncertain'].includes(record.phase)) continue;
      const current = bindings?.get(record.printerId);
      if (current && ['bindingGeneration', 'sessionGeneration', 'nativeId', 'serial'].every(
        field => current[field] === record[field])) continue;
      if (bindings && !current && !observed.some(row => row.printerId === record.printerId ||
        row.serial === record.serial || row.nativeId === record.nativeId)) continue;
      if (unsent(record) && bindings && record.phase !== 'claim') continue;
      if (unsent(record)) {
        if (record.proof) markFinished(state, `${env}:${record.proof.attemptId}`);
        delete state.attempts[key];
      } else record.phase = 'quarantined';
      changed = true;
    }
    if (changed) commit();
  }

  function write(env, profile, registration) {
    check();
    // An origin must not gain a fresh counter or bypass a credential fence
    // by reopening the same journal under the other environment name.
    if (Object.values(state.profiles).some(prior =>
      (prior.env === env) !== (prior.origin === profile.origin))) {
      throw Error('El origen pertenece a otro perfil.');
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

  return {
    close, check, quarantine, write,
    installationId: state.installationId,
    attach() {
      check();
      if (attached) throw Error('El diario ya tiene propietario.');
      attached = true;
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
    hasProduction() { check(); return !!state.profiles.production; },
    reserved(serial, env, printerId) {
      check();
      return Object.values(state.attempts).some(record => record.serial === serial &&
        (record.env !== env || record.printerId !== printerId) &&
        !(env === 'production' && record.env === 'training' && record.phase === 'claim'));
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
}

module.exports = { openJournal, unsent };
