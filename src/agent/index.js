'use strict';

const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { version } = require('../../package.json');
const windowsStore = require('./windows-store');
const { createDiscovery } = require('./discovery');
const { scriptedTransport, loopbackTransport, trustedTransport, isLoopback } = require('./simulation-transport');
const { settled } = require('./resolution');
const { createLog } = require('./log');
const { validOrigin } = require('./config');
const { isJournal } = require('./journal');

const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

function testOrigin(origin) {
  if (!validOrigin(origin)) return false;
  const { hostname } = new URL(origin);
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) || /\.(invalid|test)$/.test(hostname);
}

function validSession(data) {
  return uuid(data?.agentId) && typeof data.agentToken === 'string' && /^[\w-]{43}$/.test(data.agentToken)
    && Number.isSafeInteger(data.sessionGeneration) && data.sessionGeneration > 0
    && Object.keys(data).length === 3;
}

async function json(response, limit = 4096) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw Error('Invalid response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function backoff() {
  let retryAt = 0;
  let delay = 10000;
  return {
    ready: () => performance.now() >= retryAt,
    fail() {
      delay = Math.min(delay * 2, 160000);
      retryAt = performance.now() + delay * (1 + Math.random() / 2);
    },
    reset() {
      delay = 10000;
      retryAt = 0;
    },
    // A fixed wait that is not a failure: the next failure starts the growth over.
    hold(ms) {
      delay = 10000;
      retryAt = performance.now() + ms;
    },
  };
}

// D10 (T9d): an answered resolution read that leaves records blocked is asked
// again after 15 s (every second 10 s cycle, ≤ 4/min against the API's 60/min),
// so a person's late decision frees the printer within ~20 s.
const recheck = 15000;

// Only the opaque handle crosses the test boundary. Reusing it across agent
// instances retains the same installation, credential, rejection and counters.
const simulationStores = new WeakMap();

// `latency` (ms) makes every store operation a delayed promise, like the
// Windows store (one PowerShell process per call).
function simulationStore(fixtures, options) {
  const input = structuredClone(fixtures);
  const journal = options && require('./journal').openJournal(options);
  try { return makeStore(input, journal, options?.latency); } catch (error) {
    journal?.close();
    throw error;
  }
}

function makeStore(fixtures, journal, latency) {
  const installationId = journal?.installationId ?? randomUUID();
  const profiles = new Map();
  const failures = new Map();
  const inbox = new Map();
  function relink(env, origin, code) {
    if (!profiles.has(env) || profiles.get(env).origin !== origin || !testOrigin(origin) ||
        inbox.has(env) || typeof code !== 'string' || !/^\d{8}$/.test(code)) {
      throw new TypeError('Entrega de código simulada inválida.');
    }
    inbox.set(env, { origin, code });
  }
  for (const [env, fixture] of Object.entries(fixtures)) {
    const { origin, registration, sequence, failWrite, code } = fixture;
    const profile = { env, origin, installationId, registration, sequence };
    profiles.set(env, journal ? journal.initialize(profile) : profile);
    failures.set(env, failWrite);
    if (code !== undefined) {
      if (registration) throw new TypeError('No se admite código junto a una sesión.');
      relink(env, origin, code);
    }
  }
  const handle = Object.freeze({
    status(env) {
      const profile = profiles.get(env);
      const status = { sequence: structuredClone(profile?.sequence), linked: !!profile?.registration };
      return journal ? { ...status, installationId } : status;
    },
    relink,
    ...(journal && { close: journal.close }),
  });
  const later = operation => latency ? (...args) => new Promise((resolve, reject) => setTimeout(() => {
    try { resolve(operation(...args)); } catch (error) { reject(error); }
  }, latency)) : operation;
  simulationStores.set(handle, {
    journal,
    identity: later(() => installationId),
    read: later(env => structuredClone(profiles.get(env))),
    take: later(env => {
      const pending = inbox.get(env);
      inbox.delete(env);
      return pending;
    }),
    // `failWrite`: 'reserve' fails a write that keeps the credential (sequence
    // reservation), 'reject' the write of a rejection.
    write: later((env, value) => {
      const phase = value.revoked ? 'reject' : 'reserve';
      if (failures.get(env) === phase) throw Error('Escritura simulada fallida.');
      const session = value.registration ?? profiles.get(env)?.registration;
      const saved = journal ? journal.write(env, value, session) : structuredClone(value);
      profiles.set(env, saved);
    }),
  });
  return handle;
}

// Sequence jump after a 409 to discover without a code (see update).
const resync = 1000;
// D9 (T9c): the real path reserves report sequences in blocks: the stored
// sequence is a ceiling written before any of them is used, so a restart (or a
// lost write) continues above it. Gaps are allowed (BE-03); one store write per
// block instead of one powershell.exe per 10 s cycle.
const reserveBlock = 100;
// F2: an unchanged state is logged again after an hour (online never).
const remind = 60 * 60000;
const stateLevels = { online: 'info', offline: 'warn', unlinked: 'warn', relink: 'warn', blocked: 'error' };
const storeCode = error => typeof error?.code === 'string' && error.code.startsWith('STORE_') ? error.code : undefined;

// `trainingPhysicalEnabled` mirrors TRAINING_PHYSICAL_ENABLED: only `true`, on a
// PC without production ever, lets training reach a physical adapter (A-029).
// T8a real path (runtime.js): a `journal` from openJournal, the simulator and
// `simulatorAllowedEnvironments`. Any store and transport, any HTTPS origin,
// behind the L58-2 gate: inventory, attempts and resolution run only while the
// last heartbeat named an allowed backend environment (environmentId).
function createAgent({ origins, store = windowsStore, request = globalThis.fetch, hostname, discovery, logger,
  trainingPhysicalEnabled = false, journal: configured, simulatorAllowedEnvironments: allowed }) {
  const log = createLog(logger);
  const profiles = Object.entries(origins || {}).filter(([name]) => ['production', 'training'].includes(name));
  const simulation = discovery?.mode === 'simulator' ? { mode: 'simulator', adapter: discovery.adapter } : null;
  const synthetic = simulationStores.get(store);
  const real = configured !== undefined;
  if (real) {
    if (!isJournal(configured) || synthetic || !simulation || !Array.isArray(allowed)) {
      throw new TypeError('El agente real requiere diario, simulador y entornos permitidos.');
    }
    for (const [env, origin] of profiles) {
      // JD-B-102: an origin the other profile holds is reported by its cycles (originChanged), not thrown.
      try { configured.initialize({ env, origin, installationId: configured.installationId }); }
      catch (error) { if (error?.code !== 'ORIGIN_TAKEN') throw error; }
    }
  } else if (simulation || synthetic || isLoopback(request)) {
    if (!synthetic || request === globalThis.fetch || !trustedTransport(request, profiles) ||
      !profiles.every(([, origin]) => testOrigin(origin))) {
      throw new TypeError('La simulación requiere un entorno de prueba aislado.');
    }
    store = synthetic;
    hostname = 'simulator';
  }
  const journal = real ? configured : synthetic?.journal;
  const block = real ? reserveBlock : 1;
  journal?.attach(log);
  const processors = new Map();
  const duplicated = profiles.length === 2 && profiles[0][1] === profiles[1][1];
  const active = new Set();
  const inventories = new Map();
  let identity;
  let timer;
  let pollTimer;
  let shutdown;
  // D9: a drain cut by a cycle (X5, or the inventory it withdrew) resumes as
  // soon as that cycle ends instead of at the next 15 s poll.
  let cut = false;
  const cycling = [];

  function connection([env, origin]) {
    let running;
    let deferred;
    // L38: the credential stays in the store for every request. `session` is
    // the stored credential as last read by a cycle; `rejected` is a rejection
    // record not yet durable: until it is written this process never uses the
    // credential again, and each cycle retries the write before any request.
    let session;
    let rejected;
    let profile;
    // D9: the last sequence used under the stored ceiling of this registration.
    let used;
    // L58-2: the backend environment named by the last online heartbeat.
    let environment = null;
    let gate;
    const allowedHere = () => !real || (environment !== null && allowed.includes(environment));
    // F2 (T9a): each cycle's state and its reason (a fixed identifier, never
    // a value) are logged when they change and hourly while unchanged. A store
    // failure fails closed with its windows-store.js code.
    let why;
    let reported;
    function outcome(state, reason, data) {
      why = { reason, ...data };
      return state;
    }
    const storeFailure = error => outcome('blocked', storeCode(error) ? 'store' : 'unexpected', { errorCode: storeCode(error) });
    function report(state) {
      const data = { env, status: state, ...why };
      const key = JSON.stringify(data);
      const now = performance.now();
      if (key === reported?.key && (state === 'online' || now - reported.at < remind)) return;
      reported = { key, at: now };
      log(stateLevels[state], 'agent.state', data);
    }
    const retry = backoff();
    const resolution = backoff();
    const inventory = createDiscovery(simulation, { post, json, uuid, backoff });
    inventories.set(env, inventory);

    function post(route, data, token, group = 'print-agents') {
      const body = JSON.stringify(data);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) };
      if (token) headers.Authorization = `Bearer ${token}`;
      return request(`${origin}/api/${group}/${route}`, {
        headers, body, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
    }

    // 401/403 (409 or another generation on heartbeat or discover): persist a
    // token-less record first, then continue. A crash before it lands leaves
    // the credential, which the backend rejects again on the next request.
    async function reject(revoked) {
      session = undefined;
      inventory.publish(null);
      rejected = { ...profile, revoked };
      try {
        await store.write(env, rejected);
      } catch (error) { return storeFailure(error); }
      rejected = undefined;
      return outcome('relink', revoked);
    }

    async function update() {
      why = undefined;
      if (duplicated) return outcome('blocked', 'duplicateOrigin');
      if (!validOrigin(origin)) return outcome('blocked', 'origin');
      if (rejected) return reject(rejected.revoked);
      session = undefined;
      identity ??= Promise.resolve().then(() => store.identity()).catch(error => {
        identity = undefined;
        throw error;
      });
      const installationId = await identity;
      if (!uuid(installationId)) return outcome('blocked', 'identity');
      const saved = await store.read(env);
      if (saved && (saved.installationId !== installationId || saved.env !== env)) {
        journal?.quarantine(env);
        return outcome('blocked', 'profileMismatch');
      }
      // JD-B-102: the configured origin is not the stored profile's (changed with Configurar, or
      // moved from the other profile). Its records stay with the old backend; only a code for the
      // new origin moves the profile, and only while no record of the old origin is open.
      const moved = (saved && saved.origin !== origin) || (journal && !journal.bound(env, origin));
      if (moved) journal?.quarantine(env);
      const pending = await store.take(env);
      if (moved && pending == null) return outcome('blocked', 'originChanged');
      const marker = { env, origin, installationId };
      profile = marker;
      // The old origin's credential is never sent to the new origin.
      let registration = moved ? undefined : saved?.registration;
      let fresh = false;
      if (pending != null) {
        const delivery = typeof pending.delivery === 'string' && /^[a-f\d]{32}$/.test(pending.delivery) ? pending.delivery : undefined;
        const settle = (status, reason, data) => linkResult(delivery, status, reason, data);
        if (pending.origin !== origin || typeof pending.code !== 'string' || !/^\d{8}$/.test(pending.code)) {
          await settle('failed', 'inbox');
          return outcome('blocked', 'inbox');
        }
        if (moved && journal?.open(env, origin)) {
          await settle('failed', 'openRecords');
          return outcome('blocked', 'originChanged');
        }
        // V2 (JD-B-104, JD-A-107), F7 R1 (JD-B-201): until a valid 201 the stored profile and the journal
        // binding stay as they are. Only an unmoved profile without one gets the recovery mark (relink after
        // a lost exchange); a moved one stays originChanged until a new code, mark or not.
        try {
          if (!saved && !moved) await store.write(env, marker);
        } catch (error) {
          await settle('failed', 'store', { errorCode: storeCode(error) });
          return storeFailure(error);
        }
        const answer = await exchange(installationId, pending.code);
        if (answer.registration) {
          try {
            // F7 R1: only now the profile moves: the journal binding first (rebind checks the open records
            // again), then the old profile is archived (never deleted), then the new credential is stored.
            // A crash in between leaves originChanged (bound, old profile) or unlinked (archived): a new
            // code recovers (docs/agent-config.md «Cambiar el servidor de un perfil»).
            if (moved) {
              journal?.rebind(env, origin);
              if (saved) await store.archive(env);
            }
            // A new session: the old one's records follow the relink rule.
            journal?.quarantine(env);
            await store.write(env, { ...marker, registration: answer.registration });
            if (journal) marker.sequence = (await store.read(env)).sequence;
          } catch (error) {
            await settle('failed', 'store', { errorCode: storeCode(error) });
            return outcome('relink', 'register', { errorCode: storeCode(error) });
          }
          registration = answer.registration;
          fresh = true;
          inventory.reset();
          await settle('linked', 'register');
        } else {
          const data = answer.http && { http: answer.http };
          await settle(answer.status, answer.reason, data);
          if (!validSession(registration)) return moved ? outcome('blocked', 'originChanged', data) : outcome('relink', 'register', data);
        }
      }
      if (!fresh && saved?.sequence !== undefined) {
        if (!Number.isSafeInteger(saved.sequence) || saved.sequence < 0 || saved.sequence === Number.MAX_SAFE_INTEGER) {
          return outcome('blocked', 'sequence');
        }
        marker.sequence = saved.sequence;
      }
      if (!registration) return saved ? outcome('relink', saved.revoked ?? 'noSession') : outcome('unlinked', 'noProfile');
      if (!validSession(registration)) return outcome('blocked', 'session');

      // Reserve the sequence before IO, credential included. Gaps are safe.
      // Without a report due nothing is written. L58-2: only after a heartbeat
      // named an allowed environment (so not in the first cycle of a process).
      // D9: written only when the next sequence passes the stored ceiling.
      const scope = `${registration.agentId}:${registration.sessionGeneration}`;
      async function reserve(sequence) {
        const ceiling = Math.min(sequence + block - 1, Number.MAX_SAFE_INTEGER);
        await store.write(env, { ...marker, sequence: ceiling, registration });
        used = { scope, ceiling, sequence };
        marker.sequence = sequence;
      }
      const due = allowedHere() && inventory.due();
      if (due) {
        const stored = marker.sequence ?? 0;
        const last = used?.scope === scope && used.ceiling === stored ? used.sequence : stored;
        if (last < stored) {
          used.sequence = marker.sequence = last + 1;
        } else await reserve(last + 1);
      }
      session = registration;
      const state = await heartbeat(registration);
      if (state === 'relink') return reject('heartbeat');
      if (real && state === 'online') {
        const reason = environment === null ? 'unknown' : allowedHere() ? 'allowed' : 'notAllowed';
        if (reason !== gate) log(reason === 'allowed' ? 'info' : 'warn', 'environment.gate', { env, reason, environment });
        gate = reason;
      }
      let result = due && state === 'online' && !shutdown && allowedHere()
        ? await inventory.report(registration, marker.sequence) : null;
      if (result === 'relink') return reject('discover');
      // JD-A X3: a sequence reservation lost to a power cut (non-durable write)
      // repeats a sequence BE-03 already saw: not a rejection. Continue after
      // its lastSequence (gaps are allowed); the credential stays.
      if (result?.stale !== undefined) {
        const last = result.stale ?? marker.sequence + resync;
        marker.sequence = Math.min(Math.max(marker.sequence, last), Number.MAX_SAFE_INTEGER);
        log('warn', 'inventory.sequence', { env, reason: result.stale === null ? 'fallback' : 'stale', count: marker.sequence });
        result = null;
        await reserve(marker.sequence);
      } else if (result) journal?.quarantine(env, result.observed);
      if (state === 'online' && !shutdown && allowedHere() && await resolve(registration) === 'relink') return reject('attempts');
      if (!shutdown) inventory.publish(result);
      if (state === 'offline') retry.fail();
      return state;
    }

    // V2: one code exchange. Only a valid 201 is a registration; anything else is the result to
    // report (409: the installation is still active; 401/403: the code is wrong or expired).
    async function exchange(installationId, code) {
      let response;
      try {
        response = await post('register', { installationId, hostname: hostname ?? os.hostname(), version, protocolVersion: 1, code });
      } catch { return { status: 'failed', reason: 'unreachable' }; }
      const http = response.status;
      if (http === 201) {
        try {
          const registration = await json(response);
          if (validSession(registration)) return { registration };
        } catch { /* malformed */ }
        return { status: 'failed', reason: 'response', http };
      }
      response.body?.cancel().catch(() => {});
      if (http === 409) return { status: 'alreadyLinked', reason: 'register', http };
      return [401, 403].includes(http) ? { status: 'rejected', reason: 'code', http } : { status: 'failed', reason: 'http', http };
    }

    // V2: what the Link phase waits for (service-lifecycle.ps1 Wait-LinkResult), next to the profiles:
    // never the code or a credential. A lost result only leaves the Link phase unconfirmed.
    async function linkResult(delivery, status, reason, data) {
      log(status === 'linked' ? 'info' : 'warn', 'agent.link', { env, status, reason, ...data });
      try {
        await store.result?.(env, { profile: env, status, reason, at: new Date().toISOString(), ...(delivery && { delivery }) });
      } catch (error) { log('error', 'agent.link', { env, reason: 'result', errorCode: storeCode(error) }); }
    }

    // U2: one bounded read (5 s, at most 32 attempts) after a good heartbeat.
    // A valid answer that leaves anything blocked waits `recheck` (D10); only a
    // failed read (transport, HTTP, malformed reply) backs off; a 401/403
    // rejects the credential. Only this installation's records are asked about: BE04
    // scopes attempts by agent, which a relink of the same installation keeps.
    async function resolve({ agentId, agentToken, sessionGeneration }) {
      if (!journal || !resolution.ready()) return;
      const held = journal.blocked(env).filter(record => record.origin === origin && record.agentId === agentId)
        .slice(0, 32);
      if (!held.length) return resolution.reset();
      let released = null;
      try {
        const response = await post('attempts', { sessionGeneration,
          attemptIds: held.map(record => record.proof.attemptId) }, agentToken);
        if (response.status === 200) released = settled(await json(response, 16384), held);
        else {
          response.body?.cancel().catch(() => {});
          if ([401, 403].includes(response.status)) return 'relink';
        }
      } catch { /* doubt: keep every block */ }
      if (released?.length) journal.release(env, released);
      if (released?.length === held.length) resolution.reset();
      else if (released) resolution.hold(recheck);
      else resolution.fail();
    }

    // T8a: `environmentId` (string or null) is the backend's ENVIRONMENT_ID;
    // a heartbeat without it (API 0b87754) leaves the environment unknown.
    async function heartbeat({ agentToken, sessionGeneration }) {
      environment = null;
      try {
        const response = await post('heartbeat', { version, sessionGeneration }, agentToken);
        if (response.status === 200) {
          const data = await json(response);
          if (!Number.isSafeInteger(data?.sessionGeneration) || data.sessionGeneration < 1) return outcome('offline', 'response');
          if (data.sessionGeneration === sessionGeneration) {
            const { environmentId = null } = data;
            if (typeof data.lastHeartbeatAt !== 'string' || !Number.isFinite(Date.parse(data.lastHeartbeatAt))
              || Object.keys(data).length !== 2 + ('environmentId' in data)
              || (environmentId !== null && (typeof environmentId !== 'string' || environmentId.length > 128))) {
              return outcome('offline', 'response');
            }
            environment = environmentId;
            retry.reset();
            return 'online';
          }
        } else {
          if (![401, 403, 409].includes(response.status)) {
            await response.body?.cancel();
            return outcome('offline', 'http', { http: response.status });
          }
          response.body?.cancel().catch(() => {});
        }
      } catch { return outcome('offline', 'unreachable'); }
      return 'relink';
    }

    let processing = 0;
    async function postAttempt(route, data, token) {
      // No store IO per request. A rejection by any concurrent serial is
      // persisted before its reply goes on, and stops every peer's next request.
      if (session?.agentToken !== token) throw Error('Sesión inválida.');
      const response = await post(route, data, token, 'print-jobs');
      if ([401, 403].includes(response.status)) {
        await reject('attempt');
        journal.quarantine(env);
      }
      return response;
    }
    // A-020: two local time vetoes in a row (e.g. a proxy clock ahead) hold
    // new claims with a growing backoff, so jobs do not burn their starts.
    let vetoes = 0;
    const skew = backoff();
    function veto(lapsed) {
      if (!lapsed) {
        vetoes = 0;
        return skew.reset();
      }
      if (++vetoes < 2) return;
      skew.fail();
      log('warn', 'attempt.backoff', { env, reason: 'clock', count: vetoes });
    }
    if (journal && simulation) processors.set(env, (printerId, canStart, simulated) => {
      // X5: a deferred cycle admits no new attempt, so a heartbeat waits for
      // at most the attempts already running.
      if (shutdown || running || deferred || duplicated || !allowedHere()) return 'blocked';
      const prior = journal.pending(env, printerId);
      if (vetoes >= 2 && !skew.ready() && (!prior || prior.phase === 'claim')) return 'clockSkew';
      processing++;
      const work = require('./attempt').processAttempt({
        env, origin, printerId, journal, adapter: simulation.adapter, json, uuid,
        registration: session, bindings: inventory.bindings, canStart,
        post: postAttempt, log, veto, simulated,
      }).catch(() => 'pending').finally(() => {
        active.delete(work);
        processing--;
        if (shutdown && !processing) inventory.publish(null);
        // Start the deferred cycle synchronously: no attempt can slip in between.
        if (!processing && deferred) {
          const { resolve } = deferred;
          deferred = undefined;
          resolve(shutdown ? [env, 'blocked'] : cycle());
        }
      });
      active.add(work);
      return work;
    });

    // JD-A-008: a cycle that meets attempts in flight runs right after the last
    // one ends, never dropped: heartbeats keep the agent present (30 s TTL).
    function cycle() {
      if (processing) {
        if (!deferred) {
          deferred = {};
          deferred.promise = new Promise(resolve => { deferred.resolve = resolve; });
        }
        return deferred.promise;
      }
      if (!retry.ready()) return [env, 'offline'];
      if (!running) {
        inventory.publish(null);
        running = update().catch(storeFailure).then(state => {
          report(state);
          if (journal && state === 'relink') journal.quarantine(env);
          return state;
        }).catch(() => 'blocked').finally(() => {
          active.delete(running);
          running = undefined;
          if (cut && pollTimer && !shutdown) {
            cut = false;
            poll().catch(() => {});
          }
        });
        active.add(running);
      }
      return running.then(state => [env, state]);
    }
    cycling.push(() => !!(running || deferred));
    return cycle;
  }

  const connections = profiles.map(connection);
  const scheduler = require('./scheduler').createScheduler({
    journal, inventories, processors, stopping: () => !!shutdown, trainingPhysicalEnabled,
  });
  async function poll() {
    const results = await scheduler.poll();
    // A poll meeting a cycle finds its inventory withdrawn: nothing to claim.
    if (cycling.some(busy => busy())) cut = true;
    return results;
  }
  async function tick() {
    if (shutdown) return Object.fromEntries(profiles.map(([env]) => [env, 'blocked']));
    return Object.fromEntries(await Promise.all(connections.map(run => run())));
  }
  return {
    tick,
    ...scheduler,
    poll,
    bindings(env) { return shutdown ? new Map() : inventories.get(env)?.bindings() ?? new Map(); },
    start() {
      if (shutdown && active.size) return tick();
      shutdown = undefined;
      try { journal?.mark(false); } catch { /* closed: every attempt blocks */ }
      if (!timer) timer = setInterval(tick, 10000);
      if (!processors.size || pollTimer) return tick();
      pollTimer = setInterval(poll, 15000);
      return tick().then(async states => {
        await poll();
        return states;
      });
    },
    stop() {
      if (shutdown) return active.size ? shutdown : Promise.resolve(true);
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = undefined;
      clearInterval(timer);
      timer = undefined;
      let deadline;
      shutdown = (active.size ? Promise.race([
        Promise.all(active).then(() => true),
        new Promise(resolve => { deadline = setTimeout(() => resolve(false), 15000); }),
      ]).finally(() => clearTimeout(deadline)) : Promise.resolve(true)).then(drained => {
        // X2: the clean mark only after every attempt ended; a later start clears it.
        if (drained && shutdown) {
          try { journal?.mark(true); } catch { return false; }
        }
        return drained;
      });
      return shutdown;
    },
  };
}

module.exports = { createAgent, simulationStore, scriptedTransport, loopbackTransport };
