param([ValidateSet('Prepare','Fresh','Upgrade','Uninstall','Restart','Rollback')][string]$Phase, [string]$Root,
      [string]$LogPath = '', [string]$BackupDir = (Join-Path $env:ProgramData 'BalanzaService-backup'))
$ErrorActionPreference = 'Stop'

# Exit codes: 0 ok, 10 fresh install, 20 unsafe ACL, 21 link, 22 registration, 23 state,
# 24 timeout, 25 hardening failed (restored), 26 hardening and restore failed,
# 27 ACL or binary backup failed (nothing changed), 28 non-empty folder without service,
# 29 upgrade failed and the previous version was restored and started, 30 rollback failed,
# 31 uninstall helper hash mismatch (raised by installer.iss), 32 install root is a drive, share or
# system folder, 33 Prepare could not stop the service and it was resumed (files untouched, ACL stays
# hardened), 34 same, but the service could not be confirmed Running, 1 other.
function Read-ServiceCode {
    & "$env:SystemRoot\System32\sc.exe" query BalanzaService | Out-Null
    return $LASTEXITCODE
}
function Read-Registration($Key, $Name) {
    Get-ItemPropertyValue -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\BalanzaService$Key" -Name $Name
}
function Resolve-ServiceSid($Account) {
    if ($Account.StartsWith('.\')) { $Account = "$env:COMPUTERNAME\" + $Account.Substring(2) }
    [Security.Principal.NTAccount]::new($Account).Translate([Security.Principal.SecurityIdentifier]).Value
}
function Write-LifecycleLog($Message) {
    if ($LogPath) { Add-Content -LiteralPath $LogPath -Value $Message -Encoding ASCII }
}
function Invoke-Nssm {
    & "$Root\nssm.exe" @args | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'NSSM failed' }
}
function Wait-Service($Status) {
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try {
        try { $service.WaitForStatus($Status, [TimeSpan]::FromSeconds(30)) }
        catch [System.ServiceProcess.TimeoutException] { throw [System.TimeoutException]::new($Status) }
    } finally { $service.Dispose() }
}
function Stop-RegisteredService {
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try { if (Test-NeedsStop $service.Status) { $service.Stop() } } finally { $service.Dispose() }
    Wait-Service 'Stopped'
}
function Confirm-Running { Wait-Service 'Running' }
function Read-ServiceStatus {
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try { return [string]$service.Status } finally { $service.Dispose() }
}
function Wait-HealthInterval { Start-Sleep -Seconds 1 }
# One health sample. Child identifies the node.exe NSSM supervises (PID and creation time), so a crash
# loop shows as a change even though the service stays Running. Listening is $null when config.json has
# no usable server.port bound to loopback or to all addresses.
function Read-ServiceHealth($Root) {
    $health = [pscustomobject]@{ Status = ''; Child = $null; Listening = $null }
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try { $health.Status = [string]$service.Status } finally { $service.Dispose() }
    $supervisor = Get-CimInstance -ClassName Win32_Service -Filter "Name='BalanzaService'"
    if ($supervisor -and $supervisor.ProcessId) {
        $child = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$($supervisor.ProcessId) AND Name='node.exe'") | Select-Object -First 1
        if ($child) { $health.Child = "$($child.ProcessId):$($child.CreationDate.Ticks)" }
    }
    $port = 0
    try {
        $config = Get-Content -Raw -LiteralPath "$Root\app\config.json" | ConvertFrom-Json
        if ([string]$config.server.host -in '', '127.0.0.1', '0.0.0.0') { $port = [int]$config.server.port }
    } catch { }
    if ($port -ge 1 -and $port -le 65535) {
        $client = [Net.Sockets.TcpClient]::new()
        try { $health.Listening = $client.ConnectAsync('127.0.0.1', $port).Wait(1000) -and $client.Connected }
        catch { $health.Listening = $false }
        finally { $client.Dispose() }
    }
    return $health
}
# A failed start can leave any status, so stop whatever is there and wait for Stopped.
function Stop-ServiceForRollback {
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try { if ($service.Status -ne 'Stopped') { try { $service.Stop() } catch { } } } finally { $service.Dispose() }
    Wait-Service 'Stopped'
}

# Begin security adapters
$InstallParts = 'node.exe', 'nssm.exe', 'service-lifecycle.ps1', 'app\src', 'app\node_modules'
# Not shipped by the baseline installer (45d5700): skipped when absent; the others must exist.
$OptionalParts = 'service-lifecycle.ps1'
function Invoke-Icacls {
    & "$env:SystemRoot\System32\icacls.exe" @args | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'icacls failed' }
}
# Every entry below Root, never descending into a link (links are reported, not followed).
# 'C:' is the current directory of that drive, not the drive root: never accept it as an install root.
function Get-FullRoot($Root) {
    $full = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ($full -notmatch '^[A-Za-z]:\\[^\\]') { throw 'Invalid install root' }
    return $full
}
function Get-TreeItems($Root) {
    $full = Get-FullRoot $Root
    $top = [IO.DirectoryInfo]::new($full)
    if (!$top.Exists) { return }
    $top
    if ($top.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($full)
    while ($pending.Count) {
        foreach ($child in [IO.DirectoryInfo]::new($pending.Pop()).EnumerateFileSystemInfos()) {
            $child
            if (($child -is [IO.DirectoryInfo]) -and !($child.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                $pending.Push($child.FullName)
            }
        }
    }
}
function Read-LinkedPaths($Root) {
    $parent = [IO.DirectoryInfo]::new((Get-FullRoot $Root)).Parent
    while ($parent) {
        if ($parent.Exists -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $parent.FullName }
        $parent = $parent.Parent
    }
    foreach ($item in Get-TreeItems $Root) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { $item.FullName }
    }
}
# Hard links are not reparse points: a link inside the tree can point at a file outside it.
function Read-HardLinkedPaths($Root) {
    if (!('Balanza.NativeLinks' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
namespace Balanza {
    public static class NativeLinks {
        [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low; public uint High; }
        [StructLayout(LayoutKind.Sequential)] struct INFO {
            public uint Attributes; public FILETIME Created; public FILETIME Accessed; public FILETIME Written;
            public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out INFO info);
        // Attribute-only access, never follows a link: FILE_READ_ATTRIBUTES, share all, OPEN_EXISTING,
        // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
        public static uint Count(string path) {
            using (SafeFileHandle handle = CreateFileW(@"\\?\" + path, 0x80, 7, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero)) {
                if (handle.IsInvalid) throw new IOException("open failed " + Marshal.GetLastWin32Error());
                INFO info;
                if (!GetFileInformationByHandle(handle, out info)) throw new IOException("info failed " + Marshal.GetLastWin32Error());
                return info.Links;
            }
        }
    }
}
'@
    }
    foreach ($item in Get-TreeItems $Root) {
        if (($item -is [IO.FileInfo]) -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
            [Balanza.NativeLinks]::Count($item.FullName) -gt 1) { $item.FullName }
    }
}
function Get-SecurityEntry($Item, $Root) {
    $acl = $Item.GetAccessControl()
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
    $base = Get-FullRoot $Root
    $scope = 'Install'
    foreach ($logs in "$base\logs", "$base\app\logs") {
        if ($Item.FullName -ieq $logs -or $Item.FullName.StartsWith("$logs\", [StringComparison]::OrdinalIgnoreCase)) { $scope = 'Logs' }
    }
    [pscustomobject]@{
        Path = $Item.FullName
        Scope = $scope
        Attributes = $Item.Attributes
        Owner = $descriptor.Owner.Value
        Rules = if ($null -eq $descriptor.DiscretionaryAcl) { $null }
                else { $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) }
    }
}
function Read-TreeSecurity($Root) {
    foreach ($item in Get-TreeItems $Root) { Get-SecurityEntry $item $Root }
}
function Read-RootState($Root) {
    if (!(Test-Path -LiteralPath $Root)) { return 'Missing' }
    if (!(Test-Path -LiteralPath $Root -PathType Container)) { return 'NonEmpty' }
    if (@(Get-ChildItem -LiteralPath $Root -Force).Count) { return 'NonEmpty' }
    return 'Empty'
}
# Creates a directory already protected: no window with inherited broad access.
function New-ProtectedDirectory($Path, $Sddl) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm($Sddl)
    [IO.Directory]::CreateDirectory($Path, $security) | Out-Null
}
function New-ProtectedRoot($Root) { New-ProtectedDirectory $Root ('O:BA' + $RootSddl) }
function Backup-InstallAcl($Root, $Dir) {
    if (!(Test-Path -LiteralPath $Dir)) { New-ProtectedDirectory $Dir 'O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)' }
    Assert-NoLinks $Dir
    Assert-SafeTree $Dir ''
    $file = Join-Path $Dir ('acl-' + [guid]::NewGuid().ToString('N') + '.txt')
    Invoke-Icacls $Root /save $file /T /C /L
    return $file
}
# Latest generation only, inside the protected backup folder; READY marks a complete copy.
# The new copy is built in files.new and replaces files only through Publish-InstallBackup, so a
# broken source or an interrupted copy never deletes the last good generation.
function Backup-InstallFiles($Root, $Dir) {
    $target = Join-Path $Dir 'files'
    $stage = Join-Path $Dir 'files.new'
    # An interrupted swap leaves the last good copy in files.old.
    if (!(Test-Path -LiteralPath $target) -and (Test-Path -LiteralPath "$Dir\files.old")) {
        Rename-Item -LiteralPath "$Dir\files.old" -NewName 'files'
    }
    # Fail closed before anything is written: a required part is missing from the current tree.
    foreach ($part in $InstallParts) {
        if (!(Test-Path -LiteralPath "$Root\$part") -and $part -notin $OptionalParts) { throw "Missing $part" }
    }
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
    New-Item -ItemType Directory -Path $stage | Out-Null
    $done = @()
    foreach ($part in $InstallParts) {
        if (!(Test-Path -LiteralPath "$Root\$part") -and $part -in $OptionalParts) { continue }
        $to = Join-Path $stage $part
        New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
        Copy-Item -LiteralPath "$Root\$part" -Destination $to -Recurse -Force
        $done += $part
    }
    # READY lists the parts that were backed up.
    Set-Content -LiteralPath "$stage\READY" -Value $done -Encoding ASCII
    foreach ($part in $InstallParts) {
        if ($part -in $done) { if (!(Test-Path -LiteralPath "$stage\$part")) { throw "Incomplete copy $part" } }
        elseif ($part -notin $OptionalParts) { throw "Missing $part" }
    }
}
# Swap the verified files.new in by rename; the old generation is deleted only after the swap.
function Publish-InstallBackup($Dir) {
    $target = Join-Path $Dir 'files'
    $old = Join-Path $Dir 'files.old'
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    if (Test-Path -LiteralPath $target) { Rename-Item -LiteralPath $target -NewName 'files.old' }
    try { Rename-Item -LiteralPath "$Dir\files.new" -NewName 'files' }
    catch { if (Test-Path -LiteralPath $old) { Rename-Item -LiteralPath $old -NewName 'files' }; throw }
    try { if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force } } catch { }
}
function Restore-InstallFiles($Root, $Dir) {
    $source = Join-Path $Dir 'files'
    if (!(Test-Path -LiteralPath "$source\READY")) { throw 'No binary backup' }
    $done = @(Get-Content -LiteralPath "$source\READY")
    foreach ($part in $InstallParts) {
        if ($part -notin $done -and $part -notin $OptionalParts) { throw 'Incomplete binary backup' }
    }
    foreach ($part in 'app\src', 'app\node_modules') {
        if (Test-Path -LiteralPath "$Root\$part") { Remove-Item -LiteralPath "$Root\$part" -Recurse -Force }
    }
    foreach ($part in $InstallParts) {
        if ($part -in $done) { Copy-Item -LiteralPath "$source\$part" -Destination "$Root\$part" -Recurse -Force }
        elseif (Test-Path -LiteralPath "$Root\$part") { Remove-Item -LiteralPath "$Root\$part" -Force }   # added by the upgrade
    }
}
function Restore-InstallAcl($Root, $File) {
    Invoke-Icacls (Split-Path -Parent $Root) /restore $File /C /L /Q
}
function Protect-Install($Root, $ServiceSid) {
    Invoke-Icacls $Root /setowner "*$AdminSid" /T /C /L
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetSecurityDescriptorSddlForm($RootSddl, 'Access')
    [IO.DirectoryInfo]::new($Root).SetAccessControl($security)
    if (@(Get-ChildItem -LiteralPath $Root -Force).Count) { Invoke-Icacls "$Root\*" /reset /T /C /L }
    if ($ServiceSid -and $ServiceSid -notin $TrustedSids) {
        foreach ($logs in "$Root\logs", "$Root\app\logs") {
            if (Test-Path -LiteralPath $logs -PathType Container) {
                Invoke-Icacls $logs /grant "*${ServiceSid}:(OI)(CI)M" /C /L
            }
        }
    }
}
# End security adapters

# Begin lifecycle decisions
$AdminSid = 'S-1-5-32-544'
$SystemDirs = 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'Users'
$TrustedSids = @('S-1-5-18', $AdminSid, 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
# Same allowlist as src/agent/profile-store.ps1: SYSTEM, Administrators and TrustedInstaller write;
# everyone else reads. Applied to the root and inherited by the tree.
$RootSddl = 'D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)'
# After Confirm-Running the service must stay Running for this many one-second samples with the same
# child process; a configured loopback port must accept connections at the end.
$HealthSamples = 20
function Stop-Lifecycle([int]$Code, [string]$Detail) {
    Write-LifecycleLog "LC$Code $Detail"
    throw "LC$Code"
}
function Get-FailureCode($ErrorRecord) {
    $failure = $ErrorRecord.Exception
    if ($failure -is [System.TimeoutException]) { return 24 }
    if ($failure.Message -match '^LC([0-9]{2})$') { return [int]$Matches[1] }
    return 1
}
function Assert-SafeEntries($Entries, $ServiceSid) {
    # Write, delete, delete-child, change permissions, take ownership, generic write/all.
    $unsafe = 0x500D0156
    # The service account may only modify logs, never change permissions or take ownership.
    $modify = 0x1301BF
    foreach ($entry in $Entries) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { Stop-Lifecycle 21 $entry.Path }
        $logs = $entry.Scope -eq 'Logs'
        $owner = $entry.Owner
        if (!$owner -or $null -eq $entry.Rules -or !($owner -in $TrustedSids -or ($logs -and $ServiceSid -and $owner -eq $ServiceSid))) {
            Stop-Lifecycle 20 "$($entry.Path) owner $owner"
        }
        foreach ($rule in $entry.Rules) {
            $sid = $rule.IdentityReference.Value
            if ($rule.AccessControlType -ne 'Allow' -or $sid -in $TrustedSids) { continue }
            if ($rule.PropagationFlags -band 2) { continue }
            $rights = [int]$rule.FileSystemRights
            if ($logs -and $ServiceSid -and $sid -eq $ServiceSid) {
                if ($rights -band (-bnot $modify)) { Stop-Lifecycle 20 "$($entry.Path) $sid" }
            } elseif ($rights -band $unsafe) { Stop-Lifecycle 20 "$($entry.Path) $sid" }
        }
    }
}
function Assert-SafeTree($Root, $ServiceSid) {
    try { $entries = @(Read-TreeSecurity $Root) } catch { Stop-Lifecycle 20 "unreadable $Root" }
    if (!$entries.Count) { Stop-Lifecycle 20 "missing $Root" }
    Assert-SafeEntries $entries $ServiceSid
}
function Assert-NoLinks($Root) {
    $links = @(Read-LinkedPaths $Root)
    if ($links.Count) { Stop-Lifecycle 21 $links[0] }
    try { $hard = @(Read-HardLinkedPaths $Root) } catch { Stop-Lifecycle 21 "unreadable link count under $Root" }
    if ($hard.Count) { Stop-Lifecycle 21 "hard link $($hard[0])" }
}
# Only a normal folder below a drive: not a drive root, a share, 'C:' (cwd-relative) or a system folder.
function Get-InstallRoot($Root) {
    if ($Root -isnot [string] -or $Root -notmatch '^[A-Za-z]:\\[^\\]') { Stop-Lifecycle 32 "install root $Root" }
    $full = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    if ($full -notmatch '^[A-Za-z]:\\[^\\]') { Stop-Lifecycle 32 "install root $full" }
    $below = $full.Substring(3)
    if ($below -in $SystemDirs -or $below -match '^Windows(\\|$)') { Stop-Lifecycle 32 "system folder $full" }
    return $full
}
function Test-NeedsStop([string]$Status) {
    if ($Status -in 'Running','Paused') { return $true }
    if ($Status -in 'Stopped','StopPending') { return $false }
    Stop-Lifecycle 23 "status $Status"
}
function Test-RegisteredService {
    switch (Read-ServiceCode) {
        0 { return $true }
        1060 { return $false }
        default { Stop-Lifecycle 23 'sc query' }
    }
}
function Assert-Registration($Root) {
    $null = Get-InstallRoot $Root
    foreach ($name in 'ImagePath','Application','AppDirectory') {
        $key = if ($name -eq 'ImagePath') { '' } else { '\Parameters' }
        try { $raw = Read-Registration $key $name } catch { Stop-Lifecycle 22 "unreadable $name" }
        if ($raw -isnot [string]) { Stop-Lifecycle 22 "missing $name" }
        $path = $raw -replace '^"([^"]+)"$', '$1'
        if ($path -notmatch '^[a-z]:\\' -or $path.Contains('"')) { Stop-Lifecycle 22 "invalid $name" }
        $leaf = @{ ImagePath='nssm.exe'; Application='node.exe'; AppDirectory='app' }[$name]
        $expected = [IO.Path]::GetFullPath("$Root\$leaf")
        if (![string]::Equals([IO.Path]::GetFullPath($path).TrimEnd('\'), $expected,
                [StringComparison]::OrdinalIgnoreCase)) { Stop-Lifecycle 22 "$name $path" }
    }
}
function Resolve-ServiceAccountSid {
    try { $account = Read-Registration '' 'ObjectName'; if ($account -isnot [string] -or !$account) { throw 'x' } }
    catch { Stop-Lifecycle 22 'unreadable ObjectName' }
    if ($account -ceq 'LocalSystem') { return 'S-1-5-18' }
    try { return Resolve-ServiceSid $account } catch { Stop-Lifecycle 22 'unresolvable service account' }
}
# Backup, harden and verify. Any failure restores the original ACLs before the caller proceeds.
function Protect-AndVerify($Root, $ServiceSid, $BackupDir, $WithFiles = $false) {
    $Root = Get-InstallRoot $Root
    try { $backup = Backup-InstallAcl $Root $BackupDir } catch { Stop-Lifecycle 27 "backup $BackupDir" }
    $failure = 25
    try {
        Protect-Install $Root $ServiceSid
        Assert-SafeTree $Root $ServiceSid
        if ($WithFiles) {
            # Copy the binaries into files.new, verify it, then swap it in; all before anything is stopped.
            $failure = 27
            Backup-InstallFiles $Root $BackupDir
            Assert-SafeTree (Join-Path $BackupDir 'files.new') ''
            Publish-InstallBackup $BackupDir
        }
    } catch {
        $detail = "hardening $Root"
        try { Restore-InstallAcl $Root $backup } catch { Stop-Lifecycle 26 "restore $backup" }
        Stop-Lifecycle $failure $detail
    }
}
# Put the previous version back and start it. Used after a failed start and by the Rollback phase.
function Restore-Previous($Root, $BackupDir) {
    try {
        Stop-ServiceForRollback
        Restore-InstallFiles $Root $BackupDir
        Invoke-Nssm start BalanzaService
        Confirm-Running
    } catch { Stop-Lifecycle 30 'rollback failed' }
}
# Prepare could not stop the service. Nothing was copied over yet and the hardened ACL stays (restoring
# the original would reopen the unsafe state), so the service is brought back to Running: 33 when it is,
# 34 when that cannot be confirmed.
function Resume-AfterFailedStop {
    try {
        if ((Read-ServiceStatus) -ne 'Running') { Stop-ServiceForRollback; Invoke-Nssm start BalanzaService }
        Confirm-Running
    } catch { Stop-Lifecycle 34 'stop failed and service not confirmed running' }
    Stop-Lifecycle 33 'stop failed, service resumed'
}
# The service is Running; it must stay so, with the same child and a listening port, for the whole window.
function Confirm-Healthy($Root) {
    $child = $null
    $listening = $null
    for ($i = 0; $i -lt $HealthSamples; $i++) {
        Wait-HealthInterval
        $sample = Read-ServiceHealth $Root
        if ($sample.Status -ne 'Running') { Fail-Health "status $($sample.Status)" }
        if ($child -and $sample.Child -ne $child) { Fail-Health 'child process restarted' }
        if (!$child) { $child = $sample.Child }
        $listening = $sample.Listening
    }
    if (!$child) { Fail-Health 'no child process' }
    if ($listening -eq $false) { Fail-Health 'port not listening' }
}
function Fail-Health($Detail) {
    Write-LifecycleLog "HEALTH $Detail"
    throw 'unhealthy'
}
function Initialize-FreshRoot($Root, $BackupDir) {
    $Root = Get-InstallRoot $Root
    Assert-NoLinks $Root
    switch (Read-RootState $Root) {
        'Missing' {
            try { New-ProtectedRoot $Root; Assert-SafeTree $Root '' } catch { Stop-Lifecycle 25 "create $Root" }
        }
        'Empty' { Protect-AndVerify $Root '' $BackupDir }
        default { Stop-Lifecycle 28 $Root }
    }
}
function Invoke-Lifecycle($Phase, $Root, $BackupDir) {
    $Root = Get-InstallRoot $Root
    $exists = Test-RegisteredService
    if (!$exists) {
        if ($Phase -eq 'Uninstall') { return 0 }
        if ($Phase -eq 'Prepare') { Initialize-FreshRoot $Root $BackupDir | Out-Null; return 10 }
        if ($Phase -ne 'Fresh') { Stop-Lifecycle 23 'service disappeared' }
        Assert-NoLinks $Root
        Assert-SafeTree $Root 'S-1-5-18'
    } else {
        if ($Phase -eq 'Fresh') { Stop-Lifecycle 23 'unexpected service' }
        Assert-Registration $Root
        if ($Phase -eq 'Rollback') { Restore-Previous $Root $BackupDir; return 0 }
        $sid = Resolve-ServiceAccountSid
        Assert-NoLinks $Root
        if ($Phase -eq 'Prepare') { Protect-AndVerify $Root $sid $BackupDir $true | Out-Null }
        else { Assert-SafeTree $Root $sid }
        if ($Phase -in 'Prepare','Uninstall','Restart') {
            try { Stop-RegisteredService }
            catch {
                $stopError = $_
                # 23 means the status was never acted on: nothing to resume.
                if ($Phase -eq 'Prepare' -and (Get-FailureCode $stopError) -ne 23) { Resume-AfterFailedStop }
                throw $stopError
            }
            if ($Phase -eq 'Uninstall') {
                Invoke-Nssm remove BalanzaService confirm
                # 1072: marked for deletion, SCM removes it when the last handle closes. The removal succeeded.
                switch (Read-ServiceCode) {
                    1060 { }
                    1072 { Write-LifecycleLog 'service marked for deletion' }
                    default { Stop-Lifecycle 23 'service still registered' }
                }
            }
            if ($Phase -ne 'Restart') { return 0 }
        }
    }
    if ($Phase -eq 'Fresh') {
        Invoke-Nssm install BalanzaService "$Root\node.exe"
        Invoke-Nssm set BalanzaService AppParameters "$Root\app\src\index.js"
        Invoke-Nssm set BalanzaService AppDirectory "$Root\app"
        Invoke-Nssm set BalanzaService DisplayName 'Balanza Service - Dipromar'
        Invoke-Nssm set BalanzaService Description 'Servicio de lectura de balanza por puerto serial para WebApp Dipromar'
        Invoke-Nssm set BalanzaService Start SERVICE_AUTO_START
        Invoke-Nssm set BalanzaService AppStdout "$Root\logs\service.log"
        Invoke-Nssm set BalanzaService AppStderr "$Root\logs\error.log"
        Invoke-Nssm set BalanzaService AppRotateFiles 1
        Invoke-Nssm set BalanzaService AppRotateBytes 1048576
    }
    if ($Phase -eq 'Upgrade') {
        try { Invoke-Nssm start BalanzaService; Confirm-Running; Confirm-Healthy $Root; return 0 } catch { }
        Restore-Previous $Root $BackupDir
        Stop-Lifecycle 29 'upgrade rolled back'
    }
    Invoke-Nssm start BalanzaService
    Confirm-Running
    return 0
}
# End lifecycle decisions
try { exit (Invoke-Lifecycle $Phase $Root $BackupDir) } catch { exit (Get-FailureCode $_) }
