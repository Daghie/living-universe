// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

// LU stock seam (port 261126.2, W5 B-1 condition C3): how many npc state documents took the value-in-place path and how
// many took the stock delete + insert body. Storage-free: TEMP triggers of THIS connection (a main-schema trigger cannot
// touch a TEMP table, and nothing is stored in the database). Off unless EVEJS_NPC_INPLACE_COUNTERS=1 (the diag runs set it);
// the trigger text itself carries no counter, so the write path is the same with and without it.
//   docs    = every document write that reached the write trigger
//   stock   = documents whose saved nodes were deleted (a shape change: the stock body ran)
//   created = documents that had no saved nodes (first write: the insert ran, nothing was deleted)
//   deleted = npc_state_documents rows deleted (record removal, or a stock rewrite that deletes the document before inserting it)
//   fastPath = docs - created - stock + deleted. Exact for every case (r89 C4; the old docs - stock - created went negative when one
//   write both deleted and re-created its document): a same-shape write adds only to docs; a first write docs + created; a
//   shape change docs + stock; a stock rewrite docs + deleted + stock + created (net 0); a record removal deleted + stock (net 0).
//   stockPath = docs - created - fastPath (shape changes; a document deleted and re-inserted counts as created).

const { npcExtension } = require("./npcRuntimeSchemas");

const ENV = "EVEJS_NPC_INPLACE_COUNTERS";
const enabled = (env = process.env) => env[ENV] === "1";

function installNpcInPlaceCounters(db) {
  const { table, values, view } = npcExtension;
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(view)) return false;
  db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS npc_inplace_counts (k TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
    INSERT OR IGNORE INTO temp.npc_inplace_counts (k, n) VALUES ('docs', 0), ('stock', 0), ('created', 0), ('deleted', 0);
    CREATE TEMP TRIGGER IF NOT EXISTS npc_inplace_docs INSTEAD OF INSERT ON main.${view} BEGIN
      UPDATE temp.npc_inplace_counts SET n = n + 1 WHERE k = 'docs';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS npc_inplace_stock AFTER DELETE ON main.${values} WHEN OLD.visit_order = 0 BEGIN
      UPDATE temp.npc_inplace_counts SET n = n + 1 WHERE k = 'stock';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS npc_inplace_deleted AFTER DELETE ON main.${table} BEGIN
      UPDATE temp.npc_inplace_counts SET n = n + 1 WHERE k = 'deleted';
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS npc_inplace_created AFTER INSERT ON main.${table} BEGIN
      UPDATE temp.npc_inplace_counts SET n = n + 1 WHERE k = 'created';
    END;`);
  return true;
}

function readNpcInPlaceCounters(db) {
  const rows = Object.fromEntries(db.prepare("SELECT k, n FROM temp.npc_inplace_counts").all().map(r => [r.k, r.n]));
  const fastPath = rows.docs - rows.created - rows.stock + rows.deleted;
  return { docs: rows.docs, stock: rows.stock, created: rows.created, deleted: rows.deleted, fastPath,
    stockPath: rows.docs - rows.created - fastPath };
}

module.exports = { installNpcInPlaceCounters, readNpcInPlaceCounters, npcInPlaceCountersEnabled: enabled, NPC_INPLACE_COUNTERS_ENV: ENV };
