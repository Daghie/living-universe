"use strict";
require("./helpers/testEnv")();
// Legacy rollback lane (EVEJS_PERSISTENCE_DIRECT=0): these fixtures hook the MAIN thread (sync fence + journal INSERT), so the
// fence queue is switched off with it (a queued handoff applies in the worker, which the fixture hooks cannot see; that hybrid is
// covered by pendingDurabilityCommit).
if (process.env.EVEJS_PERSISTENCE_DIRECT === "0" && process.env.EVEJS_DURABLE_FENCE_QUEUE === undefined) process.env.EVEJS_DURABLE_FENCE_QUEUE = "0";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
function run(mode) {
  const killPoint = process.env.EVEJS_PERSISTENCE_DIRECT !== "0" && mode.endsWith("interrupt")
    ? "in-txn:livingCorporationStock" : null;
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", path.join(__dirname, "fixtures/factionStartingSalvageWorker.js"), mode], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone",
      ...(killPoint ? { EVEJS_TEST_DIRECT_KILL: killPoint, EVEJS_TEST_DIRECT_KILL_REPORT: "1" } : {}) },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `${mode}: ${result.error}`);
  if (mode.endsWith("interrupt")) {
    const marker = killPoint ? `INTERRUPT direct SQLite ${killPoint}` : `INTERRUPT ${mode}: mutation executed`;
    assert.ok(stoppedByHardKill(result, marker),
      `${mode} did not stop at its kill\n${result.stdout}\n${result.stderr}`);
  } else assert.equal(result.status, 0, `${mode}\n${result.stdout}\n${result.stderr}`);
  for (const line of result.stdout.split("\n")) if (/^(EVIDENCE|INTERRUPT) /.test(line)) console.log(line);
}
test("a creation grant survives cold starts and skips the existing-world grant", () => {
  run("seed"); run("creation"); run("check"); run("check");
});
test("an existing-world grant survives cold starts and a lost successful reply exactly once", () => {
  run("seed"); run("lost-reply"); run("apply"); run("check"); run("check");
});
for (const point of ["journal", "stock"]) test(`death during ${point} write cannot duplicate or partially grant either workplace`, () => {
  run("seed"); run(`${point}-interrupt`); run("raw"); run("apply"); run("check"); run("check");
});
