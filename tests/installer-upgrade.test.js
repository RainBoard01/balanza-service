const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname, '../build', name), 'utf8');
const iss = read('installer.iss');
const build = read('build-installer.ps1');
const ci = read('../.github/workflows/build-installer.yml');
assert.ok(fs.existsSync(path.join(__dirname, '../build/service-lifecycle.ps1')), 'CI needs the tracked lifecycle script');
const lifecycle = read('service-lifecycle.ps1');
const decisionsOf = () => lifecycle.match(/# Begin lifecycle decisions([\s\S]*?)# End lifecycle decisions/)[1];
const adaptersOf = () => lifecycle.match(/# Begin security adapters([\s\S]*?)# End security adapters/)[1];
// Service adapters (SCM, CIM, sockets) sit before the security adapters; neither is part of the decision block.
const serviceOf = () => lifecycle.match(/# Begin service adapters([\s\S]*?)# End service adapters/)[1];
const readDoc = () => fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');


test('lifecycle helper is extractable by Inno and the installed copy remains', () => {
	const entries = iss.split(/\r?\n/).filter(line => line.startsWith('Source: "service-lifecycle.ps1"'));
	assert.equal(entries.filter(line => /Flags: dontcopy\b/.test(line)).length, 1);
	assert.equal(entries.filter(line => line.includes('DestDir: "{app}"') && !line.includes('dontcopy')).length, 1);
});

test('existing AppId is unchanged; the «Configurar» shortcut keeps its name and now runs the launcher (U1c)', () => {
	assert.match(iss, /AppId=\{\{B4L4NZ4-S3RV-D1PR-0M4R-000000000001\}\r?\n/);
	assert.ok(iss.includes('Name: "{group}\\Configurar {#MyAppName}"; Filename: "{sys}\\WindowsPowerShell\\v1.0\\powershell.exe"'));
	const doc = fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');
	for (const text of ['AppId', 'Configurar', 'e5b848d', '14/14', 'v1.1.0', 'pendiente', 'SHA completos']) assert.ok(doc.includes(text), text);
});

test('ACL policy is the profile-store allowlist (trusted owners, unsafe write mask, InheritOnly skipped)', () => {
	const store = fs.readFileSync(path.join(__dirname, '../src/agent/profile-store.ps1'), 'utf8');
	const trustedInstaller = store.match(/S-1-5-80-[0-9-]+/)[0];
	for (const sid of ['S-1-5-18', 'S-1-5-32-544', trustedInstaller]) assert.ok(lifecycle.includes(sid), sid);
	assert.ok(lifecycle.includes('0x500D0156') && lifecycle.includes('0x1301BF'));
	assert.match(lifecycle, /PropagationFlags -band 2\) \{ continue/);
	assert.match(lifecycle, /\$RootSddl = 'D:PAI\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)\(A;OICI;0x1200a9;;;BU\)'/);
	assert.doesNotMatch(lifecycle, /\$broad|S-1-5-11/);
});

test('decision block passes the PowerShell mock guard (PowerShell -match is case-insensitive)', () => {
	const block = lifecycle.match(/# Begin lifecycle decisions([\s\S]*?)# End lifecycle decisions/)[1];
	assert.ok(block.length > 1000);
	assert.doesNotMatch(block, /Get-Service|\.exe" @|HKLM:|& |Start-Process/i);
});

test('Prepare migrates unless the marker, safe tree and no links allow an in-place upgrade; nothing is hardened in place', () => {
	assert.match(lifecycle, /Assert-Registration \$Root[\s\S]+Open-BackupDir \$BackupDir[\s\S]+Resolve-PendingMigration \$Root \$BackupDir[\s\S]+Test-FastPath \$Root \$sid \$BackupDir\)\) \{ return Invoke-Migration[\s\S]+Backup-InstallFiles[\s\S]+Stop-ForPhase \$Phase/);
	assert.match(lifecycle, /function Test-FastPath[\s\S]+Test-MarkerMatch[\s\S]+Assert-NoLinks \$Root\s+Assert-SafeTree \$Root \$ServiceSid/);
	assert.match(lifecycle, /function Test-MarkerMatch[\s\S]+\$marker\[0\] -eq \$id\.Key -and \$marker\[1\] -ieq \$Root -and \$id\.Final -ieq \$Root/);
	assert.match(lifecycle, /\$BackupDir = \(Join-Path \$env:ProgramData 'BalanzaService-backup'\)/);
	// D-01: every create is CreateDirectoryW through one strict adapter; an existing name is never adopted.
	assert.equal((lifecycle.match(/CreateDirectoryW\(/g) || []).length, 2);
	assert.doesNotMatch(lifecycle, /Directory\]::CreateDirectory\([^)]*,|New-Item -ItemType Directory -Path \$Root/);
	assert.match(lifecycle, /if \(\$result\) \{ throw "create failed \$result" \}/);
	// Item 7: the in-place hardening path is gone.
	assert.doesNotMatch(lifecycle, /icacls|Protect-Install|Protect-AndVerify|Invoke-Icacls|Backup-InstallAcl|Restore-InstallAcl|SetAccessControl|Stop-Lifecycle 26/i);
	assert.doesNotMatch(lifecycle, /Set-Acl|Everyone|S-1-1-0|-Recurse/);
	// Remove-Item only deletes a single state file or one node of the reparse-refusing walker.
	assert.doesNotMatch(lifecycle, /Copy-Item/);
	assert.equal((lifecycle.match(/Remove-Item/g) || []).length, 2);
});

test('an unverifiable or un-undoable root never starts: sc.exe disables it, nothing starts, the next Prepare recovers (B1, A1, A2, A4)', () => {
	const decisions = decisionsOf();
	const disabled = decisions.match(/function Stop-Disabled[\s\S]+?\n\}\n/)[0];
	assert.match(disabled, /Disable-ServiceStart[\s\S]+DISABLE FAILED[\s\S]+Stop-Lifecycle 30/);
	assert.doesNotMatch(disabled, /Invoke-Nssm|start BalanzaService/);
	assert.match(serviceOf(), /function Disable-ServiceStart \{\s+& "\$env:SystemRoot\\System32\\sc\.exe" config BalanzaService start= disabled/);
	assert.match(serviceOf(), /function Enable-ServiceStart \{\s+& "\$env:SystemRoot\\System32\\sc\.exe" config BalanzaService start= auto/);
	const undo = decisions.match(/function Undo-Migration[\s\S]+?\n\}\n/)[0];
	assert.match(undo, /Test-MarkerMatch \$Root \$BackupDir[\s\S]+previous tree not found, see \$BackupDir\\intent\.txt[\s\S]+Restore-ServiceStart \$Root \$intent\.Key[\s\S]+catch \{ Stop-Disabled/);
	assert.doesNotMatch(undo, /Stop-Lifecycle 30|Invoke-Nssm/);
	assert.match(decisions, /function Restore-Previous[\s\S]+catch \{ if \(\(Get-FailureCode \$_\) -notin 30, 42\) \{ Stop-Disabled 'rollback failed' \}; throw \}\s+try \{ Invoke-Nssm start BalanzaService; Confirm-Running \}\s+catch \{\s+Write-LifecycleLog "START failed[\s\S]+if \(\$undone -ne 'kept'\) \{ Stop-Lifecycle 40[\s\S]+Read-ServiceStatus[\s\S]+\{ 41 \} else \{ 43 \}/);
	assert.match(decisions, /function Restore-ServiceStart[\s\S]+-ne 'Disabled'[\s\S]+\$found\.Key -ne \$Identity[\s\S]+Enable-ServiceStart/);
	assert.match(decisions, /function Resolve-PendingMigration[\s\S]+Phase -eq 'healthy' -and \(Test-MarkerMatch[\s\S]+Complete-Migration[\s\S]+Read-ServiceStatus\) -eq 'Running'\) \{ Stop-ForPhase 'Prepare' \}[\s\S]+Undo-Migration[\s\S]+DisableFailed\) \{ Stop-Lifecycle 44[\s\S]+Stop-Lifecycle 42/);
	assert.match(decisions, /function Restore-MarkedServiceStart[\s\S]+-ne 'Disabled'\) \{ return \}[\s\S]+\$marker\[1\] -ieq \$Root\) \{ Restore-ServiceStart \$Root \$marker\[0\] \}/);
	assert.doesNotMatch(decisions, /Restore-ServiceStart \$Root \(Read-NodeIdentity/);
	assert.match(decisions, /function Stop-Disabled[\s\S]+\$script:DisableFailed = \$false[\s\S]+\$script:DisableFailed = \$true/);
	assert.match(decisions, /function Undo-Migration[\s\S]+return 'kept'[\s\S]+return 'restored'/);
	assert.match(decisions, /function Open-BackupDir[\s\S]+LC\$\(Get-FailureCode \$_\) backup folder \$Dir"; throw/);
	assert.match(adaptersOf(), /result == 123 \|\| result == 87 \|\| result == 161\) result = RenameTo\(handle, @"\\\?\?\\" \+ newPath\)/);
	const message = code => iss.match(new RegExp('\\n    ' + code + ': Result := ([^\\n]+)'))[1];
	assert.ok(/deshabilit/.test(message(30)) && !/inicie/i.test(message(30)) && message(30).includes('intent.txt'));
	for (const code of [20, 27]) assert.ok(message(code).includes('%ProgramData%\\BalanzaService-backup') && /administrador/.test(message(code)), String(code));
	const mock = fs.readFileSync(path.join(__dirname, 'installer-upgrade.test.ps1'), 'utf8');
	for (const text of ['move-back,move-back,disable', "$moveBackResult = 183", "$startMode -ne 'Disabled'", 'bverify,write-intent,verify,files,verify,publish,stop,stopped', "'bverify,disable'", 'LC20 backup folder C:']) assert.ok(mock.includes(text), text);
	for (const text of ['sc config BalanzaService start= disabled', 'DISABLE FAILED', 'intent.txt', 'start= auto', '161', 'la carpeta nombrada en el registro']) assert.ok(readDoc().includes(text), text);
	assert.doesNotMatch(readDoc(), /tras endurecer y verificar/);
});

test('recovery codes (AG-04d): 40 keeps start=auto, 41 keeps the marked new root, 42 means still running; healthy gates the commit', () => {
	const decisions = decisionsOf();
	const restore = decisions.match(/function Restore-Previous[\s\S]+?\n\}\n/)[0];
	assert.ok(restore.indexOf('Stop-Disabled') < restore.indexOf('Stop-Lifecycle 40'));
	assert.doesNotMatch(restore.split('Invoke-Nssm start')[1], /Stop-Disabled|Disable-ServiceStart/);
	assert.match(decisions, /function Set-MigrationPhase[\s\S]+function Complete-Migration[^\n]+'committed'/);
	const upgrade = decisions.match(/if \(\$Phase -eq 'Upgrade'\) \{[\s\S]+?\n    \}\n/)[0];
	assert.ok(upgrade.indexOf('Restore-MarkedServiceStart') < upgrade.indexOf('Invoke-Nssm start') && upgrade.indexOf('Confirm-Healthy') < upgrade.indexOf("'healthy'"));
	const message = code => iss.match(new RegExp('\\n    ' + code + ': Result := ([^\\n]+)'))[1];
	assert.ok(/se conserva/.test(message(40)) && /no se pudo restaurar/.test(message(41)) && /esta en ejecucion/.test(message(41)) && /sigue en ejecucion/.test(message(42)) && !/no se inicio/.test(message(42)));
	assert.ok(/NO esta en ejecucion/.test(message(43)) && /NO se pudo deshabilitar/.test(message(44)) && /de inmediato/.test(message(44)));
	assert.match(iss, /\(Result = 29\) or \(Result = 30\) or \(Result = 40\) or \(Result = 41\) or \(Result = 43\)/);
	const mock = fs.readFileSync(path.join(__dirname, 'installer-upgrade.test.ps1'), 'utf8');
	for (const text of ["'healthy,committed'", 'Check Upgrade 40', 'Check Rollback 41', 'Check Upgrade 41', "Check Prepare 42", "Check Rollback 43", "Check Prepare 44", "$startMode = 'Disabled'; Check Upgrade 0 'verify,enable,set,set,set,start"]) assert.ok(mock.includes(text), text);
	for (const text of ['código 40', 'código 41', 'código 42', 'código 43', 'código 44', "fase `healthy`", 'start=auto']) assert.ok(readDoc().includes(text), text);
});

test('migration pins the root, checks config.json on one handle, writes the intent before the rename, then recreates strictly', () => {
	const migration = decisionsOf().match(/function Invoke-Migration[\s\S]+?\n\}\n/)[0];
	assert.match(migration, /Open-PinnedRoot[\s\S]+Read-PinnedIdentity[\s\S]+Stop-Lifecycle 21[\s\S]+Read-ConfigBytes[\s\S]+Stop-Lifecycle 37[\s\S]+Assert-ConfigJson[\s\S]+Write-Intent[\s\S]+Stop-ForPhase 'Prepare'[\s\S]+Move-Pinned[\s\S]+Resume-AfterFailedStop 35[\s\S]+New-ProtectedRoot[\s\S]+New-ProtectedTree[\s\S]+Write-NewFile[\s\S]+Assert-SafeTree[\s\S]+Write-RootMarker[\s\S]+Undo-Migration[\s\S]+36[\s\S]+38[\s\S]+return 11/);
	assert.doesNotMatch(migration, /logs/i);
	const adapters = adaptersOf();
	for (const token of ['flags | 0x00200000', 'SetFileInformationByHandle', 'GetFinalPathNameByHandleW', 'ConvertStringSecurityDescriptorToSecurityDescriptorW',
		'id.Links != 1', 'file too large', '[IO.FileMode]::CreateNew', '[IO.FileShare]::None', 'StringComparison.OrdinalIgnoreCase', '65536', "'O:BA'", '0x1301bf']) assert.ok(adapters.includes(token), token);
	assert.match(adapters, /public static byte\[\] ReadSmallFile\(string path, string expectedFinal, int limit\)[\s\S]+Open\(path, 0x80000000u, 1, 0\)/);
	assert.match(adapters, /forRename \? 0x10080u : 0x80u, 7, 0x02000000[\s\S]+function Open-PinnedDirectory/);
	assert.doesNotMatch(adapters.match(/@'[\s\S]+?\n'@/)[0], /\$"|nameof|\?\.|=>|out var/);
});

test('rollback and recovery: the previous tree comes back by FileId, whatever holds the name moves aside, nothing is deleted', () => {
	const undo = decisionsOf().match(/function Undo-Migration[\s\S]+?\n\}\n/)[0];
	assert.match(undo, /Phase -eq 'committed'[\s\S]+\$current\.Key -eq \$intent\.Key[\s\S]+\$previous\.Key -eq \$intent\.Key[\s\S]+Move-WithRetry \$Root "\$Root\.new-[\s\S]+Move-WithRetry \$old \$Root \$intent\.Key[\s\S]+marker\.txt[\s\S]+intent\.txt[\s\S]+Stop-Disabled/);
	assert.doesNotMatch(undo, /Remove-Item|Remove-TreeNoLinks|Copy-/);
	assert.match(decisionsOf(), /function Restore-Previous[\s\S]+Stop-ServiceForRollback[\s\S]+Undo-Migration[\s\S]+Test-FastPath[\s\S]+Restore-InstallFiles[\s\S]+Stop-Disabled[\s\S]+Invoke-Nssm start BalanzaService; Confirm-Running[\s\S]+Stop-Lifecycle 40/);
	// Recursive file operations exist only as the walkers, which refuse a reparse point and never descend into it.
	for (const walker of ['Copy-TreeNoLinks', 'Remove-TreeNoLinks']) {
		const body = adaptersOf().match(new RegExp('function ' + walker + '[\\s\\S]+?\\n\\}\\n'))[0];
		assert.match(body, /ReparsePoint\) \{ throw "link/);
	}
	assert.match(iss, /Migrated := Code = 11;\s+Prepared := \(Code = 0\) or Migrated;/);
	assert.match(iss, /function IsInPlacePrepared\(\): Boolean;\s+begin\s+Result := Prepared and not Migrated;/);
});

test('every failure class has a distinct code, a Spanish installer message and a log line', () => {
	for (const code of [20, 21, 22, 23, 25, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38]) {
		if (code === 31) { assert.ok(iss.includes('Result := 31') && iss.includes('    31: Result :='), 'hash code'); continue; }
		assert.match(lifecycle, new RegExp(code === 36 || code === 38 ? '\\{ ' + code + ' \\}' : code === 33 ? '\\[int\\]\\$Code = 33' : '(Stop-Lifecycle|Resume-AfterFailedStop) ' + code + '\\b'), 'lifecycle ' + code);
		assert.ok(new RegExp('\\n    ' + code + ': Result :=').test(iss), 'message ' + code);
	}
	assert.ok(iss.includes('    24: Result :=') && lifecycle.includes('TimeoutException'));
	assert.match(lifecycle, /\^LC\(\[0-9\]\{2\}\)\$/);
	assert.match(iss, /-LogPath "' \+ LifecycleLog\(\) \+ '"'/);
	assert.match(iss, /LoadStringsFromFile\(LifecycleLog\(\), Lines\)/);
	assert.match(iss, /Code := RunLifecycle\(Phase\);\s+if Code <> 0 then\s+RaiseException\(LifecycleMessage\(Code\)\)/);
	assert.match(iss, /Code := RunLifecycle\('Uninstall'\);\s+if Code <> 0 then\s+RaiseException\(LifecycleMessage\(Code\)\)/);
	assert.doesNotMatch(lifecycle, /(Password|Credential|ObjectName\s*\$|\$account\)? *\|)/);
	assert.ok(!iss.includes('    26: Result :=') && !lifecycle.includes('Stop-Lifecycle 26'), 'code 26 is retired');
	assert.match(iss, /35: Result := [^\n]*cierre ventanas o programas que usan la carpeta/);
});

test('real ACL test is confined to a fresh TEMP folder and never touches services or the registry', () => {
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /Join-Path \$env:TEMP/);
	assert.doesNotMatch(real, /HKLM:|Get-Service|New-Service|(Start|Stop)-Service\b|sc\.exe|C:\\BalanzaService/i);
	for (const marker of ['service adapters', 'security adapters', 'lifecycle decisions']) assert.ok(real.includes(marker), marker);
	assert.match(real, /SKIP/);
	assert.match(real, /function Remove-Link[\s\S]+File\]::Delete/);
	assert.doesNotMatch(real, /try \{ \[IO\.Directory\]::Delete\(\$link\)/);
});

test('docs state the ACL, the marker fast path, the migration, recovery, residual risks and manual cleanup', () => {
	const doc = fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');
	for (const text of ['D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)', 'BalanzaService-backup', 'Authenticated Users', 'InstallDelete', 'IsInPlacePrepared',
		'logger.js', 'Configurar', 'reiniciar-servicio.cmd', 'installer-acl-real.test.ps1', 'marker.txt', 'intent.txt', 'FileId', '.old-<guid>', '.new-<guid>', 'CreateDirectoryW',
		'«Ver Logs» empieza vacío', 'cierre ventanas o programas que usan la carpeta', 'Limpieza manual', 'R-01', 'R-02', 'R-03', 'R-04', 'R-05', 'R-06', 'R1 (juez A)', 'reiniciar la estación',
		'código 26 está retirado', 'HEALTH probe failed', '$RemovalAttempts', 'HARDLINK-TOCTOU-v1']) assert.ok(doc.includes(text), text);
	assert.doesNotMatch(doc, /Riesgo conocido \(pendiente\)|\/save|\/restore/);
});

const releaseJob = '\n   release:\n      name: Publish Installer';

test('CI keeps the token read-only, drops stale restart staging and publishes from a scoped job', () => {
	assert.ok(!ci.includes('reiniciar-servicio'));
	assert.match(ci, /\npermissions:\n\s+contents: read\n/);
	assert.match(ci, /actions\/checkout@[0-9a-f]{40} # v4\n\s+with:\n\s+persist-credentials: false/);
	assert.equal(ci.match(/contents: write/g)?.length, 1);
	assert.ok(ci.indexOf('contents: write') > ci.indexOf(releaseJob));
	assert.ok(ci.split(releaseJob)[0].indexOf('action-gh-release') < 0);
	assert.match(ci.split(releaseJob)[1], /if: github\.event_name == 'release'[\s\S]+download-artifact@[0-9a-f]{40}[\s\S]+action-gh-release@[0-9a-f]{40}/);
});

test('both builds verify the pinned archive and vendor binary before staging', () => {
	for (const source of [build, ci]) {
		assert.ok(source.includes('verify-artifacts.ps1'));
		assert.ok(!/SkipDownloads|Expand-Archive|Invoke-WebRequest|Copy-Item .*nssm\.exe/.test(source));
	}
	const verify = read('verify-artifacts.ps1');
	assert.match(verify, /Get-FileHash .*SHA256/);
	assert.match(verify, /e5b861814a97e28ae7ac06a34e88fd5e0565b447d270c26e20b5ef60bf0aaaf9/);
	assert.match(verify, /f689ee9af94b00e9e3f0bb072b34caaf207f32dcb4f5782fc9ca351df9a06c97/);
	assert.match(verify, /Invoke-WebRequest[\s\S]+Assert-Artifact .*Node[\s\S]+Assert-Artifact .*Nssm[\s\S]+Expand-Archive[\s\S]+Copy-Item/);
});

test('one validated version include; CI event values are data, not shell code', () => {
	assert.ok(iss.includes('#include "staging\\version.iss"'));
	assert.ok(!ci.includes('Set-Content') && !ci.includes("default: '1.0.0'"));
	assert.match(ci, /RELEASE_TAG: .*github.event.release.tag_name/);
	assert.match(ci, /MANUAL_VERSION: .*inputs.version/);
	assert.ok(!ci.split('\n').some(line => /^\s+\$\w+ = .*\$\{\{/.test(line)));
	assert.match(read('verify-artifacts.ps1'), /package\.json[\s\S]+ConvertFrom-Json[\s\S]+MyAppVersion/);
});


test('existing service: validate registered paths before stopping, never reinstall on upgrade', () => {
	assert.match(lifecycle, /Assert-Registration \$Root[\s\S]+Stop-ForPhase \$Phase/);
	for (const key of ['ImagePath', 'Application', 'AppDirectory']) assert.ok(lifecycle.includes(key));
	assert.match(lifecycle, /GetFullPath/);
	assert.match(lifecycle, /if \(\$Phase -eq 'Fresh'\) \{\s+Invoke-Nssm install/);
	assert.doesNotMatch(iss, /everyone-full|\[UninstallRun\]|Parameters: "(?:install|set|start|remove)/i);
});

test('only missing permits fresh; stop, start, removal and command failures checked', () => {
	assert.match(lifecycle, /1060/);
	assert.match(lifecycle, /if \(\$LASTEXITCODE -ne 0\) \{ throw/);
	assert.match(lifecycle, /WaitForStatus\(\$Status/);
	assert.match(lifecycle, /Wait-Service 'Stopped'/);
	assert.match(lifecycle, /function Confirm-Running \{ Wait-Service 'Running' \}/);
	assert.match(lifecycle, /Invoke-Nssm remove BalanzaService confirm\s+Confirm-Removed/);
	assert.match(iss, /PrepareToInstall[\s\S]+RunLifecycle\('Prepare'\)[\s\S]+FreshInstall := Code = 10/);
});

test('local and CI installers use the same tracked lifecycle and restart scripts', () => {
	for (const file of ['service-lifecycle.ps1', 'reiniciar-servicio.cmd']) {
		assert.ok(iss.includes('Source: "' + file + '"; DestDir: "{app}"'));
		assert.ok(!iss.includes('Source: "staging\\' + file + '"'));
	}
	assert.doesNotMatch(build, /\$restartContent|\$lifecycle/);
});

test('manual restart accepts stopped, rejects errors and verifies running', () => {
	const cmd = read('reiniciar-servicio.cmd');
	// U1c: the script runs the launcher, which verifies the helper hash and elevates (tests/launcher-elevation.test.*).
	assert.match(cmd, /lanzador\.ps1" -Accion Reiniciar\r?\nexit \/b %errorlevel%/);
	assert.match(lifecycle, /'Restart'[\s\S]+Stop-RegisteredService[\s\S]+Invoke-Nssm start BalanzaService\s+Confirm-Running/);
	assert.match(lifecycle, /'Running','Paused'[\s\S]+'Stopped','StopPending'/);
});

test('station config.json is never overwritten by construction: the default is staged outside staging\\app and installed by name on fresh installs only', () => {
	assert.match(build, /Copy-Item \(Join-Path \$ROOT_DIR "config\.json"\) \(Join-Path \$BUILD_DIR "config\.default\.json"\)\s+if \(Test-Path -LiteralPath \(Join-Path \$appDir "config\.json"\)\) \{ throw/);
	assert.doesNotMatch(build, /\$appDir "config\.json"\)\s*$/m);
	assert.match(ci, /Copy-Item "config\.json" "build\\staging\\config\.default\.json"\s+if \(Test-Path "build\\staging\\app\\config\.json"\) \{ throw/);
	assert.match(read('verify-artifacts.ps1'), /'version\.iss','config\.default\.json'/);
	const files = iss.split(/\r?\n/).filter(line => /^Source: "staging\\(app\\\*|config\.default\.json)"/.test(line));
	assert.equal(files.length, 2);
	assert.ok(iss.includes('Source: "staging\\config.default.json"; DestDir: "{app}\\app"; DestName: "config.json"; Flags: onlyifdoesntexist; Check: IsFreshInstall'));
	assert.ok(!iss.includes('Source: "staging\\app\\config.json"'));
	for (const [fresh, existing, expected] of [[true, false, 1], [true, true, 0], [false, true, 0], [false, false, 0]]) {
		const copies = files.filter(line => !line.includes('Excludes: "\\config.json"') &&
			(fresh || !line.includes('Check: IsFreshInstall')) && (!existing || !line.includes('onlyifdoesntexist')));
		assert.equal(copies.length, expected);
	}
	assert.ok(readDoc().includes('config.default.json'));
});

test('{app} is validated before any elevated Exec: no quote, percent sign or control character (code 39)', () => {
	const safe = iss.match(/function IsSafeAppDir\(\): Boolean;[\s\S]+?\nend;/)[0];
	assert.match(safe, /ExpandConstant\('\{app\}'\)[\s\S]+Dir\[I\] = '"'\) or \(Dir\[I\] = '%'\) or \(Ord\(Dir\[I\]\) < 32\)/);
	const run = iss.match(/function RunLifecycle\(Phase: String\): Integer;[\s\S]+?\nend;/)[0];
	assert.ok(run.indexOf('IsSafeAppDir()') > 0 && run.indexOf('IsSafeAppDir()') < run.indexOf('Exec('));
	assert.match(run, /not IsSafeAppDir\(\) then\s+begin\s+Result := 39;\s+Exit;/);
	assert.ok(iss.indexOf('function IsSafeAppDir') < iss.indexOf('function RunLifecycle'));
	assert.match(iss, /\n    39: Result := 'La carpeta de instalacion contiene comillas/);
});

test('the log line shown to the user is only an LC<code> <detail> line; docs say so', () => {
	assert.match(iss, /function IsLifecycleLine\(Line: String\): Boolean;[\s\S]+Copy\(Line, 1, 2\) <> 'LC'[\s\S]+Result := Line\[I\] = ' '/);
	assert.match(iss, /if IsLifecycleLine\(Lines\[GetArrayLength\(Lines\) - 1\]\) then\s+Result := Result \+ #13#10 \+ Lines\[GetArrayLength\(Lines\) - 1\];/);
	assert.doesNotMatch(iss, /\n    Result := Result \+ #13#10 \+ Lines/);
	assert.ok(readDoc().includes('solo se muestra si es una línea `LC<código> <detalle>`'));
});

test('real NSSM 2.24 registration is <root>\\nssm.exe with no arguments; any other ImagePath fails closed with 22', () => {
	const check = decisionsOf().match(/function Assert-Registration[\s\S]+?\n\}\n/)[0];
	assert.match(check, /\$raw -replace '\^"\(\[\^"\]\+\)"\$', '\$1'/);
	assert.doesNotMatch(check, /Split|-split|\.Split\(|\[0\]/);
	// Same normalisation as the helper, applied to the real unquoted form and to argument-carrying forms.
	const accepts = (raw, leaf = 'nssm.exe') => raw.replace(/^"([^"]+)"$/, '$1').toLowerCase().replace(/\\$/, '') === ('c:\\balanza\\' + leaf);
	assert.ok(accepts('C:\\Balanza\\nssm.exe') && accepts('"C:\\Balanza\\nssm.exe"'));
	assert.ok(!accepts('C:\\Balanza\\nssm.exe BalanzaService') && !accepts('"C:\\Balanza\\nssm.exe" BalanzaService'));
	const mock = fs.readFileSync(path.join(__dirname, 'installer-upgrade.test.ps1'), 'utf8');
	assert.match(mock, /\$paths\.ImagePath = 'C:\\Scale\\nssm\.exe'; Check Prepare 0/);
	assert.match(mock, /\$paths\.ImagePath = 'C:\\Scale\\nssm\.exe BalanzaService'; Check Prepare 22 ''/);
	for (const text of ['sin argumentos', 'sonda de la estación 2026-12-12', 'src/agent/profile-store.ps1', 'falla cerrado con el código 22']) assert.ok(readDoc().includes(text), text);
});

test('fresh NSSM defaults and optional wizard retained; uninstall still removes service', () => {
	// 9 registration settings in Fresh plus the one Set-StopWindow line (T8b).
	assert.equal(lifecycle.match(/Invoke-Nssm set /g)?.length, 10);
	assert.match(iss, /config-wizard.html.*unchecked; Check: IsFreshInstall/);
	assert.match(lifecycle, /Invoke-Nssm remove BalanzaService confirm/);
});

test('every action is pinned to a full commit SHA with its tag as a comment', () => {
	const uses = ci.split(/\r?\n/).filter(line => /^\s+uses:/.test(line));
	assert.equal(uses.length, 6);
	for (const line of uses) assert.match(line, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/, line);
});

test('binary backup precedes the stop; failed start rolls back, restarts and confirms Running', () => {
	assert.match(lifecycle, /ValidateSet\('Prepare','Fresh','Upgrade','Uninstall','Restart','Rollback','Link'\)/);
	assert.match(lifecycle, /Backup-InstallFiles \$Root \$BackupDir\s+Assert-SafeTree \(Join-Path \$BackupDir 'files\.new'\) ''\s+Publish-InstallBackup \$BackupDir\s+\} catch \{ Stop-Lifecycle 27[\s\S]+Stop-ForPhase \$Phase/);
	for (const item of ['node.exe', 'nssm.exe', 'service-lifecycle.ps1', 'app\\src', 'app\\node_modules', 'READY']) assert.ok(lifecycle.includes(item), item);
	assert.match(lifecycle, /function Restore-Previous[\s\S]+Stop-ServiceForRollback[\s\S]+Restore-InstallFiles[\s\S]+Stop-Disabled[\s\S]+Invoke-Nssm start BalanzaService; Confirm-Running[\s\S]+Stop-Lifecycle 40/);
	assert.match(lifecycle, /\$Phase -eq 'Upgrade'[\s\S]+Restore-Previous[\s\S]+Stop-Lifecycle 29/);
	assert.match(lifecycle, /\$Phase -eq 'Rollback'\) \{ Restore-Previous/);
	assert.match(iss, /procedure DeinitializeSetup\(\);[\s\S]+Prepared and not Completed[\s\S]+RunLifecycle\('Rollback'\)/);
	assert.match(iss, /Completed := True/);
	const deletes = iss.split('[InstallDelete]')[1].split(/^\[/m)[0];
	for (const dir of ['app\\src', 'app\\node_modules']) assert.match(deletes, new RegExp('Name: "\\{app\\}\\\\' + dir.replace('\\', '\\\\') + '"; Check: IsInPlacePrepared'));
	assert.doesNotMatch(deletes, /Check: IsPrepared/);
});

test('Inno 6 event prototypes: DeinitializeSetup is a procedure; no other event returns a wrong type', () => {
	const code = iss.split('[Code]')[1];
	assert.match(code, /^procedure DeinitializeSetup\(\);/m);
	assert.doesNotMatch(code, /function DeinitializeSetup/);
	const deinit = code.split('procedure DeinitializeSetup();')[1].split(/^end;/m)[0];
	assert.doesNotMatch(deinit, /Result/);
	assert.match(code, /^function PrepareToInstall\(var NeedsRestart: Boolean\): String;/m);
	assert.match(code, /^procedure CurStepChanged\(CurStep: TSetupStep\);/m);
	assert.match(code, /^procedure CurUninstallStepChanged\(CurUninstallStep: TUninstallStep\);/m);
	assert.doesNotMatch(code, /InitializeUninstall|InitializeSetup|DeinitializeUninstall/);
});

test('uninstall refuses a lifecycle helper whose SHA-256 differs from the compiled one', () => {
	assert.match(iss, /#define LifecycleSha256 GetSHA256OfFile\(SourcePath \+ "service-lifecycle\.ps1"\)/);
	assert.match(iss, /IsUninstaller[\s\S]+SameText\(GetSHA256OfFile\(Script\), '\{#LifecycleSha256\}'\)[\s\S]+Result := 31/);
});

test('build output has no nonexistent uninstall icon and consistent step labels', () => {
	assert.doesNotMatch(iss, /favicon/);
	const labels = [...build.matchAll(/\[(\d)\/(\d)\]/g)].map(m => m[1] + '/' + m[2]);
	assert.deepEqual(labels, ['1/5', '2/5', '3/5', '4/5', '5/5']);
});

test('docs cover NSSM provenance, rollback ordering, helper hash and npm-installed stations', () => {
	const doc = fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');
	for (const text of ['nssm-2.24', '727d1e42275c605e0f04aba98095c38a8e1e46def453cdffce42869428aa6743', 'install-service', 'node-windows',
		'GetSHA256OfFile', 'U1c', 'enlaces físicos', 'código 32', 'ssInstall', 'files\\READY', 'Rollback']) assert.ok(doc.includes(text), text);
});

test('install root guard runs before any ACL read: drive, UNC and system roots are refused with 32', () => {
	const decisions = lifecycle.match(/# Begin lifecycle decisions([\s\S]*?)# End lifecycle decisions/)[1];
	assert.match(decisions, /function Get-InstallRoot[\s\S]+\^\[A-Za-z\]:\\\\\[\^\\\\\][\s\S]+Stop-Lifecycle 32/);
	assert.match(decisions, /function Invoke-Lifecycle[^\n]*\n\s+\$Root = Get-InstallRoot \$Root\n\s+\$exists = Test-RegisteredService/);
	for (const fn of ['Assert-Registration', 'Initialize-FreshRoot']) {
		assert.match(decisions, new RegExp('function ' + fn + '\\([^\\n]*\\{\\n\\s+(\\$Root = |\\$null = )Get-InstallRoot \\$Root'), fn);
	}
	// Raw GetFullPath(...).TrimEnd turns 'C:\' into 'C:' (cwd-relative): only Get-FullRoot, the guard and the registered-path
	// comparison in Assert-Registration may use it.
	assert.equal((lifecycle.match(/GetFullPath\([^)]*\)\.TrimEnd/g) || []).length, 3);
	assert.match(lifecycle, /function Get-FullRoot[\s\S]+Invalid install root/);
});

test('hard links inside the tree are refused with 21 before any hardening', () => {
	const decisions = lifecycle.match(/# Begin lifecycle decisions([\s\S]*?)# End lifecycle decisions/)[1];
	const adapters = lifecycle.match(/# Begin security adapters([\s\S]*?)# End security adapters/)[1];
	assert.match(decisions, /function Assert-NoLinks[\s\S]+Read-HardLinkedPaths[\s\S]+Stop-Lifecycle 21/);
	assert.doesNotMatch(decisions, /Add-Type|DllImport/);
	for (const token of ['GetFileInformationByHandle', 'Add-Type', '0x02000000', '0x00200000', 'function Read-HardLinkedPaths']) assert.ok(adapters.includes(token), token);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /mklink \/H/);
	assert.match(real, /Expect-Code 21 \{ Assert-NoLinks/);
});

test('parts absent at baseline are optional: READY is a manifest and restore removes what the upgrade added', () => {
	const adapters = lifecycle.match(/# Begin security adapters([\s\S]*?)# End security adapters/)[1];
	assert.match(adapters, /\$OptionalParts = 'service-lifecycle\.ps1'/);
	assert.match(adapters, /function Backup-InstallFiles[\s\S]+\$part -in \$OptionalParts\) \{ continue \}[\s\S]+Set-Content -LiteralPath "\$stage\\READY" -Value \$done/);
	assert.match(adapters, /function Restore-InstallFiles[\s\S]+Incomplete binary backup[\s\S]+Remove-TreeNoLinks "\$Root\\\$part"/);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /Baseline layout[\s\S]+Save-Backup[\s\S]+READY[\s\S]+Restore-InstallFiles[\s\S]+helper absent/i);
	assert.match(real, /required part missing fails closed/i);
});

test('Prepare that cannot stop the service resumes it with nothing moved: 33 resumed, 34 unconfirmed; the stop error is logged first', () => {
	const decisions = decisionsOf();
	assert.match(decisions, /function Stop-ForPhase[\s\S]+\$Phase -eq 'Prepare' -and \(Get-FailureCode \$stopError\) -ne 23\) \{\s+Write-LifecycleLog "STOP failed LC[\s\S]+Resume-AfterFailedStop\s+\}\s+throw \$stopError/);
	const resume = decisions.match(/function Resume-AfterFailedStop[\s\S]*?\n\}\n/)[0];
	assert.match(resume, /Read-ServiceStatus[\s\S]+Stop-ServiceForRollback; Invoke-Nssm start BalanzaService[\s\S]+Confirm-Running[\s\S]+Stop-Lifecycle 34[\s\S]+Stop-Lifecycle \$Code \$Detail/);
	assert.doesNotMatch(resume, /Restore-Install|Undo-Migration/);
	assert.match(serviceOf(), /function Read-ServiceStatus[\s\S]+Get-Service/);
	for (const text of ['código 33', 'código 34']) assert.ok(readDoc().includes(text), text);
});

test('binary backup is built in files.new and swapped by rename; a broken source never touches the last good copy', () => {
	const adapters = adaptersOf();
	const backup = adapters.match(/function Backup-InstallFiles[\s\S]+?\n\}\n/)[0];
	assert.doesNotMatch(backup, /Remove-TreeNoLinks \$target/);
	assert.match(backup, /files\.old[\s\S]+Rename-Item[\s\S]+Missing \$part[\s\S]+Remove-TreeNoLinks \$stage[\s\S]+Copy-TreeNoLinks[\s\S]+READY[\s\S]+Incomplete copy/);
	const publish = adapters.match(/function Publish-InstallBackup[\s\S]+?\n\}\n/)[0];
	assert.match(publish, /Rename-Item -LiteralPath \$target -NewName 'files\.old'[\s\S]+-NewName 'files'[\s\S]+Remove-TreeNoLinks \$old/);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /existing READY backup changed by a broken source/);
	assert.match(real, /interrupted swap not recovered/);
	assert.ok(readDoc().includes('files.new'));
});

test('after Confirm-Running the upgrade checks service, child process and port through adapters; unhealthy rolls back', () => {
	const decisions = decisionsOf();
	assert.match(decisions, /\$HealthSamples = 20/);
	assert.match(decisions, /Restore-MarkedServiceStart \$Root \$BackupDir\s+Initialize-AgentRoot; Set-StopWindow\s+Invoke-Nssm start BalanzaService; Confirm-Running; Confirm-Healthy \$Root\s+Set-MigrationPhase \$Root \$BackupDir 'healthy'; Complete-Migration \$Root \$BackupDir; return 0\s+\} catch \{ \}\s+Restore-Previous[\s\S]+Stop-Lifecycle 29/);
	assert.match(decisions, /function Confirm-Healthy[\s\S]+Read-ServiceHealth \$Root \} catch \{ Fail-Health "probe failed[\s\S]+child process restarted[\s\S]+\$accepted = \$true[\s\S]+\$configured -and !\$accepted\) \{ Fail-Health 'port not listening'/);
	const adapters = serviceOf();
	assert.match(adapters, /function Read-ServiceHealth[\s\S]+Win32_Service[\s\S]+ParentProcessId[\s\S]+CreationDate[\s\S]+Read-ServicePort \$Root[\s\S]+function Read-ServicePort[\s\S]+app\\config\.json[\s\S]+function Test-LoopbackPort[\s\S]+ConnectAsync\('127\.0\.0\.1'/);
	assert.match(adapters, /function Wait-HealthInterval \{ Start-Sleep/);
	assert.doesNotMatch(decisions, /Start-Sleep|Get-CimInstance|TcpClient/);
	assert.ok(readDoc().includes('Confirm-Healthy'));
});

test('uninstall treats 1072 as removed and retries a stopped but still registered service until 1060 within a budget', () => {
	const removed = decisionsOf().match(/function Confirm-Removed[\s\S]+?\n\}\n/)[0];
	assert.match(removed, /\$RemovalAttempts[\s\S]+Wait-RemovalInterval[\s\S]+1060 \{ return \}\s+1072 \{ Write-LifecycleLog[\s\S]+0 \{ if \(\(Read-ServiceStatus\) -ne 'Stopped'\) \{ Stop-Lifecycle 23[\s\S]+default \{ Stop-Lifecycle 23[\s\S]+Stop-Lifecycle 23/);
	assert.ok(readDoc().includes('1072'));
});

test('no in-place hardening window remains; the unsafe-tree messages and shipped config rules still hold', () => {
	assert.doesNotMatch(readDoc(), /Riesgo residual|Segunda comprobación/);
	assert.match(iss, /21: Result := [^\n]*enlace fisico \(hard link\)[^\n]*fsutil hardlink list/);
	assert.ok(iss.includes('Excludes: "\\config.json"'));
	assert.doesNotMatch(decisionsOf(), /Start-Sleep|Add-Type|DllImport|ConnectAsync|\[Balanza\./);
});

test('T8b: a 20 s NSSM stop window and the protected agent folder in Fresh and in Upgrade, before the start; uninstall keeps the folder', () => {
	const decisions = decisionsOf();
	assert.match(decisions, /\$StopWindowMs = 20000\n/);
	assert.match(decisions, /function Set-StopWindow \{\s+foreach \(\$method in 'AppStopMethodConsole', 'AppStopMethodWindow', 'AppStopMethodThreads'\) \{\s+Invoke-Nssm set BalanzaService \$method \$StopWindowMs/);
	assert.match(decisions, /AppRotateBytes 1048576\s+Initialize-AgentRoot\s+Set-StopWindow\s+\}/);
	const upgrade = decisions.match(/if \(\$Phase -eq 'Upgrade'\) \{[\s\S]+?\n    \}\n/)[0];
	assert.ok(upgrade.indexOf('Set-StopWindow') < upgrade.indexOf('Invoke-Nssm start') && upgrade.indexOf('try {') < upgrade.indexOf('Set-StopWindow'));
	// The folder: strict create with the backup folder's protected DACL (SYSTEM and Administrators, nothing for Users), never adopted.
	assert.match(adaptersOf(), /\$AgentDir = Join-Path \(\[Environment\]::GetFolderPath\('CommonApplicationData'\)\) 'TrazamarAgent'/);
	assert.match(adaptersOf(), /function New-AgentRoot \{ New-ProtectedDirectory \$AgentDir \$BackupSddl \}/);
	assert.match(decisions, /\$BackupSddl = 'O:BAD:PAI\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)'/);
	const init = decisions.match(/function Initialize-AgentRoot \{[\s\S]+?\n\}\n/)[0];
	assert.match(init, /failed 183[\s\S]+Test-AgentRoot[\s\S]+not safe, left untouched[\s\S]+catch \{ Write-LifecycleLog/);
	assert.doesNotMatch(init, /Stop-Lifecycle|SetAccessControl|Remove-/);
	assert.doesNotMatch(iss, /TrazamarAgent/);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.ok(real.indexOf("$AgentDir = Join-Path $work 'TrazamarAgent'") < real.indexOf('Invoke-Lifecycle'), 'real test never touches %ProgramData%');
	const support = fs.readFileSync(path.join(__dirname, '../docs/soporte-instalador.md'), 'utf8');
	for (const text of ['20 s', 'AppStopMethodConsole', '%ProgramData%\\TrazamarAgent', 'se conserva al desinstalar']) assert.ok(support.includes(text), text);
});
