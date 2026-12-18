"use strict";

// F1c (G1-B4 diag): the persistence worker's connection must not fold the WHOLE WAL inside a COMMIT. Its automatic checkpoint (autocheckpointPages for
// the covered roles) is a runaway cap now.
//  r3 the cap is >= 8x the background checkpointer's threshold (RED on ea4f742fa: 30,000 vs 25,000)
//  r4 a real WAL: a connection configured like the world/worker connection commits well past 31,000 frames and no commit folds it
//     (RED on ea4f742fa: SQLite's own autocheckpoint folds at 30,000, inside the commit)
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const wal = require("../src/gameStore/walCheckpoint");

test("r3: the worker/helper automatic checkpoint is far above the background threshold", () => {
  assert.ok(wal.autocheckpointPages("world", undefined) >= 8 * wal.THRESHOLD_PAGES,
    `${wal.autocheckpointPages("world", undefined)} < 8 x ${wal.THRESHOLD_PAGES}`);
});

test("r4: commits past 31,000 WAL frames do not fold the WAL (no checkpoint inside a COMMIT)", { timeout: 120000 }, t => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-f1c-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = new Database(path.join(root, "w.sqlite"));
  t.after(() => { try { db.close(); } catch (_) {} });
  db.pragma("page_size = 512");
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma(`wal_autocheckpoint = ${wal.autocheckpointPages("world", undefined)}`);
  db.exec("CREATE TABLE d (id INTEGER PRIMARY KEY, v BLOB)");
  const insert = db.prepare("INSERT INTO d(v) VALUES (?)");
  const blob = Buffer.alloc(40_000, 7);
  // A fold shows as the log SHRINKING: once SQLite checkpoints everything and the WAL restarts, the next write starts the log over.
  let log = 0, shrankAt = null;
  for (let i = 0; i < 2000 && log < 31_500 && shrankAt === null; i += 1) {
    insert.run(blob);
    const next = Number(db.pragma("wal_checkpoint(NOOP)")[0].log);
    if (next < log) shrankAt = { before: log, after: next, insert: i };
    log = next;
  }
  assert.equal(shrankAt, null, `a COMMIT folded the WAL (log went ${shrankAt && shrankAt.before} -> ${shrankAt && shrankAt.after} at insert ${shrankAt && shrankAt.insert})`);
  assert.ok(log >= 31_000, `the test wrote only ${log} frames`);
});
