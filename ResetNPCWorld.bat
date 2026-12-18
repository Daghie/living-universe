@echo off
setlocal EnableExtensions

rem A launcher, and nothing else.
rem
rem This file used to be 398 lines, roughly 230 of them decisions: the four-step
rem ordering, the three-way backup question, the path checks, and the rule that
rem settling must precede the backup or the run dies on BACKUP_STALE holding a
rem backup it made itself. None of it was tested, and only Windows could run any
rem of it. All of it now lives in tools/living-universe/resetWizard.js, with
rem server/tests/worldResetWizard.test.js over the parts that bite.
rem
rem What is left here is the part that genuinely has to be a .bat: something an
rem operator can double-click. Keep it that way. A decision added below is a
rem decision nothing can test -- put it in the wizard.

rem Resolved from this file so the tool can be launched by double-clicking it or
rem from any working directory.
for %%I in ("%~dp0.") do set "EVEJS_REPO_ROOT=%%~fI"
set "EVEJS_RESET_SCRIPT=%EVEJS_REPO_ROOT%\tools\living-universe\reset-npc-world.js"

set "EVEJS_DATABASE=%~1"
if not defined EVEJS_DATABASE set "EVEJS_DATABASE=%EVEJS_REPO_ROOT%\_local\gameStore\gamestore.sqlite"
for %%I in ("%EVEJS_DATABASE%") do set "EVEJS_DATABASE=%%~fI"

if /I "%~1"=="--help" goto HELP
if /I "%~1"=="-h" goto HELP

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js is not installed, or Windows cannot find it.
  echo         Install Node.js 26.13.1 or newer 26, then run this again.
  goto FAILED_START
)
if not exist "%EVEJS_RESET_SCRIPT%" (
  echo.
  echo [ERROR] Part of this tool is missing:
  echo         %EVEJS_RESET_SCRIPT%
  goto FAILED_START
)
if not exist "%EVEJS_DATABASE%" (
  echo.
  echo [ERROR] The game's save file was not found:
  echo         %EVEJS_DATABASE%
  echo         If your save is elsewhere, drag it onto this .bat file.
  goto FAILED_START
)

title EVEJS - NPC Reset
node "%EVEJS_RESET_SCRIPT%" wizard --menu --database "%EVEJS_DATABASE%"
set "EVEJS_RESET_EXIT=%errorlevel%"

rem Double-clicked, the window closes the instant node returns and takes any
rem final message with it. Run from a console there is already a prompt to
rem return to, but a second Enter costs nothing and losing the message does.
echo.
pause
endlocal & exit /b %EVEJS_RESET_EXIT%

:HELP
echo.
echo ResetNPCWorld.bat [path to save file]
echo.
echo Deletes the game's NPC pilots so a fresh set can be created. Your
echo characters, ships, items, ISK and market orders are kept. Close the
echo game server and market server first; this tool will not do it for you.
echo.
echo It can take and restore its own backups, kept in lu-backups beside this
echo file. The newest 5 are kept. A backup is offered but never required.
echo.
echo The save file it uses by default is:
echo   _local\gameStore\gamestore.sqlite
echo.
echo Everything this menu does is also available directly, on any platform:
echo   node tools\living-universe\reset-npc-world.js --help
echo.
endlocal
exit /b 0

:FAILED_START
echo.
pause
endlocal
exit /b 1
