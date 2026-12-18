"use strict";
require("./helpers/testEnv")();
// Legacy rollback lane (EVEJS_PERSISTENCE_DIRECT=0): these fixtures hook the MAIN thread (sync fence + journal INSERT), so the
// fence queue is switched off with it (a queued handoff applies in the worker, which the fixture hooks cannot see; that hybrid is
// covered by pendingDurabilityCommit).
if (process.env.EVEJS_PERSISTENCE_DIRECT === "0" && process.env.EVEJS_DURABLE_FENCE_QUEUE === undefined) process.env.EVEJS_DURABLE_FENCE_QUEUE = "0";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
const worker = path.join(__dirname, "fixtures/multiRoleMiningBargesWorker.js");

// Direct lane: the worker thread is killed inside its transaction (journal-interrupt) or right
// after its commit (stock-interrupt); see the fixture header.
const DIRECT_KILL = { "journal-interrupt": "in-txn:livingCorporationStock", "stock-interrupt": "after-commit:livingCorporationStock" };
function run(mode, interrupt = false) {
  const killPoint = process.env.EVEJS_PERSISTENCE_DIRECT !== "0" && interrupt ? DIRECT_KILL[mode] : null;
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", worker, mode], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone",
      ...(killPoint ? { EVEJS_TEST_DIRECT_KILL: killPoint, EVEJS_TEST_DIRECT_KILL_REPORT: "1" } : {}) },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `${mode}: ${result.error}`);
  if (interrupt) {
    const marker = killPoint ? `INTERRUPT direct SQLite ${killPoint}` : `INTERRUPT ${mode}: mutation executed inside SQLite transaction`;
    assert.ok(stoppedByHardKill(result, marker),
      `${mode} did not stop at its kill\n${result.stdout}\n${result.stderr}`);
  } else {
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, `${mode}\n${result.stdout}\n${result.stderr}`);
  }
  for (const line of result.stdout.split("\n")) {
    if (/^(INTERRUPT|EVIDENCE) /.test(line)) console.log(line);
  }
}

test("a barge grant killed before journal commit leaves stock and receipts unchanged, then grants once", () => {
  run("seed"); run("journal-interrupt", true); run("unrecorded-raw");
  run("grant"); run("replay"); run("replay");
});

test("a barge grant killed during stock application rolls back raw rows and recovers its complete fit once", () => {
  run("seed"); run("stock-interrupt", true); run("pending-raw");
  run("recovered"); run("replay"); run("replay");
});

test("a lost successful faction credit reply preserves the receipt and never credits another barge", () => {
  run("seed"); run("lost-reply"); run("recovered"); run("replay");
});

test("faction barge grants conserve the full fit through a hull swap, spending and an employer/home change", () => {
  run("seed"); run("grant"); run("swap"); run("spent"); run("moved-replay");
});
