"use strict";

// b22 A2 step 3, ruling #1 item 2: crash points on the direct lane. The legacy crash tests
// killed the process between the journal insert and the apply; on the direct lane the journal
// and the apply are ONE worker transaction, so the logical points are "inside the transaction"
// (nothing of the batch survives) and "after the commit" (all of it survives), with the earlier
// acknowledged batch intact in both (FIFO prefix). The process is SIGKILLed from inside the worker.
require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const fixture = path.join(__dirname, "fixtures/b22A2DirectCrashWorker.js");
const DB = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
function crash(kill) {
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", fixture], {
    env: { ...process.env, EVEJS_TEST_DIRECT_KILL: kill, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined);
  assert.ok(stoppedByHardKill(result, "INTERRUPT direct batch 2"), `the kill must hit the worker\n${result.stdout}\n${result.stderr}`);
  assert.ok(!/BATCH2/.test(result.stdout), "the sync caller never saw batch 2 succeed");
  const db = new Database(DB, { readonly: true });
  try {
    const n = (table) => { try { return db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n; } catch (e) { return 0; } };
    let outbox = 0; try { outbox = db.prepare("SELECT count(*) AS n FROM _persistence_outbox").get().n; } catch (e) { /* none */ }
    return { first: n("shipDirt"), second: n("shipKillCounters"), outbox };
  } finally { db.close(); }
}

test("direct lane crash INSIDE the worker transaction: the batch leaves no row, the acknowledged earlier batch stays, no outbox row", () => {
  const rows = crash("in-txn:shipKillCounters");
  assert.equal(rows.first, 3, "batch 1 was acknowledged before and survives (prefix)");
  assert.equal(rows.second, 0, "batch 2 rolled back whole: no partial rows");
  assert.equal(rows.outbox, 0, "the direct lane leaves no journal rows to replay");
});

test("direct lane crash right AFTER the commit: the whole batch is durable even though nobody was told", () => {
  const rows = crash("after-commit:shipKillCounters");
  assert.equal(rows.first, 3);
  assert.equal(rows.second, 3, "committed whole");
  assert.equal(rows.outbox, 0);
});
