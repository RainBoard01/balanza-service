'use strict';

// V1 thread entry for tests/agent-worker.test.js: the real run()/serve() of
// src/agent/worker.js and the real createRuntime (journal, lock, scheduler)
// with an injected store whose journal() names the test's private directory and
// key (AGENT_TEST_JOURNAL, AGENT_TEST_KEY). Each thread dies of an uncaught
// exception 300 ms after agent.start().
const { run } = require('../../src/agent/worker');
const { createRuntime } = require('../../src/agent/runtime');

const { AGENT_TEST_JOURNAL: directory, AGENT_TEST_KEY: key } = process.env;
const store = {
  journal: async () => ({ directory, key }),
  identity: async () => '9a1f6c2e-4b7d-4e2a-8c3f-0d5e6b7a8c9d',
  read: async () => null,
  take: async () => null,
  write: async () => {},
};

run(async ({ config, logger }) => {
  const agent = await createRuntime({ config, logger, store, probe: () => true,
    request: async () => { throw Error('offline'); } });
  logger({ level: 'info', event: 'fixture.opened' });
  const start = agent.start;
  agent.start = (...args) => {
    setTimeout(() => { throw Error('boom'); }, 300);
    return start.apply(agent, args);
  };
  return agent;
});
