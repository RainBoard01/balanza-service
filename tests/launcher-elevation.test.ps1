# Windows PowerShell 5.1. Exercises the launcher decisions with the real hash and manifest adapters on a fresh
# folder under $env:TEMP. Elevation and the console are in-memory mocks: nothing is elevated, no service is touched.
$ErrorActionPreference = 'Stop'
$source = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\build\lanzador.ps1"
foreach ($name in 'launcher adapters', 'launcher decisions') {
    $block = [regex]::Match($source, "(?s)# Begin $name(.*?)# End $name").Groups[1].Value
    if (!$block) { throw "Missing block: $name" }
    if ($name -eq 'launcher decisions' -and $block -match 'Start-Process|Get-FileHash|Get-Content|Read-Host|Write-Host|& ') { throw 'Unsafe test boundary' }
    . ([scriptblock]::Create($block))
}
# Mocks replace the adapters that would elevate or wait for the user.
function Start-Elevated($FilePath, $Arguments, [switch]$Wait, [switch]$Visible) {
    $script:elevations += [pscustomobject]@{ File = $FilePath; Arguments = $Arguments; Wait = [bool]$Wait; Visible = [bool]$Visible }
    if ($script:elevationFails) { throw 'The operation was canceled by the user' }
    return $script:exitCode
}
function Show-Message($Text) { $script:messages += $Text }
function Assert-True($Condition, $Message) { if (!$Condition) { throw "FAIL: $Message" } }
function Reset-Launcher { $script:elevations = @(); $script:messages = @(); $script:elevationFails = $false; $script:exitCode = 0 }
function Write-Manifest($Lines) { Set-Content -LiteralPath "$root\lanzador-manifiesto.txt" -Value $Lines -Encoding ASCII }
function Hash($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }

$work = Join-Path $env:TEMP ('balanza-launcher-' + [guid]::NewGuid().ToString('N'))
Assert-True ($work.StartsWith($env:TEMP, [StringComparison]::OrdinalIgnoreCase)) 'work folder outside TEMP'
$root = "$work\install"
try {
    New-Item -ItemType Directory -Path "$root\app" | Out-Null
    Set-Content -LiteralPath "$root\service-lifecycle.ps1" -Value '# helper' -Encoding ASCII
    Set-Content -LiteralPath "$root\app\config.json" -Value '{}' -Encoding ASCII
    $helper = "$root\service-lifecycle.ps1"
    # Inno writes GetSHA256OfFile in lowercase.
    Write-Manifest ('service-lifecycle.ps1=' + (Hash $helper).ToLowerInvariant())

    # Original helper: one elevation of the system PowerShell running the Restart phase on this root, waiting for its code.
    Reset-Launcher
    $code = Invoke-Launcher 'Reiniciar' $root
    Assert-True ($code -eq 0) "restart code $code"
    Assert-True ($elevations.Count -eq 1) 'one elevation'
    Assert-True ($elevations[0].File -eq "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe") "elevated file $($elevations[0].File)"
    Assert-True ($elevations[0].Arguments -ceq ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $helper + '" -Phase Restart -Root "' + $root + '"')) "arguments $($elevations[0].Arguments)"
    Assert-True $elevations[0].Wait 'restart waits for the elevated helper'
    Assert-True ($messages[-1] -eq 'Servicio reiniciado.') "message $($messages[-1])"
    Write-Output 'PASS restart elevates the system PowerShell with the verified helper'

    # The helper's exit code is reported and returned.
    Reset-Launcher; $exitCode = 20
    $code = Invoke-Launcher 'Reiniciar' $root
    Assert-True ($code -eq 20 -and $messages[-1] -match 'codigo 20') "failed restart: $code $($messages[-1])"
    Write-Output 'PASS a failed restart reports the helper code'

    # UAC cancelled or not granted: nothing ran, distinct code.
    Reset-Launcher; $elevationFails = $true
    $code = Invoke-Launcher 'Reiniciar' $root
    Assert-True ($code -eq 3 -and $elevations.Count -eq 1 -and $messages[-1] -match 'permiso de administrador') "cancelled: $code $($messages[-1])"
    Write-Output 'PASS cancelled elevation reports code 3'

    # Uppercase hash (Get-FileHash form) is accepted too.
    Reset-Launcher; Write-Manifest ('service-lifecycle.ps1=' + (Hash $helper))
    Assert-True ((Invoke-Launcher 'Reiniciar' $root) -eq 0 -and $elevations.Count -eq 1) 'uppercase manifest'

    # A modified helper is refused before any elevation.
    Add-Content -LiteralPath $helper -Value 'Start-Process calc' -Encoding ASCII
    Reset-Launcher
    $code = Invoke-Launcher 'Reiniciar' $root
    Assert-True ($code -eq 2) "modified helper code $code"
    Assert-True ($elevations.Count -eq 0) 'modified helper was elevated'
    Assert-True ($messages[-1] -match 'no coincide con el original' -and $messages[-1] -match 'administrador') "refusal message $($messages[-1])"
    Write-Output 'PASS modified helper refused without elevation'

    # Missing or malformed manifests, entries for another file and duplicates all refuse.
    $good = 'service-lifecycle.ps1=' + (Hash $helper)
    $badManifests = @(
        @(),
        @('service-lifecycle.ps1=' + ('0' * 64)),
        @(($good -replace '=', ' = ')),
        @(($good -replace '^service-lifecycle', 'other')),
        @($good, $good),
        @(($good + ' '))
    )
    foreach ($lines in $badManifests) {
        if ($lines.Count) { Write-Manifest $lines } else { Remove-Item -LiteralPath "$root\lanzador-manifiesto.txt" }
        Reset-Launcher
        $code = Invoke-Launcher 'Reiniciar' $root
        Assert-True ($code -eq 2 -and $elevations.Count -eq 0) "manifest [$($lines -join '|')] code $code"
    }
    Write-Manifest $good
    Reset-Launcher; Assert-True ((Invoke-Launcher 'Reiniciar' $root) -eq 0) 'current hash accepted again'
    Remove-Item -LiteralPath $helper
    Reset-Launcher; Assert-True ((Invoke-Launcher 'Reiniciar' $root) -eq 2 -and $elevations.Count -eq 0) 'missing helper'
    Write-Output 'PASS missing, malformed, foreign and duplicate manifest entries refused'

    # Configurar opens the protected config.json with the system Notepad, elevated, without waiting.
    Reset-Launcher
    $code = Invoke-Launcher 'Configurar' $root
    Assert-True ($code -eq 0 -and $elevations.Count -eq 1) "configure code $code"
    Assert-True ($elevations[0].File -eq "$env:SystemRoot\System32\notepad.exe" -and $elevations[0].Arguments -ceq ('"' + "$root\app\config.json" + '"') -and !$elevations[0].Wait) "configure elevation $($elevations[0].File) $($elevations[0].Arguments)"
    Reset-Launcher; $elevationFails = $true
    Assert-True ((Invoke-Launcher 'Configurar' $root) -eq 3 -and $messages[-1] -match 'permiso de administrador') 'configure cancelled'
    Write-Output 'PASS configure elevates the system Notepad on the protected config.json'

    # T8b Vincular: the verified helper runs its Link phase elevated in a visible, interactive window (no -NonInteractive:
    # it asks for the code), the launcher waits and explains the result; the code never passes through the launcher.
    Set-Content -LiteralPath $helper -Value '# helper' -Encoding ASCII; Write-Manifest ('service-lifecycle.ps1=' + (Hash $helper))
    Reset-Launcher
    $code = Invoke-Launcher 'Vincular' $root
    Assert-True ($code -eq 0 -and $elevations.Count -eq 1) "link code $code"
    Assert-True ($elevations[0].File -eq "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe") "link file $($elevations[0].File)"
    Assert-True ($elevations[0].Arguments -ceq ('-NoProfile -ExecutionPolicy Bypass -File "' + $helper + '" -Phase Link -Root "' + $root + '"')) "link arguments $($elevations[0].Arguments)"
    Assert-True ($elevations[0].Wait -and $elevations[0].Visible) 'link waits in a visible window'
    Assert-True ($messages[-1] -match 'entregado' -and $messages[-1] -match 'reinici') "link message $($messages[-1])"
    $expected = @{ 50 = 'ocho digitos'; 51 = 'Configurar'; 52 = 'pendiente'; 53 = 'TrazamarAgent'; 54 = 'No se pudo guardar'; 20 = 'codigo 20'
        55 = 'sesion guardada'; 56 = 'mal escrito o ya vencio'; 57 = 'todavia esta vinculado'; 58 = 'servidor anterior'; 59 = 'en 60 segundos'
        60 = 'no pudo comunicarse'; 61 = 'respondio con un error'; 62 = 'no pudo guardar'; 63 = 'no pudo leer el codigo' }
    # JD-A-206: a definite failure says the delivered code is gone and must be delivered again (a new one if it expired).
    foreach ($exit in 60..63) {
        Reset-Launcher; $exitCode = $exit; $null = Invoke-Launcher 'Vincular' $root
        Assert-True ($messages[-1] -match 'vuelve a entregarlo' -and $messages[-1] -match 'si vencio' -and $messages[-1] -notmatch '60 segundos') "link exit $exit wording: $($messages[-1])"
    }
    foreach ($exit in $expected.Keys) {
        Reset-Launcher; $exitCode = $exit
        $code = Invoke-Launcher 'Vincular' $root
        Assert-True ($code -eq $exit -and $messages[-1] -match $expected[$exit]) "link exit $exit -> $code $($messages[-1])"
    }
    Reset-Launcher; $elevationFails = $true
    Assert-True ((Invoke-Launcher 'Vincular' $root) -eq 3 -and $messages[-1] -match 'permiso de administrador') 'link cancelled'
    Add-Content -LiteralPath $helper -Value 'x' -Encoding ASCII
    Reset-Launcher
    Assert-True ((Invoke-Launcher 'Vincular' $root) -eq 2 -and $elevations.Count -eq 0) 'modified helper elevated for Vincular'
    Write-Output 'PASS vincular runs the verified Link phase in a visible elevated window and explains every result'

    # A root the command line cannot carry safely is refused before anything else.
    foreach ($bad in "$root\", 'C:\a"b', '\\srv\share\x', 'C:', '') {
        Reset-Launcher
        Assert-True ((Invoke-Launcher 'Reiniciar' $bad) -eq 2 -and (Invoke-Launcher 'Configurar' $bad) -eq 2 -and (Invoke-Launcher 'Vincular' $bad) -eq 2 -and $elevations.Count -eq 0) "root [$bad]"
    }
    Write-Output 'PASS unsafe roots refused'
} finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
Assert-True (!(Test-Path -LiteralPath $work)) 'work folder left behind'
Write-Output 'Launcher checks passed'
