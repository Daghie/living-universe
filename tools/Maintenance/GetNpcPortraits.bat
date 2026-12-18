@echo off
setlocal
title EvEJS - Download NPC Portraits

rem Downloads CCP's NPC agent and NPC corporation CEO portraits into this
rem install's portrait folder. Existing files are never overwritten, and it can
rem be stopped and run again. Options are passed through, for example:
rem   GetNpcPortraits.bat --sizes 512
rem   GetNpcPortraits.bat --connections 4

set "EVEJS_NPC_PORTRAITS_JS=%~dp0download-npc-portraits.js"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js was not found. Install it the same way as for StartServer.bat.
  echo.
  pause
  exit /b 1
)

echo.
echo   All six sizes for about 11,200 NPCs is about 67,000 files and 2.8 GB.
echo   You can close this window at any time and run it again to carry on.
echo.

node "%EVEJS_NPC_PORTRAITS_JS%" %*
set "EVEJS_NPC_PORTRAITS_EXIT=%errorlevel%"

echo.
pause
exit /b %EVEJS_NPC_PORTRAITS_EXIT%
