'use strict';

// T8b (L58, docs/agent-config.md): runs the agent in a worker_thread inside
// BalanzaService, only with config.agent.enabled === true and a valid block.
// Nothing here can stop weighing: a missing or invalid block is logged and
// ignored; a thread that fails or exits on its own is logged (never its error
// text) and restarted after 5 s, doubling up to 5 min. Entries from the thread
// pass the same fixed-shape filter as in the thread (src/agent/log.js) before
// reaching the service log. stop() asks the thread to drain (agent.stop(), up
// to 15 s) and close the journal, and terminates it after 18 s.
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { parseAgentConfig } = require('./config');
const { createLog } = require('./log');

const defaults = { first: 5000, max: 300000, stopTimeout: 18000, healthy: 60000 };

// D7 (T9b): NSSM's log files show accented characters broken, so every agent
// line is ASCII (accents dropped, anything else '?').
const ascii = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '?');

// D5 (T9b): the service Logger prints warn/error on stderr, which NSSM writes to
// error.log (filled by the scale's serial errors). Agent lines go through the
// Logger's own info path (stdout, service.log, and its file) with their level's
// filter and label; the Logger itself and the scale's lines are untouched.
function stdout(logger, level) {
  if (!['warn', 'error'].includes(level) || typeof logger._shouldLog !== 'function' ||
      typeof logger._formatMessage !== 'function') return text => logger[level](text);
  const view = Object.create(logger, {
    _shouldLog: { value: () => logger._shouldLog(level) },
    _formatMessage: { value: (info, ...rest) => logger._formatMessage(level, ...rest) },
  });
  return text => view.info(text);
}

function createRunner({ config, logger, filename = path.join(__dirname, 'worker.js'), timing = {} }) {
  const { first, max, stopTimeout, healthy } = { ...defaults, ...timing };
  const write = (level, text) => { try { stdout(logger, level)(ascii(`[agente] ${text}`)); } catch { /* never reaches the scale */ } };
  const forward = createLog(({ level, event, ...fields }) =>
    write(level, [event, ...Object.entries(fields).map(([key, value]) => `${key}=${value}`)].join(' ')));
  let block;
  let worker;
  let timer;
  let stopping;
  let failures = 0;
  let startedAt;

  function restart(code) {
    // A thread that ran for a while starts the backoff over.
    failures = startedAt !== undefined && performance.now() - startedAt >= healthy ? 1 : failures + 1;
    startedAt = undefined;
    const delay = Math.min(first * 2 ** (failures - 1), max);
    write('warn', `el hilo terminó (código ${code}); reintento en ${delay} ms`);
    timer = setTimeout(spawn, delay);
    timer.unref();
  }

  function spawn() {
    timer = undefined;
    if (stopping) return;
    let current;
    try {
      // V1: the thread's journal lock is an fs descriptor; Node closes it when
      // the thread ends, however it ends, so a restart can open the journal.
      current = new Worker(filename, { workerData: { config: block }, trackUnmanagedFds: true });
    } catch {
      restart('sin hilo');
      return;
    }
    worker = current;
    current.on('message', message => {
      if (message?.type === 'agent.log' && message.entry && typeof message.entry === 'object') {
        const { level, event, ...fields } = message.entry;
        forward(level, event, fields);
      } else if (message?.type === 'agent.started') startedAt = performance.now();
    });
    // Without this listener a thread error would be thrown on the scale thread.
    current.on('error', error => write('error', `el hilo falló (${error?.name ?? 'Error'})`));
    current.on('exit', code => {
      if (worker === current) worker = undefined;
      if (!stopping) restart(code);
    });
  }

  return {
    start() {
      const raw = config?.agent;
      if (!raw || raw.enabled !== true) {
        write('info', raw === undefined ? 'sin bloque agent en config.json: desactivado' : 'agent.enabled no es true: desactivado');
        return false;
      }
      try {
        parseAgentConfig(raw);
      } catch (error) {
        write('warn', `${error instanceof TypeError ? error.message : 'Configuración del agente inválida.'} El agente no se inicia; la balanza sigue.`);
        return false;
      }
      block = raw;
      spawn();
      return true;
    },
    stop() {
      if (stopping) return stopping;
      clearTimeout(timer);
      const current = worker;
      stopping = new Promise(resolve => {
        if (!current) { resolve(); return; }
        const deadline = setTimeout(() => {
          write('warn', `no terminó en ${stopTimeout} ms: se corta el hilo`);
          current.terminate();
        }, stopTimeout);
        current.once('exit', () => { clearTimeout(deadline); resolve(); });
        current.postMessage({ type: 'agent.stop' });
      }).then(() => undefined);
      return stopping;
    },
  };
}

module.exports = { createRunner };
