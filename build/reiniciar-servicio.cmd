@echo off
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0service-lifecycle.ps1" -Phase Restart -Root "%~dp0."
if not "%errorlevel%"=="0" (
    echo No se pudo reiniciar BalanzaService.
    pause
    exit /b 1
)
echo Servicio reiniciado.
pause
exit /b 0
