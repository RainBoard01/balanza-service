'use strict';

// T8a: the real agent (docs/agent-config.md). Windows store, a journal in the
// configured directory with its DPAPI-sealed key, the simulator adapter and the
// platform's HTTPS fetch to the configured backends. createAgent enforces the
// L58-2 gate (allowed backend ENVIRONMENT_ID). T8b runs it in a worker thread.
const { parseAgentConfig, trainingPhysical } = require('./config');
const { openJournal } = require('./journal');
const { createSimulator } = require('../printing/simulator');
const windowsStore = require('./windows-store');
const { createAgent } = require('./index');

// D9: the default store keeps profiles in memory and checks the inbox file
// before asking PowerShell (windows-store.js `cached`).
async function createRuntime({ config, env = process.env, logger, store = windowsStore.cached(), request = globalThis.fetch,
  platform = process.platform, probe = windowsStore.aclProbe }) {
  const settings = parseAgentConfig(config);
  const { directory, key: encoded } = await store.journal() ?? {};
  // openJournal refuses anything but 32 bytes.
  const secret = Buffer.from(typeof encoded === 'string' ? encoded : '', 'base64');
  let journal;
  // D7 (T9b): a folder the ACL probe refused (false) is reported as unsafe;
  // JD-A-106: a probe that could not decide (threw, anything but a boolean) as
  // unchecked, which is retried and never calls for renaming the folder (worker.js).
  let verdict;
  const checked = dir => {
    verdict = 'STORE_UNCHECKED';
    const result = probe(dir);
    verdict = result === true ? undefined : result === false ? 'STORE_UNSAFE' : 'STORE_UNCHECKED';
    return result === true;
  };
  try {
    journal = openJournal({ directory, key: secret, configured: true, platform, probe: checked });
  } catch (error) {
    if (verdict) throw Object.assign(Error('Journal folder not usable'), { code: verdict });
    throw error;
  } finally { secret.fill(0); }
  try {
    // One simulated printer whose serial is unique per installation, so PCs
    // sharing a test backend never report the same serial.
    const adapter = createSimulator({ devices: [{ nativeId: 'sim:1', serial: `SIM-${journal.installationId.slice(0, 8)}`,
      model: 'ZT411 simulada', status: 'ready' }] });
    const agent = createAgent({ origins: settings.origins, store, request, logger, journal,
      discovery: { mode: 'simulator', adapter }, simulatorAllowedEnvironments: settings.simulatorAllowedEnvironments,
      trainingPhysicalEnabled: trainingPhysical(env) });
    // After `await agent.stop()`: releases the journal for the next process.
    return Object.assign(agent, { close: journal.close });
  } catch (error) {
    journal.close();
    throw error;
  }
}

module.exports = { createRuntime };
