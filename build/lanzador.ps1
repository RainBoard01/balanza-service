# Launcher for the "Configurar" and "Reiniciar Servicio" shortcuts (U1c, docs/installer-upgrade.md).
# It lives in the protected install root and runs without elevation. Before asking for elevation (UAC) it checks
# the SHA-256 of the project file that would run elevated against lanzador-manifiesto.txt, written by the
# installer into the same root. The launcher itself never runs elevated: only the verified helper or the system
# Notepad do. Exit codes: 0 done, 2 refused (file, manifest or folder), 3 no administrator permission,
# otherwise the code of service-lifecycle.ps1 -Phase Restart.
param([ValidateSet('Configurar','Reiniciar')][string]$Accion)
$ErrorActionPreference = 'Stop'

# Begin launcher adapters
function Read-FileSha256($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Read-ManifestLines($Path) { Get-Content -LiteralPath $Path }
# UAC prompt: a standard user must type administrator credentials. With -Wait the exit code of the elevated process is returned.
function Start-Elevated($FilePath, $Arguments, [switch]$Wait) {
    if ($Wait) {
        $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
        return $process.ExitCode
    }
    Start-Process -FilePath $FilePath -ArgumentList $Arguments -Verb RunAs | Out-Null
    return 0
}
function Show-Message($Text) { Write-Host $Text }
function Wait-Close { Read-Host 'Presiona Enter para cerrar' | Out-Null }
# End launcher adapters

# Begin launcher decisions
$ManifestName = 'lanzador-manifiesto.txt'
$ManifestLine = '^([A-Za-z0-9._-]+)=([0-9A-Fa-f]{64})$'
$PowerShellExe = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$NotepadExe = "$env:SystemRoot\System32\notepad.exe"
$Reinstall = 'Pide a un administrador que reinstale Balanza Service.'
# Every manifest line must have the exact form name=sha256 and the name must appear once; anything else refuses.
function Get-ExpectedHash($Root, $Name) {
    try { $lines = @(Read-ManifestLines (Join-Path $Root $ManifestName)) } catch { return $null }
    $found = @()
    foreach ($line in $lines) {
        if ($line -isnot [string] -or $line -cnotmatch $ManifestLine) { return $null }
        if ($Matches[1] -ceq $Name) { $found += $Matches[2] }
    }
    if ($found.Count -ne 1) { return $null }
    return $found[0]
}
function Test-Original($Root, $Name) {
    $expected = Get-ExpectedHash $Root $Name
    if (!$expected) { return $false }
    try { $actual = Read-FileSha256 (Join-Path $Root $Name) } catch { return $false }
    return ($actual -is [string] -and $actual -ieq $expected)
}
# The root goes inside quoted arguments: a drive path, no quote, no trailing backslash (it would escape the quote).
function Test-LauncherRoot($Root) { return ($Root -is [string] -and $Root -cmatch '^[A-Za-z]:\\[^"]*[^"\\]$') }
function Invoke-Launcher($Accion, $Root) {
    if (!(Test-LauncherRoot $Root)) {
        Show-Message "No se ejecuto nada: la carpeta de instalacion '$Root' no es valida para el lanzador. $Reinstall"
        return 2
    }
    switch ($Accion) {
        'Reiniciar' {
            $helper = Join-Path $Root 'service-lifecycle.ps1'
            if (!(Test-Original $Root 'service-lifecycle.ps1')) {
                Show-Message "No se ejecuto nada: service-lifecycle.ps1 no coincide con el original instalado (o falta $ManifestName). No lo ejecutes a mano. $Reinstall"
                return 2
            }
            $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $helper + '" -Phase Restart -Root "' + $Root + '"'
            try { $code = Start-Elevated $PowerShellExe $arguments -Wait }
            catch { Show-Message (Get-NoPermissionText); return 3 }
            if ($code -is [int] -and $code -eq 0) { Show-Message 'Servicio reiniciado.'; return 0 }
            if ($code -isnot [int] -or $code -le 0) { $code = 1 }
            Show-Message "No se pudo reiniciar BalanzaService (codigo $code). Muestra este codigo a un administrador."
            return $code
        }
        'Configurar' {
            try { $null = Start-Elevated $NotepadExe ('"' + (Join-Path $Root 'app\config.json') + '"') }
            catch { Show-Message (Get-NoPermissionText); return 3 }
            return 0
        }
    }
    return 2
}
function Get-NoPermissionText {
    'No se obtuvo el permiso de administrador (cancelaste la solicitud o la cuenta no tiene ese permiso). No se hizo nada. Pide a un administrador que escriba su clave cuando Windows la solicite.'
}
# End launcher decisions

$code = Invoke-Launcher $Accion $PSScriptRoot
if ($Accion -eq 'Reiniciar' -or $code) { Wait-Close }
exit $code
