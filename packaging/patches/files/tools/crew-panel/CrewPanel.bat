@echo off
rem Launch the crew and local-space panel against the tree it lives in.
rem
rem No path is passed: panel.py defaults to its own tree's game store, resolved
rem from the location of panel.py itself, so a copy of this tree anywhere reads
rem its own world. That keeps one definition of "this tree's game store" rather
rem than one here and another in Python that could disagree.
rem
rem To watch a different tree, pass it through -- every argument reaches panel.py:
rem
rem   CrewPanel.bat --db "..\..\..\<other-tree>\_local\gameStore\gamestore.sqlite"
rem
rem The hire buttons follow whichever tree is being read: they need that tree's
rem server running with the crewPanel bridge in it. Reading works either way, and
rem the local space tab is all reading.
setlocal
cd /d "%~dp0"

rem A cache built before the local space tab has no hulls, belts or gates in it,
rem and would leave that tab showing bare item IDs. NameBook knows the
rem difference, so ask it rather than guessing from the file's age.
set "NEEDNAMES="
if not exist "names.json" set "NEEDNAMES=1"
if not defined NEEDNAMES (
  python -c "import names,sys;sys.exit(0 if names.NameBook.load().has_hulls else 1)"
  if errorlevel 1 set "NEEDNAMES=1"
)
if defined NEEDNAMES (
  echo Building the name cache -- systems, stations, belts, gates and hulls...
  node build_names.js names.json
  echo.
)

python panel.py --open %*
if errorlevel 1 pause
endlocal
