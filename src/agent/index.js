'use strict';

const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { version } = require('../../package.json');
const windowsStore = require('./windows-store');
const { createDiscovery } = require('./discovery');
const { scriptedTransport, loopbackTransport, trustedTransport, isLoopback } = require('./simulation-transport');

const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

function validOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && !url.hostname.endsWith('.');
  } catch { return false; }
}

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
  };
}

// Only the opaque handle crosses the test boundary. Reusing it across agent
// instances retains the same installation, credential fence and counters.
const simulationStores = new WeakMap();

function simulationStore(fixtures) {
  const installationId = randomUUID();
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
  for (const [env, fixture] of Object.entries(structuredClone(fixtures))) {
    const { origin, registration, sequence, failWrite, code } = fixture;
    profiles.set(env, { env, origin, installationId, registration, sequence });
    failures.set(env, failWrite);
    if (code !== undefined) {
      if (registration) throw new TypeError('No se admite código junto a una sesión.');
      relink(env, origin, code);
    }
  }
  const handle = Object.freeze({
    status(env) {
      const profile = profiles.get(env);
      return { sequence: structuredClone(profile?.sequence), linked: !!profile?.registration };
    },
    relink,
  });
  simulationStores.set(handle, {
    identity: () => installationId,
    read: env => structuredClone(profiles.get(env)),
    take(env) {
      const pending = inbox.get(env);
      inbox.delete(env);
      return pending;
    },
    write(env, value) {
      const phase = value.registration ? 'restore' : 'reserve';
      if (failures.get(env) === phase) throw Error('Escritura simulada fallida.');
      profiles.set(env, structuredClone(value));
    },
  });
  return handle;
}

function createAgent({ origins, store = windowsStore, request = globalThis.fetch, hostname, discovery }) {
  const profiles = Object.entries(origins || {}).filter(([name]) => ['production', 'training'].includes(name));
  const simulation = discovery?.mode === 'simulator' ? { mode: 'simulator', adapter: discovery.adapter } : null;
  const synthetic = simulationStores.get(store);
  if (simulation || synthetic || isLoopback(request)) {
    if (!synthetic || request === globalThis.fetch || !trustedTransport(request, profiles) ||
      !profiles.every(([, origin]) => testOrigin(origin))) {
      throw new TypeError('La simulación requiere un entorno de prueba aislado.');
    }
    store = synthetic;
    hostname = 'simulator';
  }
  const duplicated = profiles.length === 2 && profiles[0][1] === profiles[1][1];
  const active = new Set();
  const inventories = new Map();
  let identity;
  let timer;
  let shutdown;

  function connection([env, origin]) {
    let running;
    const retry = backoff();
    const inventory = createDiscovery(simulation, { post, json, uuid, backoff });
    inventories.set(env, inventory);

    function post(route, data, token) {
      const body = JSON.stringify(data);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) };
      if (token) headers.Authorization = `Bearer ${token}`;
      return request(`${origin}/api/print-agents/${route}`, {
        headers, body, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      });
    }

    async function update() {
      if (duplicated || !validOrigin(origin)) return 'blocked';
      identity ??= Promise.resolve().then(() => store.identity()).catch(error => {
        identity = undefined;
        throw error;
      });
      const installationId = await identity;
      if (!uuid(installationId)) return 'blocked';
      const saved = await store.read(env);
      if (saved && (saved.origin !== origin || saved.installationId !== installationId || saved.env !== env)) {
        return 'blocked';
      }
      const pending = await store.take(env);
      const marker = { env, origin, installationId };
      let registration = saved?.registration;
      if (pending == null && saved?.sequence !== undefined) {
        if (!Number.isSafeInteger(saved.sequence) || saved.sequence < 0 || saved.sequence === Number.MAX_SAFE_INTEGER) return 'blocked';
        marker.sequence = saved.sequence;
      }
      if (pending != null) {
        if (pending.origin !== origin || typeof pending.code !== 'string' || !/^\d{8}$/.test(pending.code)) {
          return 'blocked';
        }
        // Commit the recovery state before the one operation we must never repeat.
        await store.write(env, marker);
        try {
          const response = await post('register', {
            installationId, hostname: hostname ?? os.hostname(), version, protocolVersion: 1, code: pending.code,
          });
          if (response.status !== 201) {
            await response.body?.cancel();
            return 'relink';
          }
          registration = await json(response);
          if (!validSession(registration)) return 'relink';
          await store.write(env, { ...marker, registration });
          inventory.reset();
        } catch { return 'relink'; }
      }
      if (!registration) return saved ? 'relink' : 'unlinked';
      if (!validSession(registration)) return 'blocked';

      // Reserve before IO, in the same token-free fence as heartbeat. Gaps are safe.
      const due = inventory.due();
      if (due) {
        marker.sequence = (marker.sequence ?? 0) + 1;
      }
      await store.write(env, marker);
      const state = await heartbeat(registration);
      if (state === 'relink') return state;
      const result = due && state === 'online' && !shutdown
        ? await inventory.report(registration, marker.sequence) : null;
      if (result === 'relink') return 'relink';
      await store.write(env, { ...marker, registration });
      if (!shutdown) inventory.publish(result);
      // A failed restoration must expose the marker on the very next tick.
      if (state === 'offline') retry.fail();
      return state;
    }

    async function heartbeat({ agentToken, sessionGeneration }) {
      try {
        const response = await post('heartbeat', { version, sessionGeneration }, agentToken);
        if (response.status === 200) {
          const data = await json(response);
          if (!Number.isSafeInteger(data?.sessionGeneration) || data.sessionGeneration < 1) return 'offline';
          if (data.sessionGeneration === sessionGeneration) {
            if (typeof data.lastHeartbeatAt !== 'string' || !Number.isFinite(Date.parse(data.lastHeartbeatAt))
              || Object.keys(data).length !== 2) return 'offline';
            retry.reset();
            return 'online';
          }
        } else {
          if (![401, 403, 409].includes(response.status)) {
            await response.body?.cancel();
            return 'offline';
          }
          response.body?.cancel().catch(() => {});
        }
      } catch { return 'offline'; }
      return 'relink';
    }

    return () => {
      if (!retry.ready()) return [env, 'offline'];
      if (!running) {
        inventory.publish(null);
        running = update().catch(() => 'blocked').finally(() => {
          active.delete(running);
          running = undefined;
        });
        active.add(running);
      }
      return running.then(state => [env, state]);
    };
  }

  const connections = profiles.map(connection);
  async function tick() {
    if (shutdown) return Object.fromEntries(profiles.map(([env]) => [env, 'blocked']));
    return Object.fromEntries(await Promise.all(connections.map(run => run())));
  }
  return {
    tick,
    bindings(env) { return inventories.get(env)?.bindings() ?? new Map(); },
    start() {
      if (shutdown && active.size) return tick();
      shutdown = undefined;
      if (!timer) timer = setInterval(tick, 10000);
      return tick();
    },
    stop() {
      if (shutdown) return active.size ? shutdown : Promise.resolve(true);
      for (const inventory of inventories.values()) inventory.publish(null);
      clearInterval(timer);
      timer = undefined;
      let deadline;
      shutdown = active.size ? Promise.race([
        Promise.all(active).then(() => true),
        new Promise(resolve => { deadline = setTimeout(() => resolve(false), 15000); }),
      ]).finally(() => clearTimeout(deadline)) : Promise.resolve(true);
      return shutdown;
    },
  };
}

module.exports = { createAgent, simulationStore, scriptedTransport, loopbackTransport };
