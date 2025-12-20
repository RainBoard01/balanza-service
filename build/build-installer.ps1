# build-installer.ps1
# Script de PowerShell para preparar los archivos del instalador
# Ejecutar en Windows con PowerShell como Administrador
#
# Uso: .\build\build-installer.ps1

param(
    [string]$NodeVersion = "v20.10.0",
    [string]$NssmVersion = "2.24",
    [switch]$SkipDownloads
)

$ErrorActionPreference = "Stop"

$VERSION = "1.0.0"
$ROOT_DIR = Split-Path -Parent $PSScriptRoot
$BUILD_DIR = Join-Path $ROOT_DIR "build\staging"
$DIST_DIR = Join-Path $ROOT_DIR "dist"

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Balanza Service - Build de Instalador v$VERSION" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# Verificar que estamos en el directorio correcto
if (-not (Test-Path (Join-Path $ROOT_DIR "package.json"))) {
    Write-Host "ERROR: No se encontró package.json. Ejecuta este script desde la carpeta build/" -ForegroundColor Red
    exit 1
}

# Limpiar builds anteriores
Write-Host "[1/6] Limpiando builds anteriores..." -ForegroundColor Yellow
if (Test-Path $BUILD_DIR) { Remove-Item -Recurse -Force $BUILD_DIR }
if (Test-Path $DIST_DIR) { Remove-Item -Recurse -Force $DIST_DIR }

New-Item -ItemType Directory -Path $BUILD_DIR -Force | Out-Null
New-Item -ItemType Directory -Path $DIST_DIR -Force | Out-Null

# Descargar Node.js portable
if (-not $SkipDownloads) {
    Write-Host "[2/6] Descargando Node.js $NodeVersion..." -ForegroundColor Yellow
    $nodeUrl = "https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-win-x64.zip"
    $nodeZip = Join-Path $BUILD_DIR "node.zip"

    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        Invoke-WebRequest -Uri $nodeUrl -OutFile $nodeZip -UseBasicParsing
        
        Write-Host "     Extrayendo Node.js..." -ForegroundColor Gray
        Expand-Archive -Path $nodeZip -DestinationPath $BUILD_DIR -Force
        
        # Mover solo node.exe
        $nodeExtracted = Get-ChildItem -Path $BUILD_DIR -Directory | Where-Object { $_.Name -like "node-*" } | Select-Object -First 1
        Move-Item (Join-Path $nodeExtracted.FullName "node.exe") (Join-Path $BUILD_DIR "node.exe") -Force
        
        # Limpiar
        Remove-Item -Recurse -Force $nodeExtracted.FullName
        Remove-Item $nodeZip
        
        Write-Host "     Node.js descargado correctamente" -ForegroundColor Green
    }
    catch {
        Write-Host "ERROR: No se pudo descargar Node.js: $_" -ForegroundColor Red
        exit 1
    }

    # Descargar NSSM
    Write-Host "[3/6] Descargando NSSM $NssmVersion..." -ForegroundColor Yellow
    $nssmUrl = "https://nssm.cc/release/nssm-$NssmVersion.zip"
    $nssmZip = Join-Path $BUILD_DIR "nssm.zip"

    try {
        Invoke-WebRequest -Uri $nssmUrl -OutFile $nssmZip -UseBasicParsing
        
        Write-Host "     Extrayendo NSSM..." -ForegroundColor Gray
        Expand-Archive -Path $nssmZip -DestinationPath $BUILD_DIR -Force
        
        # Mover nssm.exe (versión 64-bit)
        $nssmPath = Join-Path $BUILD_DIR "nssm-$NssmVersion\win64\nssm.exe"
        Move-Item $nssmPath (Join-Path $BUILD_DIR "nssm.exe") -Force
        
        # Limpiar
        Remove-Item -Recurse -Force (Join-Path $BUILD_DIR "nssm-$NssmVersion")
        Remove-Item $nssmZip
        
        Write-Host "     NSSM descargado correctamente" -ForegroundColor Green
    }
    catch {
        Write-Host "ERROR: No se pudo descargar NSSM: $_" -ForegroundColor Red
        exit 1
    }
}
else {
    Write-Host "[2/6] Saltando descarga de Node.js (--SkipDownloads)" -ForegroundColor Gray
    Write-Host "[3/6] Saltando descarga de NSSM (--SkipDownloads)" -ForegroundColor Gray
}

# Copiar aplicación
Write-Host "[4/6] Copiando aplicación..." -ForegroundColor Yellow
$appDir = Join-Path $BUILD_DIR "app"
New-Item -ItemType Directory -Path $appDir -Force | Out-Null

# Copiar archivos necesarios
Copy-Item -Recurse (Join-Path $ROOT_DIR "src") (Join-Path $appDir "src")
Copy-Item -Recurse (Join-Path $ROOT_DIR "node_modules") (Join-Path $appDir "node_modules")
Copy-Item (Join-Path $ROOT_DIR "package.json") (Join-Path $appDir "package.json")
Copy-Item (Join-Path $ROOT_DIR "config.json") (Join-Path $appDir "config.json")

# Crear carpeta de logs
New-Item -ItemType Directory -Path (Join-Path $BUILD_DIR "logs") -Force | Out-Null

Write-Host "     Aplicación copiada" -ForegroundColor Green

# Crear scripts auxiliares
Write-Host "[5/6] Creando scripts auxiliares..." -ForegroundColor Yellow

# Script para ver logs
$viewLogsContent = @"
@echo off
cd /d "%~dp0"
if exist logs\service.log (
    notepad logs\service.log
) else (
    echo No hay logs disponibles aun.
    pause
)
"@
$viewLogsContent | Out-File -FilePath (Join-Path $BUILD_DIR "ver-logs.cmd") -Encoding ASCII

# Script para reiniciar servicio
$restartContent = @"
@echo off
echo Reiniciando Balanza Service...
net stop BalanzaService
timeout /t 2 /nobreak > nul
net start BalanzaService
echo.
echo Servicio reiniciado.
pause
"@
$restartContent | Out-File -FilePath (Join-Path $BUILD_DIR "reiniciar-servicio.cmd") -Encoding ASCII

# Script para test manual (sin servicio)
$testContent = @"
@echo off
cd /d "%~dp0"
echo Ejecutando Balanza Service en modo test...
echo Presiona Ctrl+C para detener.
echo.
node.exe app\src\index.js
pause
"@
$testContent | Out-File -FilePath (Join-Path $BUILD_DIR "test-manual.cmd") -Encoding ASCII

Write-Host "     Scripts creados" -ForegroundColor Green

# Copiar config-wizard si existe
Write-Host "[6/6] Copiando archivos adicionales..." -ForegroundColor Yellow
$wizardPath = Join-Path $PSScriptRoot "config-wizard.html"
if (Test-Path $wizardPath) {
    Copy-Item $wizardPath (Join-Path $BUILD_DIR "config-wizard.html")
    Write-Host "     Config wizard copiado" -ForegroundColor Green
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "  Build completado exitosamente!" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host ""
Write-Host "Archivos generados en: $BUILD_DIR" -ForegroundColor Cyan
Write-Host ""
Write-Host "Contenido:" -ForegroundColor White
Get-ChildItem $BUILD_DIR | ForEach-Object { Write-Host "  - $($_.Name)" }
Write-Host ""
Write-Host "Siguiente paso:" -ForegroundColor Yellow
Write-Host "  1. Instalar Inno Setup desde: https://jrsoftware.org/isdl.php" -ForegroundColor White
Write-Host "  2. Ejecutar:" -ForegroundColor White
Write-Host "     `"C:\Program Files (x86)\Inno Setup 6\ISCC.exe`" build\installer.iss" -ForegroundColor Gray
Write-Host ""
Write-Host "O abrir installer.iss con Inno Setup y compilar desde la interfaz." -ForegroundColor White
Write-Host ""

