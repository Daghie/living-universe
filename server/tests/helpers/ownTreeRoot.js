"use strict";

// Why this exists: the real-tree rows (playerCorpRealData, playerCorpReprocessYield)
// run the mod code in THIS checkout (the scripts and the mod under test come from
// here), but read the game modules and tables from EVEJS_REPO_ROOT. If that root is
// some other tree, the rows can pass while pinning another tree's values, so a green
// run proves nothing about the tree under test. A wrong root is a setup error, so it
// FAILS (throws at load, never skips) with a clear message.
const fs = require("node:fs");
const path = require("node:path");

function assertOwnTreeRoot(root) {
  if (!root) return;
  const own = path.join(__dirname, "..", "..", "..");
  let ownReal;
  let rootReal;
  try {
    ownReal = fs.realpathSync(own);
    rootReal = fs.realpathSync(root);
  } catch (error) {
    throw new Error(`EVEJS_REPO_ROOT (${root}) cannot be resolved: ${error.message}`);
  }
  if (rootReal !== ownReal) {
    throw new Error(
      `EVEJS_REPO_ROOT must be the tree these tests run from: root ${rootReal} != tests' own tree ${ownReal}. ` +
      "Set EVEJS_REPO_ROOT to this tree (or unset it to skip the real-tree rows).",
    );
  }
}

module.exports = { assertOwnTreeRoot };
