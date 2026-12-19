'use strict';

const { request: httpsRequest } = require('node:https');
const { X509Certificate } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

// A wrapper, bound function or proxy cannot inherit a transport's authority.
const transports = new WeakMap();
// The scripted server's clock, untouched by a test that skews the agent's Date.now.
const serverClock = Date.now;
const agents = /^\/api\/print-agents\/(register|heartbeat|discover|attempts)$/;
const jobs = /^\/api\/print-jobs\/(claim|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/(start|renew|ack|fail|uncertain))$/;

function trustedTransport(request, profiles) {
  const targets = transports.get(request);
  return targets === null || (targets !== undefined && profiles.every(([env, url]) => {
    const target = targets.get(url);
    return target && (!target.env || target.env === env);
  }));
}

function scriptedTransport(fixtures) {
  // Clone each route independently: one fixture array can describe several queues.
  const script = new Map(Object.entries(fixtures).map(([origin, profile]) => [origin,
    Object.fromEntries(Object.entries(profile).map(([key, value]) => [key, structuredClone(value)])),
  ]));
  const history = [];
  async function request(url, { headers, method, redirect, body }) {
    const { origin, pathname } = new URL(url);
    const route = pathname.split('/').at(-1);
    const profile = script.get(origin);
    const authenticated = typeof profile?.agentToken === 'string' &&
      headers.Authorization === `Bearer ${profile.agentToken}`;
    // Never expose registration codes, bearer values or live request objects.
    const options = { method, redirect, authenticated, headers: { 'Content-Length': headers['Content-Length'] } };
    if (route === 'discover') {
      options.body = body;
      history.push({ url, options, data: JSON.parse(body) });
    } else {
      const entry = { url, options };
      if (route === 'claim' && jobs.test(pathname)) {
        const { requestId } = JSON.parse(body);
        if (typeof requestId === 'string' && /^[a-f0-9-]{36}$/.test(requestId)) entry.requestId = requestId;
      }
      history.push(entry);
    }
    if (history.length > 64) history.shift();
    // A queue per printer (`claim:<printerId>`) or per job (`<jobId>/<action>`)
    // takes precedence over the route's shared queue.
    const keyed = route === 'claim' ? `claim:${JSON.parse(body).printerId}` : pathname.split('/').slice(-2).join('/');
    const entries = profile?.[keyed] ?? profile?.[route];
    const reply = Array.isArray(entries) ? entries.shift() : entries;
    if (reply?.expected && (!authenticated || !isDeepStrictEqual(reply.expected, JSON.parse(body)))) {
      return new Response(null, { status: 422 });
    }
    if (!reply || reply.lost) throw Error('Sin respuesta simulada.');
    // `delay` holds the reply (on the timers the test controls); like Node's HTTP
    // server every reply carries a Date unless `date: null` removes it or a
    // string replaces it.
    if (reply.delay) await new Promise(resolve => setTimeout(resolve, reply.delay));
    const status = reply.status ?? 200;
    const init = { status, headers: reply.date === null ? {} : { date: reply.date ?? new Date(serverClock()).toUTCString() } };
    return reply.body === undefined ? new Response(null, init) : Response.json(reply.body, init);
  }
  request.history = () => structuredClone(history);
  transports.set(request, null);
  return Object.freeze(request);
}

// Readable.toWeb() throws an uncaught ERR_INVALID_STATE on Node 18/20 when the body is cancelled
// (the IncomingMessage 'close' handler closes an already closed controller). Bridge by hand.
function webBody(response) {
  const chunks = response[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await chunks.next();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel() { response.destroy(); },
  });
}

function loopbackTransport(origins, ca) {
  const entries = typeof origins === 'string' ? [[null, origins]] : Object.entries(structuredClone(origins));
  const targets = new Map();
  if (!entries.length) throw new TypeError('Se requiere un origen HTTPS local.');
  for (const [env, origin] of entries) {
    if (![null, 'production', 'training'].includes(env) || typeof origin !== 'string' ||
        !/^https:\/\/127\.0\.0\.1(?::\d{1,5})?$/.test(origin) || new URL(origin).origin !== origin || targets.has(origin)) {
      throw new TypeError('Se requiere un origen HTTPS local distinto por entorno.');
    }
    targets.set(origin, { env, port: new URL(origin).port || 443 });
  }
  if (ca !== undefined) {
    try {
      if (typeof ca !== 'string' || !/^-----BEGIN CERTIFICATE-----[\r\nA-Za-z0-9+/=]+-----END CERTIFICATE-----\s*$/.test(ca)) {
        throw new TypeError();
      }
      ca = new X509Certificate(ca).toString();
    } catch { throw new TypeError('Certificado de prueba inválido.'); }
  }
  async function request(url, { headers, body, signal }) {
    const endpoint = new URL(url);
    const target = targets.get(endpoint.origin);
    if (!target || url !== endpoint.origin + endpoint.pathname ||
        (!agents.test(endpoint.pathname) && !jobs.test(endpoint.pathname))) {
      throw new TypeError('Destino local inválido.');
    }
    // No DNS, shared agent, custom dispatcher or redirect handling. TLS stays verified.
    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        hostname: '127.0.0.1', port: target.port, path: endpoint.pathname, ca,
        method: 'POST', headers, signal, agent: false, rejectUnauthorized: true,
      }, response => resolve({ status: response.statusCode, body: webBody(response),
        headers: { get: name => response.headers[name.toLowerCase()] ?? null } }));
      req.on('error', reject);
      req.end(body);
    });
  }
  transports.set(request, targets);
  return Object.freeze(request);
}

const isLoopback = request => transports.get(request) instanceof Map;
module.exports = { scriptedTransport, loopbackTransport, trustedTransport, isLoopback };
