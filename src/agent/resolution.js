'use strict';

// U2: which `uncertain`/`quarantined` attempts BE04 has settled. A record is
// released only when its job no longer holds it as a claimed, printing or
// uncertain attempt: a person resolved it, or BE04 requeued, failed, expired or
// reassigned the job. Anything unexpected keeps the block (never send on doubt).
const statuses = ['queued', 'claimed', 'printing', 'dispatched', 'simulated',
  'confirmed', 'uncertain', 'failed', 'cancelled', 'expired'];
const blocking = ['claimed', 'printing', 'uncertain'];
const keys = ['attemptId', 'found', 'jobId', 'status', 'currentAttempt', 'resolution'];
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;

function validResolution(value) {
  return value === null || (typeof value === 'object' && Object.keys(value).length === 2 &&
    ['confirmed', 'failed'].includes(value.outcome) && date(value.resolvedAt));
}

// `held` are the records sent, in request order; returns the attempt IDs to
// release, or null when the reply itself is malformed (a failed read, D10).
function settled(data, held) {
  if (!data || typeof data !== 'object' || Object.keys(data).length !== 1 || !Array.isArray(data.items) ||
      data.items.length !== held.length) return null;
  return held.filter((record, index) => {
    const item = data.items[index];
    if (!item || typeof item !== 'object' || item.attemptId !== record.proof.attemptId || item.found !== true ||
        Object.keys(item).length !== keys.length || !keys.every(key => key in item)) return false;
    if (item.jobId !== record.id || !statuses.includes(item.status) || typeof item.currentAttempt !== 'boolean' ||
        !validResolution(item.resolution)) return false;
    return !(item.currentAttempt && blocking.includes(item.status));
  }).map(record => record.proof.attemptId);
}

module.exports = { settled };
