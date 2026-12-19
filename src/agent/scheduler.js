'use strict';

// Every entry point, including explicit single-printer work, uses this gate.
// Acquisition is synchronous and held through durable outcome/receipt handling.
// S2 (A-017): simulated training never reaches a physical adapter, so it may
// run on any PC; the serial gate, production-first polls and the recheck
// before start keep D20. `physicalTraining` says training would use a physical
// adapter (none exists yet, T8); `trainingPhysicalEnabled` mirrors
// TRAINING_PHYSICAL_ENABLED (off).
function createScheduler({ journal, inventories, processors, stopping, physicalTraining = false,
  trainingPhysicalEnabled = false }) {
  const busy = new Set();

  // C4: BE04 cannot tell an occupied printer from an empty queue on claim, and
  // BE-03 answers printer null + generation 0 only for a serial it cannot bind
  // (duplicate or conflicting). Both profiles share the PC's adapter, so a
  // production profile reports, and owns, every printer training could see:
  // physical training starts only where production is not configured and
  // never was.
  function dedicated() {
    return !inventories.has('production') && !journal.hasProduction();
  }

  async function processOne(env, printerId) {
    const process = processors.get(env);
    if (!process || stopping()) return 'blocked';
    try {
      const prior = journal.pending(env, printerId);
      if (['uncertain', 'quarantined'].includes(prior?.phase)) return prior.phase;
      const binding = inventories.get(env).bindings().get(printerId);
      // Once started, only reconcile, with or without the printer. Never let a
      // later production request preempt a training send, including one
      // interrupted by a restart.
      const recovering = prior && prior.phase !== 'claim';
      const serial = recovering ? prior.serial : binding?.serial;
      if ((!recovering && !binding) || busy.has(serial)) return 'blocked';
      function canStart() {
        if (stopping() || !binding) return false;
        if (env === 'training' && physicalTraining && !(trainingPhysicalEnabled && dedicated())) return false;
        return !journal.reserved(serial, env, printerId);
      }
      if (!recovering && !canStart()) return 'blocked';
      busy.add(serial);
      try { return await process(printerId, canStart); }
      finally { busy.delete(serial); }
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
