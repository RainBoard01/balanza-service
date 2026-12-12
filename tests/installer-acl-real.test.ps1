# Windows PowerShell 5.1. Exercises the real ACL adapters and decisions on a fresh folder under
# $env:TEMP only. It never targets an installation folder and never uses services or the registry.
# Owner changes need elevation; without it that step prints SKIP and the rest still runs.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\service-lifecycle.ps1"
foreach ($name in 'security adapters', 'lifecycle decisions') {
    $block = [regex]::Match($source, "(?s)# Begin $name(.*?)# End $name").Groups[1].Value
    if (!$block) { throw "Missing block: $name" }
    . ([scriptblock]::Create($block))
}
function Write-LifecycleLog($Message) { }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$me = $identity.User.Value
function Invoke-Icacls {
    if (!$elevated -and ($args -contains '/setowner')) { Write-Output 'SKIP owner-to-Administrators (not elevated)'; return }
    & "$env:SystemRoot\System32\icacls.exe" @args | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'icacls failed' }
}
function Assert-True($Condition, $Message) { if (!$Condition) { throw "FAIL: $Message" } }
function Expect-Code($expected, [scriptblock]$Operation) {
    try { & $Operation; $actual = 0 } catch { $actual = Get-FailureCode $_ }
    Assert-True ($actual -eq $expected) "expected code $expected, got $actual"
}
function Add-Rule($Path, $Sid, $Rights) {
    $item = Get-Item -LiteralPath $Path -Force
    $acl = $item.GetAccessControl()
    $inherit = 'ContainerInherit, ObjectInherit'
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]$Sid, $Rights, $inherit, 'None', 'Allow'))
    $item.SetAccessControl($acl)
}
function Get-Snapshot($Path) {
    foreach ($item in Get-TreeItems $Path) {
        $item.FullName.Substring($Path.Length) + '|' + $item.GetAccessControl().GetSecurityDescriptorSddlForm('Access')
    }
}
function Get-Rules($Path) {
    (Get-Item -LiteralPath $Path -Force).GetAccessControl().GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
}

$work = Join-Path $env:TEMP ('balanza-acl-' + [guid]::NewGuid().ToString('N'))
Assert-True ($work.StartsWith($env:TEMP, [StringComparison]::OrdinalIgnoreCase)) 'work folder outside TEMP'
$app = "$work\install"
$outside = "$work\outside"
try {
    New-Item -ItemType Directory -Path $app, $outside | Out-Null
    Add-Rule $app 'S-1-5-11' 'Modify'    # authenticated users: the inherited station condition
    foreach ($dir in "$app\logs", "$app\app\src", "$app\app\logs") { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    foreach ($file in "$app\node.exe", "$app\app\src\index.js", "$app\logs\service.log", "$app\app\logs\error.log") { Set-Content -LiteralPath $file -Value 'x' }
    Set-Content -LiteralPath "$outside\sentinel.txt" -Value 'must not be visited'
    Add-Rule "$app\logs" 'S-1-1-0' 'FullControl'    # explicit everyone on logs

    Expect-Code 20 { Assert-SafeTree $app '' }
    Assert-True (@(Read-LinkedPaths $app).Count -eq 0) 'no links expected yet'
    Write-Output 'PASS unsafe inherited and explicit ACLs rejected'

    # Junction: reported, never traversed.
    cmd /c mklink /J "$app\link" "$outside" | Out-Null
    $links = @(Read-LinkedPaths $app)
    Assert-True ($links.Count -eq 1 -and $links[0] -eq "$app\link") 'junction child not reported'
    Assert-True (!(@(Get-TreeItems $app) | Where-Object { $_.FullName.StartsWith($outside) })) 'junction was traversed'
    Expect-Code 21 { Assert-NoLinks $app }
    [IO.Directory]::Delete("$app\link")
    cmd /c mklink /J "$work\ancestor" "$app" | Out-Null
    Expect-Code 21 { Assert-NoLinks "$work\ancestor" }
    [IO.Directory]::Delete("$work\ancestor")
    Assert-True (Test-Path -LiteralPath "$outside\sentinel.txt") 'junction target was modified'
    Write-Output 'PASS junction child and linked ancestor refused without traversal'

    # Hard link: refused before anything changes; the outside file keeps its owner and DACL.
    function Get-Descriptor($Path) { (Get-Item -LiteralPath $Path -Force).GetAccessControl().GetSecurityDescriptorSddlForm('Access,Owner') }
    function Read-ServiceCode { 1060 }    # no service registered: the fresh-install path, nothing is queried
    Set-Content -LiteralPath "$outside\victim.txt" -Value 'outside'
    $victim = Get-Descriptor "$outside\victim.txt"
    $rootBefore = Get-Descriptor $app
    cmd /c mklink /H "$app\app\src\hard.txt" "$outside\victim.txt" | Out-Null
    Assert-True (@(Read-HardLinkedPaths $app) -contains "$app\app\src\hard.txt") 'hard link not detected'
    Expect-Code 21 { Assert-NoLinks $app }
    Expect-Code 21 { Invoke-Lifecycle 'Prepare' $app "$work\bk" }
    Assert-True ($victim -eq (Get-Descriptor "$outside\victim.txt")) 'outside file owner or DACL changed'
    Assert-True ($rootBefore -eq (Get-Descriptor $app)) 'install root ACL changed before the refusal'
    Remove-Item -LiteralPath "$app\app\src\hard.txt"
    Assert-True (Test-Path -LiteralPath "$outside\victim.txt") 'outside file was removed'
    Assert-True (@(Read-HardLinkedPaths $app).Count -eq 0) 'hard links remain after cleanup'
    Expect-Code 32 { Get-InstallRoot 'C:\' }
    Write-Output 'PASS hard link refused, outside file untouched, drive root refused'

    # Backup, hardening, idempotence, service account on logs only.
    $original = @(Get-Snapshot $app)
    if ($elevated) { $backup = Backup-InstallAcl $app "$work\backup" }
    else { $backup = "$work\acl.txt"; Invoke-Icacls $app /save $backup /T /C /L; Write-Output 'SKIP protected backup folder (not elevated)' }
    Assert-True ((Get-Item -LiteralPath $backup).Length -gt 0) 'empty ACL backup'
    Protect-Install $app ''
    $rootAcl = (Get-Item -LiteralPath $app).GetAccessControl()
    Assert-True $rootAcl.AreAccessRulesProtected 'root DACL not protected'
    $sids = @(Get-Rules $app | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    Assert-True (($sids -join ',') -eq 'S-1-5-18,S-1-5-32-544,S-1-5-32-545') "unexpected root principals: $sids"
    foreach ($item in Get-TreeItems $app | Where-Object { $_.FullName -ne $app }) {
        Assert-True (!$item.GetAccessControl().AreAccessRulesProtected) "child not reset: $($item.FullName)"
        Assert-True (!(Get-Rules $item.FullName | Where-Object { $_.IdentityReference.Value -in 'S-1-1-0', 'S-1-5-11' })) "broad ACE remains: $($item.FullName)"
    }
    if ($elevated) { Assert-SafeTree $app ''; Write-Output 'PASS tree verified with owner Administrators' }
    else { Expect-Code 20 { Assert-SafeTree $app '' }; Write-Output 'SKIP owner verification (owner stays current user; allowlist rejects it)' }
    $first = @(Get-Snapshot $app)
    Protect-Install $app ''
    Assert-True (($first -join "`n") -eq ((Get-Snapshot $app) -join "`n")) 'hardening is not idempotent'
    Write-Output 'PASS protected DACL, children reset, idempotent'

    Protect-Install $app $me
    foreach ($logs in "$app\logs", "$app\app\logs") {
        $mine = @(Get-Rules $logs | Where-Object { $_.IdentityReference.Value -eq $me })
        Assert-True ($mine.Count -ge 1 -and (([int]$mine[0].FileSystemRights -band (-bnot 0x1301BF)) -eq 0)) "service account is not limited to Modify: $logs"
    }
    foreach ($other in $app, "$app\app", "$app\app\src") {
        Assert-True (!(Get-Rules $other | Where-Object { $_.IdentityReference.Value -eq $me -and ([int]$_.FileSystemRights -band 0x500D0156) })) "service account writes outside logs: $other"
    }
    if ($elevated) { Assert-SafeTree $app $me }
    Write-Output 'PASS service account has Modify on logs only'

    Restore-InstallAcl $app $backup
    Assert-True (($original -join "`n") -eq ((Get-Snapshot $app) -join "`n")) 'restore did not reproduce the original DACLs'
    Write-Output 'PASS icacls save and restore round trip'

    # Binary backup and rollback: everything the installer replaces comes back, stale files vanish.
    function Set-Parts($Text) {
        foreach ($part in $InstallParts) {
            if ($part -like 'app\*') { New-Item -ItemType Directory -Path "$app\$part" -Force | Out-Null; Set-Content -LiteralPath "$app\$part\a.js" -Value $Text }
            else { Set-Content -LiteralPath "$app\$part" -Value $Text }
        }
    }
    # A backup is built in files.new and becomes files only through Publish-InstallBackup.
    function Save-Backup($Dir) { Backup-InstallFiles $app $Dir; Publish-InstallBackup $Dir }
    Set-Parts 'old'
    Save-Backup "$work\files-backup"
    Assert-True (Test-Path -LiteralPath "$work\files-backup\files\READY") 'binary backup not marked ready'
    Set-Parts 'new'
    Set-Content -LiteralPath "$app\app\src\stale.js" -Value 'x'
    Restore-InstallFiles $app "$work\files-backup"
    foreach ($part in $InstallParts) {
        $file = if ($part -like 'app\*') { "$app\$part\a.js" } else { "$app\$part" }
        Assert-True ((Get-Content -LiteralPath $file -Raw).Trim() -eq 'old') "not restored: $part"
    }
    Assert-True (!(Test-Path -LiteralPath "$app\app\src\stale.js")) 'stale file survived the restore'
    Write-Output 'PASS binary backup and restore round trip'

    # Baseline layout: the 45d5700 installer never shipped the helper. Backup must still succeed.
    Set-Parts 'old'
    Remove-Item -LiteralPath "$app\service-lifecycle.ps1" -Force
    Save-Backup "$work\files-baseline"
    $manifest = @(Get-Content -LiteralPath "$work\files-baseline\files\READY")
    Assert-True ($manifest -notcontains 'service-lifecycle.ps1' -and $manifest -contains 'app\src' -and $manifest.Count -eq $InstallParts.Count - 1) "unexpected manifest: $manifest"
    Set-Parts 'new'    # the upgrade adds the helper
    Restore-InstallFiles $app "$work\files-baseline"
    Assert-True (!(Test-Path -LiteralPath "$app\service-lifecycle.ps1")) 'helper absent expected after restore'
    foreach ($part in $InstallParts | Where-Object { $_ -ne 'service-lifecycle.ps1' }) {
        $file = if ($part -like 'app\*') { "$app\$part\a.js" } else { "$app\$part" }
        Assert-True ((Get-Content -LiteralPath $file -Raw).Trim() -eq 'old') "baseline part not restored: $part"
    }
    # A required part missing fails closed and the existing READY backup is left exactly as it was.
    Remove-Item -LiteralPath "$app\app\node_modules" -Recurse -Force
    $threw = $false
    try { Backup-InstallFiles $app "$work\files-baseline" } catch { $threw = $true }
    Assert-True $threw 'required part missing must fail closed'
    Assert-True ((@(Get-Content -LiteralPath "$work\files-baseline\files\READY") -join ',') -eq ($manifest -join ',')) 'existing READY backup changed by a broken source'
    Assert-True ((Get-Content -LiteralPath "$work\files-baseline\files\app\node_modules\a.js" -Raw).Trim() -eq 'old') 'existing backup content lost'
    Assert-True (!(Test-Path -LiteralPath "$work\files-baseline\files.new")) 'broken source left a staging folder'
    Write-Output 'PASS baseline-layout backup and restore (helper optional, required parts enforced, last good backup kept)'

    # Generations: the new copy replaces the old only after the swap; an interrupted swap is recovered.
    Set-Parts 'v1'; Save-Backup "$work\gen"
    Set-Parts 'v2'; Save-Backup "$work\gen"
    Assert-True ((Get-Content -LiteralPath "$work\gen\files\app\src\a.js" -Raw).Trim() -eq 'v2') 'new generation not published'
    Assert-True (!(Test-Path -LiteralPath "$work\gen\files.old") -and !(Test-Path -LiteralPath "$work\gen\files.new")) 'generation leftovers'
    Rename-Item -LiteralPath "$work\gen\files" -NewName 'files.old'    # crash between the two renames
    Remove-Item -LiteralPath "$app\app\src" -Recurse -Force
    $threw = $false
    try { Backup-InstallFiles $app "$work\gen" } catch { $threw = $true }
    Assert-True ($threw -and (Test-Path -LiteralPath "$work\gen\files\READY") -and !(Test-Path -LiteralPath "$work\gen\files.old")) 'interrupted swap not recovered'
    Write-Output 'PASS backup generations swap by rename and recover from an interrupted swap'

}
finally {
    foreach ($link in @(Read-LinkedPaths $work | Where-Object { $_.StartsWith($work) -and $_ -ne $work })) {
        try { [IO.Directory]::Delete($link) } catch { Write-Warning "Could not remove link $link" }
    }
    try {
        & "$env:SystemRoot\System32\icacls.exe" $work /grant "*${me}:(OI)(CI)F" /T /C /L /Q | Out-Null
        Remove-Item -LiteralPath $work -Recurse -Force
    } catch { Write-Warning "Scratch folder left behind: $work" }
}
Write-Output 'Real ACL checks passed'
