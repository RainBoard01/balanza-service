'use strict';

// Every entry point, including explicit single-printer work, uses this gate.
// Acquisition is synchronous and held through durable outcome/receipt handling.
// S2 (A-017, A-029): training is simulated (never reaches a physical adapter,
// runs on any PC) unless `trainingPhysicalEnabled === true`, mirroring
// TRAINING_PHYSICAL_ENABLED (off), and production is not configured and never
// was. Fail closed: anything else is simulated (a closed journal blocks).
// Z1: a simulated attempt neither holds nor waits for the physical serial lock,
// and its records never reserve the serial against production (D20).
function createScheduler({ journal, inventories, processors, stopping, trainingPhysicalEnabled = false }) {
  const busy = new Set();

  // C4: BE04 cannot tell an occupied printer from an empty queue on claim, and
  // BE-03 answers printer null + generation 0 only for a serial it cannot bind
  // (duplicate or conflicting). Both profiles share the PC's adapter, so a
  // production profile reports, and owns, every printer training could see.
  function physical(env) {
    return env === 'production' || (trainingPhysicalEnabled === true &&
      !inventories.has('production') && !journal.hasProduction());
  }

  async function processOne(env, printerId) {
    const process = processors.get(env);
    if (!process || stopping()) return 'blocked';
    try {
      const prior = journal.pending(env, printerId);
      if (['uncertain', 'quarantined'].includes(prior?.phase)) return prior.phase;
      const binding = inventories.get(env).bindings().get(printerId);
      // Once started, only reconcile, with or without the printer. Never let a
      // later production request preempt a physical training send, including
      // one interrupted by a restart; a simulated one holds no serial.
      const recovering = prior && prior.phase !== 'claim';
      const serial = recovering ? prior.serial : binding?.serial;
      const simulated = recovering ? !!prior.simulated : !physical(env);
      const lock = simulated ? 'simulated:' + serial : serial;
      if ((!recovering && !binding) || busy.has(lock)) return 'blocked';
      function canStart() {
        return !stopping() && !!binding && !journal.reserved(serial, env, printerId);
      }
      if (!recovering && !canStart()) return 'blocked';
      busy.add(lock);
      try { return await process(printerId, canStart, simulated); }
      finally { busy.delete(lock); }
    } catch { return 'blocked'; }
  }

  // D20: production first; training gets a shared serial once production's
  // round ended (an empty queue frees it at once).
  async function poll() {
    const results = [];
    for (const env of ['production', 'training']) {
      const inventory = inventories.get(env);
      if (!inventory) continue;
      let started = [];
      try { started = journal?.started(env) ?? []; } catch { /* closed: processOne blocks */ }
      const ids = new Set([...inventory.bindings().keys(), ...started]);
      results.push(...await Promise.all([...ids].map(id => processOne(env, id))));
    }
    return results;
  }

  return { processOne, poll };
}

module.exports = { createScheduler };
