@echo off
setlocal EnableDelayedExpansion
title EvEJS - Start Server

rem Resolve the launcher root from this script's location.
for %%I in ("%~dp0.") do set "EVEJS_REPO_ROOT=%%~fI"

rem cmd passes PSModulePath through untouched, so starting this from a
rem PowerShell 7 terminal hands the scripts below Core's module directories.
rem Windows PowerShell then autoloads a Core manifest whose assembly it cannot
rem load and the cmdlet simply vanishes -- Get-FileHash and Get-PfxCertificate
rem both do. Clearing it makes each PowerShell host compute its own default.
set "PSModulePath="

rem The stack runs as named tabs in one Windows Terminal window rather than as a console per
rem process -- three anonymous windows is three chances to close the wrong one. Re-host this script
rem in a tab of the shared window unless we are already inside a terminal, or there is no wt.exe to
rem re-host into, in which case everything below runs exactly as it did before.
if defined WT_SESSION goto :TabHostResolved
if defined LU_DEV_TAB goto :TabHostResolved
node "%EVEJS_REPO_ROOT%\tools\dev-terminal.js" probe >nul 2>&1
if errorlevel 1 goto :TabHostResolved

rem Ask before re-hosting rather than after, so the tab opens already knowing what it is and can
rem carry a name that stays true for the whole session.
set "EVEJS_TAB_MODE=%~1"
if not defined EVEJS_TAB_MODE (
  call :AskPlayChoice
  if "!PLAY_CHOICE!"=="2" (
    set "EVEJS_TAB_MODE=--server-play"
  ) else (
    set "EVEJS_TAB_MODE=--server-only"
  )
)
set "EVEJS_TAB_TITLE=LU Server"
if /i "!EVEJS_TAB_MODE!"=="--server-play" set "EVEJS_TAB_TITLE=LU Play"

rem dev-terminal sets LU_DEV_TAB inside the command it launches, which is what stops the re-hosted
rem copy asking for a tab of its own. Exporting it from here would not survive: a tab inherits the
rem terminal's environment, not this script's.
node "%EVEJS_REPO_ROOT%\tools\dev-terminal.js" tab --title "!EVEJS_TAB_TITLE!" --hold --cwd "%EVEJS_REPO_ROOT%" -- "%EVEJS_REPO_ROOT%\StartServer.bat" "!EVEJS_TAB_MODE!"
exit /b 0

:TabHostResolved

rem Load config from the new location first, then older layouts. The launcher
rem config is only needed to launch the EVE client, so a missing or example
rem config is not fatal here -- a server-only host must start without one.
call :ResolveConfigDir
if defined EVEJS_CONFIG_FILE (
  call "!EVEJS_CONFIG_FILE!"
  if errorlevel 1 (
    echo.
    echo   [WARN] Could not load launcher config:
    echo       !EVEJS_CONFIG_FILE!
    echo       Continuing; the server does not need it.
    echo.
  )
)

echo.
echo   ============================================================
echo     EvEJS - Start Server
echo   ============================================================
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%EVEJS_REPO_ROOT%\tools\Setup\Test-EvEJSNode.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)

if not exist "%EVEJS_REPO_ROOT%\server\index.js" (
  echo   [ERROR] Server not found at %EVEJS_REPO_ROOT%\server
  pause
  exit /b 1
)

set "EVEJS_LOCAL_DATABASE_ROOT=%EVEJS_REPO_ROOT%\_local\gameStore"
rem _local\gameStore.root, when present, names another store root for this tree only, such as
rem one on a faster drive holding gamestore.sqlite beside a `data` junction to the reference
rem data. A root without a world is refused rather than seeded as a new one.
if exist "%EVEJS_REPO_ROOT%\_local\gameStore.root" (
  set /p EVEJS_LOCAL_DATABASE_ROOT=<"%EVEJS_REPO_ROOT%\_local\gameStore.root"
)
if not "%EVEJS_LOCAL_DATABASE_ROOT%"=="%EVEJS_REPO_ROOT%\_local\gameStore" (
  if not exist "!EVEJS_LOCAL_DATABASE_ROOT!\gamestore.sqlite" (
    echo   [ERROR] _local\gameStore.root names !EVEJS_LOCAL_DATABASE_ROOT!, which has no gamestore.sqlite.
    pause
    exit /b 1
  )
  echo   Store root from _local\gameStore.root: !EVEJS_LOCAL_DATABASE_ROOT!
)
set "EVEJS_GAMESTORE_DATA_DIR=%EVEJS_LOCAL_DATABASE_ROOT%\data"
call :EnsureServerDependencies
if errorlevel 1 exit /b 1

node "%EVEJS_REPO_ROOT%\server\src\gameStore\startupSharedStore.js" --check
if errorlevel 1 (
  pause
  exit /b 1
)

call :MigrateLegacyData
call :EnsureLocalDatabase
if errorlevel 1 exit /b 1

if /i "%~1"=="--server-only" (
  set "PLAY_CHOICE=1"
  goto LaunchSelectedMode
)
if /i "%~1"=="--play" (
  set "PLAY_CHOICE=2"
  goto LaunchSelectedMode
)

set "PLAY_CHOICE=0"
set "EVEJS_BACKGROUND_SERVER=0"
if /i "%~1"=="--background" (
  set "PLAY_CHOICE=1"
  set "EVEJS_BACKGROUND_SERVER=1"
) else if /i "%~1"=="--server-only" (
  set "PLAY_CHOICE=1"
) else if /i "%~1"=="--server-play" (
  set "PLAY_CHOICE=2"
) else (
  call :AskPlayChoice
)

:LaunchSelectedMode
echo.

rem Launching the client needs a completed client setup. Fall back to server-only
rem rather than failing, so a host with no EVE client still starts the server.
if "%PLAY_CHOICE%"=="2" (
  call :EnsureClientReady
  if not "!EVEJS_CLIENT_READY!"=="1" set "PLAY_CHOICE=1"
)

set "EVEJS_PROXY_LOCAL_INTERCEPT=1"

call :EnsureMarketServer
if errorlevel 1 exit /b 1

if "%PLAY_CHOICE%"=="2" (
  echo   Starting server in background...
  rem EVEJS_PROXY_LOCAL_INTERCEPT is set above and reaches the tab through the environment.
  node "%EVEJS_REPO_ROOT%\tools\dev-terminal.js" tab --title "LU Server" --hold --cwd "%EVEJS_REPO_ROOT%\server" -- npm start
  echo   Server starting up...
  echo.

  rem Give the server a few seconds to initialize.
  ping -n 5 127.0.0.1 >nul 2>&1

  echo   Launching Play.bat...
  echo.
  set "EVEJS_SERVER_START_IN_PROGRESS=1"
  call "%EVEJS_REPO_ROOT%\Play.bat"
) else (
  echo   Starting server...
  echo   Press Ctrl+C to stop.
  echo.
  pushd "%EVEJS_REPO_ROOT%\server"
  rem Match server/package.json's start command and capture Node's own status.
  set "EVEJS_CONSOLE_CTRL_C_SHUTDOWN=1"
  node --report-on-fatalerror --report-uncaught-exception --max-old-space-size=8192 .
  set "EVEJS_EXIT=!errorlevel!"
  popd

  if not "!EVEJS_EXIT!"=="0" (
    echo.
    echo   Server exited with code !EVEJS_EXIT!.
    pause
  ) else (
    echo.
    echo   Server exited with code 0.
  )

  exit /b !EVEJS_EXIT!
)

exit /b 0

rem Asked from two places: once before re-hosting into a tab, so the tab can be named for the
rem answer, and once here for the run that had no terminal to re-host into.
:AskPlayChoice
echo   Are you also playing on this machine?
echo.
echo     [1] Server only  -  just run the server
echo     [2] Server + Play -  run the server AND launch the game
echo.
set /p "PLAY_CHOICE=  Choose [1/2]: "
exit /b 0

:EnsureMarketServer
set "EVEJS_MARKET_BOOTSTRAP=%EVEJS_REPO_ROOT%\tools\ServerStack\EnsureMarketServer.ps1"
if not exist "%EVEJS_MARKET_BOOTSTRAP%" (
  echo.
  echo   [ERROR] Living Universe market bootstrap is missing:
  echo       %EVEJS_MARKET_BOOTSTRAP%
  if "%EVEJS_BACKGROUND_SERVER%"=="0" pause
  exit /b 1
)

powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%EVEJS_MARKET_BOOTSTRAP%" -RepoRoot "%EVEJS_REPO_ROOT%"
set "EVEJS_MARKET_EXIT=!errorlevel!"
if not "!EVEJS_MARKET_EXIT!"=="0" (
  echo.
  echo   [ERROR] Living Universe market startup failed with code !EVEJS_MARKET_EXIT!.
  echo       The reason is in the lines above or in the market window.
  echo       Only if it says that Rust, cargo or the C++ tools are missing:
  echo       run tools\InstallRustForMarket.bat once, then start again.
  if "%EVEJS_BACKGROUND_SERVER%"=="0" pause
  exit /b !EVEJS_MARKET_EXIT!
)
exit /b 0

:EnsureServerDependencies
pushd "%EVEJS_REPO_ROOT%\server"
call :CheckServerDependencies
if not errorlevel 1 (
  popd
  exit /b 0
)

echo   Server dependencies are missing or incompatible with this Node.js version.
echo   Running npm ci in the server directory...
echo.

call npm ci
set "EVEJS_NPM_EXIT=!errorlevel!"
if "!EVEJS_NPM_EXIT!"=="0" (
  call :CheckServerDependencies
  set "EVEJS_NPM_EXIT=!errorlevel!"
)
popd

if not "!EVEJS_NPM_EXIT!"=="0" (
  echo.
  echo   [ERROR] npm ci failed with code !EVEJS_NPM_EXIT!.
  echo       Check the npm output above. SQLite must load under the selected Node.js runtime.
  pause
  exit /b !EVEJS_NPM_EXIT!
)

echo.
echo   Dependencies installed successfully.
echo.
exit /b 0

:CheckServerDependencies
node -e "require('express'); require('./src/utils/checkSqliteVersions')" >nul 2>&1
exit /b %errorlevel%

:EnsureLocalDatabase
if exist "%EVEJS_LOCAL_DATABASE_ROOT%\manifest.json" (
  node "%EVEJS_REPO_ROOT%\tools\Maintenance\refresh-static-data.js" --check
  if not errorlevel 1 exit /b 0
)
echo   [ERROR] Matching static game tables are required.
echo       Run tools\DatabaseCreator\CreateDatabase.bat /force, or run SetupEveJS.bat.
exit /b 1

:MigrateLegacyData
rem One-time: the data layer used to live under _local\newDatabase. Move it to
rem _local\gameStore (and rename the SQLite file) so an existing install carries
rem its data forward instead of regenerating from scratch.
if not exist "%EVEJS_LOCAL_DATABASE_ROOT%\gamestore.sqlite" if exist "%EVEJS_REPO_ROOT%\server\src\gameStore\migrateLegacyNewDatabase.js" (
  node "%EVEJS_REPO_ROOT%\server\src\gameStore\migrateLegacyNewDatabase.js"
)
rem One-time: character portraits and alliance logos used to be written into the
rem source tree, so they were left behind when an install was copied to a new
rem folder. Move them next to gamestore.sqlite where the rest of the runtime
rem data lives. Silent when there is nothing to move.
if exist "%EVEJS_REPO_ROOT%\server\src\gameStore\migrateRuntimeImages.js" (
  node "%EVEJS_REPO_ROOT%\server\src\gameStore\migrateRuntimeImages.js" --quiet
)
exit /b 0

:ResolveConfigDir
rem Find the launcher config written by the client setup wizard. A real config
rem in any known location wins; otherwise fall back to the shipped example so a
rem fresh install still has sane defaults. Never fails: only Play needs this.
set "EVEJS_CONFIG_DIR="
set "EVEJS_CONFIG_FILE="
set "EVEJS_CONFIG_IS_EXAMPLE="
set "EVEJS_CONFIG_EXAMPLE_DIR="
set "EVEJS_CONFIG_EXAMPLE_FILE="

call :TryConfigDir "%EVEJS_REPO_ROOT%\tools\ClientSETUP\scripts"
call :TryConfigDir "%EVEJS_REPO_ROOT%\scripts\windows"
call :TryConfigDir "%~dp0scripts"
call :TryConfigDir "%~dp0scripts\windows"
call :TryConfigDir "%~dp0."

if not defined EVEJS_CONFIG_FILE if defined EVEJS_CONFIG_EXAMPLE_FILE (
  set "EVEJS_CONFIG_DIR=!EVEJS_CONFIG_EXAMPLE_DIR!"
  set "EVEJS_CONFIG_FILE=!EVEJS_CONFIG_EXAMPLE_FILE!"
  set "EVEJS_CONFIG_IS_EXAMPLE=1"
)
exit /b 0

:TryConfigDir
if defined EVEJS_CONFIG_FILE exit /b 0
set "EVEJS_TRY_DIR=%~f1"
if exist "!EVEJS_TRY_DIR!\EvEJSConfig.bat" (
  set "EVEJS_CONFIG_DIR=!EVEJS_TRY_DIR!"
  set "EVEJS_CONFIG_FILE=!EVEJS_TRY_DIR!\EvEJSConfig.bat"
  exit /b 0
)
if not defined EVEJS_CONFIG_EXAMPLE_FILE (
  if exist "!EVEJS_TRY_DIR!\EvEJSConfig.example.bat" (
    set "EVEJS_CONFIG_EXAMPLE_DIR=!EVEJS_TRY_DIR!"
    set "EVEJS_CONFIG_EXAMPLE_FILE=!EVEJS_TRY_DIR!\EvEJSConfig.example.bat"
  )
)
exit /b 0

:EnsureClientReady
rem Decide whether Play.bat can actually launch. Play.bat re-reads the config
rem itself, so this only has to answer "is a usable client configured?".
set "EVEJS_CLIENT_READY="
set "EVEJS_CLIENT_EXE_FOUND="

if not defined EVEJS_CLIENT_PATH goto :ClientNotReady
if not exist "!EVEJS_CLIENT_PATH!" goto :ClientNotReady

if defined EVEJS_CLIENT_EXE if exist "!EVEJS_CLIENT_EXE!" set "EVEJS_CLIENT_EXE_FOUND=1"
if not defined EVEJS_CLIENT_EXE_FOUND if exist "!EVEJS_CLIENT_PATH!\bin64\exefile.exe" set "EVEJS_CLIENT_EXE_FOUND=1"
if not defined EVEJS_CLIENT_EXE_FOUND if exist "!EVEJS_CLIENT_PATH!\bin\exefile.exe" set "EVEJS_CLIENT_EXE_FOUND=1"
if not defined EVEJS_CLIENT_EXE_FOUND goto :ClientNotReady

set "EVEJS_CLIENT_READY=1"
exit /b 0

:ClientNotReady
echo   [NOTE] No EVE client is set up on this machine yet, so the game cannot
echo          be launched from here. Starting the server only.
echo.
echo          To play on this machine, run SetupEveJS.bat (or
echo          tools\ClientSETUP\StartClientSetup.bat) and complete the client steps.
echo.
exit /b 0
