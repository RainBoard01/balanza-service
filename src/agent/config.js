'use strict';

// T8a (docs/agent-config.md): the agent block of the service configuration.
// Strict and fail closed: any unknown key or invalid value refuses the whole
// block, naming the key and never echoing the value (an origin may carry
// credentials by mistake).

function validOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin && !url.hostname.endsWith('.');
  } catch { return false; }
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const environmentId = /^[A-Za-z0-9][\w.:-]{0,63}$/;

function invalid(key) {
  throw new TypeError(`Configuración del agente inválida: ${key}.`);
}

function parseAgentConfig(raw) {
  if (!plain(raw)) invalid('agent');
  for (const key of Object.keys(raw)) {
    if (!['enabled', 'adapter', 'origins', 'simulatorAllowedEnvironments'].includes(key)) invalid(key);
  }
  const { enabled = false, adapter, origins, simulatorAllowedEnvironments: allowed } = raw;
  if (typeof enabled !== 'boolean') invalid('enabled');
  if (adapter !== 'simulator') invalid('adapter');
  if (!plain(origins) || !Object.keys(origins).length ||
      Object.entries(origins).some(([env, origin]) => !['production', 'training'].includes(env) || !validOrigin(origin)) ||
      new Set(Object.values(origins)).size !== Object.keys(origins).length) invalid('origins');
  if (!Array.isArray(allowed) || allowed.length > 16 || new Set(allowed).size !== allowed.length ||
      allowed.some(id => typeof id !== 'string' || !environmentId.test(id))) invalid('simulatorAllowedEnvironments');
  return { enabled, adapter, origins: { ...origins }, simulatorAllowedEnvironments: [...allowed] };
}

// TRAINING_PHYSICAL_ENABLED, like the API: only the exact string "true".
const trainingPhysical = env => env.TRAINING_PHYSICAL_ENABLED === 'true';

module.exports = { parseAgentConfig, trainingPhysical, validOrigin };
