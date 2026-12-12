# Windows PowerShell 5.1. Loads only pure production decisions; every Windows adapter is an in-memory mock.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\service-lifecycle.ps1"
$body = [regex]::Match($source, '(?s)# Begin lifecycle decisions(.*?)# End lifecycle decisions').Groups[1].Value
if (!$body -or $body -match 'Get-Service|\.exe" @|HKLM:|& |Start-Process') { throw 'Unsafe test boundary' }
. ([scriptblock]::Create($body))

$artifacts = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\verify-artifacts.ps1"
$decisions = [regex]::Match($artifacts, '(?s)# Begin artifact decisions(.*?)# End artifact decisions').Groups[1].Value
if (!$decisions -or $decisions -match 'Invoke-WebRequest|Get-FileHash|Copy-Item|Expand-Archive') { throw 'Unsafe build boundary' }
. ([scriptblock]::Create($decisions))
function Expect-Rejection([scriptblock]$Operation) {
    try { & $Operation } catch { return }
    throw 'Unexpected acceptance'
}
if ((Resolve-InstallerVersion '1.0.3' local) -ne '1.0.3' -or
    (Resolve-InstallerVersion '1.0.3' release v1.2.3 refs/tags/v1.2.3) -ne '1.2.3' -or
    (Resolve-InstallerVersion '1.0.3' workflow_dispatch '' '' '2.0.1') -ne '2.0.1' -or
    (Resolve-InstallerVersion '1.0.3' workflow_dispatch '' '' '') -ne '1.0.3') { throw 'Version selection' }
Expect-Rejection { Resolve-InstallerVersion '1.0.3' release v1.2.3 refs/tags/v1.2.4 }
foreach ($bad in '1.2.3";exit','1.2.3-beta','65536.0.0',"1.2.3`n") {
    Expect-Rejection { Resolve-InstallerVersion $bad local }
    Expect-Rejection { Resolve-InstallerVersion '1.0.3' workflow_dispatch '' '' $bad }
    Expect-Rejection { Resolve-InstallerVersion '1.0.3' release $bad "refs/tags/$bad" }
}
Assert-Artifact 'e5b861814a97e28ae7ac06a34e88fd5e0565b447d270c26e20b5ef60bf0aaaf9' Node
Assert-Artifact 'f689ee9af94b00e9e3f0bb072b34caaf207f32dcb4f5782fc9ca351df9a06c97' Nssm
foreach ($kind in 'Node','Nssm') { Expect-Rejection { Assert-Artifact ('0' * 64) $kind } }

# ---- Lifecycle mocks: no registry, services, ACLs, icacls or disk access ----
function Record($action) {
    $script:events += $action
    $once = $action -in $script:failOnce
    if ($once) { $script:failOnce = @($script:failOnce | Where-Object { $_ -ne $action }) }
    if ($once -or $action -in $script:fail) { throw $(if ($script:failWith) { $script:failWith } else { 'Simulated failure' }) }
}
function Write-LifecycleLog($Message) { $script:logLines += $Message }
function Read-ServiceCode { $script:code }
function Read-Registration($Key, $Name) {
    if ($script:denied) { throw 'Denied' }
    $script:paths[$Name]
}
function Resolve-ServiceSid($Account) { if ($Account -eq '.\svc') { 'S-1-5-21-1-2-3-1001' } else { throw 'Unknown account' } }
function Read-LinkedPaths($Root) { $script:links }
function Read-HardLinkedPaths($Root) { if ($script:hardUnreadable) { throw 'Denied' }; $script:hardLinks }
function Read-RootState($Root) { $script:rootState }
function Read-TreeSecurity($Root) {
    Record 'verify'
    if ($script:unreadableTree) { throw 'Denied' }
    if ($script:unsafeBackup -and ($script:events -contains 'files')) { return $unsafeTree }
    $script:tree
}
function New-ProtectedRoot($Root) { Record 'create'; if (!$script:stillUnsafe) { $script:tree = $safeTree[0] } }
function Backup-InstallAcl($Root, $Dir) { Record 'backup'; 'backup.txt' }
function Protect-Install($Root, $ServiceSid) {
    Record 'harden'
    $script:hardenSid = $ServiceSid
    if (!$script:stillUnsafe) { $script:tree = $safeTree }
}
function Backup-InstallFiles($Root, $Dir) { Record 'files' }
function Publish-InstallBackup($Dir) { Record 'publish' }
function Restore-InstallFiles($Root, $Dir) { Record 'restore-files' }
function Stop-ServiceForRollback { Record 'rollback-stop' }
function Restore-InstallAcl($Root, $File) { Record 'restore'; $script:tree = $unsafeTree }
function Invoke-Nssm {
    Record $args[0]
    if ($args[0] -eq 'remove' -and !$script:pending) { $script:code = $script:afterRemove }
}
function Stop-RegisteredService {
    if (Test-NeedsStop $script:status) { Record 'stop' }
    Record 'stopped'
}
function Confirm-Running { Record 'running' }
function Read-ServiceStatus { $script:afterStop }
function Wait-HealthInterval { }
function Read-ServiceHealth($Root) {
    Record 'health'
    $sample = $script:health[[Math]::Min($script:healthIndex, $script:health.Count - 1)]
    $script:healthIndex++
    $sample
}

# ---- Builders and checks ----
function Sample($status = 'Running', $child = '10:1', $listening = $true) { [pscustomobject]@{ Status = $status; Child = $child; Listening = $listening } }
$RX = 0x1200A9; $Modify = 0x1301BF; $Full = 0x1F01FF
function Rule($sid, $rights, $type = 'Allow', $flags = 0) {
    @{ IdentityReference = @{ Value = $sid }; FileSystemRights = $rights; AccessControlType = $type; PropagationFlags = $flags }
}
function Entry($owner, $rules, $scope = 'Install', $attributes = 16, $path = 'C:\Scale\app\x') {
    @{ Path = $path; Scope = $scope; Attributes = $attributes; Owner = $owner; Rules = $rules }
}
function Expect-Code($expected, [scriptblock]$Operation) {
    try { & $Operation; $actual = 0 } catch { $actual = Get-FailureCode $_ }
    if ($actual -ne $expected) { throw "expected $expected, got $actual in: $Operation" }
}
function Table($expected, $entry, $sid = '') { Expect-Code $expected { Assert-SafeEntries @($entry) $sid } }
function Check($phase, $expected, $actions, $dir = 'C:\Scale') {
    $script:events = @()
    try { $actual = Invoke-Lifecycle $phase $dir 'C:\Backup' } catch { $actual = Get-FailureCode $_ }
    $match = if ("$expected" -eq 'failure') { $actual -notin 0, 10 } else { "$actual" -eq "$expected" }
    if (!$match -or ($script:events -join ',') -ne $actions) {
        throw "$phase expected $expected ($actions), got $actual ($($script:events -join ','))"
    }
}
$trusted = Rule 'S-1-5-18' $Full; $admins = Rule 'S-1-5-32-544' $Full; $users = Rule 'S-1-5-32-545' $RX
$safe = @($trusted, $admins, $users)
$safeTree = @((Entry 'S-1-5-32-544' $safe 'Install' 16 'C:\Scale'), (Entry 'S-1-5-32-544' $safe 'Logs' 16 'C:\Scale\logs'))
# Real station: authenticated users inherit Modify on the root and every child.
$unsafeTree = @((Entry 'S-1-5-32-544' @($trusted, $admins, (Rule 'S-1-5-11' $Modify)) 'Install' 16 'C:\Scale'))
function Reset-State {
    $script:code = 0; $script:status = 'Running'; $script:fail = @(); $script:failOnce = @(); $script:unsafeBackup = $false; $script:failWith = $null
    $script:links = @(); $script:hardLinks = @(); $script:hardUnreadable = $false; $script:denied = $false; $script:unreadableTree = $false; $script:stillUnsafe = $false
    $script:pending = $false; $script:afterRemove = 1060; $script:afterStop = 'Running';
    $script:HealthSamples = 1; $script:healthIndex = 0; $script:health = @(Sample); $script:rootState = 'Empty'; $script:hardenSid = ''; $script:logLines = @()
    $script:paths = @{ ImagePath = '"C:\Scale\nssm.exe"'; Application = 'C:\Scale\node.exe'; AppDirectory = 'C:\Scale\app'; ObjectName = 'LocalSystem' }
    $script:tree = $unsafeTree
}

# ---- Decision table: allowlist shared with profile-store ----
Table 0 (Entry 'S-1-5-32-544' $safe)
Table 0 (Entry 'S-1-5-18' $safe)
Table 0 (Entry 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464' $safe)
foreach ($sid in 'S-1-5-21-1-2-3-1001', 'S-1-5-11', 'S-1-1-0', 'S-1-5-113', 'S-1-5-32-555', 'S-1-5-32-547', 'S-1-5-32-545') {
    Table 20 (Entry 'S-1-5-32-544' @($trusted, (Rule $sid $Modify)))
    Table 0 (Entry 'S-1-5-32-544' @($trusted, (Rule $sid $RX)))
    Table 0 (Entry 'S-1-5-32-544' @($trusted, (Rule $sid $Full 'Allow' 2)))   # InheritOnly ACEs are skipped
    Table 0 (Entry 'S-1-5-32-544' @($trusted, (Rule $sid $Full 'Deny')))
    Table 20 (Entry $sid $safe)
}
foreach ($right in 0x2, 0x4, 0x10, 0x100, 0x10000, 0x40, 0x40000, 0x80000, 0x40000000, 0x10000000) {
    Table 20 (Entry 'S-1-5-32-544' @($trusted, (Rule 'S-1-5-32-545' $right)))
}
Table 20 (Entry 'S-1-5-32-544' $null)
Table 20 (Entry $null $safe)
Table 21 (Entry 'S-1-5-32-544' $safe 'Install' 1040)
$svc = 'S-1-5-21-1-2-3-1001'
Table 0 (Entry 'S-1-5-32-544' @($trusted, (Rule $svc $Modify)) 'Logs') $svc          # service Modify on logs only
Table 0 (Entry $svc $safe 'Logs') $svc
Table 20 (Entry $svc $safe 'Install') $svc
Table 20 (Entry 'S-1-5-32-544' @($trusted, (Rule $svc $Modify)) 'Install') $svc
Table 20 (Entry 'S-1-5-32-544' @($trusted, (Rule $svc $Full)) 'Logs') $svc          # no WriteDac/TakeOwnership
Table 20 (Entry 'S-1-5-32-544' @($trusted, (Rule 'S-1-5-21-1-2-3-1002' $Modify)) 'Logs') $svc
Table 0 (Entry 'S-1-5-32-544' @($trusted, (Rule $svc $RX)) 'Install') $svc
Reset-State
$tree = $safeTree + (Entry 'S-1-5-32-544' @($trusted, (Rule $svc $Modify)) 'Install' 16 'C:\Scale\app\x')
Expect-Code 20 { Assert-SafeTree 'C:\Scale' $svc }
if ($logLines[-1] -notmatch '^LC20 C:\\Scale\\app\\x S-1-5-21-1-2-3-1001$') { throw "log line: $($logLines[-1])" }
$unreadableTree = $true; Expect-Code 20 { Assert-SafeTree 'C:\Scale' '' }
$unreadableTree = $false; $tree = @(); Expect-Code 20 { Assert-SafeTree 'C:\Scale' '' }
Expect-Code 24 { throw [System.TimeoutException]::new('x') }

# ---- Prepare with a registered service: harden and verify before any stop ----
Reset-State
Check Prepare 0 'backup,harden,verify,files,verify,publish,stop,stopped' 'c:\scale\.\'
if ($hardenSid -ne 'S-1-5-18') { throw 'LocalSystem sid' }
$paths.ObjectName = '.\svc'; Check Prepare 0 'backup,harden,verify,files,verify,publish,stop,stopped'
if ($hardenSid -ne $svc) { throw 'service sid' }
Reset-State; $status = 'Stopped'; Check Prepare 0 'backup,harden,verify,files,verify,publish,stopped'
Reset-State; $stillUnsafe = $true; Check Prepare 25 'backup,harden,verify,restore'
Reset-State; $unreadableTree = $true; Check Prepare 25 'backup,harden,verify,restore'
Reset-State; $fail = 'harden'; Check Prepare 25 'backup,harden,restore'
Reset-State; $fail = 'backup'; Check Prepare 27 'backup'
Reset-State; $stillUnsafe = $true; $fail = 'restore'; Check Prepare 26 'backup,harden,verify,restore'
$prepared = 'backup,harden,verify,files,verify,publish'

# ---- Prepare cannot stop the service: files untouched, ACL stays hardened (no restore), service resumed (33) or 34 ----
Reset-State; $fail = 'stopped'; $failWith = [System.TimeoutException]::new('x'); $afterStop = 'StopPending'
Check Prepare 33 "$prepared,stop,stopped,rollback-stop,start,running"
Reset-State; $failOnce = 'stopped'; $afterStop = 'Stopped'; Check Prepare 33 "$prepared,stop,stopped,rollback-stop,start,running"
Reset-State; $fail = 'stop'; Check Prepare 33 "$prepared,stop,running"
Reset-State; $failOnce = 'stopped'; $fail = 'start'; $afterStop = 'Stopped'; Check Prepare 34 "$prepared,stop,stopped,rollback-stop,start"
Reset-State; $failOnce = 'stopped'; $fail = 'rollback-stop'; $afterStop = 'StopPending'; Check Prepare 34 "$prepared,stop,stopped,rollback-stop"
Reset-State; $fail = @('stop', 'running'); Check Prepare 34 "$prepared,stop,running"
Reset-State; $links = @('C:\Scale\app\junction'); Check Prepare 21 ''
Reset-State; $hardLinks = @('C:\Scale\app\x'); Check Prepare 21 ''
if ($logLines[-1] -ne 'LC21 hard link C:\Scale\app\x') { throw "log line: $($logLines[-1])" }
Reset-State; $hardUnreadable = $true; Check Prepare 21 ''
Reset-State; $hardLinks = @('C:\Scale\x'); Check Restart 21 ''
Reset-State; $code = 1060; $hardLinks = @('C:\Scale\x'); Check Prepare 21 ''
Reset-State; $paths.ObjectName = '.\other'; Check Prepare 22 ''
Reset-State; $paths.ObjectName = $null; Check Prepare 22 ''
Reset-State; Check Prepare 22 '' 'C:\Other'
foreach ($name in 'ImagePath', 'Application', 'AppDirectory') {
    Reset-State; $paths[$name] = 'C:\Other\app'; Check Prepare 22 ''
    Reset-State; $paths[$name] = $null; Check Prepare 22 ''
}
Reset-State; $denied = $true; Check Prepare 22 ''
Reset-State; $code = 5; Check Prepare 23 ''
Reset-State; $status = 'Unknown'; Check Prepare 23 'backup,harden,verify,files,verify,publish'

Reset-State; $fail = 'files'; Check Prepare 27 'backup,harden,verify,files,restore'
Reset-State; $fail = 'publish'; Check Prepare 27 'backup,harden,verify,files,verify,publish,restore'
Reset-State; $unsafeBackup = $true; Check Prepare 27 'backup,harden,verify,files,verify,restore'
Reset-State; $fail = @('files', 'restore'); Check Prepare 26 'backup,harden,verify,files,restore'

# ---- Install root guard: drive roots, 'C:', shares and system folders stop everything first ----
if ((Get-InstallRoot 'c:\scale\.\') -ne 'c:\scale' -or (Get-InstallRoot 'C:\Program Files\BalanzaService') -ne 'C:\Program Files\BalanzaService') { throw 'Get-InstallRoot' }
$badRoots = 'C:\', 'C:', 'c:\', '\\srv\share\', '\\srv\share', '\\?\C:\Scale', 'C:\Windows', 'C:\Windows\System32', 'C:\Program Files',
    'C:\Program Files (x86)', 'C:\ProgramData', 'c:\users\', 'C:\Scale\..', 'C:\Windows\..', ''
foreach ($root in $badRoots) {
    foreach ($phase in 'Prepare', 'Upgrade', 'Restart', 'Uninstall', 'Fresh', 'Rollback') { Reset-State; Check $phase 32 '' $root }
    Reset-State; $code = 1060; Check Prepare 32 '' $root
    Expect-Code 32 { Assert-Registration $root }
    Expect-Code 32 { Protect-AndVerify $root '' 'C:\Backup' }
    Expect-Code 32 { Initialize-FreshRoot $root 'C:\Backup' }
}

# ---- Fresh installation: create protected, or fail closed ----
Reset-State; $code = 1060; $rootState = 'Missing'; Check Prepare 10 'create,verify'
Reset-State; $code = 1060; $rootState = 'Missing'; $stillUnsafe = $true; Check Prepare 25 'create,verify'
Reset-State; $code = 1060; $rootState = 'Empty'; Check Prepare 10 'backup,harden,verify'
Reset-State; $code = 1060; $rootState = 'Empty'; $stillUnsafe = $true; Check Prepare 25 'backup,harden,verify,restore'
Reset-State; $code = 1060; $rootState = 'NonEmpty'; Check Prepare 28 ''
Reset-State; $code = 1060; $links = @('C:\Scale'); Check Prepare 21 ''
Reset-State; $code = 1060; $tree = $safeTree; Check Fresh 0 ('verify,install,' + ((1..9 | ForEach-Object { 'set' }) -join ',') + ',start,running')
Reset-State; $code = 1060; Check Fresh 20 'verify'
Reset-State; $tree = $safeTree; Check Fresh 23 ''

# ---- Other phases with a registered service verify the tree and never harden ----
Reset-State; $tree = $safeTree
Check Upgrade 0 'verify,start,running,health'
Check Restart 0 'verify,stop,stopped,start,running'
Check Uninstall 0 'verify,stop,stopped,remove'
$code = 0; $status = 'Stopped'; Check Restart 0 'verify,stopped,start,running'
# A failed start restores the previous version, starts it and confirms Running (29); otherwise 30.
Reset-State; $tree = $safeTree; $failOnce = @('start'); Check Upgrade 29 'verify,start,rollback-stop,restore-files,start,running'
Reset-State; $tree = $safeTree; $failOnce = @('running'); Check Upgrade 29 'verify,start,running,rollback-stop,restore-files,start,running'
Reset-State; $tree = $safeTree; $fail = 'start'; Check Upgrade 30 'verify,start,rollback-stop,restore-files,start'
Reset-State; $tree = $safeTree; $failOnce = @('start'); $fail = 'restore-files'; Check Upgrade 30 'verify,start,rollback-stop,restore-files'
Reset-State; $tree = $safeTree; $failOnce = @('start'); $fail = 'rollback-stop'; Check Upgrade 30 'verify,start,rollback-stop'
Reset-State; $tree = $safeTree; $fail = 'start'; Check Restart failure 'verify,stop,stopped,start'
Reset-State; $tree = $safeTree; $fail = 'running'; Check Upgrade 30 'verify,start,running,rollback-stop,restore-files,start,running'
Reset-State; $tree = $safeTree; $fail = 'remove'; Check Uninstall failure 'verify,stop,stopped,remove'
Reset-State; $tree = $safeTree; $pending = $true; Check Uninstall 23 'verify,stop,stopped,remove'
# 1072 after nssm remove: marked for deletion, the removal succeeded; any other code is still a failure.
Reset-State; $tree = $safeTree; $afterRemove = 1072; Check Uninstall 0 'verify,stop,stopped,remove'
if ($logLines[-1] -ne 'service marked for deletion') { throw "log line: $($logLines[-1])" }
Reset-State; $tree = $safeTree; $afterRemove = 5; Check Uninstall 23 'verify,stop,stopped,remove'

# ---- Application health after Confirm-Running: a crash loop or a dead port rolls back (29, or 30 if that fails) ----
$rolledBack = 'rollback-stop,restore-files,start,running'
Reset-State; $tree = $safeTree; $HealthSamples = 3; Check Upgrade 0 'verify,start,running,health,health,health'
Reset-State; $tree = $safeTree; $HealthSamples = 3; $health = @((Sample 'Running' $null $false), (Sample), (Sample)); Check Upgrade 0 'verify,start,running,health,health,health'
Reset-State; $tree = $safeTree; $HealthSamples = 2; $health = @((Sample 'Running' '10:1' $null)); Check Upgrade 0 'verify,start,running,health,health'
Reset-State; $tree = $safeTree; $HealthSamples = 3; $health = @((Sample 'Running' '10:1'), (Sample 'Running' '11:2'), (Sample 'Running' '12:3'))
Check Upgrade 29 "verify,start,running,health,health,$rolledBack"
if ($logLines -notcontains 'HEALTH child process restarted') { throw "health log: $logLines" }
Reset-State; $tree = $safeTree; $HealthSamples = 3; $health = @((Sample), (Sample 'Running' $null), (Sample)); Check Upgrade 29 "verify,start,running,health,health,$rolledBack"
Reset-State; $tree = $safeTree; $HealthSamples = 3; $health = @((Sample), (Sample 'Stopped'), (Sample)); Check Upgrade 29 "verify,start,running,health,health,$rolledBack"
Reset-State; $tree = $safeTree; $HealthSamples = 2; $health = @((Sample 'Running' $null)); Check Upgrade 29 "verify,start,running,health,health,$rolledBack"
Reset-State; $tree = $safeTree; $HealthSamples = 2; $health = @((Sample 'Running' '10:1' $false)); Check Upgrade 29 "verify,start,running,health,health,$rolledBack"
if ($logLines -notcontains 'HEALTH port not listening') { throw "health log: $logLines" }
Reset-State; $tree = $safeTree; $fail = 'health'; Check Upgrade 29 "verify,start,running,health,$rolledBack"
Reset-State; $tree = $safeTree; $HealthSamples = 2; $health = @((Sample), (Sample 'Running' '11:2')); $fail = 'restore-files'
Check Upgrade 30 'verify,start,running,health,health,rollback-stop,restore-files'
foreach ($phase in 'Upgrade', 'Restart', 'Uninstall') { Reset-State; Check $phase 20 'verify' }
Reset-State; $links = @('C:\Scale\logs'); Check Restart 21 ''
Reset-State; $code = 1060; Check Uninstall 0 ''
Reset-State; $code = 1060; Check Upgrade 23 ''
Reset-State; $code = 1060; Check Restart 23 ''
# ---- Rollback phase (setup failed or was cancelled after Prepare stopped the service) ----
Reset-State; Check Rollback 0 'rollback-stop,restore-files,start,running'
Reset-State; $fail = 'restore-files'; Check Rollback 30 'rollback-stop,restore-files'
Reset-State; $fail = 'running'; Check Rollback 30 'rollback-stop,restore-files,start,running'
Reset-State; $code = 1060; Check Rollback 23 ''
Reset-State; Check Rollback 22 '' 'C:\Other'
Write-Output 'Mock lifecycle checks passed'
