"use strict";

// LU saves each table on its own lane; stock saves everything in one group every 2 s. A settlement
// that is only in the cache is not a settlement: where stock hands a row to its group save, LU puts
// this one table on disk before the next step runs, or answers the failure.
//
//   saved(table, writeResult)            -> writeResult once the table (or each of a list, in order) is
//                                           on disk, else the failed answer
//   saved(table, writeResult, restore)   -> as above; restore() puts the old row back in the cache first,
//                                           so a row that never reached disk does not stay "written"
function saved(table, writeResult, restore = null) {
  if (!writeResult || writeResult.success !== true) return writeResult;
  try {
    for (const name of [].concat(table)) {
      const flushed = require("../gameStore").flushTableSync(name);
      if (flushed && flushed.success) continue;
      if (restore) restore();
      return flushed || { success: false, errorMsg: "FLUSH_ERROR" };
    }
    return writeResult;
  } catch (error) {
    if (restore) restore();
    throw error;
  }
}

module.exports = { saved };
