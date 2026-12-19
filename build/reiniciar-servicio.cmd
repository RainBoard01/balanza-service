@echo off
rem The launcher verifies the helper hash against the installer manifest and asks for administrator permission (U1c).
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0lanzador.ps1" -Accion Reiniciar
exit /b %errorlevel%
