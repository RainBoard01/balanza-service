[CmdletBinding()]
param([switch]$CI)
$ErrorActionPreference = 'Stop'

# Begin artifact decisions
function Resolve-InstallerVersion($Package, $Event, $Tag, $Ref, $Manual) {
    switch ($Event) {
        'local' { $value = $Package }
        'release' {
            if (!$Tag -or $Ref -cne "refs/tags/$Tag") { throw 'Release tag mismatch' }
            $value = $Tag -creplace '^v', ''
        }
        'workflow_dispatch' { $value = if ($Manual) { $Manual } else { $Package } }
        default { throw 'Unexpected build event' }
    }
    if ($value -isnot [string] -or $value -cnotmatch '\A(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){2}\z') {
        throw 'Expected numeric X.Y.Z'
    }
    foreach ($part in $value.Split('.')) {
        if ([int]$part -gt 65535) { throw 'Version component exceeds WORD' }
    }
    return $value
}
function Assert-Artifact($Actual, $Kind) {
    $pins = @{
        Node = 'e5b861814a97e28ae7ac06a34e88fd5e0565b447d270c26e20b5ef60bf0aaaf9'
        Nssm = 'f689ee9af94b00e9e3f0bb072b34caaf207f32dcb4f5782fc9ca351df9a06c97'
    }
    if (!$pins.ContainsKey($Kind) -or $Actual -isnot [string] -or $Actual -ne $pins[$Kind]) {
        throw "Invalid SHA256: $Kind"
    }
}
# End artifact decisions

$stage = Join-Path $PSScriptRoot 'staging'
$package = (Get-Content -Raw -LiteralPath "$PSScriptRoot\..\package.json" | ConvertFrom-Json).version
$version = if ($CI) {
    Resolve-InstallerVersion $package $env:GITHUB_EVENT_NAME $env:RELEASE_TAG $env:GITHUB_REF $env:MANUAL_VERSION
} else { Resolve-InstallerVersion $package 'local' }
foreach ($file in 'node.exe','nssm.exe','version.iss','config.default.json') {
    if (Test-Path -LiteralPath "$stage\$file") { throw 'Staging not clean' }
}
$work = New-Item -ItemType Directory -Path ([IO.Path]::Combine([IO.Path]::GetTempPath(), [guid]::NewGuid().ToString()))
try {
    $zip = Join-Path $work.FullName 'node.zip'
    $vendor = "$PSScriptRoot\..\vendor\nssm.exe"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/v20.10.0/node-v20.10.0-win-x64.zip' -OutFile $zip
    Assert-Artifact (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash Node
    Assert-Artifact (Get-FileHash -LiteralPath $vendor -Algorithm SHA256).Hash Nssm
    Expand-Archive -LiteralPath $zip -DestinationPath $work.FullName
    Copy-Item -LiteralPath "$($work.FullName)\node-v20.10.0-win-x64\node.exe" -Destination "$stage\node.exe"
    Copy-Item -LiteralPath $vendor -Destination "$stage\nssm.exe"
    Assert-Artifact (Get-FileHash -LiteralPath "$stage\nssm.exe" -Algorithm SHA256).Hash Nssm
    ('#define MyAppVersion "' + $version + '"') | Set-Content -LiteralPath "$stage\version.iss" -Encoding ASCII
    Write-Host "Balanza Service $version"
} finally { Remove-Item -LiteralPath $work.FullName -Recurse -Force }
