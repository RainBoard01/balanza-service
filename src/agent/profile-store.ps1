$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest

function Assert-Service {
    # Current deployment: SCM -> NSSM -> node -> this helper. A console,
    # scheduled task or another service under the same account is not enough.
    $self = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    $node = Get-CimInstance Win32_Process -Filter "ProcessId=$($self.ParentProcessId)"
    $service = Get-CimInstance Win32_Service -Filter "Name='BalanzaService'"
    if (!$service.ProcessId -or $service.ProcessId -ne $node.ParentProcessId -or $node.SessionId -ne 0) { throw 'service' }
    $wrapper = Get-CimInstance Win32_Process -Filter "ProcessId=$($service.ProcessId)"
    if ($wrapper.CreationDate -gt $node.CreationDate -or $node.CreationDate -gt $self.CreationDate) { throw 'parent' }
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
    try {
        Assert-Private (Get-Item -LiteralPath $temp -Force)
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
    } finally { $stream.Dispose() }
    # Windows PowerShell otherwise converts $null to an empty backup path.
    if ($replace) { [IO.File]::Replace($temp, $file, [System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move($temp, $file) }
}

function Execute($request) {
    Assert-Service
    $parent = Get-Item -LiteralPath ([Environment]::GetFolderPath('CommonApplicationData')) -Force
    if ($parent.FullName -notmatch '^[A-Za-z]:\\ProgramData$' -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'parent' }
    $root = Join-Path $parent.FullName 'TrazamarAgent'
    $directory = Get-Item -LiteralPath $root -Force
    if (!$directory.PSIsContainer) { throw 'directory' }
    Assert-Private $directory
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
    Add-Type -AssemblyName System.Security
    $file = Join-Path $root "$name.dpapi"
    $existing = Find-File $file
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
    [Console]::Write((ConvertTo-Json -InputObject $result -Compress -Depth 5))
} catch { exit 1 }
