# build-installer.ps1
# Script de PowerShell para preparar los archivos del instalador
# Ejecutar en Windows con PowerShell como Administrador
#
# Uso: .\build\build-installer.ps1

[CmdletBinding()]
param()
$ErrorActionPreference = "Stop"

$ROOT_DIR = Split-Path -Parent $PSScriptRoot
$BUILD_DIR = Join-Path $ROOT_DIR "build\staging"
$DIST_DIR = Join-Path $ROOT_DIR "dist"

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Balanza Service - Build de Instalador" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

# Verificar que estamos en el directorio correcto
if (-not (Test-Path (Join-Path $ROOT_DIR "package.json"))) {
    Write-Host "ERROR: No se encontró package.json. Ejecuta este script desde el repositorio del agente" -ForegroundColor Red
    exit 1
}

# Limpiar builds anteriores
Write-Host "[1/5] Limpiando builds anteriores..." -ForegroundColor Yellow
if (Test-Path $BUILD_DIR) { Remove-Item -Recurse -Force $BUILD_DIR }
if (Test-Path $DIST_DIR) { Remove-Item -Recurse -Force $DIST_DIR }

New-Item -ItemType Directory -Path $BUILD_DIR -Force | Out-Null
New-Item -ItemType Directory -Path $DIST_DIR -Force | Out-Null

# Verificar ambas dependencias antes de preparar la aplicación.
Write-Host "[2/5] Verificando Node.js y NSSM..." -ForegroundColor Yellow
& "$PSScriptRoot\verify-artifacts.ps1"

# Copiar aplicación
Write-Host "[3/5] Copiando aplicación..." -ForegroundColor Yellow
$appDir = Join-Path $BUILD_DIR "app"
New-Item -ItemType Directory -Path $appDir -Force | Out-Null

# Copiar archivos necesarios
Copy-Item -Recurse (Join-Path $ROOT_DIR "src") (Join-Path $appDir "src")
Copy-Item -Recurse (Join-Path $ROOT_DIR "node_modules") (Join-Path $appDir "node_modules")
Copy-Item (Join-Path $ROOT_DIR "package.json") (Join-Path $appDir "package.json")
# The default config never lives under staging\app: the installer copies it by name, only on a fresh install.
Copy-Item (Join-Path $ROOT_DIR "config.json") (Join-Path $BUILD_DIR "config.default.json")
if (Test-Path -LiteralPath (Join-Path $appDir "config.json")) { throw "staging\app\config.json must not exist" }

# Crear carpeta de logs
New-Item -ItemType Directory -Path (Join-Path $BUILD_DIR "logs") -Force | Out-Null

Write-Host "     Aplicación copiada" -ForegroundColor Green

# Crear scripts auxiliares
Write-Host "[4/5] Creando scripts auxiliares..." -ForegroundColor Yellow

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
Write-Host "[5/5] Copiando archivos adicionales..." -ForegroundColor Yellow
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

