'use strict';

// A-018.6: structured events through an injected `logger(entry)`. Only these
// field names, and only numbers, booleans or short identifier-like strings
// (at most 40 characters: a UUID fits, a 43-character token does not), ever
// reach it: a ZPL payload, credential, claim token or message cannot.
const fields = new Set(['env', 'printerId', 'jobId', 'attemptId', 'phase', 'action', 'status',
  'outcome', 'reason', 'errorCode', 'http', 'count', 'code']);

function createLog(logger) {
  if (typeof logger !== 'function') return () => {};
  return (level, event, data = {}) => {
    const entry = { level, event };
    for (const [key, value] of Object.entries(data)) {
      if (fields.has(key) && (typeof value === 'number' || typeof value === 'boolean' ||
        (typeof value === 'string' && /^[\w:.-]{1,40}$/.test(value)))) entry[key] = value;
    }
    try { logger(entry); } catch { /* logging never changes an attempt */ }
  };
}

module.exports = { createLog };
