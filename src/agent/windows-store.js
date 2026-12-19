'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const shell = () => path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const encoded = script => ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
  Buffer.from(script, 'utf16le').toString('base64')];

// T9a: profile-store.ps1 answers exit 0 and exactly one JSON value (`null`
// for a missing profile or inbox). Anything else fails closed with a code the
// agent logs (index.js `agent.state` reason=store); stdout itself is never logged.
const failure = (message, code) => Object.assign(Error(message), { code });
// D7 (T9b): exit 3, %ProgramData%\TrazamarAgent is missing; exit 4, it is unsafe.
const exits = new Map([[3, 'STORE_MISSING'], [4, 'STORE_UNSAFE']]);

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
// Synchronous (startup only, in the agent's thread); any doubt is false.
function aclProbe(directory) {
  if (process.platform !== 'win32' || typeof directory !== 'string') return false;
  const source = readFileSync(path.join(__dirname, 'profile-store.ps1'), 'utf8');
  const guard = source.match(/^function Assert-InstallPath\([^\n]+\{[\s\S]*?^\}/m)?.[0];
  if (!guard) return false;
  const script = `$ErrorActionPreference = 'Stop'\n${guard}\nAssert-InstallPath ([Console]::In.ReadToEnd()) $true`;
  try {
    execFileSync(shell(), encoded(script), { input: directory, timeout: 8000, windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch { return false; }
}

module.exports = {
  identity: () => invoke('identity'),
  read: env => invoke('read', env),
  take: env => invoke('take', env),
  write: (env, value) => invoke('write', env, value),
  // { directory, key }: %ProgramData%\TrazamarAgent\journal and its DPAPI-sealed key (base64).
  journal: () => invoke('journal'),
  aclProbe,
};
