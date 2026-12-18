"use strict";
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
const fixture = path.join(__dirname, "fixtures/economyPendingCrash.cjs");
function child(operation, mode, kill = "") {
  return spawnSync(process.execPath, ["--max-old-space-size=384", fixture, operation, mode], {
    env: { ...process.env, EVEJS_TEST_DIRECT_KILL: kill, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
}
function success(operation, mode) {
  const result = child(operation, mode);
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stdout + result.stderr);
  const line = result.stdout.split("\n").find(row => row.startsWith("RESULT "));
  return line ? JSON.parse(line.slice(7)) : null;
}
for (const [operation, table] of [["economy", "npcRuntimeState"], ["economy-unmarked", "npcRuntimeState"], ["source", "livingEconomyEventJournal"],
  ["stock", "livingCorporationStock"], ["xEve", "xEveRuntime"]]) {
  for (const point of operation === "economy-unmarked" ? ["in-txn", "after-commit", "after-ack"] : ["in-txn", "after-commit"]) test(`R2 ${operation}: kill -9 ${point}, exact economic control and once-only token replay`, t => {
    success(operation, "seed"); const control = success(operation, "control");
    if (operation === "stock") {
      assert.equal(control.after.available, 13, "one three-unit output above the ten-unit opening stock");
      assert.equal(control.after.receipts.length, 2, "one opening and one output receipt");
    }
    success(operation, "seed");
    const killed = child(operation, "crash", `${point}:${table}`);
    assert.equal(killed.error, undefined);
    assert.ok(stoppedByHardKill(killed, "INTERRUPT economy pending fence"), JSON.stringify({ status: killed.status, signal: killed.signal }) + killed.stdout + killed.stderr);
    const replay = success(operation, "replay");
    t.diagnostic(JSON.stringify({ row: "R2-exact", operation, point, expected: control.after, actual: replay.after }));
    assert.deepEqual(replay.before, point === "in-txn" ? control.before : control.after, "atomic before/after image");
    assert.deepEqual(replay.after, control.after, "cash, escrow, ledger, metrics, status and stock/receipt identities match exactly");
  });
}
