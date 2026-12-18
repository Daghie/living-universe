"use strict";
require("./helpers/testEnv")();

// MINING-REACH r2: five deep-core strip miners per faction (contract /2), a /1 world tops up the four
// it is missing once, and each faction gets one 12109 Deep Core Mining Laser I blueprint original at its
// industry station. Exactly-once is the saved marker row; the module stock credit is the faction stock
// ledger's own token. A fresh world marks only (genesis stock is exact).
const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryLedger, factions } = require("./helpers/startingSalvage");

const MODULE = 24305;
const BPO = 12109;

function actorsFor(owner, other) {
  const mk = (row, name, station) => ({ actorID: name, role: "miner", corporationID: row.corporationID,
    homeStationID: station });
  return [mk(owner, "a1", 60012571), mk(owner, "a2", 60012568), mk(other, "b1", 60000004),
    { ...mk(owner, "hauler", 1), role: "hauler" }];
}

function run(pool, actors, options = {}) {
  return require("../src/_secondary/factionStartingDeepCore").createFactionStartingDeepCore({
    resources: pool,
    resolveFit: () => ({ items: [{ typeID: MODULE, quantity: 1 }] }),
    moduleTypeID: () => MODULE,
    getEmployer: corpID => require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(corpID),
    resolveBpoStation: options.resolveBpoStation || (() => null),
    seedBlueprints: options.seed || null,
    bpoEfficiency: { materialEfficiency: 6, timeEfficiency: 10 },
    listFactions: options.listFactions,
  }).initialize(actors, 1000, options.mode || "existing-world");
}

test("five deep-core strip miners per faction at the lowest miner base, once", () => {
  const ledger = memoryLedger();
  const [owner, other] = factions;
  const actors = actorsFor(owner, other);
  const first = run(ledger.pool, actors);
  assert.equal(first.deepCoreGranted, 2);
  assert.equal(first.deepCoreQuantity, 5);
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 5, "five modules for the faction");
  assert.equal(ledger.pool.available(owner.factionID, MODULE, 60012568), 5, "at the lowest miner base");
  assert.equal(ledger.pool.available(other.factionID, MODULE), 5);
  const second = run(ledger.pool, actors);
  assert.equal(second.deepCoreGranted, 0, "second boot grants nothing");
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 5);
  assert.equal(run(ledger.restart(), actors).deepCoreGranted, 0, "after a restart the marker holds");
});

test("a /1 world tops up four modules once, at its original station, and rewrites the marker to /2", () => {
  const ledger = memoryLedger();
  const [owner, other] = factions;
  const station = 60012571, typeID = MODULE;
  // The b30.4 world: one module credited and the /1 marker saved where it was issued.
  ledger.cache.set(`/factionStartingDeepCoreByID/${owner.factionID}`,
    { contract: "faction-starting-deepcore/1", quantity: 1, typeID, stationID: station,
      corporationID: owner.corporationID, factionID: owner.factionID, mode: "existing-world", atMs: 500 });
  ledger.cache.set(`/factionBalancesByID/${owner.factionID}:${station}:${typeID}`,
    { factionID: owner.factionID, stationID: station, typeID, available: 1 });
  ledger.cache.set(`/factionBalancesByID/${owner.factionID}:${typeID}`,
    { factionID: owner.factionID, typeID, available: 1, localized: true });
  const result = run(ledger.pool, actorsFor(owner, other));
  assert.equal(result.deepCoreGranted, 2, "the /1 faction is topped up and the new faction seeded");
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 5, "one plus the four it was missing");
  assert.equal(ledger.pool.available(owner.factionID, MODULE, station), 5, "top-up at the original station");
  const marker = ledger.cache.get(`/factionStartingDeepCoreByID/${owner.factionID}`);
  assert.equal(marker.contract, "faction-starting-deepcore/2");
  assert.equal(marker.quantity, 5);
  assert.equal(marker.stationID, station);
  assert.equal(run(ledger.pool, actorsFor(owner, other)).deepCoreGranted, 0, "a top-up replays as none");
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 5);
});

test("a creation world gets the /2 marker only, and no later boot pays it out", () => {
  const ledger = memoryLedger();
  const [owner, other] = factions;
  const actors = actorsFor(owner, other);
  const result = run(ledger.pool, actors, { mode: "creation" });
  assert.equal(result.deepCoreGranted, 0);
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 0);
  const marker = ledger.cache.get(`/factionStartingDeepCoreByID/${owner.factionID}`);
  assert.equal(marker.contract, "faction-starting-deepcore/2");
  assert.equal(marker.quantity, 5);
  assert.equal(run(ledger.pool, actors).deepCoreGranted, 0, "genesis stock stays exact after a restart");
  assert.equal(ledger.pool.available(owner.factionID, MODULE), 0);
});

test("one 12109 blueprint original per faction at its industry station, once, under a v2 receipt", () => {
  const ledger = memoryLedger();
  const [owner, other] = factions;
  const seeded = [];
  const seed = (corporationID, stationID, blueprints, options) => {
    seeded.push({ corporationID, stationID, blueprints, options });
    return { success: true, granted: 1 };
  };
  const real = require("../src/_secondary/factionStartingDeepCore").defaultBpoStation;
  const granted = run(ledger.pool, actorsFor(owner, other), { seed, resolveBpoStation: real });
  assert.equal(granted.deepCoreBpoFailures, 0);
  assert.equal(granted.deepCoreBpoGranted, 9, "four empires and five pirate factions");
  assert.equal(seeded.length, 9);
  const seen = new Set();
  for (const row of seeded) {
    assert.equal(row.blueprints.length, 1);
    assert.equal(row.blueprints[0].blueprintTypeID, BPO);
    assert.equal(row.blueprints[0].materialEfficiency, 6);
    assert.equal(row.blueprints[0].timeEfficiency, 10);
    assert.equal(row.options.isCorporation, true);
    assert.match(row.options.receiptKey, /^faction-starting-deepcore-bpo:v2:\d+:\d+$/);
    assert.deepEqual(row.options.receiptMetadata.blueprintTypeID, BPO);
    seen.add(row.stationID);
  }
  assert.equal(seen.size, 9, "one industry station per faction");
  const replay = run(ledger.pool, actorsFor(owner, other),
    { seed: () => { throw new Error("a replayed boot must not seed again"); }, resolveBpoStation: real });
  assert.equal(replay.deepCoreBpoGranted, 0);
  assert.equal(replay.deepCoreBpoFailures, 0);
});

test("a creation world writes the 12109 marker only and seeds no blueprint", () => {
  const ledger = memoryLedger();
  const [owner, other] = factions;
  const seed = () => { throw new Error("creation must not seed"); };
  const result = run(ledger.pool, actorsFor(owner, other),
    { mode: "creation", seed, resolveBpoStation: require("../src/_secondary/factionStartingDeepCore").defaultBpoStation });
  assert.equal(result.deepCoreBpoGranted, 0);
  assert.equal(result.deepCoreBpoMarked, 9);
  const marker = ledger.cache.get(`/factionStartingDeepCoreBpoByID/${owner.factionID}`);
  assert.equal(marker.contract, "faction-starting-deepcore-bpo/2");
  assert.equal(marker.blueprintTypeID, BPO);
  assert.equal(marker.quantity, 1);
});
