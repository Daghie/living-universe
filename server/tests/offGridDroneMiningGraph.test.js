"use strict";

// The off-grid drone miner after EveJS 261115.2 moved ship and drone maths onto
// the Dogma graph.
//
// `buildOffGridDroneMiningSnapshots` (droneDogma.js) used to read the hull from
// weaponDogma.collectShipModifierAttributes and each drone from
// buildLocationModifiedAttributeMap. Stock 261115.2 deleted both, and the clean
// merge left the two calls in place, so the first off-grid drone cycle threw a
// ReferenceError. It now asks the graph the same two questions
// (buildGraphShipAttributeMap, buildGraphOwnedItemAttributeMap).
//
// The pinned numbers are the pre-port answers for this exact case, taken on the
// pre-port tree (e6202765 code) on 16 Nov 2026: a Venture with Drones V, Mining
// Drone Operation V and Mining Frigate V and four Mining Drone I in its bay flies
// two (10 Mbit/s of bandwidth), each 31.25 m3 per 60 s cycle at 5,000 m. One
// cycle is 312.5 units of Veldspar per drone, and the cycle rounds the half unit
// at random (miningMath randomizedRound): 62.5 m3 on average, 62.4 or 62.6 per
// run. The cycle case therefore injects the roll: 0.99 rounds both drones down
// (624 units, 62.4 m3), 0 rounds both up (626 units, 62.6 m3), on both trees.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const VENTURE_TYPE_ID = 32_880;

function build() {
  const { resolveItemByName, resolveItemByTypeID } = require("../src/services/inventory/itemTypeRegistry");
  const { buildOffGridDroneMiningSnapshots } = require("../src/services/drone/droneDogma");
  const { createMiningOffGridCycleService } = require("../src/services/mining/miningOffGridCycle");
  const { buildMiningModuleSnapshot } = require("../src/services/mining/miningDogma");
  const { buildSkillMap } = require("../src/space/npc/governance/fittedShipProfile");
  const typeID = (name) => {
    const resolved = resolveItemByName(name);
    assert.ok(resolved.match, `${name} is not in this build's item registry`);
    return resolved.match.typeID;
  };
  const skillMap = buildSkillMap([
    { typeID: typeID("Drones"), level: 5 },
    { typeID: typeID("Mining Drone Operation"), level: 5 },
    { typeID: typeID("Mining Frigate"), level: 5 },
  ]);
  const snapshots = buildOffGridDroneMiningSnapshots({
    shipItem: { itemID: -1, typeID: VENTURE_TYPE_ID, quantity: 1, stacksize: 1, singleton: 1 },
    skillMap,
    fittedItems: [],
    droneBay: [{ typeID: typeID("Mining Drone I"), quantity: 4 }],
    resourceFamily: "ore",
  });
  const service = createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    buildOffGridDroneMiningSnapshots,
    resolveItemByTypeID,
  });
  return { snapshots, service };
}

test("off-grid mining drones resolve through the Dogma graph with the pre-port yield", { skip }, () => {
  const { snapshots } = build();
  assert.equal(snapshots.length, 2, "a Venture's 10 Mbit/s flies two Mining Drone I");
  for (const snapshot of snapshots) {
    assert.equal(snapshot.drone, true);
    assert.equal(snapshot.family, "ore");
    assert.equal(snapshot.durationMs, 60_000);
    assert.equal(snapshot.miningAmountM3, 31.25);
    assert.equal(snapshot.maxRangeMeters, 5_000);
  }
});

test("one off-grid drone cycle moves the pre-port volume", { skip }, () => {
  const { snapshots, service } = build();
  const rock = {
    entityID: 2,
    yieldTypeID: 1230,
    yieldKind: "ore",
    unitVolume: 0.1,
    remainingQuantity: 10_000_000,
  };
  const run = (roll) => service.runOffGridMiningCycles({
    snapshots,
    mineables: [{ ...rock }],
    capacityM3: 100_000,
    elapsedMs: snapshots[0].durationMs,
    random: () => roll,
  });
  const down = run(0.99);
  assert.equal(down.cyclesRun, 2);
  assert.equal(down.transferredByTypeID[1230], 624);
  const up = run(0);
  assert.equal(up.cyclesRun, 2);
  assert.equal(up.transferredByTypeID[1230], 626);
});
