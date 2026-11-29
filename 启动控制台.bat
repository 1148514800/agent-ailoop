@echo off
setlocal
chcp 65001 >nul
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-launch.ps1" start
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
