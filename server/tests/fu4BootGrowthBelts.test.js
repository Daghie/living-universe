"use strict";

// go1q 41 (4 Dec): does a second boot of the SAME test world keep the rock count, or does the
// boot reset + startup seeding add rows? The owner log showed [BeltKeep] dropped
// 79,520 -> 151,027 -> 205,135 -> 220,418 rocks across boots, with 107 -> 225 -> 332 -> 379
// systems touched, and the first miningRuntimeState commit after each boot grew
// 6,492 -> 29,343 -> 56,399 ms (the preflight waited 10.2 -> 30.3 -> 58.3 s).
//
// Two separate behaviours are pinned here:
//   * (1)/(2) a belt that has a saved version-2 generation: the reset keeps its untouched rocks
//     and the row set survives a boot unchanged (the W8 keep path).
//   * (1b) a belt the LU BASELINE SEEDER drew scene-lessly: before this branch the seeder never
//     froze the generation it drew (asteroidService.buildSystemAsteroidEntities forced
//     persistBeltGeneration=false), so resetPersistedBeltAsteroidState's keep check -- which
//     requires a version-2 generation -- could not recognise a single rock of those belts and
//     dropped and re-seeded every one of them at every boot. RED on 34390aca8.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const database = require("../src/gameStore");
const mining = require("../src/services/mining/miningRuntimeState");
const T = mining.MINING_RUNTIME_TABLE;
test.after(() => database._closeSqliteForTests());

const asteroids = () => require("../src/space/asteroids/asteroidService");
const asteroidData = () => require("../src/space/asteroids/asteroidData");
const NOW0 = 1_800_000_000_000;
const NOW1 = 1_800_000_900_000;

const isMoon = row => row && row.resourceSource === "moon-belt";
const rocksOf = systemID => Object.fromEntries(Object.entries(mining.readPersistedSystemEntities(systemID))
  .filter(([, row]) => !isMoon(row)));

let systemCursor = 0;
function pickSystem() {
  const world = require("../src/space/worldData");
  const candidates = world.getSolarSystems().map(row => row.solarSystemID)
    .filter(id => asteroidData().getBeltsForSystem(id).length >= 4);
  assert.ok(candidates.length > systemCursor + 2, "enough systems with four belts");
  return candidates[systemCursor++ * 3 % candidates.length];
}

// One system, two authored belts with a saved version-2 generation and full baseline rows,
// exactly as a live scene build + the off-grid seeder leave them.
function fixture() {
  database.ensureTable(T);
  mining.resetPersistedBeltAsteroidState(); // writes the keep marker (as on every boot after the first)
  const systemID = pickSystem();
  const belts = asteroidData().getBeltsForSystem(systemID).slice(0, 2);
  for (const belt of belts) {
    const collector = { systemID, staticEntities: [], addStaticEntity(entity) { this.staticEntities.push(entity); return true; } };
    asteroids()._testing.populateBeltField(collector, belt);
  }
  const beltIDs = belts.map(belt => Number(belt.itemID));
  const seeded = mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs, nowMs: NOW0, flush: false });
  assert.equal(seeded.success, true, seeded.errorMsg || "baselines seed");
  const rows = rocksOf(systemID);
  assert.ok(Object.keys(rows).length >= 32, `rocks seeded: ${Object.keys(rows).length}`);
  return { systemID, beltIDs, seeded, rows: Object.keys(rows) };
}

test("(1) a boot with no mining keeps every rock a generation-bearing belt seeded", { skip }, () => {
  const fx = fixture();
  const result = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.equal(result.entitiesCleared, 0, "nothing is dropped when nothing was mined");
  assert.equal(result.rocksKept >= fx.rows.length, true,
    `every seeded rock is kept (kept=${result.rocksKept} seeded=${fx.rows.length})`);
  assert.deepEqual(new Set(Object.keys(rocksOf(fx.systemID))), new Set(fx.rows), "the row set is untouched");
});

test("(1b) a scene-lessly seeded belt keeps its rocks across a boot", { skip }, () => {
  const systemID = pickSystem();
  const beltIDs = asteroidData().getBeltsForSystem(systemID).slice(0, 2).map(belt => Number(belt.itemID));
  assert.equal(mining.readPersistedBeltGeneration(systemID, beltIDs[0]), null, "no generation before the seed");
  const seeded = mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs, nowMs: NOW0, flush: false });
  assert.equal(seeded.success, true, seeded.errorMsg || "baselines seed");
  assert.ok(seeded.data.seededCount > 0, "the baseline seeder wrote rocks");
  const before = Object.keys(rocksOf(systemID)).length;
  // The next boot: the reset must recognise the seeder's untouched rocks and keep them.
  const reset = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
  assert.equal(reset.entitiesCleared, 0,
    `no untouched seeded rock is dropped at the next boot (cleared=${reset.entitiesCleared} of ${before})`);
  assert.equal(reset.rocksKept >= before, true, `kept=${reset.rocksKept} seeded=${before}`);
  // ...which needs the belt generation the seeder drew to be frozen in the store.
  assert.notEqual(mining.readPersistedBeltGeneration(systemID, beltIDs[0]), null,
    "the seeder froze the generation it drew");
});

test("(2) two boots around a mined rock keep the row count and key set stable", { skip }, () => {
  const fx = fixture();
  const first = fx.rows.slice().sort();
  const mineOne = () => {
    const key = Object.keys(rocksOf(fx.systemID)).sort()[0];
    const row = rocksOf(fx.systemID)[key];
    const mined = { ...row, remainingQuantity: Math.max(0, Number(row.remainingQuantity) - 1), updatedAtMs: NOW1 };
    assert.equal(database.write(T, `/systems/${fx.systemID}/entities/${key}`, mined).success, true);
    return key;
  };
  // A boot: the reset drops the mined rock and the seeder writes its full baseline again (the
  // startup seeding path). A fixed footprint must come back to the same key set, not grow.
  const boot = () => {
    const result = mining.resetPersistedBeltAsteroidState({ keepMode: "all" });
    assert.equal(mining.ensurePersistedAsteroidBaselines(fx.systemID, { beltIDs: fx.beltIDs, nowMs: NOW1, flush: false }).success, true);
    return result;
  };
  mineOne();
  const boot1 = boot();
  const after1 = Object.keys(rocksOf(fx.systemID)).sort();
  assert.equal(boot1.entitiesCleared, 1, "boot 1 drops exactly the mined rock");
  assert.deepEqual(after1, first, "boot 1 restores the same key set");

  mineOne();
  const boot2 = boot();
  const after2 = Object.keys(rocksOf(fx.systemID)).sort();
  assert.equal(boot2.entitiesCleared, 1, "boot 2 drops exactly the mined rock");
  assert.deepEqual(after2, first, "boot 2 leaves the same key set; the count does not grow");
  assert.equal(after2.length, after1.length);
});
