'use strict';

// Thread entry for tests/agent-worker.test.js: the real run()/serve() of
// src/agent/worker.js with a fake createRuntime. The agent block reaches the
// thread verbatim, so the behaviour is the first label of the production origin.
const { run } = require('../../src/agent/worker');

function fakeRuntime({ config, logger }) {
  const mode = new URL(config.origins.production).hostname.split('.')[0];
  logger({ level: 'info', event: 'fake.created', reason: mode });
  if (mode === 'throw') throw new Error('creation failed for https://user:secret@example.com');
  // JD-A-105: raw entries straight to the port; only the main thread's filter stands between them and the log.
  if (mode === 'leak') {
    logger({ level: 'info', event: 'fake.leak', token: 'secret-token', reason: 'Bearer secret value', code: 'ok' });
    logger({ level: 'trace', event: 'fake.trace' });
    logger({ level: 'info', event: 'Bearer secret' });
  }
  let interval;
  const agent = {
    start() {
      logger({ level: 'info', event: 'fake.started' });
      // Like the journal's synchronous commits and PowerShell probes: blocks this thread only.
      if (mode === 'busy') { const until = Date.now() + 600; while (Date.now() < until); }
      if (mode === 'crash') setTimeout(() => { throw new Error('boom secret'); }, 20);
      interval = setInterval(() => {}, 1000);
      return Promise.resolve({});
    },
    stop() {
      clearInterval(interval);
      logger({ level: 'info', event: 'fake.stopping' });
      if (mode === 'hang') return new Promise(() => { setInterval(() => {}, 1000); });
      return new Promise(resolve => setTimeout(() => resolve(true), mode === 'drain' ? 300 : 0));
    },
    close() { logger({ level: 'info', event: 'fake.closed' }); },
  };
  // Opening the real journal awaits PowerShell: a stop can arrive meanwhile.
  return mode === 'slow' ? new Promise(resolve => setTimeout(() => resolve(agent), 300)) : agent;
}

run(fakeRuntime);
