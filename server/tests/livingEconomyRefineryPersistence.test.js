"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { DatabaseSync } = require("node:sqlite");
const { setupIsolatedGameStore } = require("./helpers/isolatedGameStore");
const ID = "LER-REPRO-000159";

function scratch() {
  for (const key of ["EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete process.env[key];
  const isolation = setupIsolatedGameStore();
  // These rows test crash moments, not busy saves: give the tick's save wait its 1 s maximum so a
  // loaded host rarely defers a credit (the bounded retries below cover the rest).
  return { ...isolation, env: { ...process.env, EVEJS_PERSISTENCE_TICK_SYNC_WAIT_MS: "1000" } };
}
function phase(store, name, expected = 0) {
  const child = spawnSync(process.execPath, [path.join(__dirname, "fixtures/refineryRecoveryProcess.js"), name],
    { env: store.env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, expected, child.stdout + child.stderr);
  if (expected) return;
  const json = /^REFINERY_RECOVERY_RESULT (.+)$/m.exec(child.stdout);
  assert.ok(json, child.stdout);
  return JSON.parse(json[1]);
}
// A stock save that outlives the tick's short wait budget (#430b) leaves the credit or debit queued
// and the run pending with lastError "...-deferred"; the next pass retries it under the same
// token. Under host load that can take a phase or two, so allow at most three runs of a phase and
// accept nothing else on the way: any other outcome fails at once.
function deferred(result) {
  assert.equal(result.run.status, "pending");
  assert.match(String(result.run.lastError), /^(mineral-credit|ore-debit)-deferred$/, JSON.stringify(result.run));
}
function settle(store) {
  for (let attempt = 1; ; attempt++) {
    const result = phase(store, "resume");
    if (result.run.status === "settled" || attempt === 3) return result;
    deferred(result);
  }
}
function crash(store, name) {
  for (let attempt = 1; ; attempt++) {
    const child = spawnSync(process.execPath, [path.join(__dirname, "fixtures/refineryRecoveryProcess.js"), name],
      { env: store.env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    if (child.status === 86) return;
    assert.ok(child.status === 0 && attempt < 3, `${name}: exit ${child.status}\n${child.stdout}${child.stderr}`);
    deferred(JSON.parse(/^REFINERY_RECOVERY_RESULT (.+)$/m.exec(child.stdout)[1]));
  }
}
function prepare(store) {
  for (let attempt = 1; ; attempt++) {
    const result = phase(store, "prepare");
    if (Object.keys(result.run.mineralCorrectionIDs || {}).length === 2 || attempt === 3) return result;
    deferred(result);
  }
}
function coldRows(store) {
  const file = path.join(store.storeRoot, "gamestore.sqlite");
  assert.ok(fs.existsSync(file));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Reprocessing runs are rows of their own (one per run), no longer a map inside the meta row.
    const run = JSON.parse(db.prepare("SELECT json FROM npcRuntimeState WHERE key=?")
      .get("livingEconomyReprocessingRunsV2\u001f" + ID).json);
    const stock = db.prepare("SELECT json FROM livingCorporationStock").all().map(row => JSON.parse(row.json));
    return { run, stock };
  } finally { db.close(); }
}

test("cold SQLite restart after ore commit settles its debt once without another ore debit", () => {
  const store = scratch(), original = phase(store, "seed");
  phase(store, "debit-crash", 86);
  const cold = coldRows(store);
  assert.equal(cold.run.oreDebitedAtMs, 0, "the crashed process never checkpointed its debit after-image");
  assert.equal(cold.stock.filter(row => row.token === `${ID}:ore:17459` && row.status === "consumed").length, 1);
  const restored = settle(store);
  assert.equal(restored.run.status, "settled");
  assert.deepEqual([restored.ore, restored.pyerite, restored.mexallon], [0, 100, 30]);
  for (const old of original.custody) assert.deepEqual(restored.custody.find(row => row.token === old.token), old);
  const replay = phase(store, "resume");
  assert.deepEqual(replay.custody, restored.custody);
  assert.deepEqual([replay.ore, replay.pyerite, replay.mexallon], [0, 100, 30]);
});

test("cold SQLite restart between co-product corrections replays only the outstanding output", () => {
  const store = scratch();
  phase(store, "seed");
  const prepared = prepare(store);
  assert.equal(prepared.run.status, "pending");
  assert.equal(Object.keys(prepared.run.mineralCorrectionIDs).length, 2);
  crash(store, "partial-correction-crash");
  const cold = coldRows(store);
  assert.deepEqual(cold.run.creditedTypeIDs, []);
  assert.deepEqual(cold.run.mineralCorrectionIDs, prepared.run.mineralCorrectionIDs);
  assert.equal(cold.stock.filter(row => row.token?.includes(":correction:") && row.status === "credited").length, 1);
  const restored = settle(store);
  assert.equal(restored.run.status, "settled");
  assert.deepEqual([restored.ore, restored.pyerite, restored.mexallon], [0, 100, 30]);
  assert.equal(restored.custody.filter(row => row.token.includes(":correction:")).length, 2);
  const replay = phase(store, "resume");
  assert.deepEqual(replay.custody, restored.custody);
});

test("cold SQLite restart after a correction credit that never reached its transaction save loses and duplicates nothing", () => {
  const store = scratch();
  phase(store, "seed");
  const prepared = prepare(store);
  crash(store, "unfenced-correction-crash");
  const cold = coldRows(store);
  assert.deepEqual(cold.run.creditedTypeIDs, []);
  assert.deepEqual(cold.run.mineralCorrectionIDs, prepared.run.mineralCorrectionIDs);
  assert.equal(cold.stock.filter(row => row.token?.includes(":correction:")).length, 0, "nothing of the crashed credit is on disk");
  const restored = settle(store);
  assert.equal(restored.run.status, "settled");
  assert.deepEqual([restored.ore, restored.pyerite, restored.mexallon], [0, 100, 30]);
  assert.equal(restored.custody.filter(row => row.token.includes(":correction:")).length, 2);
  const replay = phase(store, "resume");
  assert.deepEqual(replay.custody, restored.custody);
  assert.deepEqual([replay.ore, replay.pyerite, replay.mexallon], [0, 100, 30]);
});

// IND-M1: a saved set-aside run whose ore was consumed, released by the server itself.
function paidOnce(store, restored) {
  assert.equal(restored.run.status, "settled");
  assert.deepEqual([restored.ore, restored.pyerite, restored.mexallon], [0, 100, 30]);
  assert.equal(restored.custody.filter(row => row.token.includes(":correction:")).length, 2);
  const replay = phase(store, "resume");
  assert.deepEqual(replay.custody, restored.custody);
  assert.deepEqual([replay.ore, replay.pyerite, replay.mexallon], [0, 100, 30]);
}
for (const [name, at] of [
  ["before the release is saved", "release-unsaved-crash"],
  ["after the release, before any credit (R5a)", "release-crash"],
  ["after the first credit is saved, before the run row (R5b)", "partial-correction-crash"],
  ["when credit() returned but its transaction is not saved (R5c)", "unfenced-correction-crash"],
  ["after all credits, before 'settled' is saved (R5d)", "all-credits-crash"],
]) {
  test(`a released run killed ${name} is paid exactly once`, () => {
    const store = scratch();
    phase(store, "seed-conflict");
    crash(store, at);
    paidOnce(store, settle(store));
  });
}

test("the real pulse stage releases and pays a set-aside run", () => {
  const store = scratch();
  phase(store, "seed-conflict");
  let restored = phase(store, "pulse");
  if (restored.run.status !== "settled") restored = phase(store, "pulse");
  paidOnce(store, restored);
});
