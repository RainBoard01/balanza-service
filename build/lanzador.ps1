# Launcher for the "Configurar", "Reiniciar Servicio" and "Vincular agente de impresion" shortcuts (U1c, T8b, docs/installer-upgrade.md).
# It lives in the protected install root and runs without elevation. Before asking for elevation (UAC) it checks
# the SHA-256 of the project file that would run elevated against lanzador-manifiesto.txt, written by the
# installer into the same root. The launcher itself never runs elevated: only the verified helper or the system
# Notepad do. Exit codes: 0 done, 2 refused (file, manifest or folder), 3 no administrator permission,
# otherwise the code of service-lifecycle.ps1 -Phase Restart or -Phase Link (50-63 there, docs/soporte-instalador.md).
param([ValidateSet('Configurar','Reiniciar','Vincular')][string]$Accion)
$ErrorActionPreference = 'Stop'

# Begin launcher adapters
function Read-FileSha256($Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Read-ManifestLines($Path) { Get-Content -LiteralPath $Path }
# UAC prompt: a standard user must type administrator credentials. With -Wait the exit code of the elevated process is returned;
# -Visible keeps that window on screen (the Link phase asks the administrator for the code there).
function Start-Elevated($FilePath, $Arguments, [switch]$Wait, [switch]$Visible) {
    if ($Wait) {
        $process = Start-Process -FilePath $FilePath -ArgumentList $Arguments -Verb RunAs -WindowStyle $(if ($Visible) { 'Normal' } else { 'Hidden' }) -Wait -PassThru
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
        'Vincular' {
            $helper = Join-Path $Root 'service-lifecycle.ps1'
            if (!(Test-Original $Root 'service-lifecycle.ps1')) {
                Show-Message "No se ejecuto nada: service-lifecycle.ps1 no coincide con el original instalado (o falta $ManifestName). No lo ejecutes a mano. $Reinstall"
                return 2
            }
            # Interactive window: the helper asks for the code there; this launcher never sees or passes it.
            $arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $helper + '" -Phase Link -Root "' + $Root + '"'
            try { $code = Start-Elevated $PowerShellExe $arguments -Wait -Visible }
            catch { Show-Message (Get-NoPermissionText); return 3 }
            if ($code -isnot [int] -or $code -lt 0) { $code = 1 }
            Show-Message (Get-LinkText $code)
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
function Get-LinkText($Code) {
    switch ($Code) {
        0 { 'Listo: codigo entregado, servicio reiniciado y equipo vinculado. En unos segundos aparece en linea en Trazamar.' }
        50 { 'No se entrego nada: se cancelo o el codigo no tiene ocho digitos. Vuelve a intentarlo.' }
        51 { 'No se entrego nada: el agente no esta activado (agent.enabled) o no tiene direccion para ese perfil. Usa Configurar primero.' }
        52 { 'No se entrego nada: ya hay un codigo pendiente para ese perfil. Espera unos segundos con el servicio en marcha y vuelve a intentarlo.' }
        53 { 'No se entrego nada: falta la carpeta protegida %ProgramData%\TrazamarAgent o no es segura. Pide a un administrador que reinstale Balanza Service.' }
        54 { 'No se pudo guardar el codigo. No se reinicio el servicio. Vuelve a intentarlo.' }
        55 { 'No se entrego nada: este perfil ya tiene una sesion guardada. Si sigue activa, revocala primero en Trazamar (Agentes) y vuelve a intentarlo respondiendo SI.' }
        56 { 'No se vinculo: el codigo esta mal escrito o ya vencio. Pide un codigo nuevo en Trazamar y vuelve a intentarlo. El equipo sigue como estaba.' }
        57 { 'No se vinculo: este equipo todavia esta vinculado en ese Trazamar. Revocalo alli primero (Agentes), pide un codigo nuevo y vuelve a intentarlo. El equipo sigue como estaba.' }
        58 { 'No se vinculo: quedan trabajos de impresion sin resolver del servidor anterior de este perfil. Vuelve a poner ese servidor con Configurar, resuelvelos en ese Trazamar y repite (soporte: Cambiar el servidor de un perfil).' }
        59 { 'No se pudo confirmar el vinculo en 60 segundos: el agente no respondio. Revisa las lineas [agente] de logs\service.log y el estado del equipo en Trazamar.' }
        60 { 'No se vinculo: el agente no pudo comunicarse con ese Trazamar (sin red, direccion equivocada o servidor caido). El codigo entregado ya se uso: revisa la conexion y vuelve a entregarlo con Vincular (pide uno nuevo en Trazamar si vencio). El equipo sigue como estaba.' }
        61 { 'No se vinculo: ese Trazamar respondio con un error o pidio esperar por demasiados intentos. El codigo entregado ya se uso: espera unos minutos y vuelve a entregarlo con Vincular (pide uno nuevo en Trazamar si vencio). El equipo sigue como estaba.' }
        62 { 'No se vinculo: el agente no pudo guardar en la carpeta protegida %ProgramData%\TrazamarAgent. El codigo entregado ya se uso: usa Reiniciar Servicio y vuelve a entregarlo con Vincular (pide uno nuevo en Trazamar si vencio; si Trazamar ya muestra el equipo vinculado, revocalo alli primero).' }
        63 { 'No se vinculo: el agente no pudo leer el codigo entregado (no coincide con la direccion configurada para ese perfil). El codigo entregado ya se uso: revisa la direccion con Configurar y vuelve a entregarlo con Vincular (pide uno nuevo en Trazamar si vencio). El equipo sigue como estaba.' }
        default { "No se pudo vincular o reiniciar BalanzaService (codigo $Code). Muestra este codigo a un administrador." }
    }
}
function Get-NoPermissionText {
    'No se obtuvo el permiso de administrador (cancelaste la solicitud o la cuenta no tiene ese permiso). No se hizo nada. Pide a un administrador que escriba su clave cuando Windows la solicite.'
}
# End launcher decisions

$code = Invoke-Launcher $Accion $PSScriptRoot
if ($Accion -in 'Reiniciar','Vincular' -or $code) { Wait-Close }
exit $code
