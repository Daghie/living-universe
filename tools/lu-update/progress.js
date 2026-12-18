"use strict";

// fw5 piece D: the progress file of the one-run update. A small JSON file the owner or a kit can
// watch while `update` runs: it names the current step, the phase and the per-step timings so far.
// Rules (design fw5, sec 3 row D):
//   - rewritten ATOMICALLY on every step (temp file + rename, the same writeTextAtomic the state
//     file uses), so a reader never sees a torn write;
//   - advisory only: nothing in the update gates on it, and a write that fails never fails the run;
//   - gone when the run exits (any exit; the update removes it in its finally block). A file that
//     is still there after a run was cut off by a power cut: check its `updatedTs`, then run
//     `status` / `recover`.
// It lives beside the run's state file, under the backup root (never part of any backup).

const fs = require("node:fs");
const path = require("node:path");
const fullTree = require("./fullTree.js");

const PROGRESS_REL = "_backup/lu-data/.lu-update-progress.json";

function progressPath(root) {
  return path.join(root, PROGRESS_REL);
}

/** write(root, value, { writeText }) — writeText defaults to fullTree.writeTextAtomic (temp + rename). */
function write(root, value, { writeText = fullTree.writeTextAtomic } = {}) {
  writeText(progressPath(root), `${JSON.stringify(value, null, 2)}\n`);
}

/** remove(root) — gone after the run; never throws. */
function remove(root) {
  try {
    fs.rmSync(progressPath(root), { force: true });
  } catch {
    /* best effort */
  }
}

module.exports = { PROGRESS_REL, progressPath, write, remove };
