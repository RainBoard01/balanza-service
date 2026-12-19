'use strict';

const { isSimulator } = require('../printing/simulator');
const statuses = new Set(['detected', 'ready', 'offline', 'unknown', 'error', 'conflict']);

function check(valid) {
  if (!valid) throw Error('Inventario inválido.');
}

function label(value, max = 128) {
  check(typeof value === 'string' && value.length <= max && value.trim() && !/[\x00-\x1f\x7f^~]/.test(value));
  return value.trim();
}

function snapshot(input) {
  check(Array.isArray(input) && input.length <= 100);
  const seen = new Set();
  const devices = [];
  for (const { nativeId, serial, model, status } of input) {
    check(label(nativeId, 256) === nativeId && !seen.has(nativeId) && statuses.has(status));
    seen.add(nativeId);
    const device = { nativeId, status, serial: serial == null || serial === '' ? null : label(serial) };
    if (model !== undefined) device.model = label(model);
    devices.push(device);
  }
  return devices;
}

function resolveBindings(report, response, uuid) {
  const { sessionGeneration, sequence, devices } = report;
  check(response?.sessionGeneration === sessionGeneration && response.sequence === sequence &&
    Object.keys(response).length === 3 && Array.isArray(response.devices) && response.devices.length === devices.length);
  const pending = new Map(devices.map(device => [device.nativeId, device]));
  const printers = new Set();
  const separate = new Map();
  const owners = new Map();
  const bindings = new Map();
  // Ownership evidence the report cannot bind (ambiguous serial, conflict,
  // or a positive generation without printer) is still history of the serial.
  const claimed = new Set();
  // Every reported row, bound or not: what the journal can compare an absent owner against.
  const observed = [];
  for (const row of response.devices) {
    const { nativeId, printerId, bindingGeneration } = row;
    const device = pending.get(nativeId);
    check(device && Object.keys(row).length === 3 && Number.isSafeInteger(bindingGeneration) && bindingGeneration >= 0);
    pending.delete(nativeId);
    observed.push({ nativeId, serial: device.serial, printerId: typeof printerId === 'string' ? printerId.toLowerCase() : null });
    if (device.serial && (printerId !== null || bindingGeneration > 0)) claimed.add(device.serial);
    if (printerId === null) {
      if (!bindingGeneration && device.status === 'ready' && device.serial &&
          !devices.some(other => other !== device && other.serial === device.serial)) {
        separate.set(device.serial, nativeId);
      }
      continue;
    }
    check(uuid(printerId) && bindingGeneration > 0);
    const id = printerId.toLowerCase();
    check(!printers.has(id));
    printers.add(id);
    const { serial, status } = device;
    if (status === 'conflict' || !serial || devices.some(other => other !== device && other.serial === serial)) continue;
    const owner = { nativeId, serial, sessionGeneration, bindingGeneration, sequence };
    owners.set(id, owner);
    if (status === 'ready') bindings.set(id, owner);
  }
  return { owners, bindings, separate, claimed, observed };
}

function createDiscovery(config, { post, json, uuid, backoff }) {
  const adapter = config?.mode === 'simulator' && isSimulator(config.adapter) ? config.adapter : null;
  const retry = backoff();
  let current;

  async function report({ sessionGeneration, agentToken }, sequence) {
    try {
      const expires = performance.now() + 30000;
      const devices = snapshot(await adapter.discover());
      const body = { sessionGeneration, sequence, devices };
      check(Buffer.byteLength(JSON.stringify(body)) <= 65536);
      const response = await post('discover', body, agentToken);
      if (response.status !== 200) {
        response.body?.cancel().catch(() => {});
        if ([401, 403, 409].includes(response.status)) return 'relink';
        throw Error('Reporte no confirmado.');
      }
      const result = resolveBindings(body, await json(response, 65536), uuid);
      retry.reset();
      return { ...result, expires };
    } catch {
      retry.fail();
      return null;
    }
  }

  return {
    due: () => adapter && retry.ready(),
    report,
    reset() { retry.reset(); },
    publish(result) { current = result; },
    separate({ serial, nativeId }) {
      return current && performance.now() < current.expires && current.owners.size > 0 &&
        current.separate.get(serial) === nativeId;
    },
    bindings() {
      return current && performance.now() < current.expires ? structuredClone(current.bindings) : new Map();
    },
  };
}

module.exports = { createDiscovery };
