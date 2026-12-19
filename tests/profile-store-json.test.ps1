# Windows PowerShell 5.1 (powershell.exe), never pwsh. T9a: the JSON contract of src/agent/profile-store.ps1 with
# windows-store.js: exit 0 and exactly one JSON value on stdout, `null` included. Runs the real script, as the agent
# does (powershell.exe -EncodedCommand, request on stdin), with only Execute replaced by a stub that returns what each
# real branch returns. Nothing touches ProgramData, DPAPI, the service or the vault.
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5) {
    throw "Needs Windows PowerShell 5.1, got $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
}
function Assert-True($Condition, $Message) { if (!$Condition) { throw "FAIL: $Message" } }

# The premise: Windows PowerShell 5.1 writes nothing for $null (the T9a defect).
Assert-True ([string]::IsNullOrEmpty((ConvertTo-Json -InputObject $null -Compress -Depth 5))) 'premise: 5.1 ConvertTo-Json of $null'

$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\src\agent\profile-store.ps1"
$main = $source.LastIndexOf("`ntry {")
Assert-True ($main -gt 0 -and $source.Substring($main) -match '\$result = Execute ') 'entry point not found'
# Same values as the real branches: take/read of a missing file return $null, take/read of an existing one the
# ConvertFrom-Json object, identity the text of installation.uuid, journal a hashtable, write $true.
$stub = @'
function Execute($request) {
    switch ($request.operation + ':' + $request.env) {
        'take:production' { return $null }
        'read:production' { return $null }
        'take:training' { return ('{"origin":"https://prod.invalid","code":"00001234"}' | ConvertFrom-Json) }
        'read:training' { return ('{"env":"training","origin":"https://prod.invalid","installationId":"0b5f8d3e-3f0e-4c1a-9b8e-2f6d1c7a9e10","sequence":7,"registration":{"agentId":"8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f","agentToken":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","sessionGeneration":1}}' | ConvertFrom-Json) }
        'identity:training' { return '0b5f8d3e-3f0e-4c1a-9b8e-2f6d1c7a9e10' }
        'journal:training' { return @{ directory = 'C:\ProgramData\TrazamarAgent\journal'; key = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=' } }
        'write:training' { return $true }
        'identity:missing' { throw 'root missing' }
        'identity:unsafe' { throw 'root unsafe' }
        'identity:unchecked' { throw 'root unchecked' }
        default { throw 'operation' }
    }
}
'@
$script = $source.Substring(0, $main) + "`n" + $stub + $source.Substring($main)
# Compacted like windows-store.js `compact` (comment-only lines dropped, indentation trimmed): the uncompacted script
# no longer fits a command line.
$script = (($script -split "`r?`n") | Where-Object { $_ -notmatch '^\s*#' } | ForEach-Object { $_.TrimStart() }) -join "`n"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))

# The agent's invocation (windows-store.js): system powershell.exe, encoded script, one JSON request on stdin.
function Invoke-Store($Operation, $Env) {
    $info = New-Object Diagnostics.ProcessStartInfo "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    $info.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $encoded
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $process = [Diagnostics.Process]::Start($info)
    $process.StandardInput.Write('{"operation":"' + $Operation + '","env":"' + $Env + '"}')
    $process.StandardInput.Close()
    $buffer = New-Object IO.MemoryStream
    $process.StandardOutput.BaseStream.CopyTo($buffer)
    $process.WaitForExit()
    [pscustomobject]@{ Code = $process.ExitCode; Bytes = $buffer.ToArray(); Text = [Text.Encoding]::ASCII.GetString($buffer.ToArray()) }
}

$expected = [ordered]@{
    'take:production' = 'null'
    'read:production' = 'null'
    'take:training' = '{"origin":"https://prod.invalid","code":"00001234"}'
    'read:training' = '{"env":"training","origin":"https://prod.invalid","installationId":"0b5f8d3e-3f0e-4c1a-9b8e-2f6d1c7a9e10","sequence":7,"registration":{"agentId":"8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f","agentToken":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","sessionGeneration":1}}'
    'identity:training' = '"0b5f8d3e-3f0e-4c1a-9b8e-2f6d1c7a9e10"'
    'write:training' = 'true'
}
foreach ($case in $expected.Keys) {
    $operation, $name = $case -split ':'
    $run = Invoke-Store $operation $name
    Assert-True ($run.Code -eq 0) "$case exit $($run.Code)"
    # Byte for byte: one compact value, no BOM, no newline, ASCII only.
    Assert-True ($run.Text -ceq $expected[$case]) "$case stdout [$($run.Text)]"
    Assert-True ($run.Bytes.Length -eq $expected[$case].Length -and ($run.Bytes | Where-Object { $_ -gt 127 }).Count -eq 0) "$case bytes"
}
Write-Output 'PASS take/read of a missing file write the literal null; existing values round-trip byte for byte'

# Hashtable key order is not fixed: one object with exactly the two keys.
$run = Invoke-Store 'journal' 'training'
Assert-True ($run.Code -eq 0 -and $run.Text.StartsWith('{') -and $run.Text.EndsWith('}') -and $run.Bytes[0] -eq 0x7B) "journal stdout [$($run.Text)]"
$journal = $run.Text | ConvertFrom-Json
Assert-True (@($journal.PSObject.Properties).Count -eq 2 -and $journal.directory -ceq 'C:\ProgramData\TrazamarAgent\journal' -and $journal.key -ceq 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=') "journal value [$($run.Text)]"
Write-Output 'PASS journal answers one object'

# Any failure is exit 1 with nothing on stdout (windows-store.js: STORE_UNAVAILABLE), never a partial value.
$run = Invoke-Store 'other' 'training'
Assert-True ($run.Code -eq 1 -and $run.Bytes.Length -eq 0) "failure exit $($run.Code) stdout [$($run.Text)]"
Write-Output 'PASS a failure exits 1 with empty stdout'

# D7 (T9b): a missing agent folder exits 3 and an unsafe one 4, with nothing on stdout (STORE_MISSING, STORE_UNSAFE).
# Residual JD-A-106: a root that could not be checked exits 5 (STORE_UNCHECKED), never 4.
foreach ($pair in @(@('missing', 3), @('unsafe', 4), @('unchecked', 5))) {
    $run = Invoke-Store 'identity' $pair[0]
    Assert-True ($run.Code -eq $pair[1] -and $run.Bytes.Length -eq 0) "$($pair[0]) exit $($run.Code) stdout [$($run.Text)]"
}
# The real root lookup of Execute on a missing path, a file and a folder Assert-Private refuses (inherited DACL).
$lookup = [regex]::Match($source, "(?ms)^    # D7 \(T9b\).*?throw 'root unchecked' \}").Value
$private = [regex]::Match($source, '(?ms)^function Assert-Private\(.*?^\}').Value
Assert-True ($lookup -and $private) 'root lookup not found'
. ([scriptblock]::Create($private))
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$check = [scriptblock]::Create("param(`$root)`n$lookup")
$base = Join-Path $env:TEMP ('ps-d7-' + [guid]::NewGuid())
[void](New-Item -ItemType Directory -Path $base)
try {
    $file = Join-Path $base 'file'
    [IO.File]::WriteAllText($file, 'x')
    foreach ($pair in @(@((Join-Path $base 'missing'), 'root missing'), @($file, 'root unsafe'), @($base, 'root unsafe'))) {
        try { & $check $pair[0]; $got = 'none' } catch { $got = "$_" }
        Assert-True ($got -ceq $pair[1]) "root lookup of $($pair[0]): [$got]"
    }
    # An exception that is not one of the guard's verdicts (here access denied while reading the ACL) is «not checked».
    function Assert-Private($item) { throw [UnauthorizedAccessException]::new('denied') }
    try { & $check $base; $got = 'none' } catch { $got = "$_" }
    Assert-True ($got -ceq 'root unchecked') "root lookup with an unexpected exception: [$got]"
} finally { Remove-Item -LiteralPath $base -Recurse -Force }
Write-Output 'PASS a missing agent folder exits 3, an unsafe one 4, one that could not be checked 5'

# The serializer alone, for the values 5.1 mishandles: $null, empty and single-element arrays stay one value.
$helper = [regex]::Match($source, '(?ms)^function ConvertTo-StoreJson\(.*?^\}').Value
Assert-True ($helper -and $helper -notmatch 'Execute|Assert-|ProtectedData|\[IO\.') 'serializer not found or unsafe'
. ([scriptblock]::Create($helper))
function Get-Nothing { return $null }
foreach ($pair in @(
    @($null, 'null'), @((Get-Nothing), 'null'), @(@(), '[]'), @(@(1), '[1]'), @(@('a', 'b'), '["a","b"]'),
    @($true, 'true'), @('x', '"x"'), @(7, '7'),
    @([pscustomobject]@{ a = @(); b = @(1); c = $null }, '{"a":[],"b":[1],"c":null}')
)) {
    $text = ConvertTo-StoreJson $pair[0]
    Assert-True ($text -ceq $pair[1]) "serializer [$text] expected [$($pair[1])]"
}
Write-Output 'PASS serializer: $null, empty and single-element arrays are one JSON value'
Write-Output 'Profile store JSON checks passed'
