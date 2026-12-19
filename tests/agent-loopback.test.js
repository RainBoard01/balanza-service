'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:https');
const { once } = require('node:events');
const selfsigned = require('../../api-dipromar/node_modules/selfsigned');
const { createAgent, simulationStore, loopbackTransport } = require('../src/agent');
const { createSimulator } = require('../src/printing/simulator');

// Generated for this test process only. Never write keys or change global TLS settings.
const pem = selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
  keySize: 2048, algorithm: 'sha256', days: 1,
  extensions: [
    { name: 'basicConstraints', cA: true },
    { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
  ],
});

async function backend(t, code, sessionGeneration) {
  const printerId = randomUUID();
  const agentToken = String(sessionGeneration).repeat(43);
  const state = { printerId, calls: [], sequences: [], generation: sessionGeneration, last: 0 };
  const server = createServer({ key: pem.private, cert: pem.cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    state.calls.push(req.url);
    function reply(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    if (req.method !== 'POST' || Number(req.headers['content-length']) !== Buffer.concat(chunks).length) {
      return reply(422, {});
    }
    if (req.url === '/api/print-agents/register') {
      if (!code || body.code !== code || req.headers.authorization || body.hostname !== 'simulator') return reply(401, {});
      code = null;
      state.installationId = body.installationId;
      return reply(201, { agentId: randomUUID(), agentToken, sessionGeneration });
    }
    if (req.headers.authorization !== `Bearer ${agentToken}`) return reply(401, {});
    const conflict = () => reply(409, { code: 'CONFLICT', message: 'Estado incompatible.', requestId: randomUUID() });
    if (body.sessionGeneration !== state.generation) return conflict();
    if (req.url === '/api/print-agents/heartbeat') {
      return reply(200, { sessionGeneration, lastHeartbeatAt: new Date().toISOString() });
    }
    if (req.url !== '/api/print-agents/discover') return reply(404, {});
    state.sequences.push(body.sequence);
    if (body.sequence <= state.last) {
      return reply(409, { code: 'INVENTORY_SEQUENCE_STALE', message: 'm', requestId: randomUUID(), lastSequence: state.last });
    }
    state.last = body.sequence;
    const devices = body.devices.map(({ nativeId }) => ({ nativeId, printerId, bindingGeneration: 1 }));
    reply(200, { sessionGeneration, sequence: body.sequence, devices });
  });
  state.connections = 0;
  server.on('connection', () => { state.connections++; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  state.origin = `https://127.0.0.1:${server.address().port}`;
  return state;
}

function setup(origins, request) {
  const store = simulationStore(Object.fromEntries(Object.entries(origins).map(([env, origin]) =>
    [env, { origin, code: env === 'production' ? '00000001' : '00000002' }])));
  const discovery = { mode: 'simulator', adapter: createSimulator() };
  return () => createAgent({ origins, store, request, discovery });
}

test('two TLS backends register once, resume, resync a used sequence and fence a generation conflict', async t => {
  const prod = await backend(t, '00000001', 7);
  const training = await backend(t, '00000002', 2);
  const origins = { production: prod.origin, training: training.origin };
  const request = loopbackTransport(origins, pem.cert);
  const agent = setup(origins, request);
  const first = agent();
  const online = { production: 'online', training: 'online' };
  assert.deepEqual(await first.tick(), online);
  assert.ok(prod.installationId);
  assert.equal(prod.installationId, training.installationId);
  for (const [env, server] of [['production', prod], ['training', training]]) {
    assert.deepEqual(server.calls, ['register', 'heartbeat', 'discover'].map(name => `/api/print-agents/${name}`));
    assert.deepEqual([...first.bindings(env).keys()], [server.printerId]);
  }
  await first.stop();
  const resumed = agent();
  assert.deepEqual(await resumed.tick(), online);
  // JD-A X3: BE-03 already saw this sequence (a reservation lost to a power
  // cut). Its 409 INVENTORY_SEQUENCE_STALE is no rejection: the agent continues after lastSequence.
  prod.last = 3;
  assert.deepEqual(await resumed.tick(), online);
  assert.equal(resumed.bindings('production').size, 0);
  training.generation++;
  assert.deepEqual(await resumed.tick(), { production: 'online', training: 'relink' });
  assert.deepEqual([...resumed.bindings('production').keys()], [prod.printerId]);
  assert.equal(resumed.bindings('training').size, 0);
  assert.deepEqual(prod.sequences, [1, 2, 3, 4]);
  assert.deepEqual(training.sequences, [1, 2, 3]);
  await resumed.stop();
  const counts = [prod.calls.length, training.calls.length];
  assert.deepEqual(await agent().tick(), { production: 'online', training: 'relink' });
  assert.deepEqual(prod.sequences, [1, 2, 3, 4, 5]);
  counts[0] += 2;
  assert.deepEqual([prod.calls.length, training.calls.length], counts);
});

test('verified loopback admits only the six BE04 job actions, not administrative operations', async t => {
  const server = await backend(t, null, 1);
  const request = loopbackTransport(server.origin, pem.cert);
  const job = randomUUID();
  const routes = ['claim', ...['start', 'renew', 'ack', 'fail', 'uncertain'].map(action => job + '/' + action)];
  for (const route of routes) {
    const response = await request(server.origin + '/api/print-jobs/' + route, {
      headers: { 'Content-Length': '2' }, body: '{}',
    });
    assert.equal(response.status, 401);
    await response.body.cancel();
  }
  await assert.rejects(request(server.origin + '/api/print-jobs/' + job + '/cancel', {}), TypeError);
  assert.deepEqual(server.calls, routes.map(route => '/api/print-jobs/' + route));
});

test('untrusted certificate prevents HTTP and the code is not automatically retried', async t => {
  const prod = await backend(t, '00000001', 7);
  const agent = setup({ production: prod.origin }, loopbackTransport(prod.origin));
  assert.deepEqual(await agent().tick(), { production: 'relink' });
  assert.deepEqual(await agent().tick(), { production: 'relink' });
  assert.equal(prod.connections, 1);
  assert.deepEqual(prod.calls, []);
});

test('loopback pins each environment and accepts only a public CA, not TLS overrides', () => {
  const production = 'https://127.0.0.1:8443';
  const training = 'https://127.0.0.1:9443';
  const request = loopbackTransport({ production, training }, pem.cert);
  assert.throws(() => createAgent({ origins: { production }, request }), TypeError);
  for (const origins of [{ production: training }, { training: production }, { production: 'https://127.0.0.1' }]) {
    assert.throws(setup(origins, request), TypeError);
  }
  for (const other of [production, 'https://localhost', 'https://example.test', 'http://127.0.0.1']) {
    assert.throws(() => loopbackTransport({ production, training: other }), TypeError);
  }
  for (const ca of [{ rejectUnauthorized: false }, () => {}, 'not a certificate']) {
    assert.throws(() => loopbackTransport(production, ca), TypeError);
  }
});

// U2 risk: the BE04 attempts read crosses verified TLS like the other agent
// routes; C3 needs the server's Date header from every reply.
test('verified loopback admits the attempts read, rejects its variants and exposes the server Date', async t => {
  const server = await backend(t, null, 1);
  const request = loopbackTransport(server.origin, pem.cert);
  const response = await request(server.origin + '/api/print-agents/attempts', {
    headers: { 'Content-Length': '2' }, body: '{}',
  });
  assert.equal(response.status, 401);
  assert.ok(Number.isFinite(Date.parse(response.headers.get('date'))));
  await response.body.cancel();
  for (const route of ['attempts/x', 'attempts?x', 'attempts#', 'attempt', 'resolve', '../print-agents/attempts']) {
    await assert.rejects(request(server.origin + '/api/print-agents/' + route, {}), /Destino local inválido/);
  }
  assert.deepEqual(server.calls, ['/api/print-agents/attempts']);
});
