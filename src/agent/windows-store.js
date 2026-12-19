'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { readFile, stat: statFile } = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const shell = () => path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// D9: comment-only lines and indentation are dropped before encoding, so the
// command line stays far below Windows' 32,767 characters (the full script
// encodes to ~28,000). Valid because profile-store.ps1 has no here-string or
// multi-line literal (tests/agent-windows-store.test.js checks both, and on
// Windows that the PowerShell 5.1 tokens are unchanged).
const compact = script => script.split(/\r?\n/).filter(line => !/^\s*#/.test(line))
  .map(line => line.trimStart()).join('\n');
const encoded = script => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(compact(script), 'utf16le').toString('base64')];

// T9a: profile-store.ps1 answers exit 0 and exactly one JSON value (`null`
// for a missing profile or inbox). Anything else fails closed with a code the
// agent logs (index.js `agent.state` reason=store); stdout itself is never logged.
const failure = (message, code) => Object.assign(Error(message), { code });
// D7 (T9b): exit 3, %ProgramData%\TrazamarAgent is missing; exit 4, it is unsafe;
// exit 5 (residual JD-A-106), its permissions could not be checked.
const exits = new Map([[3, 'STORE_MISSING'], [4, 'STORE_UNSAFE'], [5, 'STORE_UNCHECKED']]);

async function invoke(operation, env, value) {
  if (process.platform !== 'win32') throw failure('Service storage unavailable', 'STORE_UNAVAILABLE');
  const script = await readFile(path.join(__dirname, 'profile-store.ps1'), 'utf8');
  const result = await new Promise((resolve, reject) => {
    const fail = code => reject(failure('Service storage unavailable', exits.get(code) ?? 'STORE_UNAVAILABLE'));
    const child = execFile(shell(), encoded(script), { timeout: 8000, windowsHide: true, maxBuffer: 16384 },
      (error, stdout) => error ? fail(error.code) : resolve(stdout));
    child.stdin.on('error', () => fail());
    child.stdin.end(JSON.stringify({ operation, env, value }));
  });
  if (!result.trim()) throw failure('Empty service storage response', 'STORE_EMPTY_OUTPUT');
  try { return JSON.parse(result); }
  catch { throw failure('Invalid service storage response', 'STORE_INVALID_JSON'); }
}

// T8a: the journal directory ACL, checked right before opening it (journal.js
// `probe`). The rule is Assert-InstallPath of profile-store.ps1: owner SYSTEM,
// Administrators or TrustedInstaller, no link, nobody else may write or delete.
// Synchronous (startup only, in the agent's thread). JD-A-106: only the guard's
// own verdicts ('install link|owner|acl', 'writable install' → exit 4) are
// false; anything that prevents the check (no Windows, no guard, PowerShell
// missing, timed out or failing otherwise) throws STORE_UNCHECKED, never true.
const verdicts = "'install link','install owner','install acl','writable install'";
function aclProbe(directory) {
  const unchecked = () => failure('Journal folder not checked', 'STORE_UNCHECKED');
  if (process.platform !== 'win32' || typeof directory !== 'string') throw unchecked();
  const source = readFileSync(path.join(__dirname, 'profile-store.ps1'), 'utf8');
  const guard = source.match(/^function Assert-InstallPath\([^\n]+\{[\s\S]*?^\}/m)?.[0];
  if (!guard) throw unchecked();
  const script = `$ErrorActionPreference = 'Stop'\n${guard}\ntry { Assert-InstallPath ([Console]::In.ReadToEnd()) $true }\n` +
    `catch { if ("$_" -in ${verdicts}) { exit 4 }; throw }`;
  try {
    execFileSync(shell(), encoded(script), { input: directory, timeout: 8000, windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch (error) {
    if (error?.status === 4 && !error.signal) return false;
    throw unchecked();
  }
}

// D9 (T9c): one powershell.exe per operation costs ~1.4 s on Windows
// PowerShell 5.1. The agent is the only writer of its profiles, so a profile is
// read once and then served from memory; a failed write or a rejection drops it
// and the next read asks PowerShell again (a restart starts empty). An inbox is
// taken only when Node sees its file in the agent folder (learned from
// `journal`): ENOENT skips the call, anything else asks PowerShell, which keeps
// every check. Node never reads the inbox itself.
function cached({ store = module.exports, stat = statFile } = {}) {
  const profiles = new Map();
  let root;
  return {
    identity: () => store.identity(),
    async journal() {
      root = undefined;
      const result = await store.journal();
      const directory = result?.directory;
      if (typeof directory === 'string' && path.win32.isAbsolute(directory) && path.win32.basename(directory) === 'journal') {
        root = path.win32.dirname(directory);
      }
      return result;
    },
    async read(env) {
      if (!profiles.has(env)) profiles.set(env, JSON.stringify(await store.read(env)) ?? 'null');
      return JSON.parse(profiles.get(env));
    },
    async take(env) {
      if (root && ['production', 'training'].includes(env)) {
        try { await stat(path.win32.join(root, `${env}.inbox`)); }
        catch (error) { if (error?.code === 'ENOENT') return null; }
      }
      return store.take(env);
    },
    async write(env, value) {
      profiles.delete(env);
      const result = await store.write(env, value);
      // What a read returns after this write: the same JSON.
      if (!value?.revoked) profiles.set(env, JSON.stringify(value));
      return result;
    },
    async archive(env) {
      profiles.delete(env);
      return store.archive(env);
    },
    result: (env, value) => store.result(env, value),
  };
}

module.exports = {
  cached,
  identity: () => invoke('identity'),
  read: env => invoke('read', env),
  take: env => invoke('take', env),
  write: (env, value) => invoke('write', env, value),
  // JD-B-102: <env>.dpapi renamed to <env>.dpapi.archived-<UTC time> in the same folder (never deleted).
  archive: env => invoke('archive', env),
  // V2: <env>.link-result, plain JSON without secrets for the Link phase (service-lifecycle.ps1).
  result: (env, value) => invoke('result', env, value),
  // { directory, key }: %ProgramData%\TrazamarAgent\journal and its DPAPI-sealed key (base64).
  journal: () => invoke('journal'),
  aclProbe,
};
