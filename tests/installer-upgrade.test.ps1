# Windows PowerShell 5.1. Loads only pure production decisions; every Windows adapter is an in-memory mock.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\service-lifecycle.ps1"
$body = [regex]::Match($source, '(?s)# Begin lifecycle decisions(.*?)# End lifecycle decisions').Groups[1].Value
if (!$body -or $body -match 'Get-Service|\.exe" @|HKLM:|& |Start-Process') { throw 'Unsafe test boundary' }
. ([scriptblock]::Create($body))
# Initialised with the constants, before any path can read it (RDD suggestion, AG-04e).
$initial = Get-Variable -Name DisableFailed -Scope Script -ValueOnly -ErrorAction SilentlyContinue
if ($initial -isnot [bool] -or $initial) { throw "DisableFailed not initialised: [$initial]" }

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

# ---- Lifecycle mocks: no registry, services, ACLs, handles or disk access ----
function Record($action) {
    $script:events += $action
    $once = $action -in $script:failOnce
    if ($once) { $script:failOnce = @($script:failOnce | Where-Object { $_ -ne $action }) }
    if ($once -or $action -in $script:fail) { throw $(if ($script:failWith) { $script:failWith } else { 'Simulated failure' }) }
}
function Write-LifecycleLog($Message) { $script:logLines += $Message }
function Read-ServiceCode {
    if ($script:codeQueue.Count) { $next = $script:codeQueue[0]; $script:codeQueue = @($script:codeQueue | Select-Object -Skip 1); return $next }
    $script:code
}
function Read-Registration($Key, $Name) {
    if ($script:denied) { throw 'Denied' }
    $script:paths[$Name]
}
function Resolve-ServiceSid($Account) { if ($Account -eq '.\svc') { 'S-1-5-21-1-2-3-1001' } else { throw 'Unknown account' } }
function Read-LinkedPaths($Root) { if ($Root -ne 'C:\Backup') { $script:links } }
function Read-HardLinkedPaths($Root) { if ($script:hardUnreadable) { throw 'Denied' }; if ($Root -ne 'C:\Backup') { $script:hardLinks } }
function Read-RootState($Root) { if ($Root -eq 'C:\Backup') { $script:backupState } else { $script:rootState } }
function Read-TreeSecurity($Root) {
    if ($Root -eq 'C:\Backup') { Record 'bverify'; return $script:backupTree }
    Record 'verify'
    if ($script:unreadableTree) { throw 'Denied' }
    if ($script:unsafeBackup -and ($script:events -contains 'files')) { return $unsafeTree }
    $script:tree
}
# A folder name maps to what the real adapters report: FileId key, reparse flag and final path.
function Node($key, $final = 'C:\Scale', $reparse = $false) { [pscustomobject]@{ Key = $key; Reparse = $reparse; Final = $final } }
function Read-NodeIdentity($Path) { $script:identityReads++; $script:nodes[$Path] }
function Open-PinnedDirectory($Path, $ForRename = $true) { Record 'pin'; if ($script:pinFails) { throw 'open failed 32' }; New-Object IO.MemoryStream }
function Read-PinnedIdentity($Handle) { $script:nodes['C:\Scale'] }
function Move-Pinned($Handle, $To) {
    Record 'rename'
    if ($script:renameResult) { return $script:renameResult }
    $script:nodes[$To] = Node $script:nodes['C:\Scale'].Key $To; $script:nodes.Remove('C:\Scale'); 0   # the final path follows the rename
}
function Move-Directory($From, $To, $ExpectedKey) {
    Record $(if ($To -like '*.new-*') { 'move-new' } else { 'move-back' })
    if ($script:moveBackResult -and $To -notlike '*.new-*') { return $script:moveBackResult }
    if ($script:moveResult) { return $script:moveResult }
    if ($ExpectedKey -and $script:nodes[$From].Key -ne $ExpectedKey) { return -1 }
    $script:nodes[$To] = Node $script:nodes[$From].Key $To $script:nodes[$From].Reparse; $script:nodes.Remove($From); 0
}
function Remove-EmptyRoot($Root) { Record 'delete-empty'; $script:nodes.Remove($Root) }
function New-ProtectedDirectory($Path, $Sddl) { Record 'create-backup'; $script:backupState = 'Empty' }
function New-ProtectedRoot($Root) {
    Record 'create'
    if ($script:squat) { $script:nodes[$Root] = Node '9|9' $Root; throw 'create failed 183' }
    $script:nodes[$Root] = Node '1|200' $Root
    if (!$script:stillUnsafe) { $script:tree = $safeTree }
}
function New-ProtectedTree($Root, $ServiceSid) { Record 'tree'; $script:treeSid = $ServiceSid }
function Read-ConfigBytes($Root) { Record 'config'; if ($script:configFail) { throw 'unsafe' }; [Text.Encoding]::UTF8.GetBytes($script:configText) }
function Write-NewFile($Path, $Bytes) { Record 'write-config' }
function Read-StateFile($Dir, $Name) { $script:state[$Name] }
function Write-StateFile($Dir, $Name, $Lines) { Record ('write-' + $Name.Split('.')[0]); $script:state[$Name] = @($Lines); if ($Name -eq 'intent.txt') { $script:phases += $Lines[3] } }
function Remove-StateFile($Dir, $Name) { Record ('remove-' + $Name.Split('.')[0]); $script:state.Remove($Name) }
function Backup-InstallFiles($Root, $Dir) { Record 'files' }
function Publish-InstallBackup($Dir) { Record 'publish' }
function Restore-InstallFiles($Root, $Dir) { Record 'restore-files' }
function Stop-ServiceForRollback { Record 'rollback-stop' }
function Disable-ServiceStart { Record 'disable'; $script:startMode = 'Disabled' }
function Enable-ServiceStart { Record 'enable'; $script:startMode = 'Auto' }
function Read-ServiceStartMode { $script:startMode }
function Read-AgentConfig($Root) { Record 'config-read'; if ($script:agentConfigFails) { throw 'unreadable' }; $script:agentConfig }
function Read-LinkProfile { $script:linkProfile }
function Read-LinkCode { Record 'ask-code'; $script:linkCode }
function Test-LinkPending($Env) { $script:pendingLinks -contains $Env }
function Publish-LinkCode($Env, $Origin, $Code, $Delivery) {
    if ($script:publishRace) { $script:pendingLinks += $Env }   # another delivery landed first
    Record 'publish-code'
    $script:published = @($Env, $Origin, $Code, $Delivery)
}
function Test-LinkSession($Env) { $script:linkSessions -contains $Env }
function Read-LinkConfirm { Record 'ask-confirm'; $script:linkConfirm }
function New-LinkDelivery { $script:delivery }
function Show-LinkWait { Record 'wait-result' }
function Wait-LinkInterval { $script:linkWaits++ }
# One element per read; the last one repeats.
function Read-LinkResult($Env) {
    $script:resultReads++
    if ($Env -ne $script:published[0]) { throw "result read for $Env" }
    $script:linkResults[[Math]::Min($script:resultReads, $script:linkResults.Count) - 1]
}
function LinkResult($status, $reason = 'register', $delivery = $script:delivery) {
    [pscustomobject]@{ profile = 'production'; status = $status; reason = $reason; at = '2026-12-19T00:00:00.000Z'; delivery = $delivery }
}
function Read-AgentRoot { if ($script:agentUnreadable) { throw 'Denied' }; $script:agentEntry }
function New-AgentRoot {
    Record 'agent-create'
    if ($script:agentSquat) { $script:agentEntry = $script:agentSquat; throw 'create failed 183' }
    $script:agentEntry = $agentSafe
}
function Invoke-Nssm {
    $script:nssm += ($args -join ' ')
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
function Wait-MoveRetry { }
function Wait-RemovalInterval { $script:waits++ }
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
# What Read-AgentRoot reports; InheritanceFlags 3 = ContainerInherit and ObjectInherit.
function AgentRule($sid, $type = 'Allow', $inherit = 3) { @{ IdentityReference = @{ Value = $sid }; AccessControlType = $type; InheritanceFlags = $inherit } }
function AgentEntry($owner = 'S-1-5-32-544', $rules = @((AgentRule 'S-1-5-18'), (AgentRule 'S-1-5-32-544')), $protected = $true, $reparse = $false, $container = $true) {
    [pscustomobject]@{ Container = $container; Reparse = $reparse; Owner = $owner; Protected = $protected; Rules = $rules }
}
$agentSafe = AgentEntry
function Reset-State {
    $script:code = 0; $script:codeQueue = @(); $script:status = 'Running'; $script:fail = @(); $script:failOnce = @(); $script:unsafeBackup = $false; $script:failWith = $null
    $script:links = @(); $script:hardLinks = @(); $script:hardUnreadable = $false; $script:denied = $false; $script:unreadableTree = $false; $script:stillUnsafe = $false
    $script:pending = $false; $script:afterRemove = 1060; $script:afterStop = 'Running'; $script:waits = 0
    $script:HealthSamples = 1; $script:MoveAttempts = 2; $script:RemovalAttempts = 3; $script:healthIndex = 0; $script:health = @(Sample)
    $script:rootState = 'Empty'; $script:backupState = 'Empty'; $script:backupTree = $safeTree; $script:logLines = @()
    $script:state = @{}; $script:nodes = @{ 'C:\Scale' = (Node '1|100') }; $script:pinFails = $false; $script:renameResult = 0; $script:phases = @(); $script:identityReads = 0; $script:moveResult = 0; $script:moveBackResult = 0; $script:startMode = 'Auto'
    $script:squat = $false; $script:configFail = $false; $script:configText = '{"server":{"port":1337}}'; $script:treeSid = $null
    $script:paths = @{ ImagePath = '"C:\Scale\nssm.exe"'; Application = 'C:\Scale\node.exe'; AppDirectory = 'C:\Scale\app'; ObjectName = 'LocalSystem' }
    $script:tree = $unsafeTree
    $script:agentEntry = $agentSafe; $script:agentSquat = $null; $script:agentUnreadable = $false; $script:nssm = @()
    $script:agentConfig = [pscustomobject]@{ agent = [pscustomobject]@{ enabled = $true; origins = [pscustomobject]@{ production = 'https://staging.example.com' } } }
    $script:agentConfigFails = $false; $script:linkProfile = '1'; $script:linkCode = '01234567'; $script:pendingLinks = @(); $script:publishRace = $false; $script:published = $null
    $script:LinkWaitSeconds = 3; $script:delivery = 'd' * 32; $script:linkSessions = @(); $script:linkConfirm = $null; $script:linkWaits = 0; $script:resultReads = 0
    $script:linkResults = @((LinkResult 'linked'))
}
# A root the helper created: marker present and the tree safe, so Prepare upgrades in place.
function Set-Marked { $script:state['marker.txt'] = @('1|100', 'C:\Scale'); $script:tree = $safeTree }
# What a Prepare that stopped half way leaves: the old tree renamed aside and the intent record (guid g).
$g = '0123456789abcdef0123456789abcdef'
function Set-Interrupted($newRoot) {
    $script:nodes = @{ "C:\Scale.old-$g" = (Node '1|100' "C:\Scale.old-$g") }
    if ($newRoot) { $script:nodes['C:\Scale'] = (Node '1|200'); $script:state['marker.txt'] = @('1|200', 'C:\Scale') }
    $script:state['intent.txt'] = @($g, 'C:\Scale', '1|100', 'pending')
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

# ---- Prepare with a registered service: a marked, safe, link free root upgrades in place (no ACL write, no rename) ----
$fast = 'bverify,verify'                   # backup folder check, then the marker fast-path check
$prepared = "$fast,files,verify,publish"
$head = 'bverify,pin,config,write-intent'  # backup folder check, pinned root and config.json checked, intent written
$moved = "$head,stop,stopped,rename"
$built = "$moved,create,tree,write-config,verify,write-marker"
$undone = 'remove-marker,remove-intent'
$back = 'rollback-stop,start,running'
Reset-State; Set-Marked; Check Prepare 0 "$prepared,stop,stopped" 'c:\scale\.\'
Reset-State; Set-Marked; $status = 'Stopped'; Check Prepare 0 "$prepared,stopped"
Reset-State; Set-Marked; $fail = 'files'; Check Prepare 27 "$fast,files"
Reset-State; Set-Marked; $fail = 'publish'; Check Prepare 27 $prepared
Reset-State; Set-Marked; $unsafeBackup = $true; Check Prepare 27 "$fast,files,verify"
Reset-State; Set-Marked; $fail = 'bverify'; Check Prepare 20 'bverify'
Reset-State; $backupTree = $unsafeTree; Check Prepare 20 'bverify'
Reset-State; Set-Marked; $state['intent.txt'] = @($g, 'C:\Scale', '1|100', 'committed'); Check Prepare 0 "$prepared,stop,stopped"
Reset-State; Set-Marked; $state['intent.txt'] = @($g, 'C:\Other', '1|100', 'pending'); Check Prepare 0 "$prepared,stop,stopped"
Reset-State; Set-Marked; $state['intent.txt'] = @('xyz', 'C:\Scale', '1|100', 'pending'); Check Prepare 0 "$prepared,stop,stopped"

# ---- Prepare cannot stop the service: nothing moved or copied over, service resumed (33) or 34 ----
Reset-State; Set-Marked; $fail = 'stopped'; $failWith = [System.TimeoutException]::new('x'); $afterStop = 'StopPending'
Check Prepare 33 "$prepared,stop,stopped,rollback-stop,start,running"
if ($logLines -notcontains 'STOP failed LC24 x') { throw "stop log: $logLines" }
Reset-State; Set-Marked; $failOnce = 'stopped'; $afterStop = 'Stopped'; Check Prepare 33 "$prepared,stop,stopped,rollback-stop,start,running"
Reset-State; Set-Marked; $fail = 'stop'; Check Prepare 33 "$prepared,stop,running"
Reset-State; Set-Marked; $failOnce = 'stopped'; $fail = 'start'; $afterStop = 'Stopped'; Check Prepare 34 "$prepared,stop,stopped,rollback-stop,start"
Reset-State; Set-Marked; $failOnce = 'stopped'; $fail = 'rollback-stop'; $afterStop = 'StopPending'; Check Prepare 34 "$prepared,stop,stopped,rollback-stop"
Reset-State; Set-Marked; $fail = @('stop', 'running'); Check Prepare 34 "$prepared,stop,running"
Reset-State; Set-Marked; $status = 'Unknown'; Check Prepare 23 $prepared
# The real station registers ImagePath as the unquoted <root>\nssm.exe with no arguments (probe 2026-12-12); other forms fail closed.
Reset-State; Set-Marked; $paths.ImagePath = 'C:\Scale\nssm.exe'; Check Prepare 0 "$prepared,stop,stopped"
Reset-State; $paths.ImagePath = 'C:\Scale\nssm.exe BalanzaService'; Check Prepare 22 ''
Reset-State; $paths.ImagePath = '"C:\Scale\nssm.exe" BalanzaService'; Check Prepare 22 ''
Reset-State; $paths.ObjectName = '.\other'; Check Prepare 22 ''
Reset-State; $paths.ObjectName = $null; Check Prepare 22 ''
Reset-State; Check Prepare 22 '' 'C:\Other'
foreach ($name in 'ImagePath', 'Application', 'AppDirectory') {
    Reset-State; $paths[$name] = 'C:\Other\app'; Check Prepare 22 ''
    Reset-State; $paths[$name] = $null; Check Prepare 22 ''
}
Reset-State; $denied = $true; Check Prepare 22 ''
Reset-State; $code = 5; Check Prepare 23 ''

# ---- Migration: no marker, a marker that does not match, an unsafe tree or links all rebuild the root ----
Reset-State; Check Prepare 11 $built
if ($state['intent.txt'][3] -ne 'pending' -or $state['intent.txt'][2] -ne '1|100' -or $state['marker.txt'][0] -ne '1|200') { throw "records: $($state['intent.txt'])" }
if ($nodes['C:\Scale'].Key -ne '1|200' -or @($nodes.Keys | Where-Object { $_ -like "C:\Scale.old-$($state['intent.txt'][0])" }).Count -ne 1) { throw 'rename' }
Reset-State; $links = @('C:\Scale\app\junction'); $hardLinks = @('C:\Scale\x'); Check Prepare 11 $built   # old links never block a migration
Reset-State; $paths.ObjectName = '.\svc'; Check Prepare 11 $built
if ($treeSid -ne $svc) { throw 'service sid not passed to the new tree' }
Reset-State; Set-Marked; $state['marker.txt'] = @('1|999', 'C:\Scale'); Check Prepare 11 $built
Reset-State; Set-Marked; $state['marker.txt'] = @('1|100', 'C:\Other'); Check Prepare 11 $built
Reset-State; Set-Marked; $tree = $unsafeTree; Check Prepare 11 "$fast,pin,config,write-intent,stop,stopped,rename,create,tree,write-config,verify,write-marker"
Reset-State; Set-Marked; $links = @('C:\Scale\x'); Check Prepare 11 $built
Reset-State; $backupState = 'Missing'; Check Prepare 11 "create-backup,$built"
Reset-State; $backupState = 'Missing'; $fail = 'create-backup'; Check Prepare 27 'create-backup'
Reset-State; $configText = [string][char]0xFEFF + '{}'; Check Prepare 11 $built

# ---- Migration refusals change nothing: config.json, the pinned root, intent and a folder in use ----
Reset-State; $configFail = $true; Check Prepare 37 'bverify,pin,config'
foreach ($text in '', '[1]', '"x"', '12', 'not json', '{') { Reset-State; $configText = $text; Check Prepare 37 'bverify,pin,config' }
Reset-State; $pinFails = $true; Check Prepare 35 'bverify,pin,pin'
Reset-State; $nodes['C:\Scale'] = Node '1|100' 'C:\Scale' $true; Check Prepare 21 'bverify,pin'
Reset-State; $nodes['C:\Scale'] = Node '1|100' 'C:\Other'; Check Prepare 21 'bverify,pin'
Reset-State; $fail = 'write-intent'; Check Prepare 27 $head
Reset-State; $fail = 'stopped'; $failWith = [System.TimeoutException]::new('x'); $afterStop = 'StopPending'
Check Prepare 33 "$head,stop,stopped,rollback-stop,start,running"
Reset-State; $renameResult = 32; $afterStop = 'Stopped'; Check Prepare 35 "$head,stop,stopped,rename,rename,rollback-stop,start,running"
if ($nodes['C:\Scale'].Key -ne '1|100' -or $nodes.Count -ne 1) { throw 'a blocked rename moved something' }
Reset-State; $renameResult = 32; $afterStop = 'Stopped'; $fail = 'start'; Check Prepare 34 "$head,stop,stopped,rename,rename,rollback-stop,start"

# ---- Failure after the move: the old tree comes back by FileId, whatever took the name is renamed aside, never entered ----
Reset-State; $squat = $true; $afterStop = 'Stopped'; Check Prepare 36 "$moved,create,move-new,move-back,$undone,$back"
$squatter = @($nodes.Keys | Where-Object { $_ -like 'C:\Scale.new-*' })
if ($nodes['C:\Scale'].Key -ne '1|100' -or $squatter.Count -ne 1 -or $nodes[$squatter[0]].Key -ne '9|9' -or $state.Count) { throw 'squat recovery' }
Reset-State; $fail = 'create'; $afterStop = 'Stopped'; Check Prepare 38 "$moved,create,move-back,$undone,$back"
Reset-State; $fail = 'write-config'; $afterStop = 'Stopped'; Check Prepare 38 "$moved,create,tree,write-config,move-new,move-back,$undone,$back"
Reset-State; $stillUnsafe = $true; $afterStop = 'Stopped'; Check Prepare 38 "$moved,create,tree,write-config,verify,move-new,move-back,$undone,$back"
Reset-State; $fail = 'write-marker'; $afterStop = 'Stopped'; Check Prepare 38 "$built,move-new,move-back,$undone,$back"
if ($nodes['C:\Scale'].Key -ne '1|100') { throw 'old tree not back' }

# ---- A crash leaves the intent record; the next Rollback or Prepare recovers from it ----
Reset-State; Set-Interrupted $false; Check Rollback 0 "rollback-stop,move-back,$undone,start,running"
Reset-State; Set-Interrupted $true; Check Rollback 0 "rollback-stop,move-new,move-back,$undone,start,running"
if ($nodes['C:\Scale'].Key -ne '1|100' -or $state.Count -or @($nodes.Keys | Where-Object { $_ -like 'C:\Scale.new-*' }).Count -ne 1) { throw 'crash recovery' }
Reset-State; Set-Interrupted $false; Check Prepare 11 "bverify,stop,stopped,move-back,$undone,pin,config,write-intent,stop,stopped,rename,create,tree,write-config,verify,write-marker"
Reset-State; Set-Interrupted $true; $afterStop = 'Stopped'; Check Prepare 11 "bverify,move-new,move-back,$undone,pin,config,write-intent,stop,stopped,rename,create,tree,write-config,verify,write-marker"
Reset-State; Set-Interrupted $false; $moveResult = 5; Check Rollback 30 'rollback-stop,move-back,move-back,disable'
Reset-State; Set-Interrupted $false; $nodes["C:\Scale.old-$g"] = Node '7|7'; Check Rollback 30 'rollback-stop,disable'
Reset-State; $state['intent.txt'] = @($g, 'C:\Scale', '1|100', 'pending'); Check Rollback 0 "rollback-stop,$undone,start,running"   # nothing had moved

# ---- B1: a root that cannot be verified or undone never starts: the service is disabled (sc.exe, never nssm from the folder), never started ----
Reset-State; $squat = $true; $moveResult = 5; Check Prepare 30 "$moved,create,move-new,move-new,disable"
if (!$state.ContainsKey('intent.txt')) { throw 'intent dropped after a failed recovery' }
if ($startMode -ne 'Disabled' -or $logLines[-1] -notmatch '^LC30 restore C:\\Scale\.old-.*; service disabled$') { throw "squat handle: $startMode $($logLines[-1])" }
$squat = $false; $moveResult = 0; $afterStop = 'Running'      # the administrator freed the folder: the next Prepare recovers, re-enables and migrates again
Check Prepare 11 "bverify,stop,stopped,move-new,move-back,enable,$undone,pin,config,write-intent,stop,stopped,rename,create,tree,write-config,verify,write-marker"
if ($startMode -ne 'Auto') { throw 'start not re-enabled' }
Reset-State; $squat = $true; $moveBackResult = 183; Check Prepare 30 "$moved,create,move-new,move-back,move-back,disable"
if ($startMode -ne 'Disabled' -or $events -contains 'start') { throw 'name recreated: service not disabled' }
Reset-State; $squat = $true; $moveResult = 5; $fail = 'disable'; Check Prepare 30 "$moved,create,move-new,move-new,disable"
if ($logLines[-1] -notmatch '; DISABLE FAILED$') { throw "disable failure: $($logLines[-1])" }
Reset-State; Set-Marked; $startMode = 'Disabled'; Check Prepare 0 "bverify,verify,enable,files,verify,publish,stop,stopped"   # marked and safe again

# ---- R4-002: only a recorded 'healthy' phase on the marked root is committed; a running service alone is not health ----
Reset-State; Set-Interrupted $true; $state['intent.txt'] = @($g, 'C:\Scale', '1|100', 'healthy'); $tree = $safeTree
Check Prepare 0 "bverify,write-intent,verify,files,verify,publish,stop,stopped"
if ($state['intent.txt'][3] -ne 'committed') { throw 'intent not committed' }
Reset-State; Set-Interrupted $true; Check Prepare 11 "bverify,stop,stopped,move-new,move-back,$undone,pin,config,write-intent,stop,stopped,rename,create,tree,write-config,verify,write-marker"
Reset-State; Set-Interrupted $false; $moveResult = 5; Check Prepare 42 'bverify,stop,stopped,move-back,move-back,disable'   # undo failed while the service still reports Running
if ($startMode -ne 'Disabled') { throw 'start not disabled' }
# ---- A1: with .old missing the marked root is kept (41 on rollback), anything else fails closed ----
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); $tree = $safeTree; $afterStop = 'Stopped'; $status = 'Stopped'
Check Prepare 0 'bverify,write-intent,verify,files,verify,publish,stopped'
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); $state.Remove('marker.txt'); $afterStop = 'Stopped'; Check Prepare 30 'bverify,disable'
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); Check Rollback 41 'rollback-stop,write-intent,start,running'

# ---- A4: a backup folder that is not safe is named in the log; the code stays 20 ----
Reset-State; $backupTree = $unsafeTree; Check Prepare 20 'bverify'
if ($logLines[-1] -ne 'LC20 backup folder C:\Backup') { throw "backup folder log: $($logLines[-1])" }

# ---- AG-04d follow-up: 41 kept and running, 43 kept and NOT running (start failure logged), 44 undo failed and start could not be disabled ----
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); Check Rollback 41 'rollback-stop,write-intent,start,running'
if ($logLines[-1] -ne 'LC41 previous version missing, marked root kept, service Running') { throw "41 line: $($logLines[-1])" }
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); $afterStop = 'Stopped'; Check Rollback 43 'rollback-stop,write-intent,start,running'
if ($logLines[-1] -ne 'LC43 previous version missing, marked root kept, service Stopped') { throw "43 line: $($logLines[-1])" }
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); $afterStop = 'Stopped'; $fail = 'start'; Check Rollback 43 'rollback-stop,write-intent,start'
if ($logLines -notcontains 'START failed Simulated failure') { throw "start detail not logged: $logLines" }
Reset-State; Set-Interrupted $false; $moveResult = 5; $fail = 'disable'; Check Prepare 44 'bverify,stop,stopped,move-back,move-back,disable'
if ($startMode -ne 'Auto' -or $logLines[-1] -notmatch 'start NOT disabled \(DISABLE FAILED\)$') { throw "44 line: $($logLines[-1])" }
# Upgrade re-enable: no identity read while start is enabled; one read, against the marker's FileId, when it is disabled.
Reset-State; Set-Interrupted $true; $tree = $safeTree; Check Upgrade 0 'verify,set,set,set,start,running,health,write-intent,write-intent'
if ($identityReads) { throw "identity read on a healthy upgrade: $identityReads" }
Reset-State; Set-Interrupted $true; $tree = $safeTree; $startMode = 'Disabled'; Check Upgrade 0 'verify,enable,set,set,set,start,running,health,write-intent,write-intent'
if ($identityReads -ne 1) { throw "identity reads: $identityReads" }
Reset-State; Set-Interrupted $true; $tree = $safeTree; $startMode = 'Disabled'; $state['marker.txt'] = @('1|999', 'C:\Scale')
Check Upgrade 29 "verify,rollback-stop,move-new,move-back,enable,$undone,start,running"

# ---- Install root guard: drive roots, 'C:', shares and system folders stop everything first ----
if ((Get-InstallRoot 'c:\scale\.\') -ne 'c:\scale' -or (Get-InstallRoot 'C:\Program Files\BalanzaService') -ne 'C:\Program Files\BalanzaService') { throw 'Get-InstallRoot' }
$badRoots = 'C:\', 'C:', 'c:\', '\\srv\share\', '\\srv\share', '\\?\C:\Scale', 'C:\Windows', 'C:\Windows\System32', 'C:\Program Files',
    'C:\Program Files (x86)', 'C:\ProgramData', 'c:\users\', 'C:\Scale\..', 'C:\Windows\..', ''
foreach ($root in $badRoots) {
    foreach ($phase in 'Prepare', 'Upgrade', 'Restart', 'Uninstall', 'Fresh', 'Rollback') { Reset-State; Check $phase 32 '' $root }
    Reset-State; $code = 1060; Check Prepare 32 '' $root
    Expect-Code 32 { Assert-Registration $root }
    Expect-Code 32 { Initialize-FreshRoot $root 'C:\Backup' }
}

# ---- Fresh installation: strict create (never adopt), protected in the same call, marker written ----
Reset-State; $code = 1060; $rootState = 'Missing'; Check Prepare 10 'bverify,create,verify,write-marker'
if ($state['marker.txt'][0] -ne '1|200') { throw 'marker' }
Reset-State; $code = 1060; $rootState = 'Missing'; $stillUnsafe = $true; Check Prepare 25 'bverify,create,verify'
Reset-State; $code = 1060; $rootState = 'Missing'; $fail = 'create'; Check Prepare 25 'bverify,create'
Reset-State; $code = 1060; $rootState = 'Missing'; $squat = $true; Check Prepare 25 'bverify,create'
Reset-State; $code = 1060; $rootState = 'Missing'; $backupState = 'Missing'; Check Prepare 10 'create-backup,bverify,create,verify,write-marker'
Reset-State; $code = 1060; $backupState = 'Missing'; $fail = 'create-backup'; Check Prepare 27 'create-backup'
Reset-State; $code = 1060; $backupTree = $unsafeTree; Check Prepare 20 'bverify'
Reset-State; $code = 1060; $rootState = 'Empty'; Check Prepare 10 'bverify,delete-empty,create,verify,write-marker'
Reset-State; $code = 1060; $rootState = 'Empty'; $fail = 'delete-empty'; Check Prepare 28 'bverify,delete-empty'
Reset-State; $code = 1060; $rootState = 'NonEmpty'; Check Prepare 28 'bverify'
Reset-State; $code = 1060; $links = @('C:\Scale'); Check Prepare 21 ''
Reset-State; $code = 1060; $tree = $safeTree; Check Fresh 0 ('verify,install,' + ((1..12 | ForEach-Object { 'set' }) -join ',') + ',start,running')
Reset-State; $code = 1060; Check Fresh 20 'verify'
Reset-State; $tree = $safeTree; Check Fresh 23 ''

# ---- T8b: the 20 s stop window and the agent folder, in Fresh and in Upgrade; neither changes an exit code ----
$stopCalls = 'set BalanzaService AppStopMethodConsole 20000|set BalanzaService AppStopMethodWindow 20000|set BalanzaService AppStopMethodThreads 20000'
function Assert-StopWindow { $set = @($script:nssm | Where-Object { $_ -like 'set BalanzaService AppStopMethod*' }) -join '|'; if ($set -ne $stopCalls) { throw "stop window: $set" } }
$freshSets = (1..9 | ForEach-Object { 'set' }) -join ','
Reset-State; $code = 1060; $tree = $safeTree; $agentEntry = $null; Check Fresh 0 "verify,install,$freshSets,agent-create,set,set,set,start,running"; Assert-StopWindow
if ($logLines.Count) { throw "agent folder log: $logLines" }
Reset-State; $code = 1060; $tree = $safeTree; Check Fresh 0 "verify,install,$freshSets,set,set,set,start,running"; Assert-StopWindow
Reset-State; $tree = $safeTree; $agentEntry = $null; Check Upgrade 0 'verify,agent-create,set,set,set,start,running,health'; Assert-StopWindow
Reset-State; $tree = $safeTree; Check Upgrade 0 'verify,set,set,set,start,running,health'; Assert-StopWindow   # existing protected folder kept as is
if ($logLines.Count) { throw "agent folder log: $logLines" }
# Never adopted, changed or fatal: what profile-store would refuse is only logged (the agent then fails closed).
$svcUser = 'S-1-5-21-1-2-3-1001'
$badAgents = @((AgentEntry $svcUser), (AgentEntry 'S-1-5-32-545'), (AgentEntry 'S-1-5-32-544' @((AgentRule 'S-1-5-18'), (AgentRule 'S-1-5-32-545' 'Allow' 0))),
    (AgentEntry 'S-1-5-32-544' @((AgentRule 'S-1-5-18'), (AgentRule 'S-1-5-11' 'Deny'))), (AgentEntry 'S-1-5-32-544' @((AgentRule 'S-1-5-18' 'Allow' 1))),
    (AgentEntry 'S-1-5-32-544' @()), (AgentEntry -protected $false), (AgentEntry -reparse $true), (AgentEntry -container $false))
foreach ($bad in $badAgents) {
    if (Test-AgentRoot $bad) { throw "unsafe agent folder accepted: $($bad | ConvertTo-Json -Depth 4 -Compress)" }
    Reset-State; $tree = $safeTree; $agentEntry = $bad; Check Upgrade 0 'verify,set,set,set,start,running,health'
    if ($logLines -notcontains 'AGENT folder TrazamarAgent not safe, left untouched') { throw "unsafe agent folder not logged: $logLines" }
}
if (!(Test-AgentRoot $agentSafe) -or !(Test-AgentRoot (AgentEntry 'S-1-5-18' @((AgentRule 'S-1-5-18' 'Allow' 2))))) { throw 'safe agent folder refused' }
Reset-State; $code = 1060; $tree = $safeTree; $agentEntry = $null; $agentSquat = AgentEntry $svcUser    # created by someone else first (183)
Check Fresh 0 "verify,install,$freshSets,agent-create,set,set,set,start,running"
if ($logLines -notcontains 'AGENT folder TrazamarAgent not safe, left untouched') { throw "squat not logged: $logLines" }
Reset-State; $tree = $safeTree; $agentEntry = $null; $fail = 'agent-create'; Check Upgrade 0 'verify,agent-create,set,set,set,start,running,health'
if ($logLines -notcontains 'AGENT folder TrazamarAgent not created: Simulated failure') { throw "create failure: $logLines" }
Reset-State; $tree = $safeTree; $agentUnreadable = $true; Check Upgrade 0 'verify,set,set,set,start,running,health'
if ($logLines -notcontains 'AGENT folder TrazamarAgent not created: Denied') { throw "unreadable: $logLines" }
# A stop window that cannot be set rolls the upgrade back like any failure before the start (29).
Reset-State; Set-Marked; $failOnce = @('set'); Check Upgrade 29 'verify,set,rollback-stop,verify,restore-files,start,running'

# ---- T8b link helper (Link phase, run elevated by lanzador.ps1 -Accion Vincular): verify like Restart, deliver once, restart ----
function Assert-CodeNotLogged { if (($script:logLines -join "`n") -match '01234567|7654321') { throw "code logged: $logLines" } }
$linked = 'verify,config-read,ask-code,publish-code,stop,stopped,start,running,wait-result'
Reset-State; $tree = $safeTree; Check Link 0 $linked
if (($published -join '|') -ne "production|https://staging.example.com|01234567|$delivery") { throw "published: $published" }
if ($resultReads -ne 1 -or $linkWaits -ne 0 -or $logLines -notcontains 'LINK production linked register') { throw "result: $resultReads $linkWaits $logLines" }
Assert-CodeNotLogged
Reset-State; $tree = $safeTree; $status = 'Stopped'; Check Link 0 'verify,config-read,ask-code,publish-code,stopped,start,running,wait-result'
Reset-State; $tree = $safeTree; $linkProfile = '2'; $agentConfig.agent.origins | Add-Member training 'https://training.example.com'
Check Link 0 $linked
if (($published -join '|') -ne "training|https://training.example.com|01234567|$delivery") { throw "published: $published" }
# Agent not enabled (absent, false, a string) or no origin for the chosen profile: 51, nothing asked, written or restarted.
foreach ($config in @([pscustomobject]@{}, [pscustomobject]@{ agent = [pscustomobject]@{ enabled = $false; origins = $agentConfig.agent.origins } },
        [pscustomobject]@{ agent = [pscustomobject]@{ enabled = 'true'; origins = $agentConfig.agent.origins } })) {
    Reset-State; $tree = $safeTree; $agentConfig = $config; Check Link 51 'verify,config-read'
}
Reset-State; $tree = $safeTree; $agentConfigFails = $true; Check Link 51 'verify,config-read'
foreach ($origin in $null, '', "https://staging.example.com`n", 'http://staging.example.com', 'https://staging.example.com/api', 'https://a b', 7) {
    Reset-State; $tree = $safeTree; $agentConfig.agent.origins.production = $origin; Check Link 51 'verify,config-read'
}
Reset-State; $tree = $safeTree; $linkProfile = '2'; Check Link 51 'verify,config-read'    # no training origin configured
foreach ($choice in '3', '', $null, ' 1', 'produccion') { Reset-State; $tree = $safeTree; $linkProfile = $choice; Check Link 50 'verify,config-read' }
# The agent folder must be the protected one; a pending delivery is never overwritten (the code is not even asked).
Reset-State; $tree = $safeTree; $agentEntry = $null; Check Link 53 'verify,config-read'
Reset-State; $tree = $safeTree; $agentEntry = AgentEntry $svcUser; Check Link 53 'verify,config-read'
Reset-State; $tree = $safeTree; $pendingLinks = @('production'); Check Link 52 'verify,config-read'
# Only exactly eight ASCII digits; the code never reaches the log, whatever was typed.
foreach ($bad in '7654321', '076543210', '7654321a', ' 76543210', '76543210 ', "76543210`n", ([string][char]0x0661 * 8), '', $null) {
    Reset-State; $tree = $safeTree; $linkCode = $bad; Check Link 50 'verify,config-read,ask-code'; Assert-CodeNotLogged
}
Reset-State; $tree = $safeTree; $fail = 'publish-code'; Check Link 54 'verify,config-read,ask-code,publish-code'; Assert-CodeNotLogged
Reset-State; $tree = $safeTree; $fail = 'publish-code'; $publishRace = $true; Check Link 52 'verify,config-read,ask-code,publish-code'
# Verified like Restart before anything is asked; a failed restart keeps the delivery and returns its code.
Reset-State; Check Link 20 'verify'
Reset-State; $code = 1060; Check Link 23 ''
Reset-State; $tree = $safeTree; $fail = 'start'; Check Link failure 'verify,config-read,ask-code,publish-code,stop,stopped,start'
if (!$published) { throw 'delivery lost on a failed restart' }
# F6b (V2): the TRUE outcome of this delivery, read from the agent's result; only a result naming this delivery counts.
# JD-A-206: each definite failure has its own code; 59 is only «no result within the wait».
foreach ($case in @(@('rejected', 'code', 56), @('alreadyLinked', 'register', 57), @('failed', 'openRecords', 58),
        @('failed', 'unreachable', 60), @('failed', 'http', 61), @('failed', 'response', 61), @('failed', 'store', 62),
        @('failed', 'inbox', 63))) {
    Reset-State; $tree = $safeTree; $linkResults = @((LinkResult $case[0] $case[1])); Check Link $case[2] $linked
    if ($logLines -notcontains "LINK production $($case[0]) $($case[1])") { throw "result log: $logLines" }
    Assert-CodeNotLogged
}
# A result of an earlier delivery, none, a malformed or an unknown one: not confirmed after exactly the bounded wait.
foreach ($case in @(@($null, 3), @((LinkResult 'linked' 'register' ('e' * 32)), 3), @((LinkResult 'linked' 'register' $null), 3),
        @((LinkResult 'linked x'), 3), @((LinkResult 'linked' ('r' * 41)), 3), @((LinkResult 'unknown'), 3), @((LinkResult 'failed' 'other'), 3))) {
    Reset-State; $tree = $safeTree; $linkResults = @($case[0]); Check Link 59 $linked
    if ($resultReads -ne $case[1] -or $linkWaits -ne ($case[1] - 1) -or $logLines[-1] -ne 'LINK production not confirmed') { throw "unconfirmed: $resultReads $linkWaits $($logLines[-1])" }
}
Reset-State; $tree = $safeTree; $linkResults = @($null, (LinkResult 'alreadyLinked' 'register' ('e' * 32)), (LinkResult 'linked')); Check Link 0 $linked
if ($resultReads -ne 3 -or $linkWaits -ne 2) { throw "waited $resultReads reads, $linkWaits waits" }
# A stored session (it may still work): the code is asked only after the admin confirms it was revoked in Trazamar.
foreach ($answer in 'SI', 'si', ' Si ') {
    Reset-State; $tree = $safeTree; $linkSessions = @('production'); $linkConfirm = $answer
    Check Link 0 'verify,config-read,ask-confirm,ask-code,publish-code,stop,stopped,start,running,wait-result'
}
foreach ($answer in '', 'no', 's', 'sii', $null) {
    Reset-State; $tree = $safeTree; $linkSessions = @('production'); $linkConfirm = $answer; Check Link 55 'verify,config-read,ask-confirm'
    if ($published) { throw 'delivered without confirmation' }
}
Reset-State; $tree = $safeTree; $linkSessions = @('training'); Check Link 0 $linked    # only the chosen profile's session counts

# ---- Other phases with a registered service verify the tree and never change it ----
Reset-State; $tree = $safeTree
Check Upgrade 0 'verify,set,set,set,start,running,health'
Check Restart 0 'verify,stop,stopped,start,running'
Check Uninstall 0 'verify,stop,stopped,remove'
$code = 0; $status = 'Stopped'; Check Restart 0 'verify,stopped,start,running'
Reset-State; $hardLinks = @('C:\Scale\x'); Check Restart 21 ''
if ($logLines[-1] -ne 'LC21 hard link C:\Scale\x') { throw "log line: $($logLines[-1])" }
Reset-State; $hardUnreadable = $true; Check Restart 21 ''
Reset-State; $code = 1060; $hardLinks = @('C:\Scale\x'); Check Prepare 21 ''
# A failed start restores the previous version, starts it and confirms Running (29); otherwise 30. In place only for a marked root.
$restored = 'rollback-stop,verify,restore-files,start,running'
Reset-State; Set-Marked; $failOnce = @('start'); Check Upgrade 29 "verify,set,set,set,start,$restored"
Reset-State; Set-Marked; $failOnce = @('running'); Check Upgrade 29 "verify,set,set,set,start,running,$restored"
Reset-State; Set-Marked; $fail = 'start'; Check Upgrade 40 'verify,set,set,set,start,rollback-stop,verify,restore-files,start'
Reset-State; Set-Marked; $failOnce = @('start'); $fail = 'restore-files'; Check Upgrade 30 'verify,set,set,set,start,rollback-stop,verify,restore-files,disable'
Reset-State; Set-Marked; $failOnce = @('start'); $fail = 'rollback-stop'; Check Upgrade 30 'verify,set,set,set,start,rollback-stop,disable'
Reset-State; $tree = $safeTree; $failOnce = @('start'); Check Upgrade 30 'verify,set,set,set,start,rollback-stop,disable'   # unmarked root: never copy into it
Reset-State; $tree = $safeTree; $fail = 'start'; Check Restart failure 'verify,stop,stopped,start'
Reset-State; Set-Marked; $fail = 'running'; Check Upgrade 40 'verify,set,set,set,start,running,rollback-stop,verify,restore-files,start,running'
if ($startMode -ne 'Auto') { throw 'R4-001: start mode changed' }
Reset-State; $tree = $safeTree; $fail = 'remove'; Check Uninstall failure 'verify,stop,stopped,remove'
# After nssm remove: 1060 or 1072 is removed; exit 0 with Stopped is a removal still pending, retried within a budget.
Reset-State; $tree = $safeTree; $pending = $true; Check Uninstall 23 'verify,stop,stopped,remove'
Reset-State; $tree = $safeTree; $pending = $true; $afterStop = 'Stopped'; Check Uninstall 23 'verify,stop,stopped,remove'
if ($waits -ne 2) { throw "removal waits: $waits" }
Reset-State; $tree = $safeTree; $pending = $true; $afterStop = 'Stopped'; $codeQueue = @(0, 0, 1060); Check Uninstall 0 'verify,stop,stopped,remove'
if ($waits -ne 1) { throw "removal waits: $waits" }
Reset-State; $tree = $safeTree; $afterRemove = 1072; Check Uninstall 0 'verify,stop,stopped,remove'
if ($logLines[-1] -ne 'service marked for deletion') { throw "log line: $($logLines[-1])" }
Reset-State; $tree = $safeTree; $afterRemove = 5; Check Uninstall 23 'verify,stop,stopped,remove'

# ---- Migrated upgrade: healthy commits the intent; unhealthy undoes the migration by rename ----
Reset-State; Set-Interrupted $true; $tree = $safeTree; Check Upgrade 0 'verify,set,set,set,start,running,health,write-intent,write-intent'
if ($state['intent.txt'][3] -ne 'committed' -or ($phases -join ',') -ne 'healthy,committed') { throw "phases: $phases" }
# N1: a start mode left disabled is re-enabled right before the start, only once the marker proves the root ours.
Reset-State; Set-Interrupted $true; $tree = $safeTree; $startMode = 'Disabled'; Check Upgrade 0 'verify,enable,set,set,set,start,running,health,write-intent,write-intent'
Reset-State; Set-Interrupted $true; $tree = $safeTree; $startMode = 'Disabled'; $state.Remove('marker.txt'); Check Upgrade 0 'verify,set,set,set,start,running,health,write-intent,write-intent'
# N2: unhealthy with .old missing keeps the marked new root: 41, never 29.
Reset-State; Set-Interrupted $true; $nodes.Remove("C:\Scale.old-$g"); $tree = $safeTree; $HealthSamples = 2; $health = @((Sample), (Sample 'Running' '11:2'))
Check Upgrade 41 'verify,set,set,set,start,running,health,health,rollback-stop,write-intent,start,running'
Reset-State; Set-Interrupted $true; $tree = $safeTree; $HealthSamples = 2; $health = @((Sample), (Sample 'Running' '11:2'))
Check Upgrade 29 "verify,set,set,set,start,running,health,health,rollback-stop,move-new,move-back,$undone,start,running"
Reset-State; Set-Interrupted $true; $tree = $safeTree; $fail = 'write-intent'
Check Upgrade 29 "verify,set,set,set,start,running,health,write-intent,rollback-stop,move-new,move-back,$undone,start,running"

# ---- Application health after Confirm-Running: a crash loop or a dead port rolls back (29, or 30 if that fails) ----
$rolledBack = $restored
Reset-State; Set-Marked; $HealthSamples = 3; Check Upgrade 0 'verify,set,set,set,start,running,health,health,health'
Reset-State; Set-Marked; $HealthSamples = 3; $health = @((Sample 'Running' $null $false), (Sample), (Sample)); Check Upgrade 0 'verify,set,set,set,start,running,health,health,health'
# The port must accept once within the window, not only in the last sample.
Reset-State; Set-Marked; $HealthSamples = 3; $health = @((Sample 'Running' '10:1' $false), (Sample), (Sample 'Running' '10:1' $false)); Check Upgrade 0 'verify,set,set,set,start,running,health,health,health'
Reset-State; Set-Marked; $HealthSamples = 2; $health = @((Sample 'Running' '10:1' $null)); Check Upgrade 0 'verify,set,set,set,start,running,health,health'
Reset-State; Set-Marked; $HealthSamples = 3; $health = @((Sample 'Running' '10:1'), (Sample 'Running' '11:2'), (Sample 'Running' '12:3'))
Check Upgrade 29 "verify,set,set,set,start,running,health,health,$rolledBack"
if ($logLines -notcontains 'HEALTH child process restarted') { throw "health log: $logLines" }
Reset-State; Set-Marked; $HealthSamples = 3; $health = @((Sample), (Sample 'Running' $null), (Sample)); Check Upgrade 29 "verify,set,set,set,start,running,health,health,$rolledBack"
Reset-State; Set-Marked; $HealthSamples = 3; $health = @((Sample), (Sample 'Stopped'), (Sample)); Check Upgrade 29 "verify,set,set,set,start,running,health,health,$rolledBack"
Reset-State; Set-Marked; $HealthSamples = 2; $health = @((Sample 'Running' $null)); Check Upgrade 29 "verify,set,set,set,start,running,health,health,$rolledBack"
Reset-State; Set-Marked; $HealthSamples = 2; $health = @((Sample 'Running' '10:1' $false)); Check Upgrade 29 "verify,set,set,set,start,running,health,health,$rolledBack"
if ($logLines -notcontains 'HEALTH port not listening') { throw "health log: $logLines" }
Reset-State; Set-Marked; $fail = 'health'; Check Upgrade 29 "verify,set,set,set,start,running,health,$rolledBack"
if ($logLines -notcontains 'HEALTH probe failed Simulated failure') { throw "health log: $logLines" }
Reset-State; Set-Marked; $HealthSamples = 2; $health = @((Sample), (Sample 'Running' '11:2')); $fail = 'restore-files'
Check Upgrade 30 'verify,set,set,set,start,running,health,health,rollback-stop,verify,restore-files,disable'
foreach ($phase in 'Upgrade', 'Restart', 'Uninstall') { Reset-State; Check $phase 20 'verify' }
Reset-State; $links = @('C:\Scale\logs'); Check Restart 21 ''
Reset-State; $code = 1060; Check Uninstall 0 ''
Reset-State; $code = 1060; Check Upgrade 23 ''
Reset-State; $code = 1060; Check Restart 23 ''

# ---- Rollback phase (setup failed or was cancelled after Prepare stopped the service) ----
Reset-State; Set-Marked; Check Rollback 0 $restored
Reset-State; Check Rollback 30 'rollback-stop,disable'                                  # no marker, no intent: nothing is copied into an unproven tree
Reset-State; Set-Marked; $links = @('C:\Scale\x'); Check Rollback 30 'rollback-stop,disable'
Reset-State; Set-Marked; $fail = 'restore-files'; Check Rollback 30 'rollback-stop,verify,restore-files,disable'
Reset-State; Set-Marked; $fail = 'running'; Check Rollback 40 $restored
Reset-State; $code = 1060; Check Rollback 23 ''
Reset-State; Check Rollback 22 '' 'C:\Other'
Write-Output 'Mock lifecycle checks passed'
