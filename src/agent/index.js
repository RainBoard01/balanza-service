'use strict';

const os = require('node:os');
const { version } = require('../../package.json');
const windowsStore = require('./windows-store');

const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

function validOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && !url.hostname.endsWith('.');
  } catch { return false; }
}

function validSession(data) {
  return uuid(data?.agentId) && typeof data.agentToken === 'string' && /^[\w-]{43}$/.test(data.agentToken)
    && Number.isSafeInteger(data.sessionGeneration) && data.sessionGeneration > 0
    && Object.keys(data).length === 3;
}

async function json(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 4096) throw Error('Invalid response');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function createAgent({ origins, store = windowsStore, request = globalThis.fetch, hostname }) {
  const profiles = Object.entries(origins || {}).filter(([name]) => ['production', 'training'].includes(name));
  const duplicated = profiles.length === 2 && profiles[0][1] === profiles[1][1];
  const active = new Set();
  let identity;
  let timer;
  let shutdown;

  function connection([env, origin]) {
    let running;
    let retryAt = 0;
    let delay = 10000;

    function offline() {
      delay = Math.min(delay * 2, 160000);
      retryAt = performance.now() + delay * (1 + Math.random() / 2);
      return 'offline';
    }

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
        } catch { return 'relink'; }
      }
      if (!registration) return saved ? 'relink' : 'unlinked';
      if (!validSession(registration)) return 'blocked';

      // A crash or a failed write after rejection must never resurrect the bearer.
      await store.write(env, marker);
      const state = await heartbeat(registration);
      if (state === 'relink') return state;
      await store.write(env, { ...marker, registration });
      // A failed restoration must expose the marker on the very next tick.
      return state === 'offline' ? offline() : state;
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
            delay = 10000;
            retryAt = 0;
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
      if (performance.now() < retryAt) return [env, 'offline'];
      if (!running) {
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
    start() {
      if (shutdown && active.size) return tick();
      shutdown = undefined;
      if (!timer) timer = setInterval(tick, 10000);
      return tick();
    },
    stop() {
      if (shutdown) return active.size ? shutdown : Promise.resolve(true);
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

module.exports = { createAgent };
