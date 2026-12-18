"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
// b22 R2, Perf N10: the per-line restock times are an ENTITY COLLECTION (one saved row per line). With 16,384
// tracked lines, one pulse of 32 restocks + 32 prunes persists <= 64 line rows + the one small flat row, <= 10 KB
// (the manifest and meta rows every save carries are not counted). Marks go through the REAL runtime port and batch.
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const rules = require("../src/_secondary/factionMarkets/npcRestock");
const world = require("./helpers/livingWorld");
const { SEP, diskRows, changedBytes } = require("./helpers/rowImage");

test.after(() => database._closeSqliteForTests());

const LINES = `livingEconomyNpcRestockLinesV1${SEP}`;
const FLAT = "livingEconomyNpcRestockV1";
const HOUR = 3_600_000;

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  return diskRows(sqlite.getDatabasePath());
}

test("N10 one pulse of 32 restocks + 32 prunes on 16,384 lines writes <= 64 line rows + 1 flat row, <= 10 KB", t => {
  stateStore.removeState();
  const base = require("../src/config");
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
    .createLivingEconomyRuntime({ config: { ...base, livingEconomyEnabled: true, livingEconomyNpcRestockEnabled: true } });
  const state = world.buildEconomyState();
  const NOW = 10_000 * HOUR;
  state.npcRestock = rules.newState();
  for (let i = 0; i < rules.MAX_ENTRIES; i++) rules.recordRestock(state.npcRestock, state.npcRestockLines, `60003760:${i}`, NOW - 60 * HOUR + i);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  const lineRows = Object.keys(before).filter(key => key.startsWith(LINES)).length;
  assert.equal(lineRows, rules.MAX_ENTRIES, "one saved row per tracked line");

  economy._testing.setRuntimeStateForTest(state, NOW);
  const runtimeState = economy._testing.getRuntimeState();
  const port = economy._testing.buildPulsePort();
  const removed = rules.prune(runtimeState.npcRestockLines, NOW, 48 * HOUR, 32);
  for (const key of removed) port.markNpcRestockLineRemoved(key);
  for (let i = 0; i < 32; i++) {
    const key = `60003760:${20_000 + i}`;
    rules.recordRestock(runtimeState.npcRestock, runtimeState.npcRestockLines, key, NOW);
    port.markNpcRestockLine(key);
  }
  port.markNpcRestockDirty();
  const batch = economy._testing.buildEconomyPersistenceBatch();
  assert.equal(batch.fullRewrite, false, "named marks, no whole-economy rewrite");
  assert.equal(batch.npcRestockDirty, true);
  assert.equal(batch.dirtyNpcRestockLinesIDs.length, 32);
  assert.equal(batch.removedNpcRestockLinesIDs.length, 32);
  runtimeState.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(runtimeState, batch).success, true);
  const written = changedBytes(before, flush(), "livingEconomyNpcRestock");
  const lineKeys = written.keys.filter(key => key.startsWith(LINES));
  t.diagnostic(`rows written: ${lineKeys.length} line rows + flat ${written.keys.includes(FLAT)}, ${written.bytes} bytes`);
  assert.ok(lineKeys.length <= 64, `${lineKeys.length} line rows`);
  assert.ok(written.keys.includes(FLAT), "the small flat row");
  assert.equal(written.keys.filter(key => !key.startsWith(LINES) && key !== FLAT).length, 0);
  assert.ok(written.bytes <= 10_000, `${written.bytes} bytes`);
  const back = stateStore.readState({});
  assert.equal(Object.keys(back.npcRestockLines).length, rules.trackedCount(runtimeState.npcRestockLines));
  assert.equal(back.npcRestockLines["60003760:20000"].atMs, NOW);
});
