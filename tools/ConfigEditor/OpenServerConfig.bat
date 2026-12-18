@echo off
setlocal

rem EvEJS Config Editor. Everything else (finding Node.js, detecting a native or
rem Docker install, building the database, starting services) happens inside
rem the editor itself, with on-screen help.

for %%I in ("%~dp0..\..") do set "EVEJS_REPO_ROOT=%%~fI"

rem Picks up EVEJS_CLIENT_PATH so the editor can show your EVE client's artwork.
if exist "%EVEJS_REPO_ROOT%\tools\ClientSETUP\scripts\EvEJSConfig.bat" (
  call "%EVEJS_REPO_ROOT%\tools\ClientSETUP\scripts\EvEJSConfig.bat" >nul 2>nul
)

start "" /b powershell.exe -Sta -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0app\launch.ps1"
exit /b 0
