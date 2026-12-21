@echo off
rem Launch LU-Monitor against the tree it lives in.
rem
rem No path is passed: panel.js defaults to its own tree's game store, resolved
rem from the location of panel.js itself, so a copy of this tree anywhere reads
rem its own world. That keeps one definition of "this tree's game store" rather
rem than one here and another in the panel that could disagree.
rem
rem To watch a different tree, pass it through -- every argument reaches panel.js:
rem
rem   LUMonitor.bat --db "..\..\..\<other-tree>\_local\gameStore\gamestore.sqlite"
rem
rem The hire buttons follow whichever tree is being read: they need that tree's
rem server running with the luMonitor bridge in it. Reading works either way, and
rem the local space tab is all reading.
setlocal
for %%I in ("%~dp0.") do set "LU_MONITOR_DIR=%%~fI"
for %%I in ("%~dp0..\..") do set "LU_REPO_ROOT=%%~fI"
cd /d "%LU_MONITOR_DIR%"

rem Join the shared Windows Terminal window as a named tab, so the panel sits beside the server and
rem the market rather than in a console of its own -- see tools/dev-terminal.js. Skipped when we
rem are already inside a terminal, and skipped when there is no wt.exe to re-host into.
if defined WT_SESSION goto :TabHostResolved
if defined LU_DEV_TAB goto :TabHostResolved
node "%LU_REPO_ROOT%\tools\dev-terminal.js" probe >nul 2>&1
if errorlevel 1 goto :TabHostResolved
node "%LU_REPO_ROOT%\tools\dev-terminal.js" tab --title "LU Monitor" --hold --cwd "%LU_MONITOR_DIR%" -- "%LU_MONITOR_DIR%\LUMonitor.bat" %*
exit /b 0

:TabHostResolved

rem A cache built before the local space tab has no hulls, belts or gates in it,
rem and would leave that tab showing bare item IDs. NameBook knows the
rem difference, so ask it rather than guessing from the file's age.
set "NEEDNAMES="
if not exist "names.json" set "NEEDNAMES=1"
if not defined NEEDNAMES (
  node -e "process.exit(require('./names.js').NameBook.load().hasHulls ? 0 : 1)"
  if errorlevel 1 set "NEEDNAMES=1"
)
if defined NEEDNAMES (
  echo Building the name cache -- systems, stations, belts, gates and hulls...
  node build_names.js names.json
  echo.
)

rem The map tab's stars. Built from the SDE like the names are, and keyed on the
rem file's presence alone: the topology has no equivalent of the hulls check
rem above, because a New Eden that gained a system would come with a new SDE and
rem so with a new name cache too. Delete map.json to rebuild it.
if not exist "map.json" (
  echo Building the star map -- solar systems, stargates and regions...
  node build_map.js map.json
  echo.
)

rem The Market tab's item browser (#531): the game's market groups and items, from the SDE.
rem Optional: without it the tab keeps its other views. Built before the icons, which read it for
rem the market groups' pictures.
if not exist "marketTree.json" (
  echo Building the market tree -- market groups and items...
  node build_market_tree.js marketTree.json
  echo.
)

rem The fitting tab's art. Optional: it needs the EVE client shared cache, which
rem is not in this tree and not in git, so a machine without one gets a fitting
rem ring drawn in text and no warning worth reading twice. build_icons.js says
rem what is missing and exits non-zero; that is not a reason to refuse to start.
if not exist "icons.json" (
  echo Building the icon cache -- module art, ship renders and fitting chrome...
  node build_icons.js icons.json
  echo.
)

node panel.js --open %*
if errorlevel 1 pause
endlocal
