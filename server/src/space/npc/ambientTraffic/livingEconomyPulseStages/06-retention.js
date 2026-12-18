"use strict";

// Archive what finished and prune what aged out. Two calls, one stage, because
// they were one `stage("retention", ...)` block and the archive must run before
// the prune -- pruning first would delete rows the archive was meant to keep.
// Custody compaction follows the prune: it folds only rows whose run, job or
// deposit is already gone from economy state.

module.exports = {
  id: "retention",
  order: 60,
  requires: ["archiveFinishedState", "pruneOldState", "compactFactionCustody"],

  async run({ port, nowMs, workBudget }) {
    await port.archiveFinishedState(nowMs, workBudget);
    await port.pruneOldState(nowMs, workBudget);
    port.compactFactionCustody(nowMs);
  },
};
