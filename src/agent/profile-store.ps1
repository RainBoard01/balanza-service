$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest

function Assert-InstallPath($path, $directory, $driveRoot = $false) {
    $item = Get-Item -LiteralPath $path -Force
    if ($item.PSIsContainer -ne $directory -or $item.LinkType -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'install link' }
    $acl = Get-Acl -LiteralPath $path
    $type = [Security.Principal.SecurityIdentifier]
    # SYSTEM, Administrators and TrustedInstaller. Read/execute is sufficient for the service.
    $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($acl.GetOwner($type).Value -notin $trusted) { throw 'install owner' }
    $rules = $acl.GetAccessRules($true, $true, $type)
    if (!$rules.Count) { throw 'install acl' }
    $unsafe = [Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
    # Creating unrelated siblings on C:\ cannot replace the existing installation.
    if ($driveRoot) { $unsafe = [Security.AccessControl.FileSystemRights]'DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership' }
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
        if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
        if ($rule.FileSystemRights -band $unsafe) { throw 'writable install' }
    }
}

function Assert-Service {
    # Current deployment: SCM -> NSSM -> node -> this helper. A console,
    # scheduled task or another service under the same account is not enough.
    $self = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    $node = Get-CimInstance Win32_Process -Filter "ProcessId=$($self.ParentProcessId)"
    $service = Get-CimInstance Win32_Service -Filter "Name='BalanzaService'"
    if (!$service.ProcessId -or $service.ProcessId -ne $node.ParentProcessId -or $node.SessionId -ne 0) { throw 'service' }
    $wrapper = Get-CimInstance Win32_Process -Filter "ProcessId=$($service.ProcessId)"
    if ($wrapper.CreationDate -gt $node.CreationDate -or $node.CreationDate -gt $self.CreationDate) { throw 'parent' }
    # Pin the default Inno Setup layout, not a directory inferred from the caller.
    $install = 'C:\BalanzaService'
    $nssm = "$install\nssm.exe"
    $runtime = "$install\node.exe"
    $entry = "$install\app\src\index.js"
    if ($wrapper.ExecutablePath -ne $nssm -or $node.ExecutablePath -ne $runtime -or
        $service.PathName -notin @($nssm, ('"' + $nssm + '"'))) { throw 'service image' }
    $command = '^(?:"{0}"|{0})\s+(?:"{1}"|{1})$' -f [regex]::Escape($runtime), [regex]::Escape($entry)
    if (!$node.CommandLine -or $node.CommandLine -notmatch $command) { throw 'entry point' }
    Assert-InstallPath 'C:\' $true $true
    foreach ($dir in @($install, "$install\app", "$install\app\src", "$install\app\src\agent")) {
        Assert-InstallPath $dir $true
    }
    foreach ($file in @($nssm, $runtime, $entry, "$install\app\src\agent\profile-store.ps1", "$install\app\src\agent\windows-store.js", "$install\app\src\agent\index.js")) {
        Assert-InstallPath $file $false
    }
    foreach ($process in @($wrapper, $node)) {
        $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
        if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid) { throw 'account' }
    }
}

function Assert-Private($item) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    $acl = Get-Acl -LiteralPath $item.FullName
    $type = [Security.Principal.SecurityIdentifier]
    $trusted = @($sid, 'S-1-5-18', 'S-1-5-32-544')
    if ($acl.GetOwner($type).Value -notin $trusted) { throw 'owner' }
    $rules = $acl.GetAccessRules($true, $true, $type)
    if (!$rules.Count) { throw 'acl' }
    foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -notin $trusted) { throw 'acl' }
    }
    if ($item.PSIsContainer) {
        if (!$acl.AreAccessRulesProtected) { throw 'inheritance' }
        # Files must inherit a restrictive DACL at creation, before any write.
        $inheritable = $rules | Where-Object {
            $_.AccessControlType -eq 'Allow' -and ($_.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)
        }
        if (!$inheritable) { throw 'inheritance' }
    } elseif ($item.LinkType -or $item.Length -gt 8192) { throw 'file' }
}

function Find-File($file) {
    try { $item = Get-Item -LiteralPath $file -Force }
    catch [System.Management.Automation.ItemNotFoundException] { return $null }
    if ($item.PSIsContainer) { throw 'file' }
    Assert-Private $item
    return $item
}

function Save-File($file, $bytes, $replace) {
    $temp = Join-Path $root ([guid]::NewGuid().ToString() + '.tmp')
    $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
    $published = $false
    try {
        try {
            Assert-Private (Get-Item -LiteralPath $temp -Force)
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        # Windows PowerShell otherwise converts $null to an empty backup path.
        if ($replace) { [IO.File]::Replace($temp, $file, [System.Management.Automation.Language.NullString]::Value) }
        else { [IO.File]::Move($temp, $file) }
        $published = $true
    } finally {
        if (!$published) {
            # Only our CreateNew file; cleanup must not mask the original error.
            try { [IO.File]::Delete($temp) } catch {}
        }
    }
}

# T8a: the 32-byte journal key, sealed with DPAPI like the profiles (never in
# plaintext on disk). Created once; the same key is returned afterwards.
function Get-JournalKey($file) {
    Add-Type -AssemblyName System.Security
    $entropy = [Text.Encoding]::UTF8.GetBytes('TrazamarAgent:journal')
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    if (Find-File $file) {
        return ,[Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $entropy, $scope)
    }
    $key = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($key)
    Save-File $file ([Security.Cryptography.ProtectedData]::Protect($key, $entropy, $scope)) $false
    return ,$key
}

function Assert-FixedVolume($drive) {
    if (-not $drive.IsReady -or $drive.DriveType -ne [IO.DriveType]::Fixed) { throw 'volume' }
}

# T9a: the contract with windows-store.js is exit 0 and exactly one JSON value on stdout (any failure: exit 1, nothing;
# D7: exit 3 or 4 for a missing or unsafe agent folder, 5 if it could not be checked, nothing).
# Windows PowerShell 5.1 writes nothing for ConvertTo-Json -InputObject $null, so a missing profile or inbox is the
# literal null. -InputObject, never the pipeline: an empty or single-element array stays one value.
function ConvertTo-StoreJson($value) {
    if ($null -eq $value) { return 'null' }
    return ConvertTo-Json -InputObject $value -Compress -Depth 5
}

function Execute($request) {
    Assert-Service
    $parent = Get-Item -LiteralPath ([Environment]::GetFolderPath('CommonApplicationData')) -Force
    if ($parent.FullName -notmatch '^[A-Za-z]:\\ProgramData$' -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'parent' }
    Assert-FixedVolume ([IO.DriveInfo]::new($parent.Root.FullName))
    $root = Join-Path $parent.FullName 'TrazamarAgent'
    # D7 (T9b): a missing (exit 3) or unsafe (exit 4) agent folder has its own exit code for the agent's log.
    # Residual JD-A-106: exit 4 only for the guard's own verdicts; any other exception could not check it (exit 5).
    try { $directory = Get-Item -LiteralPath $root -Force }
    catch [System.Management.Automation.ItemNotFoundException] { throw 'root missing' }
    try {
        if (!$directory.PSIsContainer) { throw 'directory' }
        Assert-Private $directory
    } catch { if ("$_" -cin 'directory', 'link', 'owner', 'acl', 'inheritance') { throw 'root unsafe' }; throw 'root unchecked' }
    if ($request.operation -eq 'journal') {
        # Created inside the private root, so it inherits its protected DACL;
        # Node checks the directory ACL again right before opening it.
        $journal = Join-Path $root 'journal'
        if (!(Test-Path -LiteralPath $journal)) { [void](New-Item -ItemType Directory -Path $journal) }
        $key = Get-JournalKey (Join-Path $root 'journal.dpapi')
        try { return @{ directory = $journal; key = [Convert]::ToBase64String($key) } }
        finally { [Array]::Clear($key, 0, $key.Length) }
    }
    if ($request.operation -eq 'identity') {
        $file = Join-Path $root 'installation.uuid'
        if (!(Find-File $file)) {
            foreach ($name in @('production', 'training')) {
                if (Find-File (Join-Path $root "$name.dpapi")) { throw 'identity missing' }
            }
            Save-File $file ([Text.Encoding]::ASCII.GetBytes([guid]::NewGuid().ToString())) $false
        }
        return [IO.File]::ReadAllText($file)
    }
    $name = $request.env
    if ($name -cnotin @('production', 'training')) { throw 'environment' }
    if ($request.operation -eq 'take') {
        $file = Join-Path $root "$name.inbox"
        if (!(Find-File $file)) { return $null }
        $data = [IO.File]::ReadAllText($file) | ConvertFrom-Json
        [IO.File]::Delete($file)
        return $data
    }
    if ($request.operation -eq 'result') {
        # V2: the Link phase reads it as an administrator; no code or credential ever reaches it.
        $file = Join-Path $root "$name.link-result"
        Save-File $file ([Text.Encoding]::UTF8.GetBytes((ConvertTo-StoreJson $request.value))) ($null -ne (Find-File $file))
        return $true
    }
    Add-Type -AssemblyName System.Security
    $file = Join-Path $root "$name.dpapi"
    $existing = Find-File $file
    if ($request.operation -eq 'archive') {
        # JD-B-102: renamed inside the protected folder, never deleted; identity ignores the archive.
        if ($existing) { [IO.File]::Move($file, "$file.archived-" + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')) }
        return $true
    }
    $entropy = [Text.Encoding]::UTF8.GetBytes("TrazamarAgent:$name")
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($request.operation -eq 'read') {
        if (!$existing) { return $null }
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $entropy, $scope)
        return [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    }
    if ($request.operation -ne 'write') { throw 'operation' }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($request.value | ConvertTo-Json -Compress -Depth 5))
    $sealed = [Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
    Save-File $file $sealed ($null -ne $existing)
    return $true
}

try {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $result = Execute ([Console]::In.ReadToEnd() | ConvertFrom-Json)
    [Console]::Write((ConvertTo-StoreJson $result))
} catch {
    if ("$_" -eq 'root missing') { exit 3 }
    if ("$_" -eq 'root unsafe') { exit 4 }
    if ("$_" -eq 'root unchecked') { exit 5 }
    exit 1
}
