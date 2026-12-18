"use strict";
// the chunking worker is the WORLD worker's: this process plays that role (set by the harness before gameStore opens its worker)
require("./helpers/testEnv")({ persistenceDirect: true, gameStoreOwnerRole: "world", directWriterGapMs: 0 });

// R34 21:58 B1: handleDirectLaneFailure (gameStore/index.js) used to assume a failed direct batch committed NOTHING and re-diffed the
// re-dirtied keys against the never-advanced baseline. A CHUNKED batch failing at chunk k > 1 has committed chunks 1..k-1: a key that is
// then absent in memory (an instance created in chunk 1, removed before the retry) is also absent in the baseline, so the re-diff sent no
// delete and the committed row stayed on disk (resurrected). RED without the mayBePartial sentinel (bite: remove it).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Database = require("better-sqlite3");

const store = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");

const TABLE = "dungeonRuntimeState";
const SEP = "\u001f";
test.after(() => { try { store.flushTableSync(TABLE); } catch (e) { /* closed */ } store._closeSqliteForTests(); });

function onDisk(db) {
  return db.prepare(`SELECT key FROM "${TABLE}" WHERE key LIKE ?`).all(`instancesByID${SEP}%`).map(r => r.key.split(SEP)[1]).sort();
}

test("B1: a chunked batch failing at chunk 4 leaves chunks 1-3 on disk; the retry after an in-memory REMOVE of a chunk-1 row deletes it from disk (no resurrected row)", () => {
  store.ensureTable(TABLE);
  assert.equal(store.flushTableSync(TABLE).success, true);
  const db = new Database(sqlite.getDatabasePath());
  db.pragma("busy_timeout = 5000");
  try {
    db.exec(`CREATE TRIGGER boom BEFORE INSERT ON "${TABLE}" WHEN new.key = 'instancesByID${SEP}I3' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const pad = "p".repeat(600000);
    for (let i = 0; i < 6; i += 1) store.write(TABLE, `/instancesByID/I${i}`, { instanceID: `I${i}`, pad });
    const failed = store.flushTableSync(TABLE);
    assert.equal(failed.success, false, "chunk 4 failed: the loud path, lane held");
    const landed = onDisk(db);
    assert.ok(landed.includes("I0") && landed.length >= 1 && landed.length < 6, `chunks before the failing one are committed: ${landed.join(",")}`);
    // the retry: I0 (committed in chunk 1) is removed in memory before it
    store.remove(TABLE, "/instancesByID/I0");
    db.exec("DROP TRIGGER boom");
    const again = store.flushTableSync(TABLE);
    assert.equal(again.success, true, JSON.stringify(again));
    assert.deepEqual(onDisk(db), ["I1", "I2", "I3", "I4", "I5"], "I0 is gone from disk: the committed chunk's row was deleted by the retry (RED = resurrected row)");
  } finally { db.close(); }
});
