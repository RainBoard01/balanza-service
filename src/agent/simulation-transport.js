'use strict';

const { request: httpsRequest } = require('node:https');
const { Readable } = require('node:stream');

// A wrapper, bound function or proxy cannot inherit a transport's authority.
const transports = new WeakMap();

function trustedTransport(request, profiles) {
  const origin = transports.get(request);
  return origin === null || (origin !== undefined && profiles.every(([, url]) => url === origin));
}

function scriptedTransport(fixtures) {
  const script = structuredClone(fixtures);
  const history = [];
  async function request(url, { headers, method, redirect, body }) {
    const { origin, pathname } = new URL(url);
    const route = pathname.split('/').at(-1);
    const profile = script[origin];
    const authenticated = typeof profile?.agentToken === 'string' &&
      headers.Authorization === `Bearer ${profile.agentToken}`;
    // Never expose registration codes, bearer values or live request objects.
    const options = { method, redirect, authenticated, headers: { 'Content-Length': headers['Content-Length'] } };
    if (route === 'discover') {
      options.body = body;
      history.push({ url, options, data: JSON.parse(body) });
    } else {
      history.push({ url, options });
    }
    const entries = profile?.[route];
    const reply = Array.isArray(entries) ? entries.shift() : entries;
    if (!reply || reply.lost) throw Error('Sin respuesta simulada.');
    const status = reply.status ?? 200;
    return reply.body === undefined ? new Response(null, { status }) : Response.json(reply.body, { status });
  }
  request.history = () => structuredClone(history);
  transports.set(request, null);
  return Object.freeze(request);
}

function loopbackTransport(origin) {
  const target = new URL(origin);
  if (target.origin !== origin || target.protocol !== 'https:' || target.hostname !== '127.0.0.1') {
    throw new TypeError('Se requiere un origen HTTPS local.');
  }
  async function request(url, { headers, body, signal }) {
    const endpoint = new URL(url);
    if (endpoint.origin !== origin || !/^\/api\/print-agents\/(register|heartbeat|discover)$/.test(endpoint.pathname)) {
      throw new TypeError('Destino local inválido.');
    }
    // No DNS, shared agent, custom dispatcher or redirect handling. TLS stays verified.
    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        hostname: '127.0.0.1', port: target.port || 443, path: endpoint.pathname,
        method: 'POST', headers, signal, agent: false, rejectUnauthorized: true,
      }, response => resolve({ status: response.statusCode, body: Readable.toWeb(response) }));
      req.on('error', reject);
      req.end(body);
    });
  }
  transports.set(request, origin);
  return Object.freeze(request);
}

module.exports = { scriptedTransport, loopbackTransport, trustedTransport };
