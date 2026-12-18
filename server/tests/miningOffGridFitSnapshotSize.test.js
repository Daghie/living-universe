"use strict";

// #511 review N2: how big is a kept off-grid fit? A real mining module snapshot
// carries the module's, the charge's and the ship's attribute maps from the Dogma
// fit graph; a drone snapshot carries none. This builds one real fit (a Retriever,
// two Strip Miner I, two Mining Drone I) and checks that the cache's estimate
// (approxFitSnapshotBytes) is at least the snapshot's serialized size, and prints
// the sizes so the 20 MiB budget can be read in fits.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const v8 = require("node:v8");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

test("a real fit's snapshots stay inside the estimate the cache budget uses", { skip }, () => {
  const { resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
  const { buildOffGridDroneMiningSnapshots } = require("../src/services/drone/droneDogma");
  const {
    createMiningOffGridCycleService,
    approxFitSnapshotBytes,
    FIT_SNAPSHOT_CACHE_BYTES,
  } = require("../src/services/mining/miningOffGridCycle");
  const { buildMiningModuleSnapshot } = require("../src/services/mining/miningDogma");
  const { buildSkillMap } = require("../src/space/npc/governance/fittedShipProfile");
  // By type ID: a name like "Retriever" also matches its blueprint and SKINs.
  const IDS = { "Retriever": 17478, "Strip Miner I": 17482, "Mining Drone I": 10246, "Mining": 3386,
    "Mining Barge": 17940, "Drones": 3436, "Mining Drone Operation": 3438 };
  const typeID = (name) => {
    const resolved = resolveItemByTypeID(IDS[name]);
    assert.equal(resolved && resolved.name, name, `type ${IDS[name]} is ${name} in this build`);
    return IDS[name];
  };
  const service = createMiningOffGridCycleService({
    buildMiningModuleSnapshot, buildOffGridDroneMiningSnapshots, resolveItemByTypeID, cacheFitSnapshots: true,
  });
  const snapshots = service.buildOffGridYieldSnapshots({
    shipTypeID: typeID("Retriever"),
    modules: [{ typeID: typeID("Strip Miner I"), quantity: 2 }],
    droneBay: [{ typeID: typeID("Mining Drone I"), quantity: 2 }],
    skillMap: buildSkillMap([
      { typeID: typeID("Mining"), level: 5 },
      { typeID: typeID("Mining Barge"), level: 4 },
      { typeID: typeID("Drones"), level: 5 },
      { typeID: typeID("Mining Drone Operation"), level: 4 },
    ]),
    resourceFamily: "ore",
  });
  const modules = snapshots.filter((snapshot) => !snapshot.drone);
  const drones = snapshots.filter((snapshot) => snapshot.drone);
  assert.ok(modules.length >= 1 && drones.length >= 1, "a module and a drone channel");
  const rows = snapshots.map((snapshot) => ({
    drone: snapshot.drone === true,
    attributeEntries: ["moduleAttributes", "chargeAttributes", "shipModifierAttributes"]
      .reduce((sum, name) => sum + Object.keys(snapshot[name] || {}).length, 0),
    // A crystal module's snapshot carries a crystalForOre function, which v8 cannot serialize.
    serializedBytes: v8.serialize({ ...snapshot, crystalForOre: undefined }).length,
    estimatedBytes: approxFitSnapshotBytes(snapshot),
  }));
  for (const row of rows) {
    assert.ok(row.estimatedBytes >= row.serializedBytes,
      `the estimate ${row.estimatedBytes} B covers the serialized ${row.serializedBytes} B`);
  }
  const perFit = rows.reduce((sum, row) => sum + row.estimatedBytes, 0);
  console.log("FIT_SNAPSHOT_SIZE=" + JSON.stringify({ rows, perFitEstimatedBytes: perFit,
    fitsInBudget: Math.floor(FIT_SNAPSHOT_CACHE_BYTES / perFit), stats: service.fitSnapshotCacheStats() }));
  assert.equal(service.fitSnapshotCacheStats().bytes, perFit, "the cache counted what it keeps");
});
