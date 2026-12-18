"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { tapJournal } = require("./helpers/journalTap");
const { isDeepStrictEqual } = require("node:util");

// The Living Universe's meta row (1.1 MB on a played world: the corporation territory plan alone is
// 835 KB) and roaming row (446 KB: 67 groups) were rewritten whole by every save that moved a counter.
// They are small rows and one row per entry now. Same four checks as livingRowSplitEconomy.test.js:
// bytes, round trip, the older layout (rows produced by an older build), every crash point.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
const world = require("./helpers/livingWorld");
const fixtures = require("./helpers/rowSplitFixtures");
const { SEP, readOldLayout, diskRows, changedBytes, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => {
  database.flushTableSync("npcRuntimeState");
  database._closeSqliteForTests();
});

const UNIVERSE = "livingUniverse";
const SAVE = { fullRewrite: false, metaDirty: true, dirtyActorIDs: [], dirtyFlightIDs: [] };
const MOVED = ["corporateTerritories", "populationCoverage", "miningKitMigration", "familyAllocation",
  "populationMigration", "shipLossLog", "curseMiningSites", "pirateMiningSupply", "pirateHomeDeposits"];

function playedState(actorCount = 2) {
  const actors = Array.from({ length: actorCount }, (_, index) =>
    world.actor(`living_actor_${String(index + 1).padStart(4, "0")}`));
  return world.buildUniverseState({ actors, ...fixtures.universeOverlay(), ...fixtures.roamingOverlay() });
}

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  return diskRows(sqlite.getDatabasePath());
}

function universeRows(rows) {
  return Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(UNIVERSE)));
}

function clearUniverse() {
  stateStore.removeState();
  for (const key of Object.keys(universeRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove("npcRuntimeState", "/" + key.split(SEP).join("/"));
  }
  flush();
}

function expectedState(state = playedState()) {
  return stateStore._testing.normalizeState(state);
}

test("a save that moved a counter writes the small meta row, not the territory plan or the ledgers", t => {
  clearUniverse();
  const state = playedState();
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  assert.ok(Buffer.byteLength(before["livingUniverseTerritoriesV2"]) > 500_000, "the fixture carries a played-size plan");
  state.updatedAtMs += 1000;
  state.metrics.completedTrips += 1;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), UNIVERSE);
  t.diagnostic(`bytes written by a counter-only LU save: ${written.bytes}`);
  assert.ok(written.bytes < 5000, `${written.bytes} bytes in ${written.keys.join(", ")}`);
  assert.deepEqual(written.keys.sort(), ["livingUniverseMetaV2", "livingUniverseStorageV2"]);
});

test("a save that moved one curse slot and one pirate home deposit writes those rows", t => {
  clearUniverse();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  const before = flush();
  state.curseMiningSites.slots["30001001:0"].remainingQuantity -= 1000;
  state.pirateHomeDeposits.deposits["500010:0"].remainingQuantity -= 500;
  state.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), UNIVERSE);
  t.diagnostic(`bytes written by a slot + deposit LU save: ${written.bytes}`);
  assert.deepEqual(written.keys.sort(), [
    `livingUniverseCurseSlotsV2${SEP}30001001:0`,
    `livingUniversePirateHomeDepositsV2${SEP}500010:0`,
    "livingUniverseMetaV2", "livingUniverseStorageV2",
  ].sort());
  assert.ok(written.bytes < 6000, `${written.bytes}`);
  assert.deepEqual(stateStore.readState().curseMiningSites.slots["30001001:0"], state.curseMiningSites.slots["30001001:0"]);
});

test("a roaming save that moved one counter writes the small roaming row, not the 67 groups", t => {
  clearUniverse();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  const before = flush();
  assert.ok(Object.keys(before).filter(key => key.startsWith(`livingUniverseRoamingGroupsV2${SEP}`)).length === 67);
  state.roamingConflict.metrics.transitionsProcessed += 1;
  state.roamingConflict.updatedAtMs += 1000;
  state.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), UNIVERSE);
  t.diagnostic(`bytes written by a roaming counter-only LU save (meta + roaming): ${written.bytes}`);
  assert.deepEqual(written.keys.sort(), ["livingUniverseMetaV2", "livingUniverseRoamingV2", "livingUniverseStorageV2"]);
  assert.ok(written.bytes < 5000, `${written.bytes}`);
});

test("a roaming transition writes that group, the indexes and the small row", t => {
  clearUniverse();
  const state = playedState();
  stateStore.writeState(state, { fullRewrite: true });
  const before = flush();
  const group = Object.values(state.roamingConflict.groups)[3];
  group.nextActionAtMs += 9000;
  group.deadlineToken += 1;
  state.roamingConflict.deadlineHeap.push({ atMs: group.nextActionAtMs, groupID: group.groupID, token: group.deadlineToken });
  state.roamingConflict.metrics.transitionsProcessed += 1;
  state.roamingConflict.updatedAtMs += 1000;
  state.updatedAtMs += 1000;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const written = changedBytes(before, flush(), UNIVERSE);
  t.diagnostic(`bytes written by a one-group roaming LU save: ${written.bytes}`);
  assert.deepEqual(written.keys.sort(), [
    `livingUniverseRoamingGroupsV2${SEP}${group.groupID}`,
    "livingUniverseMetaV2", "livingUniverseRoamingIndexV2", "livingUniverseRoamingV2", "livingUniverseStorageV2",
  ].sort());
  assert.ok(written.bytes < 40_000, `${written.bytes}`);
  assert.deepEqual(stateStore.readState().roamingConflict, state.roamingConflict);
});

test("a state with no roaming plan and no mining ledgers round-trips as it was (null stays null)", () => {
  clearUniverse();
  const state = world.buildUniverseState({ actors: [world.actor("living_actor_0001")] });
  assert.equal(state.roamingConflict, null);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const loaded = stateStore.readState();
  assert.equal(loaded.roamingConflict, null);
  assert.equal(loaded.curseMiningSites, undefined);
  assert.deepEqual(loaded, expectedState(state));
});

test("the territory plan is read from its own row, and from the meta row of an older save", () => {
  clearUniverse();
  const old = universeRows(readOldLayout());
  installRows(database, old);
  const plan = stateStore.readPersistedCorporateTerritories(database);
  assert.equal(plan.corporations.length, 31, "a save from before the split still answers");
  stateStore.writeState(stateStore.readState(), SAVE);
  flush();
  assert.equal(stateStore.readPersistedCorporateTerritories(database).corporations.length, 31);
  assert.equal(stateStore.CORPORATE_TERRITORIES_PATH, "/livingUniverseTerritoriesV2/corporateTerritories");
});

function oldImage() {
  return universeRows(readOldLayout());
}

function loadImage(rows, log = null) {
  return stateStore._testing.createStorage(fakeDatabase(rows), log).readSnapshot("/livingUniverse");
}

test("old layout: the rows an older build wrote load, convert on the first save and load again", () => {
  clearUniverse();
  const old = oldImage();
  const oldMeta = JSON.parse(old["livingUniverseMetaV2"]);
  for (const key of MOVED) assert.ok(key in oldMeta, `fixture: ${key} is in the old meta row`);
  assert.ok("groups" in JSON.parse(old["livingUniverseRoamingV2"]).roamingConflict);
  installRows(database, old);
  flush();
  const loaded = stateStore.readState();
  assert.equal(stateStore.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded, expectedState());

  const result = stateStore.writeState(loaded, SAVE);
  assert.equal(result.success, true);
  assert.equal(result.migration, true);
  const converted = flush();
  const meta = JSON.parse(converted["livingUniverseMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} left in meta`);
  assert.ok(Buffer.byteLength(converted["livingUniverseMetaV2"]) < 5000);
  assert.equal("groups" in JSON.parse(converted["livingUniverseRoamingV2"]).roamingConflict, false);
  assert.deepEqual(stateStore.readState(), expectedState());
  assert.deepEqual(loadImage(universeRows(converted)).state, expectedState());
  const again = stateStore.writeState(loaded, SAVE);
  assert.equal(again.migration, false);
});

function conversionOps() {
  const old = oldImage();
  clearUniverse();
  installRows(database, old);
  flush();
  assert.equal(stateStore.writeState(stateStore.readState(), SAVE).migration, true);
  const converted = universeRows(flush());
  const upserts = Object.entries(converted).filter(([key, json]) => old[key] !== json);
  const deletes = Object.keys(old).filter(key => !(key in converted));
  return { old, converted, ops: [...upserts.map(([key, json]) => ({ key, json })), ...deletes.map(key => ({ key }))] };
}

function applyPrefix(old, ops) {
  const rows = { ...old };
  for (const op of ops) {
    if (op.json === undefined) delete rows[op.key];
    else rows[op.key] = op.json;
  }
  return rows;
}

function seededOrder(items, seed) {
  const out = [...items];
  let state = seed;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const pick = state % (index + 1);
    [out[index], out[pick]] = [out[pick], out[index]];
  }
  return out;
}

test("every crash point of the conversion loads the old state, the new state, or is refused", t => {
  const { old, converted, ops } = conversionOps();
  assert.ok(ops.length > 400, `conversion changes ${ops.length} rows`);
  assert.deepEqual(loadImage(old).state, expectedState());
  assert.equal(loadImage(old).source, "v2");
  assert.deepEqual(loadImage(converted).state, expectedState());
  assert.equal(loadImage(converted).source, "v2");
  const outcomes = { exact: 0, refused: 0, wrong: [] };
  const stride = Math.max(1, Math.floor(ops.length / 120));
  for (const [label, order] of [["forward", ops], ["reverse", [...ops].reverse()], ["shuffled", seededOrder(ops, 11)]]) {
    const points = new Set([1, ops.length - 1]);
    for (let count = 0; count <= order.length; count += stride) points.add(count);
    for (const count of points) {
      const result = loadImage(applyPrefix(old, order.slice(0, count)));
      // Every outcome is the exact state or a refusal; never the legacy copy or defaults (which a
      // later save would write over the real rows).
      if (result.source === "refused") outcomes.refused += 1;
      else if (result.source === "v2" && isDeepStrictEqual(result.state, expectedState())) outcomes.exact += 1;
      else outcomes.wrong.push(`${label}@${count}:${result.source}:${result.reason}`);
    }
  }
  t.diagnostic(`crash points: ${outcomes.exact} loaded exactly, ${outcomes.refused} refused, ${outcomes.wrong.length} wrong; ${ops.length} row changes`);
  assert.deepEqual(outcomes.wrong, [], "a torn conversion must never load as a state that lost data");
  assert.ok(outcomes.exact > 0);
});

function spyLog() {
  const lines = { info: [], warn: [], error: [] };
  return { lines, info: message => lines.info.push(message), warn: message => lines.warn.push(message),
    error: message => lines.error.push(message) };
}

test("the conversion is logged once, one line per row group, and not again on the next boot", () => {
  clearUniverse();
  installRows(database, oldImage());
  flush();
  const firstBoot = spyLog();
  const first = stateStore._testing.createStorage(database, firstBoot);
  const loaded = first.readSnapshot("/livingUniverse");
  assert.equal(loaded.source, "v2");
  assert.equal(first.writeState(loaded.state, SAVE, "/livingUniverse").success, true);
  const groups = firstBoot.lines.info.map(line => /Row split \(layout \d+\): ([\w.]+):/.exec(line)?.[1]);
  assert.deepEqual(groups.sort(), ["curseMiningSites.slots", "curseSites", "meta", "pirateHome",
    "pirateHomeDeposits.deposits", "pirateMiningSupply.byFaction", "pirateSupply", "population", "roaming",
    "roamingConflict.groups", "roamingIndex", "shipLosses", "territories"].sort());
  const territories = firstBoot.lines.info.find(line => line.includes(": territories:"));
  assert.match(territories, /\d+ bytes in the older rows -> 1 row\(s\), \d+ bytes; conversion save took \d+ ms\./);
  assert.deepEqual(firstBoot.lines.warn, []);
  flush();

  const nextBoot = spyLog();
  const second = stateStore._testing.createStorage(database, nextBoot);
  const reloaded = second.readSnapshot("/livingUniverse");
  assert.equal(reloaded.source, "v2");
  assert.equal(second.writeState(reloaded.state, SAVE, "/livingUniverse").success, true);
  assert.deepEqual(nextBoot.lines.info, []);
  assert.deepEqual(nextBoot.lines.warn, []);
});

test("a manifest that got ahead of its meta and roaming rows loads from the older rows and converts again", () => {
  const { old, converted } = conversionOps();
  const torn = { ...old, livingUniverseStorageV2: converted["livingUniverseStorageV2"] };
  const refusal = spyLog();
  const read = loadImage(torn, refusal);
  assert.equal(read.source, "v2", "the older rows still hold everything: the world boots from them");
  assert.deepEqual(read.state, expectedState());
  assert.equal(refusal.lines.warn.length, 1);
  assert.match(refusal.lines.warn[0], /half-converted save/);

  clearUniverse();
  installRows(database, torn);
  flush();
  const log = spyLog();
  const storage = stateStore._testing.createStorage(database, log);
  const loaded = storage.readSnapshot("/livingUniverse");
  const result = storage.writeState(loaded.state, SAVE, "/livingUniverse");
  assert.equal(result.success, true);
  assert.equal(result.migration, true, "the stale meta row forces a full rewrite");
  assert.equal(log.lines.info.length, 13);
  const meta = JSON.parse(flush()["livingUniverseMetaV2"]);
  for (const key of MOVED) assert.equal(key in meta, false, `${key} left in meta`);
  assert.deepEqual(stateStore.readState(), expectedState());
});

test("shape B (a meta row ahead of its manifest) FAILS CLOSED: nothing loads, nothing is written", () => {
  const { old, converted } = conversionOps();
  clearUniverse();
  const torn = { ...old, livingUniverseMetaV2: converted["livingUniverseMetaV2"] };
  installRows(database, torn);
  const before = flush();
  const log = spyLog();
  const storage = stateStore._testing.createStorage(database, log);
  const read = storage.readSnapshot("/livingUniverse");
  assert.equal(read.source, "refused", "not the legacy copy and not defaults");
  assert.equal(read.state, null);
  assert.equal(log.lines.error.length, 1);
  assert.match(log.lines.error[0], /torn between two layouts \(row split revision mismatch\)/);
  assert.match(log.lines.error[0], /restore the game store \(gamestore\.sqlite and its -wal\/-shm\) from the backup/);
  storage.readSnapshot("/livingUniverse");
  assert.equal(log.lines.error.length, 1, "it says so once, not on every read");
  assert.deepEqual(log.lines.warn, []);

  // The module refuses to hand out a world, and a save is refused whoever holds a state to write.
  assert.throws(() => stateStore.readState(), { code: "LIVING_UNIVERSE_ROW_SPLIT_TORN" });
  for (const writer of [storage, { writeState: (state, options) => stateStore.writeState(state, options) }]) {
    const result = writer.writeState(expectedState(), { fullRewrite: true }, "/livingUniverse");
    assert.equal(result.success, false);
    assert.match(String(result.errorMsg), /ROW_SPLIT_TORN/);
  }
  assert.deepEqual(flush(), before, "not one row changed");
});

test("a conversion that landed without some of its rows is refused too (new manifest, new meta, rows missing)", () => {
  const { converted } = conversionOps();
  const rows = { ...converted };
  delete rows["livingUniverseTerritoriesV2"];
  assert.equal(loadImage(rows).source, "refused");
  const fewer = { ...converted };
  delete fewer[Object.keys(fewer).find(key => key.startsWith(`livingUniverseRoamingGroupsV2${SEP}`))];
  assert.equal(loadImage(fewer).source, "refused", "a group row missing against the manifest's count");
});

test("the conversion is ONE journal batch: manifest, meta and every new row travel in one outbox operation", (t) => {
  const { old, converted } = conversionOps();
  clearUniverse();
  installRows(database, old);
  flush();
  const operations = [];
  // b22 A2: legacy journal INSERT or direct-lane submit, whichever carries the flush.
  tapJournal(t, (table, upserts, deletes) => {
    operations.push({ table, upserts: upserts.map(([key]) => key), deletes: [...deletes] });
  });
  try {
    assert.equal(stateStore.writeState(stateStore.readState(), SAVE).migration, true);
    assert.equal(operations.length, 0, "the save itself journals nothing: rows are in the cache until the flush");
    assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  } finally {
    // the tap is removed by the test context
  }
  assert.equal(operations.length, 1, `one flush, one journal batch (got ${operations.length})`);
  const convertedRows = universeRows(converted);
  const expectedUpserts = Object.keys(convertedRows).filter(key => old[key] !== convertedRows[key]);
  const expectedDeletes = Object.keys(old).filter(key => !(key in convertedRows));
  assert.ok(operations[0].upserts.includes("livingUniverseStorageV2"));
  assert.ok(operations[0].upserts.includes("livingUniverseMetaV2"));
  assert.deepEqual([...operations[0].upserts].sort(), expectedUpserts.sort());
  assert.deepEqual([...operations[0].deletes].sort(), expectedDeletes.sort());
});
