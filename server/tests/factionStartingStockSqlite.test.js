"use strict";
require("./helpers/testEnv")();
// Legacy rollback lane (EVEJS_PERSISTENCE_DIRECT=0): these fixtures hook the MAIN thread (sync fence + journal INSERT), so the
// fence queue is switched off with it (a queued handoff applies in the worker, which the fixture hooks cannot see; that hybrid is
// covered by pendingDurabilityCommit).
if (process.env.EVEJS_PERSISTENCE_DIRECT === "0" && process.env.EVEJS_DURABLE_FENCE_QUEUE === undefined) process.env.EVEJS_DURABLE_FENCE_QUEUE = "0";
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
const worker = path.join(__dirname, "fixtures/factionStartingStockWorker.js");
const direct = process.env.EVEJS_PERSISTENCE_DIRECT !== "0";
// Direct lane kill points (see the fixture header): journal-interrupt = inside the worker txn,
// sql-interrupt = right after its commit; a clean "-check" with the in-txn kill armed proves a retry mutates nothing.
function directKillPoint(mode, armRetry) {
  if (!direct) return null;
  if (mode.endsWith("-journal-interrupt")) return "in-txn:livingCorporationStock";
  if (mode.endsWith("-sql-interrupt")) return "after-commit:livingCorporationStock";
  return armRetry ? "in-txn:livingCorporationStock" : null;
}
function run(mode, interruptPoint, armRetry = false) {
  const killPoint = directKillPoint(mode, armRetry);
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", worker, mode], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone",
      ...(killPoint ? { EVEJS_TEST_DIRECT_KILL: killPoint, EVEJS_TEST_DIRECT_KILL_REPORT: "1" } : {}) },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, `${mode}: ${result.error}`);
  if (interruptPoint) {
    const marker = killPoint ? `INTERRUPT direct SQLite ${killPoint}` : `INTERRUPT ${mode}: ${interruptPoint}`;
    assert.ok(stoppedByHardKill(result, marker),
      `expected ${marker}\n${result.stdout}\n${result.stderr}`);
  } else assert.equal(result.status, 0, `${mode}\n${result.stdout}\n${result.stderr}`);
  for (const line of result.stdout.split("\n")) if (/^(INTERRUPT|EVIDENCE) /.test(line)) console.log(line);
}
const stockPoint = "stock mutation executed inside SQLite transaction";
const journalPoint = "pending journal inserted inside SQLite transaction before commit";
const acknowledgementPoint = "recovery acknowledgement executed inside SQLite transaction";
function runColdCli(enabled, error, output = "apply.json") {
  const root = process.env.EVEJS_TEST_STORE_ROOT, env = { ...process.env };
  // Exercise the production CLI in a process that has loaded no fixture or
  // gameStore module and carries no node:test/standalone attestation.
  for (const name of Object.keys(env)) {
    if (name.startsWith("EVEJS_TEST_") || name.startsWith("EVEJS_GAMESTORE_") || name.startsWith("NODE_TEST_")) delete env[name];
  }
  const result = spawnSync(process.execPath, ["--max-old-space-size=256", path.resolve(__dirname, "../../tools/faction-starting-stock.js"),
    "--game-store", path.join(root, "gamestore.sqlite"), "--market", path.join(root, "market.sqlite"),
    "--apply-reviewed", path.join(root, "reviewed-cleanup.json"), "--output", path.join(root, output),
    ...(enabled ? ["--enable-free-material-cleanup"] : [])], { env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.error, undefined, `cold CLI: ${result.error}\n${result.stdout}\n${result.stderr}`);
  assert.equal(result.status, error ? 1 : 0, `${result.stdout}\n${result.stderr}`);
  if (error) {
    assert.match(result.stderr, error);
    assert.equal(fs.existsSync(path.join(root, output)), false, "refused cleanup writes no success output");
  }
  console.log(`EVIDENCE ${JSON.stringify({ coldCli: true, enabled, exit: result.status, output, refused: Boolean(error) })}`);
  return error ? null : JSON.parse(fs.readFileSync(path.join(root, output), "utf8"));
}

test("real SQLite restart freezes ammo once and a lost successful commit reply does not grant it twice", () => {
  run("seed"); run("ammo-lost-reply"); run("ammo-check"); run("ammo-check");
});
// Owner/reviewer ruling, 3 October 2026: a durable intent completes exactly
// once; an intent killed before journal commit changes no stock or receipts.
test("death during ammo application rolls back raw rows, then recovers the durable grant exactly once", () => {
  run("seed"); run("ammo-sql-interrupt", stockPoint); run("ammo-pending-raw");
  run("ammo-recovered"); run("ammo-check"); run("ammo-check");
});
test("death before ammo journal commit leaves no grant or receipts across restart, then permits one fresh grant", () => {
  run("seed"); run("ammo-journal-interrupt", journalPoint); run("ammo-unrecorded-raw");
  run("ammo-before"); run("ammo-before"); run("ammo-grant"); run("ammo-check"); run("ammo-check");
});
test("the operator CLI stays off by default, applies a reviewed cleanup once, and leaves player orders byte-identical", () => {
  run("seed"); run("cleanup-off"); run("cleanup-before"); run("cleanup-cli"); run("cleanup-cli-replay"); run("cleanup-check");
});
test("death during cleanup application rolls back raw rows, then recovers every durable debit and receipt exactly once", () => {
  run("seed"); run("cleanup-sql-interrupt", stockPoint); run("cleanup-pending-raw");
  run("cleanup-recovered"); run("cleanup-cli-replay"); run("cleanup-check"); run("cleanup-check");
});
test("death before cleanup journal commit leaves all stock and receipts unchanged across restart, then permits one fresh cleanup", () => {
  run("seed"); run("cleanup-journal-interrupt", journalPoint); run("cleanup-unrecorded-raw");
  run("cleanup-before"); run("cleanup-before"); run("cleanup-cli"); run("cleanup-cli-replay");
  run("cleanup-check"); run("cleanup-check");
});
test("cleanup committed before a lost reply survives process restart and is acknowledged without another debit", () => {
  run("seed"); run("cleanup-lost-reply"); run("cleanup-cli-replay"); run("cleanup-check"); run("cleanup-check");
});
test("cold production CLI refuses disabled cleanup, applies the reviewed stock once and acknowledges a cold retry", () => {
  run("seed"); runColdCli(false, /FACTION_MATERIAL_CLEANUP_DISABLED/); run("cleanup-unrecorded-raw");
  assert.equal(runColdCli(true).debited, 210); run("cleanup-completed-raw");
  const replay = runColdCli(true, null, "replay.json");
  assert.equal(replay.replayed, true); assert.equal(replay.debited, 210); run("cleanup-completed-raw");
});
test("cold production CLI rejects equal-quantity free-to-genuine substitution and retains all stock and receipts", () => {
  run("seed"); run("cleanup-substitute");
  runColdCli(true, /CLEANUP_REVIEW_STALE/); run("cleanup-stale-raw");
});
for (const kind of ["ammo", "cleanup"]) {
  test(`death during ${kind} recovery acknowledgement preserves committed effects and retries without another stock mutation`, () => {
    run("seed"); run(`${kind}-sql-interrupt`, stockPoint); run(`${kind}-pending-raw`);
    if (direct) run(`${kind}-check`, undefined, true);          // no acknowledgement stage: the retry must mutate nothing
    else run(`${kind}-ack-interrupt`, acknowledgementPoint);
    run(`${kind}-ack-raw`);
    run(`${kind}-recovered`); run(`${kind}-check`); run(`${kind}-check`);
  });
}
