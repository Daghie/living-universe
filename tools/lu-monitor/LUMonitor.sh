#!/usr/bin/env bash
# Launch LU-Monitor against the tree it lives in. The POSIX half of LUMonitor.bat;
# the two are kept in step, so a change to one belongs in the other.
#
# No path is passed: panel.js defaults to its own tree's game store, resolved
# from the location of panel.js itself, so a copy of this tree anywhere reads
# its own world. That keeps one definition of "this tree's game store" rather
# than one here and another in the panel that could disagree.
#
# To watch a different tree, pass it through -- every argument reaches panel.js:
#
#   ./LUMonitor.sh --db "../../../<other-tree>/_local/gameStore/gamestore.sqlite"
#
# The hire buttons follow whichever tree is being read: they need that tree's
# server running with the luMonitor bridge in it. Reading works either way, and
# the local space tab is all reading.
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# A cache built before the local space tab has no hulls, belts or gates in it,
# and would leave that tab showing bare item IDs. NameBook knows the
# difference, so ask it rather than guessing from the file's age.
need_names=""
if [[ ! -f names.json ]]; then
  need_names=1
elif ! node -e "process.exit(require('./names.js').NameBook.load().hasHulls ? 0 : 1)"; then
  need_names=1
fi
if [[ -n "$need_names" ]]; then
  echo "Building the name cache -- systems, stations, belts, gates and hulls..."
  node build_names.js names.json
  echo
fi

# The map tab's stars. Built from the SDE like the names are, and keyed on the
# file's presence alone: the topology has no equivalent of the hulls check
# above, because a New Eden that gained a system would come with a new SDE and
# so with a new name cache too. Delete map.json to rebuild it.
if [[ ! -f map.json ]]; then
  echo "Building the star map -- solar systems, stargates and regions..."
  node build_map.js map.json
  echo
fi

# The Market tab's item browser (#531): the game's market groups and items, from the SDE.
# Optional: without it the tab keeps its other views. Built before the icons, which read it for
# the market groups' pictures.
if [[ ! -f marketTree.json ]]; then
  echo "Building the market tree -- market groups and items..."
  node build_market_tree.js marketTree.json || true
  echo
fi

# The fitting tab's art. Optional: it needs the EVE client shared cache, which
# is not in this tree and not in git, so a machine without one gets a fitting
# ring drawn in text and no warning worth reading twice. build_icons.js says
# what is missing and exits non-zero; that is not a reason to refuse to start.
if [[ ! -f icons.json ]]; then
  echo "Building the icon cache -- module art, ship renders and fitting chrome..."
  node build_icons.js icons.json || true
  echo
fi

# The .bat pauses on failure because it is double-clicked into a window that
# would otherwise close on the error. A shell run from a terminal keeps its
# output, so only hold the window when there is nobody watching a prompt.
if node panel.js --open "$@"; then
  exit 0
fi
status=$?
if [[ -t 0 ]]; then
  read -r -n 1 -p "Press any key to continue..."
  echo
fi
exit "$status"
