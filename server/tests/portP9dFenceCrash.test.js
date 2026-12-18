"use strict";

// P9d R-sweep bite: the jump clone activation settlement fence.
//
// Port 261130.2 removed its sync fences tree-wide (stock's group save commits every dirty table
// atomically, but the LU lane keeps per-table saves). jumpCloneRuntime.prepareCloneActivation
// acknowledged a pending clone activation from the in-memory cache only; a crash right after the
// answer lost the settlement row, and the jump was neither settled nor compensated on restart.
//
// The child runs the real service against a production-role store (standalone owner) on a
// throwaway copy under drive1, prints ACK after prepareCloneActivation answers, and SIGKILLs
// itself before any debounce flush could run. The parent then opens the store read-only: on the
// fixed tree the settlement row is there; on the wave base it is not (RED).

// Keep the scratch store off the NVMe ban list and on the test disk: isolatedGameStore reads
// os.tmpdir() at require time, so this must be set before the helpers load.
if (!process.env.TMPDIR || !process.env.TMPDIR.includes("test-tmp/port-P9d")) {
  process.env.TMPDIR = "/srv/drive1/lu/test-tmp/port-P9d/tmp";
}
require("node:fs").mkdirSync(process.env.TMPDIR, { recursive: true });

require("./helpers/testEnv")({ persistenceDirect: true });

if (process.env.PORT_P9D_CRASH_CHILD === "1") {
  const store = require("../src/gameStore");
  store.ensureTable("jumpCloneActivationSettlements");
  const runtime = require("../src/services/station/jumpCloneRuntime");
  const result = runtime._testing.prepareCloneActivation({
    jumpState: {
      charID: 91300001,
      originLocationID: 60003760,
      targetClone: { jumpCloneID: 1, locationID: 60003760, typeID: 164 },
    },
    amount: 0,
    ownerCorpID: 0,
  });
  if (!result || result.success !== true || !result.data || !result.data.operationID) {
    console.error("REFUSED " + JSON.stringify(result));
    process.exit(2);
  }
  console.log("ACK prepareCloneActivation " + result.data.operationID);
  // No debounce, no slot, no shutdown hook: the row survives only if the restored
  // flushTableSync inside prepareCloneActivation already put it on disk.
  process.kill(process.pid, "SIGKILL");
  process.exit(3);
}

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");

const STORE_ROOT = process.env.EVEJS_TEST_STORE_ROOT;
const DB = path.join(STORE_ROOT, "gamestore.sqlite");
const TABLE = "jumpCloneActivationSettlements";

function crashChild() {
  const result = spawnSync(process.execPath, ["--max-old-space-size=512", __filename], {
    env: { ...process.env, PORT_P9D_CRASH_CHILD: "1", EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
  return result;
}

function settlementRows() {
  const db = new Database(DB, { readonly: true });
  try {
    try {
      return db.prepare(`SELECT key, json FROM "${TABLE}"`).all();
    } catch (error) {
      if (/no such table/i.test(error.message)) return [];
      throw error;
    }
  } finally {
    db.close();
  }
}

test("a clone activation acknowledged by prepareCloneActivation is on disk after SIGKILL", () => {
  assert.ok(STORE_ROOT, "the isolated test store must exist");
  const child = crashChild();
  assert.equal(child.error, undefined, String(child.error || ""));
  assert.ok(
    stoppedByHardKill(child, "ACK prepareCloneActivation"),
    `the child must be SIGKILLed after the acknowledgement\nstdout: ${child.stdout}\nstderr: ${child.stderr}`,
  );
  const rows = settlementRows();
  const row = rows.find((entry) => entry.key === "91300001:1");
  assert.ok(row, `the acknowledged settlement row is on disk\nrows: ${JSON.stringify(rows)}`);
  assert.match(row.json, /"targetClone"/, "the stored settlement carries the jump state");
});
