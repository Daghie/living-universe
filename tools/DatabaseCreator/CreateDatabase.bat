@echo off
setlocal EnableExtensions DisableDelayedExpansion
title EvEJS Database Creator

for %%I in ("%~dp0..\..") do set "EVEJS_REPO_ROOT=%%~fI"
REM SDE_BUILD is the pinned build every generated table is stamped with. SDE_ARCHIVE_BUILD is the CCP
REM archive downloaded for it: CCP does not publish an SDE for every client build, so the newest one is
REM extracted and stamped as this build (EnsureSde.ps1, validate-sde-directory.js --stamp).
set "SDE_BUILD=3724492"
set "SDE_ARCHIVE_BUILD=3720952"
REM The stock client the store's client records come from (server\src\gameStore\releaseBuilds.js).
set "CLIENT_BUILD=3724492"
set "SDE_URL=https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-%SDE_ARCHIVE_BUILD%-jsonl.zip"
set "LOCAL_ROOT=%EVEJS_REPO_ROOT%\_local"
set "DOWNLOAD_DIR=%LOCAL_ROOT%\downloads\sde"
set "SDE_ZIP=%DOWNLOAD_DIR%\eve-online-static-data-%SDE_ARCHIVE_BUILD%-jsonl.zip"
set "SDE_DIR=%LOCAL_ROOT%\sde\eve-online-static-data-%SDE_BUILD%-jsonl"
set "DATA_DIR=%LOCAL_ROOT%\gameStore\data"
set "MANIFEST=%LOCAL_ROOT%\gameStore\manifest.json"
set "GAMESTORE_SQLITE=%LOCAL_ROOT%\gameStore\gamestore.sqlite"
set "PREPARE_STORE=%EVEJS_REPO_ROOT%\server\src\gameStore\startupSharedStore.js"

:parse_args
if /I "%~1"=="/force" goto force_arg
if /I "%~1"=="--force" goto force_arg
if /I "%~1"=="--export-client-records" (
  set "EVEJS_EXPORT_CLIENT_RECORDS=1"
  shift /1
  goto parse_args
)
if /I "%~1"=="--client-root" (
  if "%~2"=="" goto usage_error
  set "EVEJS_DATABASE_CLIENT_ROOT=%~2"
  shift /1
  shift /1
  goto parse_args
)
if not "%~1"=="" goto usage_error
goto args_ready

:force_arg
set "EVEJS_DATABASE_CREATOR_FORCE=1"
shift /1
goto parse_args

:usage_error
echo Usage: CreateDatabase.bat [/force] [--client-root "EVE shared cache"] [--export-client-records]
exit /b 2

:args_ready
if not defined EVEJS_DATABASE_CLIENT_ROOT if not defined EVEJS_CLIENT_PATH (
  if exist "%EVEJS_REPO_ROOT%\tools\ClientSETUP\scripts\EvEJSConfig.bat" (
    call "%EVEJS_REPO_ROOT%\tools\ClientSETUP\scripts\EvEJSConfig.bat"
  )
)
if not defined EVEJS_DATABASE_CLIENT_ROOT if defined EVEJS_CLIENT_PATH set "EVEJS_DATABASE_CLIENT_ROOT=%EVEJS_CLIENT_PATH%"
if not defined EVEJS_CLIENT_RECORDS_ROOT set "EVEJS_CLIENT_RECORDS_ROOT=%LOCAL_ROOT%\client-records"
setlocal EnableDelayedExpansion

echo.
echo   ============================================================
echo     EvEJS Local Database Creator
echo   ============================================================
echo.
echo   EVE client build: %CLIENT_BUILD%
echo   CCP SDE archive: %SDE_ARCHIVE_BUILD%
echo   Output: %DATA_DIR%
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo   [ERROR] Node.js is required before database generation.
  echo       Run SetupEveJS.bat, or install Node.js LTS from https://nodejs.org
  exit /b 1
)

if defined EVEJS_EXPORT_CLIENT_RECORDS goto check_client

pushd "%EVEJS_REPO_ROOT%\server"
node src/utils/checkSqliteVersions.js >nul 2>&1
set "EVEJS_SQLITE_CHECK=!errorlevel!"
popd
if not "%EVEJS_SQLITE_CHECK%"=="0" (
  echo   [ERROR] The server requires SQLite 3.54.1 in both Node.js and the installed server dependencies.
  echo       Run SetupEveJS.bat first.
  exit /b 1
)
node "%PREPARE_STORE%" --check "%GAMESTORE_SQLITE%"
if errorlevel 1 exit /b 1

REM A store made for an older client build keeps serving that build's tables. The refresh
REM tool replaces only the generated static tables and leaves player data alone.
set "EVEJS_REFRESH_NEEDED="
set "EVEJS_REFRESH_FORCE_FLAG="
if exist "%MANIFEST%" if "%EVEJS_DATABASE_CREATOR_FORCE%"=="1" (
  set "EVEJS_REFRESH_NEEDED=1"
  set "EVEJS_REFRESH_FORCE_FLAG=--force"
)
if exist "%MANIFEST%" if not "%EVEJS_DATABASE_CREATOR_FORCE%"=="1" (
  node "%EVEJS_REPO_ROOT%\tools\Maintenance\refresh-static-data.js" --store-root "%LOCAL_ROOT%\gameStore" --check >nul
  set "EVEJS_CHECK_EXIT=!errorlevel!"
  if "!EVEJS_CHECK_EXIT!"=="3" (
    echo   [ERROR] Static game data needs to be rebuilt. Run CreateDatabase.bat /force.
    exit /b 3
  ) else if "!EVEJS_CHECK_EXIT!"=="0" (
    node "%PREPARE_STORE%" "%GAMESTORE_SQLITE%"
    if errorlevel 1 exit /b 1
    echo   Existing generated database found.
    echo   Keeping it. Use CreateDatabase.bat /force to rebuild it.
    exit /b 0
  ) else (
    echo   [ERROR] Could not check the existing database build.
    exit /b !EVEJS_CHECK_EXIT!
  )
)

:check_client
if defined EVEJS_EXPORT_CLIENT_RECORDS if not defined EVEJS_DATABASE_CLIENT_ROOT (
  echo   [ERROR] Record extraction needs the matching EVE cache. Pass --client-root "EVE shared cache".
  exit /b 2
)
if not defined EVEJS_DATABASE_CLIENT_ROOT if not exist "%EVEJS_CLIENT_RECORDS_ROOT%\%CLIENT_BUILD%\records.json" (
  echo   [ERROR] Database creation needs matching client records. Pass --client-root "EVE shared cache".
  exit /b 2
)

if defined EVEJS_EXPORT_CLIENT_RECORDS (
  node "%~dp0database-creator.js" --build "%SDE_BUILD%" --client-build "%CLIENT_BUILD%" --export-client-records "%EVEJS_CLIENT_RECORDS_ROOT%\%CLIENT_BUILD%"
  exit /b !errorlevel!
)

if not exist "%DOWNLOAD_DIR%" mkdir "%DOWNLOAD_DIR%" >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0EnsureSde.ps1" ^
  -SdeUrl "%SDE_URL%" -ArchivePath "%SDE_ZIP%" -ExtractPath "%SDE_DIR%" -Build %SDE_BUILD% -ArchiveBuild %SDE_ARCHIVE_BUILD%
set "EVEJS_SDE_EXIT=%errorlevel%"

if not "%EVEJS_SDE_EXIT%"=="0" (
  echo.
  echo   [ERROR] SDE download or extraction failed with code %EVEJS_SDE_EXIT%.
  exit /b 1
)

if defined EVEJS_REFRESH_NEEDED (
  echo   Refreshing the generated game database tables...
  node --max-old-space-size=8192 "%EVEJS_REPO_ROOT%\tools\Maintenance\refresh-static-data.js" --store-root "%LOCAL_ROOT%\gameStore" --sde-dir "%SDE_DIR%" %EVEJS_REFRESH_FORCE_FLAG%
  set "EVEJS_EXIT=!errorlevel!"
  if not "!EVEJS_EXIT!"=="0" (
    echo.
    echo   [ERROR] Refreshing the static data failed with code !EVEJS_EXIT!. Stop the server and try again.
  ) else (
    node "%PREPARE_STORE%" "%GAMESTORE_SQLITE%"
    if errorlevel 1 exit /b 1
    echo.
    echo   Static data refresh complete.
  )
  exit /b !EVEJS_EXIT!
)

echo   Generating EvEJS local database...
node --max-old-space-size=8192 "%~dp0database-creator.js" --sde-dir "%SDE_DIR%" --out "%DATA_DIR%" --build "%SDE_BUILD%" --client-build "%CLIENT_BUILD%" --sde-url "%SDE_URL%" --force
set "EVEJS_EXIT=%errorlevel%"

if not "%EVEJS_EXIT%"=="0" (
  echo.
  echo   [ERROR] Database generation failed with code %EVEJS_EXIT%.
  exit /b %EVEJS_EXIT%
)

echo.
echo   Database generation complete.
echo   Manifest: %MANIFEST%
exit /b 0
