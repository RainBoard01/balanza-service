'use strict';

const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

async function invoke(operation, env, value) {
  if (process.platform !== 'win32') throw Error('Service storage unavailable');
  const script = await readFile(path.join(__dirname, 'profile-store.ps1'), 'utf8');
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  const result = await new Promise((resolve, reject) => {
    const fail = () => reject(Error('Service storage unavailable'));
    const child = execFile(shell, args, { timeout: 8000, windowsHide: true, maxBuffer: 16384 },
      (error, stdout) => error ? fail() : resolve(stdout));
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify({ operation, env, value }));
  });
  try { return JSON.parse(result); }
  catch { throw Error('Invalid service storage response'); }
}

module.exports = {
  identity: () => invoke('identity'),
  read: env => invoke('read', env),
  take: env => invoke('take', env),
  write: (env, value) => invoke('write', env, value),
};
