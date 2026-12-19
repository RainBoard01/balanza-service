param([ValidateSet('Prepare','Fresh','Upgrade','Uninstall','Restart','Rollback','Link')][string]$Phase, [string]$Root,
      [string]$LogPath = '', [string]$BackupDir = (Join-Path $env:ProgramData 'BalanzaService-backup'))
$ErrorActionPreference = 'Stop'

# Exit codes: 0 prepared in place (marker fast path), 10 fresh install, 11 prepared by migration (new root),
# 20 unsafe ACL, 21 link or root that does not resolve to itself, 22 registration, 23 state, 24 timeout,
# 25 protected folder could not be created (creation is strict: an existing folder is never adopted),
# 27 backup folder or binary backup failed (nothing changed), 28 non-empty folder without service,
# 29 upgrade failed and the previous version was restored and started, 30 rollback failed,
# 31 uninstall helper hash mismatch (raised by installer.iss), 32 install root is a drive, share or
# system folder, 33 Prepare could not stop the service and it was resumed (nothing moved), 34 same, but the
# service could not be confirmed Running, 35 folder in use, cannot be moved (nothing changed, service running),
# 36 the folder name was taken during the migration (previous installation restored and started),
# 37 config.json missing or unsafe (nothing changed), 38 migration failed after the move (previous restored
# and started), 39 installer-only (unsafe {app}), 40 previous version restored but its start was not confirmed (start stays
# auto), 41 previous version could not be restored, the marked new root is kept, 42 undo failed while the service is still
# running (start disabled), 43 as 41 but the service is not running, 44 as 42 but start could NOT be disabled, 1 other. 26 is retired.
# Link (T8b): 50 cancelled or not 8 digits, 51 agent not enabled or no origin for that profile, 52 a delivery is already
# pending, 53 agent folder missing or not safe, 54 delivery not written, 55 a stored session not confirmed revoked; after the
# delivery, the codes of Restart, then the agent's result (F6b): 0 linked, 56 code wrong or expired, 57 installation still
# linked in that Trazamar, 58 open jobs of the profile's previous server, 59 no result within 60 s; JD-A-206, the delivered
# code was used up: 60 backend unreachable, 61 server error or rate limit, 62 agent store error, 63 delivery unreadable.
# Begin service adapters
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
function Wait-RemovalInterval { Start-Sleep -Seconds 1 }
function Wait-MoveRetry { Start-Sleep -Milliseconds 500 }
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
    $port = Read-ServicePort $Root
    if ($port) { $health.Listening = Test-LoopbackPort $port }
    return $health
}
# 0 when app\config.json has no usable server.port, or binds a host other than loopback or all addresses.
function Read-ServicePort($Root) {
    try {
        $config = Get-Content -Raw -LiteralPath "$Root\app\config.json" | ConvertFrom-Json
        if ([string]$config.server.host -in '', '127.0.0.1', '0.0.0.0') {
            $port = [int]$config.server.port
            if ($port -ge 1 -and $port -le 65535) { return $port }
        }
    } catch { }
    return 0
}
function Test-LoopbackPort($Port) {
    $client = [Net.Sockets.TcpClient]::new()
    try { return ($client.ConnectAsync('127.0.0.1', $Port).Wait(1000) -and $client.Connected) }
    catch { return $false }
    finally { $client.Dispose() }
}
# A failed start can leave any status, so stop whatever is there and wait for Stopped.
function Stop-ServiceForRollback {
    $service = Get-Service -Name BalanzaService -ErrorAction Stop
    try { if ($service.Status -ne 'Stopped') { try { $service.Stop() } catch { } } } finally { $service.Dispose() }
    Wait-Service 'Stopped'
}
# The SCM is changed with sc.exe, never with the nssm.exe found under the install folder (it may not be ours).
function Disable-ServiceStart {
    & "$env:SystemRoot\System32\sc.exe" config BalanzaService start= disabled | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'sc config failed' }
}
function Enable-ServiceStart {
    & "$env:SystemRoot\System32\sc.exe" config BalanzaService start= auto | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'sc config failed' }
}
function Read-ServiceStartMode { [string](Get-CimInstance -ClassName Win32_Service -Filter "Name='BalanzaService'").StartMode }
# End service adapters

# Begin security adapters
$InstallParts = 'node.exe', 'nssm.exe', 'service-lifecycle.ps1', 'app\src', 'app\node_modules'
# Not shipped by the baseline installer (45d5700): skipped when absent; the others must exist.
$OptionalParts = 'service-lifecycle.ps1'
# Handle based operations. Every path is opened with FILE_FLAG_OPEN_REPARSE_POINT so a link is identified, never followed.
function Initialize-Native {
    if (!('Balanza.NativeInstall' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
namespace Balanza {
    public sealed class FileIdentity {
        public uint Attributes; public uint Volume; public ulong FileId; public uint Links; public ulong Size;
    }
    public static class NativeInstall {
        [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low; public uint High; }
        [StructLayout(LayoutKind.Sequential)] struct INFO {
            public uint Attributes; public FILETIME Created; public FILETIME Accessed; public FILETIME Written;
            public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow;
        }
        [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES { public int Length; public IntPtr Descriptor; public int Inherit; }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandle(SafeFileHandle handle, out INFO info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, IntPtr info, uint size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateDirectoryW(string path, IntPtr attributes);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
        [DllImport("kernel32.dll")]
        static extern IntPtr LocalFree(IntPtr memory);
        // OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT; flags may add FILE_FLAG_BACKUP_SEMANTICS (directories).
        static SafeFileHandle Open(string path, uint access, uint share, uint flags) {
            SafeFileHandle handle = CreateFileW(@"\\?\" + path, access, share, IntPtr.Zero, 3, flags | 0x00200000, IntPtr.Zero);
            if (handle.IsInvalid) { int code = Marshal.GetLastWin32Error(); handle.Dispose(); throw new IOException("open failed " + code); }
            return handle;
        }
        // Directory handle, share all. forRename adds DELETE, which a handle held by another program without
        // FILE_SHARE_DELETE (for example a working directory) refuses: the open itself fails then.
        public static SafeFileHandle OpenDirectory(string path, bool forRename) {
            return Open(path, forRename ? 0x10080u : 0x80u, 7, 0x02000000);
        }
        public static FileIdentity Identify(SafeFileHandle handle) {
            INFO info;
            if (!GetFileInformationByHandle(handle, out info)) throw new IOException("info failed " + Marshal.GetLastWin32Error());
            FileIdentity id = new FileIdentity();
            id.Attributes = info.Attributes; id.Volume = info.Volume; id.Links = info.Links;
            id.FileId = ((ulong)info.IndexHigh << 32) | info.IndexLow;
            id.Size = ((ulong)info.SizeHigh << 32) | info.SizeLow;
            return id;
        }
        public static string FinalPath(SafeFileHandle handle) {
            StringBuilder text = new StringBuilder(512);
            uint length = GetFinalPathNameByHandleW(handle, text, (uint)text.Capacity, 0);
            if (length > text.Capacity) {
                text = new StringBuilder((int)length + 1);
                length = GetFinalPathNameByHandleW(handle, text, (uint)text.Capacity, 0);
            }
            if (length == 0 || length >= text.Capacity) throw new IOException("path failed " + Marshal.GetLastWin32Error());
            return text.ToString();
        }
        public static uint LinkCount(string path) {
            using (SafeFileHandle handle = OpenDirectory(path, false)) { return Identify(handle).Links; }
        }
        // Rename by handle inside its own parent; ReplaceIfExists stays FALSE. Returns the Win32 error, 0 on success.
        // A DOS path first; an NT path (\??\) when the system rejects that form as a name.
        public static int Rename(SafeFileHandle handle, string newPath) {
            int result = RenameTo(handle, newPath);
            if (result == 123 || result == 87 || result == 161) result = RenameTo(handle, @"\??\" + newPath);
            return result;
        }
        static int RenameTo(SafeFileHandle handle, string newPath) {
            int rootOffset = IntPtr.Size == 8 ? 8 : 4;
            int lengthOffset = rootOffset + IntPtr.Size;
            int nameOffset = lengthOffset + 4;
            byte[] name = Encoding.Unicode.GetBytes(newPath);
            int size = nameOffset + name.Length + 2;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try {
                for (int i = 0; i < size; i++) Marshal.WriteByte(buffer, i, 0);
                Marshal.WriteInt32(buffer, lengthOffset, name.Length);
                Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
                if (!SetFileInformationByHandle(handle, 3, buffer, (uint)size)) return Marshal.GetLastWin32Error();
                return 0;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        // Deletes the directory when the handle closes; fails while it has children.
        public static int MarkDelete(SafeFileHandle handle) {
            IntPtr buffer = Marshal.AllocHGlobal(4);
            try {
                Marshal.WriteInt32(buffer, 1);
                if (!SetFileInformationByHandle(handle, 4, buffer, 1)) return Marshal.GetLastWin32Error();
                return 0;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        // CreateDirectoryW with the descriptor: never adopts, 183 (ERROR_ALREADY_EXISTS) when the name is taken.
        public static int CreateDirectory(string path, string sddl) {
            IntPtr descriptor = IntPtr.Zero;
            IntPtr attributes = IntPtr.Zero;
            try {
                if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, IntPtr.Zero)) return Marshal.GetLastWin32Error();
                SECURITY_ATTRIBUTES security = new SECURITY_ATTRIBUTES();
                security.Length = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
                security.Descriptor = descriptor;
                attributes = Marshal.AllocHGlobal(security.Length);
                Marshal.StructureToPtr(security, attributes, false);
                if (!CreateDirectoryW(path, attributes)) return Marshal.GetLastWin32Error();
                return 0;
            } finally {
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                if (descriptor != IntPtr.Zero) LocalFree(descriptor);
            }
        }
        // One handle, share read only (a writer already holding the file makes the open fail): regular file,
        // not a link, a single name, within the limit, and the path resolves to itself.
        public static byte[] ReadSmallFile(string path, string expectedFinal, int limit) {
            using (SafeFileHandle handle = Open(path, 0x80000000u, 1, 0)) {
                FileIdentity id = Identify(handle);
                if ((id.Attributes & 0x410) != 0) throw new IOException("not a regular file");
                if (id.Links != 1) throw new IOException("link count " + id.Links);
                if (id.Size > (ulong)limit) throw new IOException("file too large");
                if (!string.Equals(FinalPath(handle), expectedFinal, StringComparison.OrdinalIgnoreCase)) throw new IOException("path differs");
                byte[] data = new byte[(int)id.Size];
                using (FileStream stream = new FileStream(handle, FileAccess.Read, 4096, false)) {
                    int read = 0;
                    while (read < data.Length) {
                        int count = stream.Read(data, read, data.Length - read);
                        if (count == 0) break;
                        read += count;
                    }
                    if (read != data.Length) throw new IOException("short read");
                }
                return data;
            }
        }
    }
}
'@
    }
}
function Open-PinnedDirectory($Path, $ForRename = $true) {
    Initialize-Native
    [Balanza.NativeInstall]::OpenDirectory($Path, $ForRename)
}
function Read-PinnedIdentity($Handle) {
    $id = [Balanza.NativeInstall]::Identify($Handle)
    [pscustomobject]@{
        Key = "$($id.Volume)|$($id.FileId)"
        Reparse = [bool]($id.Attributes -band 0x400)
        Final = [Balanza.NativeInstall]::FinalPath($Handle) -replace '^\\\\\?\\', ''
    }
}
# Key (volume and FileId), reparse flag and final path of what the name is now; $null when nothing is there.
function Read-NodeIdentity($Path) {
    try { $handle = Open-PinnedDirectory $Path $false }
    catch { if ($_.Exception.Message -match 'open failed (2|3)\b') { return $null }; throw }
    try { return Read-PinnedIdentity $handle } finally { $handle.Dispose() }
}
function Move-Pinned($Handle, $To) { [Balanza.NativeInstall]::Rename($Handle, $To) }
# Renames $From (a folder or the link itself, never its target) to $To in the same parent. -1: not the expected identity.
function Move-Directory($From, $To, $ExpectedKey) {
    $handle = Open-PinnedDirectory $From
    try {
        if ($ExpectedKey -and (Read-PinnedIdentity $handle).Key -ne $ExpectedKey) { return -1 }
        return Move-Pinned $handle $To
    } finally { $handle.Dispose() }
}
# Non-recursive: fails when the folder has children.
function Remove-EmptyRoot($Root) {
    $handle = Open-PinnedDirectory $Root
    try {
        $id = Read-PinnedIdentity $handle
        if ($id.Reparse -or $id.Final -ine $Root) { throw "not the expected folder $Root" }
        $result = [Balanza.NativeInstall]::MarkDelete($handle)
        if ($result) { throw "delete failed $result" }
    } finally { $handle.Dispose() }
}
# Strict creation: fails with 'create failed 183' when the name exists.
function New-ProtectedDirectory($Path, $Sddl) {
    Initialize-Native
    $result = [Balanza.NativeInstall]::CreateDirectory($Path, $Sddl)
    if ($result) { throw "create failed $result" }
}
function New-ProtectedRoot($Root) {
    [IO.Directory]::CreateDirectory((Split-Path -Parent $Root)) | Out-Null
    New-ProtectedDirectory $Root ('O:BA' + $RootSddl)
}
# app, logs and app\logs inherit the root ACL; the service account gets Modify on the logs in the same create.
function New-ProtectedTree($Root, $ServiceSid) {
    $logs = 'O:BA'
    if ($ServiceSid -and $ServiceSid -notin $TrustedSids) { $logs = "O:BAD:(A;OICI;0x1301bf;;;$ServiceSid)" }
    New-ProtectedDirectory "$Root\app" 'O:BA'
    New-ProtectedDirectory "$Root\logs" $logs
    New-ProtectedDirectory "$Root\app\logs" $logs
}
function Read-ConfigBytes($Root) {
    Initialize-Native
    [Balanza.NativeInstall]::ReadSmallFile("$Root\app\config.json", "\\?\$Root\app\config.json", 65536)
}
function Write-NewFile($Path, [byte[]]$Bytes) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
    if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($Path)) -ne [Convert]::ToBase64String($Bytes)) { throw 'read back differs' }
}
# Intent and marker records live in the protected backup folder.
function Read-StateFile($Dir, $Name) {
    $path = Join-Path $Dir $Name
    if (Test-Path -LiteralPath $path -PathType Leaf) { Get-Content -LiteralPath $path }
}
function Write-StateFile($Dir, $Name, $Lines) { Set-Content -LiteralPath (Join-Path $Dir $Name) -Value $Lines -Encoding UTF8 }
function Remove-StateFile($Dir, $Name) {
    $path = Join-Path $Dir $Name
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force }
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
    Initialize-Native
    foreach ($item in Get-TreeItems $Root) {
        if (($item -is [IO.FileInfo]) -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
            [Balanza.NativeInstall]::LinkCount($item.FullName) -gt 1) { $item.FullName }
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
# Recursive walkers for trees that passed the marker check: a link is refused, never descended into.
function Copy-TreeNoLinks($From, $To) {
    $item = Get-Item -LiteralPath $From -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "link $From" }
    if ($item -is [IO.FileInfo]) { [IO.File]::Copy($From, $To, $true); return }
    [IO.Directory]::CreateDirectory($To) | Out-Null
    foreach ($child in $item.EnumerateFileSystemInfos()) { Copy-TreeNoLinks $child.FullName (Join-Path $To $child.Name) }
}
function Remove-TreeNoLinks($Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "link $Path" }
    if ($item -is [IO.DirectoryInfo]) { foreach ($child in @($item.EnumerateFileSystemInfos())) { Remove-TreeNoLinks $child.FullName } }
    Remove-Item -LiteralPath $Path -Force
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
    if (Test-Path -LiteralPath $stage) { Remove-TreeNoLinks $stage }
    New-Item -ItemType Directory -Path $stage | Out-Null
    $done = @()
    foreach ($part in $InstallParts) {
        if (!(Test-Path -LiteralPath "$Root\$part") -and $part -in $OptionalParts) { continue }
        $to = Join-Path $stage $part
        New-Item -ItemType Directory -Path (Split-Path -Parent $to) -Force | Out-Null
        Copy-TreeNoLinks "$Root\$part" $to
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
    if (Test-Path -LiteralPath $old) { Remove-TreeNoLinks $old }
    if (Test-Path -LiteralPath $target) { Rename-Item -LiteralPath $target -NewName 'files.old' }
    try { Rename-Item -LiteralPath "$Dir\files.new" -NewName 'files' }
    catch { if (Test-Path -LiteralPath $old) { Rename-Item -LiteralPath $old -NewName 'files' }; throw }
    try { if (Test-Path -LiteralPath $old) { Remove-TreeNoLinks $old } } catch { }
}
# T8b: the print agent's folder (credentials, journal key and journal), checked by src/agent/profile-store.ps1 (Assert-Private).
$AgentDir = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'TrazamarAgent'
# Same protected DACL as the backup folder: SYSTEM and Administrators full, nothing inherited, nothing for Users.
function New-AgentRoot { New-ProtectedDirectory $AgentDir $BackupSddl }
# $null when nothing has the name; otherwise what profile-store checks, read from the name itself (a link is reported, not followed).
function Read-AgentRoot {
    if (!(Test-Path -LiteralPath $AgentDir)) { return $null }
    $item = Get-Item -LiteralPath $AgentDir -Force
    $acl = $item.GetAccessControl()
    $type = [Security.Principal.SecurityIdentifier]
    [pscustomobject]@{
        Container = $item.PSIsContainer
        Reparse = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
        Owner = $acl.GetOwner($type).Value
        Protected = $acl.AreAccessRulesProtected
        Rules = @($acl.GetAccessRules($true, $true, $type))
    }
}
# T8b link helper prompts (interactive elevated window) and delivery. The code is typed without echo and only ever written
# to the inbox file, never to a command line, transcript or log.
function Read-AgentConfig($Root) { Get-Content -Raw -LiteralPath "$Root\app\config.json" | ConvertFrom-Json }
function Read-LinkProfile { Read-Host 'Perfil del agente: 1 = produccion, 2 = capacitacion' }
function Read-LinkCode {
    $secure = Read-Host 'Codigo de vinculacion (8 digitos, no se muestra)' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secure.Dispose() }
}
function Test-LinkPending($Env) { Test-Path -LiteralPath (Join-Path $AgentDir "$Env.inbox") }
# F6b: a stored profile (possibly a working session) and the confirmation that it was revoked in Trazamar.
function Test-LinkSession($Env) { Test-Path -LiteralPath (Join-Path $AgentDir "$Env.dpapi") }
function Read-LinkConfirm {
    Read-Host 'Este perfil ya tiene una sesion guardada. Si sigue activa, revocala primero en Trazamar (Agentes). Escribe SI si ya la revocaste'
}
# The agent writes <profile>.link-result (no code, no secret) for the delivery it took; $null until then.
function New-LinkDelivery { [guid]::NewGuid().ToString('N') }
function Read-LinkResult($Env) {
    try { Get-Content -Raw -LiteralPath (Join-Path $AgentDir "$Env.link-result") | ConvertFrom-Json } catch { $null }
}
function Wait-LinkInterval { Start-Sleep -Seconds 1 }
function Show-LinkWait { Write-Host 'Codigo entregado. Esperando la respuesta del agente (hasta 60 s)...' }
# docs/agent-profiles.md: { origin, code } published atomically next to the profiles, never over a pending one. The file gets
# its own descriptor at creation (owner Administrators, protected, SYSTEM and Administrators only), as profile-store requires.
function Publish-LinkCode($Env, $Origin, $Code, $Delivery) {
    $temp = Join-Path $AgentDir ([guid]::NewGuid().ToString('N') + '.tmp')
    $security = [Security.AccessControl.FileSecurity]::new()
    $security.SetSecurityDescriptorSddlForm('O:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)')
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject ([ordered]@{ origin = $Origin; code = $Code; delivery = $Delivery })))
    $published = $false
    try {
        $stream = [IO.FileStream]::new($temp, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write,
            [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough, $security)
        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        [IO.File]::Move($temp, (Join-Path $AgentDir "$Env.inbox"))
        $published = $true
    } finally {
        [Array]::Clear($bytes, 0, $bytes.Length)
        if (!$published) { try { [IO.File]::Delete($temp) } catch { } }
    }
}
function Restore-InstallFiles($Root, $Dir) {
    $source = Join-Path $Dir 'files'
    if (!(Test-Path -LiteralPath "$source\READY")) { throw 'No binary backup' }
    $done = @(Get-Content -LiteralPath "$source\READY")
    foreach ($part in $InstallParts) {
        if ($part -notin $done -and $part -notin $OptionalParts) { throw 'Incomplete binary backup' }
    }
    foreach ($part in 'app\src', 'app\node_modules') {
        if (Test-Path -LiteralPath "$Root\$part") { Remove-TreeNoLinks "$Root\$part" }
    }
    foreach ($part in $InstallParts) {
        if ($part -in $done) { Copy-TreeNoLinks "$source\$part" "$Root\$part" }
        elseif (Test-Path -LiteralPath "$Root\$part") { Remove-TreeNoLinks "$Root\$part" }   # added by the upgrade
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
$BackupSddl = 'O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
# T8b (L58): NSSM waits this long after Ctrl+C (and after WM_CLOSE and WM_QUIT) before ending node.exe, so the print agent
# drains (15 s, cut at 18 s) and the service exits by itself (19.5 s, src/index.js). Set in Fresh and in Upgrade.
$StopWindowMs = 20000
# F6b: after the restart the Link phase waits this many one-second reads for the agent's result.
$LinkWaitSeconds = 60
# JD-A-206: the Link phase code of each definite agent failure (`failed` result reasons, Wait-LinkResult).
$LinkFailures = @{ openRecords = 58; unreachable = 60; http = 61; response = 61; store = 62; inbox = 63 }
$AgentSids = @('S-1-5-18', $AdminSid)
# After Confirm-Running the service must stay Running for this many one-second samples with the same
# child process; a configured loopback port must accept at least once within that window.
$HealthSamples = 20
# Bounded retries: moving or opening a folder others may hold, and waiting for the SCM to finish a removal.
$MoveAttempts = 5
$RemovalAttempts = 10
# Set by Stop-Disabled; read by Resolve-PendingMigration (44 vs 42). Initialised so no path reads an unset value.
$script:DisableFailed = $false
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
# The protected backup folder holds the marker, the migration intent and the binary backup. It is created
# strictly; one that already exists is reused only after it passes the same link and ACL checks, never changed.
function Open-BackupDir($Dir) {
    if ((Read-RootState $Dir) -eq 'Missing') {
        try { New-ProtectedDirectory $Dir $BackupSddl } catch { Stop-Lifecycle 27 "create $Dir" }
    }
    try { Assert-NoLinks $Dir; Assert-SafeTree $Dir '' }
    catch { Write-LifecycleLog "LC$(Get-FailureCode $_) backup folder $Dir"; throw }
}
function Write-RootMarker($Root, $BackupDir) {
    $id = Read-NodeIdentity $Root
    if (!$id -or $id.Reparse) { throw "root not readable $Root" }
    Write-StateFile $BackupDir 'marker.txt' @($id.Key, $Root)
}
# The marker proves the helper itself created this very folder (volume, FileId and path).
function Test-MarkerMatch($Root, $BackupDir) {
    $marker = @(Read-StateFile $BackupDir 'marker.txt')
    if ($marker.Count -ne 2) { return $false }
    $id = Read-NodeIdentity $Root
    return ($id -and !$id.Reparse -and $marker[0] -eq $id.Key -and $marker[1] -ieq $Root -and $id.Final -ieq $Root)
}
# In-place upgrade is allowed only for a marked root whose tree is still safe and link free; anything else migrates.
function Test-FastPath($Root, $ServiceSid, $BackupDir) {
    try {
        if (!(Test-MarkerMatch $Root $BackupDir)) { Write-LifecycleLog 'no root marker, migration needed'; return $false }
        Assert-NoLinks $Root
        Assert-SafeTree $Root $ServiceSid
        return $true
    } catch { return $false }
}
function Assert-ConfigJson([byte[]]$Bytes) {
    try { $config = [Text.Encoding]::UTF8.GetString($Bytes).TrimStart([char]0xFEFF) | ConvertFrom-Json }
    catch { Stop-Lifecycle 37 'config.json is not valid JSON' }
    if ($config -isnot [System.Management.Automation.PSCustomObject]) { Stop-Lifecycle 37 'config.json is not a JSON object' }
}
# Intent record: guid, root, FileId key of the old root, phase (pending until the upgrade is confirmed healthy).
function Write-Intent($Dir, $Root, $Guid, $Key, $Phase) { Write-StateFile $Dir 'intent.txt' @($Guid, $Root, $Key, $Phase) }
function Read-Intent($Dir, $Root) {
    $lines = @(Read-StateFile $Dir 'intent.txt')
    if ($lines.Count -ne 4 -or $lines[0] -notmatch '^[0-9a-f]{32}$' -or $lines[1] -ine $Root) { return $null }
    [pscustomobject]@{ Guid = $lines[0]; Key = $lines[2]; Phase = $lines[3] }
}
# Phases: pending, healthy (Confirm-Healthy passed in Upgrade), committed.
function Set-MigrationPhase($Root, $BackupDir, $Phase) {
    $intent = Read-Intent $BackupDir $Root
    if ($intent -and $intent.Phase -ne 'committed') { Write-Intent $BackupDir $Root $intent.Guid $intent.Key $Phase }
}
function Complete-Migration($Root, $BackupDir) { Set-MigrationPhase $Root $BackupDir 'committed' }
function Move-WithRetry($From, $To, $ExpectedKey) {
    for ($i = 0; $i -lt $MoveAttempts; $i++) {
        if ($i) { Wait-MoveRetry }
        try { $result = Move-Directory $From $To $ExpectedKey } catch { $result = 5 }
        if ($result -eq 0) { return }
        if ($result -eq -1) { throw "identity changed $From" }
    }
    throw "move failed $From"
}
# Put the previous tree back from the intent record, whatever stopped the migration (a failure, a crash, a squatter).
# Whatever holds the root name is renamed aside by handle (never entered or deleted), then the old tree is
# renamed back after its FileId is checked against the record. $false when there is no migration to undo, 'kept' when the
# old tree is gone and the marked root stays, 'restored' otherwise.
function Undo-Migration($Root, $BackupDir) {
    $intent = Read-Intent $BackupDir $Root
    if (!$intent -or $intent.Phase -eq 'committed') { return $false }
    $old = "$Root.old-$($intent.Guid)"
    try {
        $current = Read-NodeIdentity $Root
        if (!($current -and $current.Key -eq $intent.Key)) {
            $previous = Read-NodeIdentity $old
            if (!($previous -and $previous.Key -eq $intent.Key)) {
                # The old tree is gone: a root this helper created and marked is kept; anything else fails closed.
                if (!($current -and (Test-MarkerMatch $Root $BackupDir))) { throw "previous tree not found, see $BackupDir\intent.txt" }
                Write-LifecycleLog 'previous tree missing, keeping the marked root, see intent.txt'
                Complete-Migration $Root $BackupDir
                return 'kept'
            }
            if ($current) { Move-WithRetry $Root "$Root.new-$($intent.Guid)" '' }
            Move-WithRetry $old $Root $intent.Key
        }
        Restore-ServiceStart $Root $intent.Key
        Remove-StateFile $BackupDir 'marker.txt'
        Remove-StateFile $BackupDir 'intent.txt'
    } catch { Stop-Disabled "restore $old" }
    return 'restored'
}
# A pending intent is committed only when Upgrade recorded 'healthy' (Confirm-Healthy passed) and the root is still the
# marked root; a running service alone is not health. Anything else is undone, with the service stopped first.
function Resolve-PendingMigration($Root, $BackupDir) {
    $intent = Read-Intent $BackupDir $Root
    if (!$intent -or $intent.Phase -eq 'committed') { return }
    if ($intent.Phase -eq 'healthy' -and (Test-MarkerMatch $Root $BackupDir)) {
        Write-LifecycleLog 'healthy phase recorded on the marked root, committing'
        Complete-Migration $Root $BackupDir
        return
    }
    if ((Read-ServiceStatus) -eq 'Running') { Stop-ForPhase 'Prepare' }
    try { Undo-Migration $Root $BackupDir | Out-Null }
    catch {
        if ((Get-FailureCode $_) -eq 30 -and (Read-ServiceStatus) -eq 'Running') {
            if ($script:DisableFailed) { Stop-Lifecycle 44 'undo failed, service running from an unverified root, start NOT disabled (DISABLE FAILED)' }
            Stop-Lifecycle 42 'undo failed, service still running, start disabled'
        }
        throw
    }
}
# The root cannot be verified or the previous tree cannot be put back: the service must not start from it.
# Never nssm from the folder, never start; an administrator inspects the folder named in the log and re-runs the installer.
function Stop-Disabled([string]$Detail) {
    $script:DisableFailed = $false
    try { Disable-ServiceStart; $note = 'service disabled' } catch { $script:DisableFailed = $true; $note = 'DISABLE FAILED' }
    Stop-Lifecycle 30 "$Detail; $note"
}
# Disabled start mode and a marker for this root: the marker's FileId is the identity the root must still have.
function Restore-MarkedServiceStart($Root, $BackupDir) {
    if ((Read-ServiceStartMode) -ne 'Disabled') { return }
    $marker = @(Read-StateFile $BackupDir 'marker.txt')
    if ($marker.Count -eq 2 -and $marker[1] -ieq $Root) { Restore-ServiceStart $Root $marker[0] }
}
# Start is re-enabled only when the root is the verified tree again (identity of the previous tree or of the marked root).
function Restore-ServiceStart($Root, $Identity) {
    if ((Read-ServiceStartMode) -ne 'Disabled') { return }
    $found = Read-NodeIdentity $Root
    if (!$found -or $found.Key -ne $Identity) { throw 'root is not the verified tree' }
    Enable-ServiceStart
    Write-LifecycleLog 'service start re-enabled'
}
# Put the previous version back and start it. Used after a failed start and by the Rollback phase. A migrated
# root is undone by rename; a marked root gets its binaries copied back, and only when it still passes the marker check.
# The service is disabled only when the previous tree could not be put back or verified; once it is back, a start that
# fails or is slow keeps start=auto and ends with 40. With the old tree gone and the marked root kept, the previous
# version was not restored: 41 whatever the start does.
function Restore-Previous($Root, $ServiceSid, $BackupDir) {
    try {
        Stop-ServiceForRollback
        $undone = Undo-Migration $Root $BackupDir
        if (!$undone) {
            if (!(Test-FastPath $Root $ServiceSid $BackupDir)) { throw 'tree is not safe to restore into' }
            Restore-InstallFiles $Root $BackupDir
        }
    } catch { if ((Get-FailureCode $_) -notin 30, 42) { Stop-Disabled 'rollback failed' }; throw }
    try { Invoke-Nssm start BalanzaService; Confirm-Running }
    catch {
        Write-LifecycleLog "START failed $($_.Exception.Message)"
        if ($undone -ne 'kept') { Stop-Lifecycle 40 'previous version restored, start not confirmed' }
    }
    if ($undone -eq 'kept') {
        try { $state = Read-ServiceStatus } catch { $state = 'Unknown' }
        Stop-Lifecycle $(if ($state -eq 'Running') { 41 } else { 43 }) "previous version missing, marked root kept, service $state"
    }
}
# Prepare stopped (or failed to stop) the service but the previous tree is in place: the service is brought back to
# Running, with the given code when it is and 34 when that cannot be confirmed.
function Resume-AfterFailedStop([int]$Code = 33, [string]$Detail = 'stop failed, service resumed') {
    try {
        if ((Read-ServiceStatus) -ne 'Running') { Stop-ServiceForRollback; Invoke-Nssm start BalanzaService }
        Confirm-Running
    } catch { Stop-Lifecycle 34 'stop failed and service not confirmed running' }
    Stop-Lifecycle $Code $Detail
}
function Stop-ForPhase($Phase) {
    try { Stop-RegisteredService }
    catch {
        $stopError = $_
        # 23 means the status was never acted on: nothing to resume.
        if ($Phase -eq 'Prepare' -and (Get-FailureCode $stopError) -ne 23) {
            Write-LifecycleLog "STOP failed LC$(Get-FailureCode $stopError) $($stopError.Exception.Message)"
            Resume-AfterFailedStop
        }
        throw $stopError
    }
}
function Open-PinnedRoot($Root) {
    for ($i = 0; $i -lt $MoveAttempts; $i++) {
        if ($i) { Wait-MoveRetry }
        try { return Open-PinnedDirectory $Root } catch { }
    }
    Stop-Lifecycle 35 "folder in use $Root"
}
# The root is not provably ours: pin it, keep config.json, move the whole tree aside by handle and build a new
# protected root. Logs stay in the .old folder. Returns 11.
function Invoke-Migration($Root, $ServiceSid, $BackupDir) {
    $pinned = Open-PinnedRoot $Root
    try {
        $id = Read-PinnedIdentity $pinned
        if ($id.Reparse -or $id.Final -ine $Root) { Stop-Lifecycle 21 "root resolves to $($id.Final)" }
        try { $config = Read-ConfigBytes $Root } catch { Stop-Lifecycle 37 "config.json under $Root" }
        Assert-ConfigJson $config
        $guid = [guid]::NewGuid().ToString('N')
        try { Write-Intent $BackupDir $Root $guid $id.Key 'pending' } catch { Stop-Lifecycle 27 "intent $BackupDir" }
        Stop-ForPhase 'Prepare'
        $moved = $false
        for ($i = 0; $i -lt $MoveAttempts -and !$moved; $i++) {
            if ($i) { Wait-MoveRetry }
            $moved = (Move-Pinned $pinned "$Root.old-$guid") -eq 0
        }
        if (!$moved) { Resume-AfterFailedStop 35 'folder in use, nothing moved' }
        $pinned.Dispose()
        try {
            New-ProtectedRoot $Root
            New-ProtectedTree $Root $ServiceSid
            Write-NewFile "$Root\app\config.json" $config
            Assert-SafeTree $Root $ServiceSid
            Write-RootMarker $Root $BackupDir
        } catch {
            $failure = $_
            Write-LifecycleLog "MIGRATE failed $($failure.Exception.Message)"
            Undo-Migration $Root $BackupDir | Out-Null
            Resume-AfterFailedStop $(if ($failure.Exception.Message -like '*failed 183*') { 36 } else { 38 }) 'migration failed, previous installation restored'
        }
    } finally { $pinned.Dispose() }
    return 11
}
# The service is Running; it must stay so, with the same child and a port that accepted at least once, for the whole window.
function Confirm-Healthy($Root) {
    $child = $null
    $configured = $false
    $accepted = $false
    for ($i = 0; $i -lt $HealthSamples; $i++) {
        Wait-HealthInterval
        try { $sample = Read-ServiceHealth $Root } catch { Fail-Health "probe failed $($_.Exception.Message)" }
        if ($sample.Status -ne 'Running') { Fail-Health "status $($sample.Status)" }
        if ($child -and $sample.Child -ne $child) { Fail-Health 'child process restarted' }
        if (!$child) { $child = $sample.Child }
        if ($null -ne $sample.Listening) { $configured = $true }
        if ($sample.Listening) { $accepted = $true }
    }
    if (!$child) { Fail-Health 'no child process' }
    if ($configured -and !$accepted) { Fail-Health 'port not listening' }
}
function Set-StopWindow {
    foreach ($method in 'AppStopMethodConsole', 'AppStopMethodWindow', 'AppStopMethodThreads') {
        Invoke-Nssm set BalanzaService $method $StopWindowMs
    }
}
# What profile-store accepts for the agent folder: a real folder owned by SYSTEM or Administrators, protected DACL with
# only those two, and an Allow rule that files inherit (ObjectInherit).
function Test-AgentRoot($Entry) {
    if (!$Entry -or !$Entry.Container -or $Entry.Reparse -or !$Entry.Protected -or $Entry.Owner -notin $AgentSids -or !@($Entry.Rules).Count) { return $false }
    foreach ($rule in $Entry.Rules) { if ($rule.IdentityReference.Value -notin $AgentSids) { return $false } }
    return [bool]@($Entry.Rules | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.InheritanceFlags -band 2) }).Count
}
# Created strictly (CreateDirectoryW with the DACL), never adopted or changed: an existing folder that profile-store would
# refuse is left as it is and named in the log; the agent then fails closed and weighing is not affected. Never changes the
# exit code. Uninstall keeps the folder (credentials and journal, docs/soporte-instalador.md).
function Initialize-AgentRoot {
    try {
        $entry = Read-AgentRoot
        if (!$entry) {
            try { New-AgentRoot } catch { if ($_.Exception.Message -notlike '*failed 183*') { throw } }
            $entry = Read-AgentRoot
        }
        if (!(Test-AgentRoot $entry)) { Write-LifecycleLog 'AGENT folder TrazamarAgent not safe, left untouched' }
    } catch { Write-LifecycleLog "AGENT folder TrazamarAgent not created: $($_.Exception.Message)" }
}
# T8b (L58-4) Link phase: an administrator types the agent's linking code for one profile; it is delivered once as
# <profile>.inbox in the protected agent folder and the caller restarts the service. Nothing is logged but the reason.
function Invoke-Link($Root) {
    try { $agent = (Read-AgentConfig $Root).agent } catch { Stop-Lifecycle 51 'config.json unreadable' }
    if (!$agent -or $agent.enabled -isnot [bool] -or !$agent.enabled) { Stop-Lifecycle 51 'agent not enabled' }
    $profileName = @{ '1' = 'production'; '2' = 'training' }[[string](Read-LinkProfile)]
    if (!$profileName) { Stop-Lifecycle 50 'no profile chosen' }
    $origin = $agent.origins.$profileName
    if ($origin -isnot [string] -or $origin -cnotmatch '^https://[^\s/"\\]+\z') { Stop-Lifecycle 51 "no origin for $profileName" }
    if (!(Test-AgentRoot (Read-AgentRoot))) { Stop-Lifecycle 53 'agent folder missing or not safe' }
    if (Test-LinkPending $profileName) { Stop-Lifecycle 52 "$profileName delivery pending" }
    # F6b (V2): the API refuses a code while the installation is linked (409); the admin revokes it in Trazamar first.
    if ((Test-LinkSession $profileName) -and [string](Read-LinkConfirm) -notmatch '^\s*si\s*\z') {
        Stop-Lifecycle 55 "$profileName session not confirmed revoked"
    }
    $code = Read-LinkCode
    $delivery = New-LinkDelivery
    try {
        if ($code -isnot [string] -or $code -cnotmatch '^[0-9]{8}\z') { Stop-Lifecycle 50 'code is not 8 digits' }
        try { Publish-LinkCode $profileName $origin $code $delivery }
        catch { if (Test-LinkPending $profileName) { Stop-Lifecycle 52 "$profileName delivery pending" }; Stop-Lifecycle 54 'delivery not written' }
    } finally { $code = $null }
    return @{ Env = $profileName; Delivery = $delivery }
}
# F6b (V2): after the restart, the agent's own result for this delivery: 0 linked, 56 code refused (wrong or expired),
# 57 installation still linked, 58 open jobs of the previous server; JD-A-206: 60-63 the other definite failures by cause
# (index.js exchange/linkResult reasons); 59 only when no result this helper knows arrived within the wait.
function Wait-LinkResult($Link) {
    Show-LinkWait
    for ($i = 0; $i -lt $LinkWaitSeconds; $i++) {
        if ($i) { Wait-LinkInterval }
        $result = Read-LinkResult $Link.Env
        if (!$result -or [string]$result.delivery -cne $Link.Delivery) { continue }
        $status = [string]$result.status
        $reason = [string]$result.reason
        if ($status -cnotmatch '^[A-Za-z]{1,40}\z' -or $reason -cnotmatch '^[A-Za-z]{1,40}\z') { continue }
        $code = switch -CaseSensitive ($status) {
            'linked' { 0 }
            'rejected' { 56 }
            'alreadyLinked' { 57 }
            'failed' { if ($LinkFailures.Keys -ccontains $reason) { $LinkFailures[$reason] } }
        }
        if ($null -eq $code) { continue }
        Write-LifecycleLog "LINK $($Link.Env) $status $reason"
        return $code
    }
    Write-LifecycleLog "LINK $($Link.Env) not confirmed"
    return 59
}
function Fail-Health($Detail) {
    Write-LifecycleLog "HEALTH $Detail"
    throw 'unhealthy'
}
# After nssm remove the SCM may still list the service: 1072 is marked for deletion; exit 0 with Stopped is a removal still pending.
function Confirm-Removed {
    for ($i = 0; $i -lt $RemovalAttempts; $i++) {
        if ($i) { Wait-RemovalInterval }
        switch (Read-ServiceCode) {
            1060 { return }
            1072 { Write-LifecycleLog 'service marked for deletion'; return }
            0 { if ((Read-ServiceStatus) -ne 'Stopped') { Stop-Lifecycle 23 'service still registered' } }
            default { Stop-Lifecycle 23 'service still registered' }
        }
    }
    Stop-Lifecycle 23 'service still registered'
}
# No service: the folder is created strictly and protected in the same call. An empty folder is deleted by handle,
# non-recursively, and created again; nothing already there is adopted. The marker records the folder just created.
function Initialize-FreshRoot($Root, $BackupDir) {
    $Root = Get-InstallRoot $Root
    Assert-NoLinks $Root
    Open-BackupDir $BackupDir
    switch (Read-RootState $Root) {
        'Missing' { }
        'Empty' { try { Remove-EmptyRoot $Root } catch { Stop-Lifecycle 28 "empty folder $Root" } }
        default { Stop-Lifecycle 28 $Root }
    }
    try { New-ProtectedRoot $Root; Assert-SafeTree $Root ''; Write-RootMarker $Root $BackupDir } catch { Stop-Lifecycle 25 "create $Root" }
}
function Invoke-Lifecycle($Phase, $Root, $BackupDir) {
    $Root = Get-InstallRoot $Root
    $exists = Test-RegisteredService
    if (!$exists) {
        if ($Phase -eq 'Uninstall') { return 0 }
        if ($Phase -eq 'Prepare') { Initialize-FreshRoot $Root $BackupDir; return 10 }
        if ($Phase -ne 'Fresh') { Stop-Lifecycle 23 'service disappeared' }
        Assert-NoLinks $Root
        Assert-SafeTree $Root 'S-1-5-18'
    } else {
        if ($Phase -eq 'Fresh') { Stop-Lifecycle 23 'unexpected service' }
        Assert-Registration $Root
        $sid = Resolve-ServiceAccountSid
        if ($Phase -eq 'Rollback') { Restore-Previous $Root $sid $BackupDir; return 0 }
        if ($Phase -eq 'Prepare') {
            Open-BackupDir $BackupDir
            # An interrupted migration is undone first; the station then migrates again from its old tree.
            Resolve-PendingMigration $Root $BackupDir
            if (!(Test-FastPath $Root $sid $BackupDir)) { return Invoke-Migration $Root $sid $BackupDir }
            Restore-MarkedServiceStart $Root $BackupDir
            # Marked and safe: upgrade in place, no ACL change and no rename. Binaries are copied into files.new,
            # verified and swapped in, all before anything is stopped.
            try {
                Backup-InstallFiles $Root $BackupDir
                Assert-SafeTree (Join-Path $BackupDir 'files.new') ''
                Publish-InstallBackup $BackupDir
            } catch { Stop-Lifecycle 27 "binary backup $BackupDir" }
        } else {
            Assert-NoLinks $Root
            Assert-SafeTree $Root $sid
        }
        if ($Phase -eq 'Link') { $link = Invoke-Link $Root }
        if ($Phase -in 'Prepare','Uninstall','Restart','Link') {
            Stop-ForPhase $Phase
            if ($Phase -eq 'Uninstall') {
                Invoke-Nssm remove BalanzaService confirm
                Confirm-Removed
            }
            if ($Phase -notin 'Restart','Link') { return 0 }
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
        Initialize-AgentRoot
        Set-StopWindow
    }
    if ($Phase -eq 'Upgrade') {
        try {
            # A start mode left disabled by an earlier safe failure is re-enabled only once the root is proven ours.
            Restore-MarkedServiceStart $Root $BackupDir
            Initialize-AgentRoot; Set-StopWindow
            Invoke-Nssm start BalanzaService; Confirm-Running; Confirm-Healthy $Root
            Set-MigrationPhase $Root $BackupDir 'healthy'; Complete-Migration $Root $BackupDir; return 0
        } catch { }
        Restore-Previous $Root $sid $BackupDir
        Stop-Lifecycle 29 'upgrade rolled back'
    }
    Invoke-Nssm start BalanzaService
    Confirm-Running
    if ($Phase -eq 'Link') { return Wait-LinkResult $link }
    return 0
}
# End lifecycle decisions
try { exit (Invoke-Lifecycle $Phase $Root $BackupDir) } catch { exit (Get-FailureCode $_) }
