@echo off
setlocal DisableDelayedExpansion
set "EVEJS_GUI=%~dp0tools\Setup\Setup-EvEJSGui.ps1"
if not exist "%EVEJS_GUI%" (
  echo   Setup wizard files are missing. Extract the complete EVE.js release and try again.
  pause
  exit /b 1
)
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%EVEJS_GUI%" %*
