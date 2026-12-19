'use strict';

// T8b (L58, docs/agent-config.md): the agent's thread inside BalanzaService.
// Opening the journal (PowerShell key lookup and ACL probe), every store call,
// journal commit and attempt run here, never on the thread that reads the
// scale. Protocol with src/agent/runner.js: main → { type: 'agent.stop' };
// thread → { type: 'agent.log', entry } (toPort) and { type: 'agent.started' }.
// On stop: await agent.stop() (drains up to 15 s), agent.close() (releases the
// journal), then the thread ends: exit code 0 after a stop, 1 on any failure.
const { parentPort, workerData } = require('node:worker_threads');
const { createLog, toPort } = require('./log');

// D7 (T9b): why the creation failed, by the windows-store.js code (runtime.js
// gives the journal ACL probe's refusal the same STORE_UNSAFE, and a probe that
// could not decide STORE_UNCHECKED, JD-A-106). V1: JOURNAL_BUSY, another live
// owner (process or thread) holds the journal (journal.js). The runner retries all.
const failures = new Map([['STORE_MISSING', 'folderMissing'], ['STORE_UNSAFE', 'folderUnsafe'],
  ['STORE_UNCHECKED', 'folderUnchecked'], ['JOURNAL_BUSY', 'journalBusy']]);

async function serve(port, config, create) {
  const logger = toPort(port);
  const log = createLog(logger);
  let requested = false;
  let release;
  const stopped = new Promise(resolve => { release = resolve; });
  port.on('message', message => {
    if (message?.type === 'agent.stop') { requested = true; release(); }
  });
  let agent;
  try {
    agent = await create({ config, logger });
  } catch (error) {
    // Fixed shape only: an error message may carry an origin or a path.
    log('error', 'agent.failed', { reason: failures.get(error?.code) ?? 'create' });
    throw error;
  }
  if (!requested) {
    port.postMessage({ type: 'agent.started' });
    Promise.resolve().then(() => agent.start()).catch(() => log('error', 'agent.failed', { reason: 'start' }));
  }
  await stopped;
  let drained = false;
  try { drained = await agent.stop(); } finally { agent.close(); }
  log(drained ? 'info' : 'warn', 'agent.stopped', { outcome: drained ? 'drained' : 'timeout' });
}

// Messages posted before process.exit are still delivered to the main thread.
const run = create => serve(parentPort, workerData.config, create).then(() => process.exit(0), () => process.exit(1));

if (require.main === module) run(require('./runtime').createRuntime);

module.exports = { serve, run };
