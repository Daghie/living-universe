@echo off
setlocal
title EvEJS - Profile Server
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\Setup\Test-EvEJSNode.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
node "%~dp0tools\ErrorReport\profile-server.js" %*
set "EVEJS_PROFILE_EXIT=%errorlevel%"
echo.
pause
exit /b %EVEJS_PROFILE_EXIT%
