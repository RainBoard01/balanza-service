'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { isSimulator } = require('../printing/simulator');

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
    date(lease.leaseUntil) && Date.parse(lease.leaseUntil) > Date.now();
}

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

async function processAttempt({ env, origin, printerId, journal, registration, bindings, adapter, post, json, uuid, canStart }) {
  if (!journal || !isSimulator(adapter) || !uuid(printerId)) return 'blocked';
  let record = journal.pending(env, printerId);
  if (['quarantined', 'uncertain'].includes(record?.phase)) return record.phase;
  const binding = bindings().get(printerId);
  if (!binding || !registration || binding.bindingGeneration > 2147483647 ||
      binding.sessionGeneration !== registration.sessionGeneration) return 'blocked';
  const { agentId, sessionGeneration, agentToken } = registration;
  const { bindingGeneration, serial, nativeId } = binding;
  const owner = { env, origin, agentId, sessionGeneration, printerId, bindingGeneration, serial, nativeId };
  const save = phase => journal.save(record, phase);
  if (record && Object.entries(owner).some(([key, value]) => record[key] !== value)) return save('quarantined');
  const current = () => {
    journal.check();
    return bindings().get(printerId)?.sequence === binding.sequence;
  };

  async function send(action, fields) {
    if (!current()) return { state: 'pending' };
    const claim = action === 'claim';
    const response = await post(claim ? action : `${record.id}/${action}`, fields, agentToken);
    if (response.status === 200) return { body: await json(response, claim ? 1600000 : 4096) };
    response.body?.cancel().catch(() => {});
    if (claim && response.status === 204) return { state: journal.finish(record, 'empty') };
    if (response.status === 409 && (['claim', 'start', 'renew'].includes(action) ||
        (action === 'fail' && fields.outcome === 'definitelyNotSent'))) {
      // No byte was sent: the reservation is lost (BE04 answers 409 for an
      // expired lease, stale binding or token alike). Drop it, never quarantine.
      return { state: journal.finish(record, 'conflict') };
    }
    if ([401, 403, 404, 409, 422].includes(response.status)) return { state: save('quarantined') };
    return { state: 'pending' };
  }

  async function receipt() {
    const { action, fields } = record.outcome;
    const { state, body } = await send(action, { ...record.proof, ...fields });
    if (state) return state;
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

  if (record?.phase === 'receipt') return receipt();
  // A crash after either fence is ambiguous, even if sendRaw never returned.
  if (record && record.phase !== 'claim') return report(null);
  if (await adapter.getStatus(nativeId) !== 'ready' || !current() || !canStart()) return 'blocked';
  if (!record) {
    record = { ...owner, requestId: randomUUID() };
    save('claim');
  }
  const { state, body: job } = await send('claim', { printerId, bindingGeneration, requestId: record.requestId });
  if (state) return state;
  if (!validClaim(job, record, uuid) || journal.finished(env, job.attemptId)) return save('quarantined');
  const { id, attemptId, claimToken, copies, createdAt, expiresAt } = job;
  Object.assign(record, { id, copies, createdAt, expiresAt, proof: { attemptId, claimToken, bindingGeneration } });
  if (Date.parse(expiresAt) <= Date.now()) return journal.finish(record, 'expired');
  if (Date.parse(job.leaseUntil) <= Date.now()) return journal.finish(record, 'conflict');
  if (!current() || !canStart()) return 'pending';
  save('starting');
  let leaseUntil;
  for (const action of ['start', 'renew']) {
    const reply = await send(action, record.proof);
    if (reply.state) return reply.state;
    if (!validLease(reply.body, record)) return 'pending';
    leaseUntil = Date.parse(reply.body.leaseUntil);
  }
  if (!current()) return 'pending';
  save('sending');
  if (!current()) return 'pending';
  // The lease or job may lapse while the fence is published. The local clock
  // can only veto: report the proven non-send, never send on doubt.
  if (Date.now() >= Math.min(leaseUntil, Date.parse(expiresAt))) return report({ outcome: 'definitelyNotSent' });
  let result;
  try { result = await adapter.sendRaw(nativeId, Buffer.from(job.zplPayload)); } catch { /* ambiguous */ }
  return report(result);
}

module.exports = { processAttempt };
