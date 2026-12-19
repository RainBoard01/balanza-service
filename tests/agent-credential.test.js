'use strict';

// L38 (U5): the credential stays in the store during heartbeat, inventory,
// resolution and attempt requests. Only a rejection is written, before anything
// continues. The store may be asynchronous (Windows: one PowerShell per call).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mkdtempSync, rmSync } = fs;
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { createAgent, simulationStore, scriptedTransport } = require('../src/agent');
const { createSimulator } = require('../src/printing/simulator');
const { registration, printerId, zplPayload, origin } = require('./fixtures/printing/restart');

const device = { nativeId: 'sim:1', serial: 'SIM-001', status: 'ready' };
const agentToken = 'p'.repeat(43);
const discover = sequence => ({ body: { sessionGeneration: 1, sequence,
  devices: [{ nativeId: device.nativeId, printerId, bindingGeneration: 1 }] } });

function work() {
  const job = { id: randomUUID(), printerId, mode: 'simulation', copies: 1,
    createdAt: new Date(0).toISOString(), expiresAt: new Date(Date.UTC(2099, 0)).toISOString() };
  const lease = { id: job.id, attemptId: randomUUID(), bindingGeneration: 1,
    leaseUntil: new Date(Date.now() + 30000).toISOString() };
  const claim = { ...job, ...lease, claimToken: 'c'.repeat(43), status: 'claimed', zplPayload,
    payloadHash: createHash('sha256').update(zplPayload).digest('hex') };
  return { claim: { body: claim }, start: { body: lease }, renew: { body: lease },
    ack: { body: { ...job, status: 'simulated' } } };
}

function setup(t, { latency, failWrite, prod = work() } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'credential-'));
  const store = simulationStore({ production: { origin, registration: { ...registration, agentToken }, failWrite } },
    { directory, key: randomBytes(32), durable: true, latency });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const request = scriptedTransport({ [origin]: {
    agentToken, heartbeat: { body: { sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString() } },
    discover: [1, 2, 3].map(discover), ...prod,
  } });
  const adapter = createSimulator({ devices: [device] });
  const events = [];
  const agent = createAgent({ store, request, origins: { production: origin },
    discovery: { mode: 'simulator', adapter }, logger: entry => events.push(entry) });
  const routes = () => request.history().map(row => row.url.split('/').pop());
  return { agent, adapter, store, routes, events };
}

// The Windows store answers with promises; an attempt must use the credential,
// not a pending promise of it.
test('with an asynchronous store an attempt uses the stored credential and sends once', async t => {
  const { agent, adapter, routes, store } = setup(t, { latency: 5 });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  assert.equal(adapter.sendCount(), 1);
  assert.deepEqual(routes(), ['heartbeat', 'discover', 'claim', 'start', 'renew', 'ack']);
  assert.equal(store.status('production').linked, true);
});

// After a code exchange the report sequence comes from the store (journal
// counter per agent and generation): never a reused sequence.
test('with an asynchronous store a code exchange continues the stored report sequence', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'credential-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = randomBytes(32);
  const session = { ...registration, agentToken };
  const open = profile => simulationStore({ production: { origin, ...profile } },
    { directory, key, durable: true, latency: 5 });
  const run = async (store, routes) => {
    const request = scriptedTransport({ [origin]: { agentToken,
      heartbeat: { body: { sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString() } },
      discover: [1, 2].map(discover), ...routes } });
    const agent = createAgent({ store, request, origins: { production: origin },
      discovery: { mode: 'simulator', adapter: createSimulator({ devices: [device] }) } });
    assert.deepEqual(await agent.tick(), { production: 'online' });
    assert.equal(await agent.stop(), true);
    store.close();
    return request.history().filter(row => row.url.endsWith('/discover')).map(row => row.data.sequence);
  };
  assert.deepEqual(await run(open({ registration: session })), [1]);
  const store = open({});
  store.relink('production', origin, '12345678');
  assert.deepEqual(await run(store, { register: { status: 201, body: session } }), [2]);
});

// The rejection is durable before the attempt goes on (here: drops the claim).
for (const status of [401, 403]) {
  test(`an attempt ${status} persists the rejection before the attempt continues`, async t => {
    const { agent, adapter, routes, store, events } = setup(t, { latency: 5, prod: { claim: { status } } });
    assert.deepEqual(await agent.tick(), { production: 'online' });
    let linked;
    events.push = entry => {
      if (entry.event === 'attempt.drop') linked = store.status('production').linked;
      return Array.prototype.push.call(events, entry);
    };
    assert.equal(await agent.processOne('production', printerId), 'conflict');
    assert.equal(linked, false);
    assert.equal(store.status('production').linked, false);
    assert.equal(await agent.processOne('production', printerId), 'blocked');
    assert.deepEqual(await agent.tick(), { production: 'relink' });
    assert.deepEqual(routes(), ['heartbeat', 'discover', 'claim']);
    assert.equal(adapter.sendCount(), 0);
  });
}

// A rejection seen by one serial stops the credential for its peers at once,
// even for an attempt already past claim (its start in flight).
test('after a rejection no concurrent attempt uses the credential again', async t => {
  const secondId = randomUUID();
  const peer = work();
  const id = peer.claim.body.id;
  const claim = { ...peer.claim.body, printerId: secondId };
  const directory = mkdtempSync(join(tmpdir(), 'credential-'));
  const store = simulationStore({ production: { origin, registration: { ...registration, agentToken }, failWrite: 'reject' } },
    { directory, key: randomBytes(32), durable: true });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const request = scriptedTransport({ [origin]: { agentToken,
    heartbeat: { body: { sessionGeneration: 1, lastHeartbeatAt: new Date().toISOString() } },
    discover: { body: { sessionGeneration: 1, sequence: 1, devices: [
      { nativeId: 'sim:1', printerId, bindingGeneration: 1 }, { nativeId: 'sim:2', printerId: secondId, bindingGeneration: 1 },
    ] } },
    [`claim:${printerId}`]: { status: 401, delay: 30 },
    [`claim:${secondId}`]: { body: claim },
    [`${id}/start`]: { body: { ...peer.start.body }, delay: 150 },
    [`${id}/renew`]: { body: { ...peer.renew.body } },
    [`${id}/fail`]: { status: 401 },
  } });
  const adapter = createSimulator({ devices: [device, { nativeId: 'sim:2', serial: 'SIM-002', status: 'ready' }] });
  const agent = createAgent({ store, request, origins: { production: origin }, discovery: { mode: 'simulator', adapter } });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  const results = await Promise.all([agent.processOne('production', printerId), agent.processOne('production', secondId)]);
  assert.deepEqual(results, ['conflict', 'pending']);
  const routes = request.history().map(row => row.url.split('/').pop());
  assert.deepEqual(routes.slice(2).sort(), ['claim', 'claim', 'start']);
  assert.equal(adapter.sendCount(), 0);
});

test('an unwritable attempt rejection blocks the profile; each cycle retries it before any request', async t => {
  const { agent, routes, store } = setup(t, { latency: 5, failWrite: 'reject', prod: { claim: { status: 401 } } });
  assert.deepEqual(await agent.tick(), { production: 'online' });
  assert.equal(await agent.processOne('production', printerId), 'conflict');
  assert.equal(await agent.processOne('production', printerId), 'blocked');
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(await agent.tick(), { production: 'blocked' });
  assert.deepEqual(routes(), ['heartbeat', 'discover', 'claim']);
  assert.equal(store.status('production').linked, true); // never written, never used again here
});

// Journal publications (each is one store write in this harness): a cycle
// writes only its sequence reservation, an attempt only its own phases.
// Before L38: 2 per cycle (credential removed, restored) and 13 per attempt.
test('store writes: 1 per cycle with a report, 5 per attempt', async t => {
  const { agent, adapter } = setup(t);
  assert.deepEqual(await agent.tick(), { production: 'online' });
  const renames = t.mock.method(fs, 'renameSync');
  assert.deepEqual(await agent.tick(), { production: 'online' });
  const cycle = renames.mock.callCount();
  assert.equal(await agent.processOne('production', printerId), 'simulated');
  const attempt = renames.mock.callCount() - cycle;
  t.diagnostic(`writes per cycle ${cycle}, per attempt ${attempt}`);
  assert.deepEqual({ cycle, attempt }, { cycle: 1, attempt: 5 });
  assert.equal(adapter.sendCount(), 1);
});
