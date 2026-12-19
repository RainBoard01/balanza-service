'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isSimulator } = require('../printing/simulator');
const { unsent } = require('./journal');

const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function validClaim(job, record, uuid) {
  return job?.mode === 'simulation' && job.status === 'claimed' && Object.keys(job).length === 13 &&
    job.printerId === record.printerId && job.bindingGeneration === record.bindingGeneration &&
    uuid(job.id) && uuid(job.attemptId) && typeof job.claimToken === 'string' && /^[\w-]{43}$/.test(job.claimToken) &&
    date(job.createdAt) && date(job.expiresAt) && date(job.leaseUntil) && job.createdAt < job.expiresAt &&
    Number.isInteger(job.copies) && job.copies > 0 && job.copies <= 500 &&
    typeof job.zplPayload === 'string' && job.zplPayload.length > 0 && Buffer.byteLength(job.zplPayload) <= 262144 &&
    createHash('sha256').update(job.zplPayload).digest('hex') === job.payloadHash;
}

function validLease(lease, record) {
  return lease?.id === record.id && lease.attemptId === record.proof.attemptId &&
    lease.bindingGeneration === record.bindingGeneration && Object.keys(lease).length === 4 &&
    date(lease.leaseUntil);
}

// C3: BE04 deadlines are on the server clock and never compared with the local
// wall clock (D20). A reply's Date header (1 s resolution, generated after the
// request left) maps them to the monotonic clock as of when the request was
// sent. Without a Date the agent never vetoes on time and relies on BE04.
const margin = 1000 + 1000; // header resolution + server clock drift (proxy vs database)
function serverClock(response, sent) {
  const now = Date.parse(response.headers?.get?.('date') ?? '');
  return Number.isFinite(now) ? { now, sent } : null;
}
// Already passed on the server when it replied: a sound veto.
const lapsed = (clock, value) => !!clock && Date.parse(value) <= clock.now;
// Earliest local monotonic instant at which the deadline may have passed.
const deadline = (clock, value) => clock ? clock.sent + Date.parse(value) - clock.now - margin : Infinity;

function outcome(result) {
  if (result?.outcome === 'accepted') return { action: 'ack', fields: { result: 'simulated' } };
  if (result?.outcome === 'definitelyNotSent') {
    return { action: 'fail', fields: { errorCode: 'TRANSPORT_PRE_SEND', outcome: 'definitelyNotSent' } };
  }
  const code = result?.error?.code;
  const errorCode = ['PARTIAL_SEND', 'ACK_LOST'].includes(code) ? code : 'TRANSPORT_UNKNOWN';
  return { action: 'uncertain', fields: { errorCode } };
}

const statuses = { ack: ['simulated', 'uncertain'], fail: ['queued', 'failed'], uncertain: ['uncertain'] };
const notSent = { outcome: 'definitelyNotSent' };
const rejected = [401, 403, 404, 409, 422];

async function processAttempt({ env, origin, printerId, journal, registration, bindings, adapter, post, json, uuid, canStart }) {
  if (!journal || !isSimulator(adapter) || !uuid(printerId)) return 'blocked';
  let record = journal.pending(env, printerId);
  if (['quarantined', 'uncertain'].includes(record?.phase)) return record.phase;
  const binding = bindings().get(printerId);
  if (!registration || (binding && (binding.bindingGeneration > 2147483647 ||
      binding.sessionGeneration !== registration.sessionGeneration))) return 'blocked';
  const { agentId, sessionGeneration, agentToken } = registration;
  const owner = { env, origin, agentId, sessionGeneration };
  if (binding) {
    const { bindingGeneration, serial, nativeId } = binding;
    Object.assign(owner, { printerId, bindingGeneration, serial, nativeId });
  }
  const save = phase => journal.save(record, phase);
  const drop = () => journal.finish(record, 'conflict');
  const current = () => {
    journal.check();
    return !!binding && bindings().get(printerId)?.sequence === binding.sequence;
  };

  // Results need no printer: BE04 authorizes them with the proof (AC10).
  // A lost reply resolves as `lost`; the caller decides by phase.
  async function send(action, fields) {
    const claim = action === 'claim';
    const sent = performance.now();
    let response;
    try {
      response = await post(claim ? action : `${record.id}/${action}`, fields, agentToken);
      if (response.status === 200) {
        return { body: await json(response, claim ? 1600000 : 4096), clock: serverClock(response, sent) };
      }
    } catch { return { lost: true }; }
    response.body?.cancel().catch(() => {});
    return { status: response.status };
  }

  async function receipt() {
    const { action, fields } = record.outcome;
    journal.check();
    const { status, body } = await send(action, { ...record.proof, ...fields });
    // No byte was sent: BE04 answers 409 for an expired lease, a stale binding
    // or a job that never started alike. Drop it, never quarantine.
    if (rejected.includes(status)) return unsent(record) ? drop() : save('quarantined');
    if (body?.id !== record.id || body.printerId !== printerId || body.mode !== 'simulation' ||
        body.copies !== record.copies || body.createdAt !== record.createdAt || body.expiresAt !== record.expiresAt ||
        Object.keys(body).length !== 7 || !statuses[action].includes(body.status)) return 'pending';
    if (body.status === 'uncertain') return save('uncertain');
    return journal.finish(record, body.status);
  }

  function report(result) {
    record.outcome = outcome(result);
    save('receipt');
    return receipt();
  }

  if (record) {
    // A recorded attempt is only reconciled. Its proof is void under another
    // owner (BE04 checks session and binding generation): fence only a send.
    if (Object.entries(owner).some(([key, value]) => record[key] !== value)) {
      return unsent(record) ? drop() : save('quarantined');
    }
    if (record.phase === 'receipt') return receipt();
    // `starting` precedes every byte; a crash after `sending` is ambiguous,
    // even if sendRaw never returned.
    if (record.phase !== 'claim') return report(record.phase === 'starting' ? notSent : null);
  }
  if (!binding) return 'blocked';
  const { bindingGeneration, nativeId } = binding;
  if (await adapter.getStatus(nativeId) !== 'ready' || !current() || !canStart()) return 'blocked';
  if (!record) {
    record = { ...owner, requestId: randomUUID() };
    save('claim');
  }
  const claimed = await send('claim', { printerId, bindingGeneration, requestId: record.requestId });
  if (claimed.status === 204) return journal.finish(record, 'empty');
  if (rejected.includes(claimed.status)) return drop();
  const job = claimed.body;
  if (!job) return 'pending';
  // An invalid or replayed snapshot is dropped before `starting`: no byte.
  if (!validClaim(job, record, uuid) || journal.finished(env, job.attemptId)) return drop();
  const { id, attemptId, claimToken, copies, createdAt, expiresAt } = job;
  Object.assign(record, { id, copies, createdAt, expiresAt, proof: { attemptId, claimToken, bindingGeneration } });
  if (lapsed(claimed.clock, expiresAt)) return journal.finish(record, 'expired');
  if (lapsed(claimed.clock, job.leaseUntil)) return journal.finish(record, 'conflict');
  if (!current() || !canStart()) return 'pending';
  save('starting');
  let until;
  for (const action of ['start', 'renew']) {
    // From here on BE04 may hold a `printing` job: every exit reports the
    // proven non-send so it can requeue it (B-006), except a refused start.
    if (!current()) return report(notSent);
    const { status, body, clock } = await send(action, record.proof);
    if ([401, 403].includes(status) || (action === 'start' && rejected.includes(status))) return drop();
    if (!validLease(body, record)) return report(notSent);
    // The last reply (renew) sets the deadline, not the earlier start lease.
    until = Math.min(deadline(clock, body.leaseUntil), deadline(clock, expiresAt));
  }
  if (!current()) return report(notSent);
  save('sending');
  // The inventory window, lease or job may lapse while the fence is published.
  // Local time can only veto: report the proven non-send, never send on doubt.
  if (!current() || performance.now() >= until) return report(notSent);
  let result;
  try { result = await adapter.sendRaw(nativeId, Buffer.from(job.zplPayload)); } catch { /* ambiguous */ }
  return report(result);
}

module.exports = { processAttempt };
