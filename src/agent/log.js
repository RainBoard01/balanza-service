'use strict';

// A-018.6: structured events through an injected `logger(entry)`. Only these
// field names, and only numbers, booleans or short identifier-like strings
// (at most 40 characters: a UUID fits, a 43-character token does not), ever
// reach it: a ZPL payload, credential, claim token or message cannot. Level and
// event name are fixed shapes too, so every entry is plain, cloneable data.
const fields = new Set(['env', 'printerId', 'jobId', 'attemptId', 'phase', 'action', 'status',
  'outcome', 'reason', 'errorCode', 'http', 'count', 'code', 'environment']);
// F3: `debug` reaches the service Logger, which drops it below its level (info by default).
const levels = new Set(['debug', 'info', 'warn', 'error']);

function createLog(logger) {
  if (typeof logger !== 'function') return () => {};
  return (level, event, data = {}) => {
    if (!levels.has(level) || typeof event !== 'string' || !/^[a-z]+\.[a-z]+$/.test(event)) return;
    const entry = { level, event };
    for (const [key, value] of Object.entries(data)) {
      if (fields.has(key) && (typeof value === 'number' || typeof value === 'boolean' ||
        (typeof value === 'string' && /^[\w:.-]{1,40}$/.test(value)))) entry[key] = value;
    }
    try { logger(entry); } catch { /* logging never changes an attempt */ }
  };
}

// T8b entry point: a worker thread forwards each entry to the main thread
// (`{ type: 'agent.log', entry }`), which writes it to the service log.
const toPort = port => entry => port.postMessage({ type: 'agent.log', entry });

module.exports = { createLog, toPort };
