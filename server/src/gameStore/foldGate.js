"use strict";

// 93 P2 (BIGSAVE-DESIGN F, review F7): ONE fold gate per database file, in shared memory.
// The persistence worker raises slot 0 while its direct lane has work (a batch or a chunk train applying or queued);
// the WAL checkpointer reads it before it starts a PASSIVE fold, so a fold cannot overlap a commit. On 7 Dec every
// slow npc chunk (32 rows, 1.5-6.4 s) sat under a fold of 1.3-35.7 s; a 0.3 s chunk became 5.5 s.
// The gate is advisory: the checkpointer's starvation bound (walCheckpoint.worker.js) folds anyway after N ms or at
// X pages, so a continuously busy lane cannot grow the WAL toward SAFETY_PAGES.
// Both the main thread (walCheckpointer workerData) and the persistence worker controller get the SAME buffer for a
// path from here - no message hop, no module cycle (sqliteStore <-> persistenceWorker).
const path = require("node:path");

const BY_PATH = new Map();

function foldGateFor(dbPath) {
  // Resolved, so the checkpointer (sqliteStore's normalized path) and the controller (the caller's path) agree.
  const key = path.resolve(String(dbPath));
  let gate = BY_PATH.get(key);
  if (!gate) {
    gate = new Int32Array(new SharedArrayBuffer(8));
    BY_PATH.set(key, gate);
  }
  return gate;
}

module.exports = { foldGateFor };
