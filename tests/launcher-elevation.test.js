// Static wiring of the elevated launcher (U1c): shortcuts, manifest written at install, restart script and docs.
// The behaviour of the launcher itself is exercised in tests/launcher-elevation.test.ps1 (Windows PowerShell 5.1).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const build = name => path.join(__dirname, '../build', name);
const read = name => fs.readFileSync(build(name), 'utf8');
const iss = read('installer.iss');
const launcherPath = build('lanzador.ps1');
const launcher = () => fs.readFileSync(launcherPath, 'utf8');
const blockOf = (source, name) => source.match(new RegExp('# Begin ' + name + '([\\s\\S]*?)# End ' + name))[1];
const doc = name => fs.readFileSync(path.join(__dirname, '../docs', name), 'utf8');

test('the launcher ships in the protected root next to the helper it verifies', () => {
	assert.ok(fs.existsSync(launcherPath), 'build/lanzador.ps1');
	assert.ok(iss.includes('Source: "lanzador.ps1"; DestDir: "{app}"; Flags: ignoreversion'));
});

test('«Configurar» and «Reiniciar Servicio» shortcuts run the launcher, never config.json or the restart script directly', () => {
	const icons = iss.split('[Icons]')[1].split(/^\[/m)[0].split(/\r?\n/).filter(line => line.startsWith('Name:'));
	const shortcut = name => icons.find(line => line.startsWith('Name: "{group}\\' + name));
	for (const [name, action] of [['Configurar {#MyAppName}', 'Configurar'], ['Reiniciar Servicio', 'Reiniciar'], ['Vincular agente de impresion', 'Vincular']]) {
		const line = shortcut(name);
		assert.ok(line, name);
		assert.ok(line.includes('Filename: "{sys}\\WindowsPowerShell\\v1.0\\powershell.exe"'), line);
		assert.ok(line.includes('Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\\lanzador.ps1"" -Accion ' + action + '"'), line);
	}
	assert.doesNotMatch(iss, /Filename: "\{app\}\\app\\config\.json"|Filename: "\{app\}\\reiniciar-servicio\.cmd"/);
});

test('the installer writes the manifest into the protected root from the compiled hash, before the lifecycle phase runs', () => {
	const writer = iss.match(/function WriteLauncherManifest\(\): Boolean;[\s\S]+?\nend;/);
	assert.ok(writer, 'WriteLauncherManifest');
	assert.match(writer[0], /SaveStringToFile\(ExpandConstant\('\{app\}\\lanzador-manifiesto\.txt'\),\s+'service-lifecycle\.ps1=\{#LifecycleSha256\}' \+ #13#10, False\)/);
	const post = iss.match(/procedure CurStepChanged\(CurStep: TSetupStep\);[\s\S]+?\nend;/)[0];
	assert.match(post, /if not WriteLauncherManifest\(\) then\s+RaiseException\('[^']+'\);\s+if FreshInstall then Phase := 'Fresh' else Phase := 'Upgrade';\s+Code := RunLifecycle\(Phase\);/);
	assert.ok(iss.indexOf('function WriteLauncherManifest') < iss.indexOf('procedure CurStepChanged'));
	assert.match(iss.split('[UninstallDelete]')[1].split(/^\[/m)[0], /Type: files; Name: "\{app\}\\lanzador-manifiesto\.txt"/);
	assert.match(launcher(), /\$ManifestName = 'lanzador-manifiesto\.txt'/);
});

test('a manifest line as the installer writes it (lowercase compiled hash) is accepted by the launcher format', () => {
	const hash = crypto.createHash('sha256').update(fs.readFileSync(build('service-lifecycle.ps1'))).digest('hex');
	const pattern = launcher().match(/\$ManifestLine = '([^']+)'/)[1];
	const match = new RegExp(pattern).exec('service-lifecycle.ps1=' + hash);
	assert.ok(match && match[1] === 'service-lifecycle.ps1' && match[2] === hash);
	for (const bad of ['service-lifecycle.ps1=' + hash.slice(1), 'service-lifecycle.ps1 = ' + hash, '..\\x.ps1=' + hash, 'service-lifecycle.ps1=' + hash + ' ']) assert.equal(new RegExp(pattern).exec(bad), null, bad);
});

test('the launcher verifies, then elevates through an adapter; its decisions never touch processes, files or the console', () => {
	const source = launcher();
	assert.match(source, /param\(\[ValidateSet\('Configurar','Reiniciar','Vincular'\)\]\[string\]\$Accion\)/);
	const decisions = blockOf(source, 'launcher decisions');
	assert.doesNotMatch(decisions, /Start-Process|Get-FileHash|Get-Content|Read-Host|Write-Host|& /i);
	const adapters = blockOf(source, 'launcher adapters');
	assert.match(adapters, /function Start-Elevated[\s\S]+Start-Process -FilePath \$FilePath -ArgumentList \$Arguments -Verb RunAs/);
	assert.match(adapters, /Get-FileHash -LiteralPath \$Path -Algorithm SHA256/);
	const restart = decisions.match(/'Reiniciar' \{[\s\S]+?\n        \}\n/)[0];
	assert.ok(restart.indexOf("Test-Original $Root 'service-lifecycle.ps1'") < restart.indexOf('Start-Elevated'), 'hash before elevation');
	assert.match(restart, /-Phase Restart -Root/);
	assert.match(decisions, /\$NotepadExe = "\$env:SystemRoot\\System32\\notepad\.exe"/);
});

test('reiniciar-servicio.cmd goes through the launcher and no longer runs the helper unverified', () => {
	const cmd = read('reiniciar-servicio.cmd');
	assert.match(cmd, /powershell\.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0lanzador\.ps1" -Accion Reiniciar/);
	assert.doesNotMatch(cmd, /service-lifecycle\.ps1/);
	assert.match(cmd, /exit \/b %errorlevel%/);
});

test('the lifecycle helper initialises $script:DisableFailed before any function can read it', () => {
	const lifecycle = read('service-lifecycle.ps1');
	const decisions = blockOf(lifecycle, 'lifecycle decisions');
	const init = decisions.indexOf('$script:DisableFailed = $false\n');
	assert.ok(init > 0 && init < decisions.indexOf('function '), 'initialised with the constants, before the first function');
});

test('docs describe the launcher design and the one-page support procedure', () => {
	const upgrade = doc('installer-upgrade.md');
	for (const text of ['## Lanzador elevado (U1c)', 'lanzador.ps1', 'lanzador-manifiesto.txt', '-Verb RunAs', 'notepad.exe', 'soporte-instalador.md', 'tests/launcher-elevation.test.ps1']) assert.ok(upgrade.includes(text), text);
	assert.doesNotMatch(upgrade, /sigue ejecutando el ayudante de `\{app\}` sin comprobar el hash ni elevar: pendiente en U1c/);
	const support = doc('soporte-instalador.md');
	for (const text of ['Código 35', 'Código 42', 'Código 44', '.old-<guid>', 'intent.txt', 'committed', 'dir /AL /S', 'sc config BalanzaService start= disabled', 'lanzador-manifiesto.txt']) assert.ok(support.includes(text), text);
	assert.ok(support.split(/\r?\n/).length <= 70, 'one page');
});

test('T8b: «Vincular» verifies the helper hash before elevating its Link phase; the code is typed only in the elevated window', () => {
	const decisions = blockOf(launcher(), 'launcher decisions');
	const link = decisions.match(/'Vincular' \{[\s\S]+?\n        \}\n/)[0];
	assert.ok(link.indexOf("Test-Original $Root 'service-lifecycle.ps1'") < link.indexOf('Start-Elevated'), 'hash before elevation');
	assert.match(link, /-Phase Link -Root/);
	assert.doesNotMatch(link, /NonInteractive|Read-Host|code \+|\$Codigo/);
	assert.match(link, /Start-Elevated \$PowerShellExe \$arguments -Wait -Visible/);
	assert.match(blockOf(launcher(), 'launcher adapters'), /\[switch\]\$Visible[\s\S]+-WindowStyle \$\(if \(\$Visible\) \{ 'Normal' \} else \{ 'Hidden' \}\)/);
	const lifecycle = read('service-lifecycle.ps1');
	assert.match(lifecycle, /ValidateSet\('Prepare','Fresh','Upgrade','Uninstall','Restart','Rollback','Link'\)/);
	assert.match(lifecycle, /function Read-LinkCode \{\s+\$secure = Read-Host '[^']+' -AsSecureString/);
	const link2 = blockOf(lifecycle, 'lifecycle decisions').match(/function Invoke-Link[\s\S]+?\n\}\n/)[0];
	assert.doesNotMatch(link2, /Write-LifecycleLog|Stop-Lifecycle \d+ [^\n]*\$code/);
	assert.match(link2, /'\^\[0-9\]\{8\}\\z'/);
	assert.match(lifecycle, /SetSecurityDescriptorSddlForm\('O:BAD:PAI\(A;;FA;;;SY\)\(A;;FA;;;BA\)'\)[\s\S]+FileMode\]::CreateNew[\s\S]+\[IO\.File\]::Move\(\$temp/);
	const support = doc('soporte-instalador.md');
	for (const text of ['Vincular agente de impresion', 'production.inbox', 'training.inbox', 'Código 52']) assert.ok(support.includes(text), text);
});
