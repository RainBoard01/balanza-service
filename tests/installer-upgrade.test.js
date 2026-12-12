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

test('lifecycle helper is extractable by Inno and the installed copy remains', () => {
	const entries = iss.split(/\r?\n/).filter(line => line.startsWith('Source: "service-lifecycle.ps1"'));
	assert.equal(entries.filter(line => /Flags: dontcopy\b/.test(line)).length, 1);
	assert.equal(entries.filter(line => line.includes('DestDir: "{app}"') && !line.includes('dontcopy')).length, 1);
});

test('existing AppId and Start-menu shortcut are pre-existing and unchanged', () => {
	assert.match(iss, /AppId=\{\{B4L4NZ4-S3RV-D1PR-0M4R-000000000001\}\r?\n/);
	assert.ok(iss.includes('Name: "{group}\\Configurar {#MyAppName}"; Filename: "{app}\\app\\config.json"'));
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

test('Prepare orders registration, links, backup, hardening, verification, then stop; failures restore', () => {
	assert.match(lifecycle, /Assert-Registration \$Root[\s\S]+Assert-NoLinks \$Root[\s\S]+Protect-AndVerify[\s\S]+Stop-RegisteredService/);
	assert.match(lifecycle, /function Protect-AndVerify[\s\S]+Backup-InstallAcl[\s\S]+Protect-Install[\s\S]+Assert-SafeTree[\s\S]+Restore-InstallAcl[\s\S]+Stop-Lifecycle 26[\s\S]+Stop-Lifecycle 25/);
	for (const flag of ['/save', '/restore', '/reset', '/setowner', '/grant']) assert.ok(lifecycle.includes(flag), flag);
	assert.match(lifecycle, /\/save \$file \/T \/C \/L/);
	assert.match(lifecycle, /\$BackupDir = \(Join-Path \$env:ProgramData 'BalanzaService-backup'\)/);
	assert.match(lifecycle, /\{ New-ProtectedDirectory \$Dir /);
	assert.doesNotMatch(lifecycle, /Set-Acl|Everyone|S-1-1-0/);
});

test('every failure class has a distinct code, a Spanish installer message and a log line', () => {
	for (const code of [20, 21, 22, 23, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34]) {
		if (code === 31) { assert.ok(iss.includes('Result := 31') && iss.includes('    31: Result :='), 'hash code'); continue; }
		assert.ok(lifecycle.includes('Stop-Lifecycle ' + code), 'lifecycle ' + code);
		assert.ok(new RegExp('\\n    ' + code + ': Result :=').test(iss), 'message ' + code);
	}
	assert.ok(iss.includes('    24: Result :=') && lifecycle.includes('TimeoutException'));
	assert.match(lifecycle, /\^LC\(\[0-9\]\{2\}\)\$/);
	assert.match(iss, /-LogPath "' \+ LifecycleLog\(\) \+ '"'/);
	assert.match(iss, /LoadStringsFromFile\(LifecycleLog\(\), Lines\)/);
	assert.match(iss, /Code := RunLifecycle\(Phase\);\s+if Code <> 0 then\s+RaiseException\(LifecycleMessage\(Code\)\)/);
	assert.match(iss, /Code := RunLifecycle\('Uninstall'\);\s+if Code <> 0 then\s+RaiseException\(LifecycleMessage\(Code\)\)/);
	assert.doesNotMatch(lifecycle, /(Password|Credential|ObjectName\s*\$|\$account\)? *\|)/);
});

test('real ACL test is confined to a fresh TEMP folder and never touches services or the registry', () => {
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /Join-Path \$env:TEMP/);
	assert.doesNotMatch(real, /HKLM:|Get-Service|New-Service|sc\.exe|nssm|C:\\BalanzaService/i);
	for (const marker of ['security adapters', 'lifecycle decisions']) assert.ok(real.includes(marker), marker);
	assert.match(real, /SKIP/);
});

test('docs state the applied ACL, backup and restore commands, manual fallback and pending units', () => {
	const doc = fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');
	for (const text of ['D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)', '/save', '/restore', 'BalanzaService-backup',
		'Authenticated Users', 'InstallDelete', 'logger.js', 'Configurar', 'reiniciar-servicio.cmd', 'installer-acl-real.test.ps1']) assert.ok(doc.includes(text), text);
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
	assert.match(lifecycle, /Assert-Registration \$Root[\s\S]+Stop-RegisteredService/);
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
	assert.match(lifecycle, /Invoke-Nssm remove[\s\S]+Read-ServiceCode/);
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
	assert.match(cmd, /service-lifecycle\.ps1" -Phase Restart -Root "%~dp0\."/);
	assert.match(cmd, /if not "%errorlevel%"=="0"[\s\S]+exit \/b 1[\s\S]+echo Servicio reiniciado/i);
	assert.match(lifecycle, /'Restart'[\s\S]+Stop-RegisteredService[\s\S]+Invoke-Nssm start BalanzaService\s+Confirm-Running/);
	assert.match(lifecycle, /'Running','Paused'[\s\S]+'Stopped','StopPending'/);
});

test('staged config is copied once on fresh installation and never replaces station bytes', () => {
	assert.match(build, /Copy-Item .*"config\.json".*\$appDir "config\.json"/);
	const files = iss.split(/\r?\n/).filter(line => line.startsWith('Source: "staging\\app\\'));
	for (const [fresh, existing, expected] of [[true, false, 1], [true, true, 0], [false, true, 0], [false, false, 0]]) {
		const copies = files.filter(line => !line.includes('Excludes: "\\config.json"') &&
			(fresh || !line.includes('Check: IsFreshInstall')) && (!existing || !line.includes('onlyifdoesntexist')));
		assert.equal(copies.length, expected);
	}
});

test('fresh NSSM defaults and optional wizard retained; uninstall still removes service', () => {
	assert.equal(lifecycle.match(/Invoke-Nssm set /g)?.length, 9);
	assert.match(iss, /config-wizard.html.*unchecked; Check: IsFreshInstall/);
	assert.match(lifecycle, /Invoke-Nssm remove BalanzaService confirm/);
});

test('every action is pinned to a full commit SHA with its tag as a comment', () => {
	const uses = ci.split(/\r?\n/).filter(line => /^\s+uses:/.test(line));
	assert.equal(uses.length, 6);
	for (const line of uses) assert.match(line, /uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/, line);
});

test('binary backup precedes the stop; failed start rolls back, restarts and confirms Running', () => {
	assert.match(lifecycle, /ValidateSet\('Prepare','Fresh','Upgrade','Uninstall','Restart','Rollback'\)/);
	assert.match(lifecycle, /function Protect-AndVerify[\s\S]+Assert-SafeTree \$Root \$ServiceSid[\s\S]+Backup-InstallFiles[\s\S]+Assert-SafeTree \(Join-Path \$BackupDir 'files\.new'\) ''[\s\S]+Publish-InstallBackup \$BackupDir[\s\S]+function Resume-AfterFailedStop/);
	for (const item of ['node.exe', 'nssm.exe', 'service-lifecycle.ps1', 'app\\src', 'app\\node_modules', 'READY']) assert.ok(lifecycle.includes(item), item);
	assert.match(lifecycle, /function Restore-Previous[\s\S]+Stop-ServiceForRollback[\s\S]+Restore-InstallFiles[\s\S]+Invoke-Nssm start BalanzaService\s+Confirm-Running[\s\S]+Stop-Lifecycle 30/);
	assert.match(lifecycle, /\$Phase -eq 'Upgrade'[\s\S]+Restore-Previous[\s\S]+Stop-Lifecycle 29/);
	assert.match(lifecycle, /\$Phase -eq 'Rollback'[\s\S]+Restore-Previous/);
	assert.match(iss, /procedure DeinitializeSetup\(\);[\s\S]+Prepared and not Completed[\s\S]+RunLifecycle\('Rollback'\)/);
	assert.match(iss, /Completed := True/);
	const deletes = iss.split('[InstallDelete]')[1].split(/^\[/m)[0];
	for (const dir of ['app\\src', 'app\\node_modules']) assert.match(deletes, new RegExp('Name: "\\{app\\}\\\\' + dir.replace('\\', '\\\\') + '"; Check: IsPrepared'));
	assert.match(iss, /Prepared := Code = 0/);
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
	for (const fn of ['Assert-Registration', 'Protect-AndVerify', 'Initialize-FreshRoot']) {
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
	assert.match(real, /Expect-Code 21 \{ Invoke-Lifecycle 'Prepare'/);
});

test('parts absent at baseline are optional: READY is a manifest and restore removes what the upgrade added', () => {
	const adapters = lifecycle.match(/# Begin security adapters([\s\S]*?)# End security adapters/)[1];
	assert.match(adapters, /\$OptionalParts = 'service-lifecycle\.ps1'/);
	assert.match(adapters, /function Backup-InstallFiles[\s\S]+\$part -in \$OptionalParts\) \{ continue \}[\s\S]+Set-Content -LiteralPath "\$stage\\READY" -Value \$done/);
	assert.match(adapters, /function Restore-InstallFiles[\s\S]+Incomplete binary backup[\s\S]+Remove-Item -LiteralPath "\$Root\\\$part" -Force/);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /Baseline layout[\s\S]+Save-Backup[\s\S]+READY[\s\S]+Restore-InstallFiles[\s\S]+helper absent/i);
	assert.match(real, /required part missing fails closed/i);
});

const decisionsOf = () => lifecycle.match(/# Begin lifecycle decisions([\s\S]*?)# End lifecycle decisions/)[1];
const adaptersOf = () => lifecycle.match(/# Begin security adapters([\s\S]*?)# End security adapters/)[1];
// Service adapters (SCM, CIM, sockets) sit before the security adapters; neither is part of the decision block.
const serviceOf = () => lifecycle.split('# Begin security adapters')[0];
const readDoc = () => fs.readFileSync(path.join(__dirname, '../docs/installer-upgrade.md'), 'utf8');

test('Prepare that cannot stop the service resumes it with the hardened ACL kept: 33 resumed, 34 unconfirmed', () => {
	const decisions = decisionsOf();
	assert.match(decisions, /\$Phase -eq 'Prepare' -and \(Get-FailureCode \$stopError\) -ne 23\) \{ Resume-AfterFailedStop \}\s+throw \$stopError/);
	const resume = decisions.match(/function Resume-AfterFailedStop \{([\s\S]*?)\n\}/)[1];
	assert.match(resume, /Read-ServiceStatus[\s\S]+Stop-ServiceForRollback; Invoke-Nssm start BalanzaService[\s\S]+Confirm-Running[\s\S]+Stop-Lifecycle 34[\s\S]+Stop-Lifecycle 33/);
	assert.doesNotMatch(resume, /Restore-Install/);
	assert.match(serviceOf(), /function Read-ServiceStatus[\s\S]+Get-Service/);
	for (const text of ['código 33', 'código 34']) assert.ok(readDoc().includes(text), text);
});

test('binary backup is built in files.new and swapped by rename; a broken source never touches the last good copy', () => {
	const adapters = adaptersOf();
	const backup = adapters.match(/function Backup-InstallFiles[\s\S]+?\n\}\n/)[0];
	assert.doesNotMatch(backup, /Remove-Item -LiteralPath \$target/);
	assert.match(backup, /files\.old[\s\S]+Rename-Item[\s\S]+Missing \$part[\s\S]+Remove-Item -LiteralPath \$stage[\s\S]+Copy-Item[\s\S]+READY[\s\S]+Incomplete copy/);
	const publish = adapters.match(/function Publish-InstallBackup[\s\S]+?\n\}\n/)[0];
	assert.match(publish, /Rename-Item -LiteralPath \$target -NewName 'files\.old'[\s\S]+-NewName 'files'[\s\S]+Remove-Item -LiteralPath \$old/);
	const real = fs.readFileSync(path.join(__dirname, 'installer-acl-real.test.ps1'), 'utf8');
	assert.match(real, /existing READY backup changed by a broken source/);
	assert.match(real, /interrupted swap not recovered/);
	assert.ok(readDoc().includes('files.new'));
});

test('after Confirm-Running the upgrade checks service, child process and port through adapters; unhealthy rolls back', () => {
	const decisions = decisionsOf();
	assert.match(decisions, /\$HealthSamples = 20/);
	assert.match(decisions, /Invoke-Nssm start BalanzaService; Confirm-Running; Confirm-Healthy \$Root; return 0 \} catch \{ \}\s+Restore-Previous[\s\S]+Stop-Lifecycle 29/);
	assert.match(decisions, /function Confirm-Healthy[\s\S]+Read-ServiceHealth \$Root[\s\S]+child process restarted[\s\S]+port not listening/);
	const adapters = serviceOf();
	assert.match(adapters, /function Read-ServiceHealth[\s\S]+Win32_Service[\s\S]+ParentProcessId[\s\S]+CreationDate[\s\S]+app\\config\.json[\s\S]+ConnectAsync\('127\.0\.0\.1'/);
	assert.match(adapters, /function Wait-HealthInterval \{ Start-Sleep/);
	assert.doesNotMatch(decisions, /Start-Sleep|Get-CimInstance|TcpClient/);
	assert.ok(readDoc().includes('Confirm-Healthy'));
});

test('uninstall treats 1072 (marked for deletion) after nssm remove as removed', () => {
	assert.match(decisionsOf(), /Invoke-Nssm remove BalanzaService confirm[\s\S]+switch \(Read-ServiceCode\) \{\s+1060 \{ \}\s+1072 \{ Write-LifecycleLog[\s\S]+default \{ Stop-Lifecycle 23/);
	assert.ok(readDoc().includes('1072'));
});

test('known risk: in-place hardening window is documented, with no post-hardening re-check or restore-on-21', () => {
	const decisions = decisionsOf();
	assert.doesNotMatch(decisions, /Get-FailureCode \$caught|\$caught = \$_/);
	assert.match(decisions, /function Protect-AndVerify[\s\S]+Protect-Install \$Root \$ServiceSid\s+Assert-SafeTree \$Root \$ServiceSid/);
	assert.ok(readDoc().includes('Riesgo conocido (pendiente)'));
	assert.doesNotMatch(readDoc(), /Riesgo residual|Segunda comprobación/);
	assert.match(iss, /21: Result := [^\n]*enlace fisico \(hard link\)[^\n]*fsutil hardlink list/);
	assert.ok(iss.includes('Excludes: "\\config.json"'));
});
