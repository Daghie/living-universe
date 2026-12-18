"use strict";

// Ore reaches the station because a ship carried it there.
//
// Both NPC delivery paths used to fire off a stopwatch: `haulCompleteAtMs` for
// the fleet haul cycle, `supportHaulerDeliveryCompleteAtMs` for the on-grid
// support hauler. A hauler killed in warp, or one that never got to the
// drop-off, still emptied the holds into the destination. These cases pin the
// gate that replaced the stopwatch.

// The mining operations module reaches the space runtime, which constructs the
// world and starts its 100 ms tick at import time unless this says otherwise.
// Must precede every product import (see industrialCrewDeparture.test.js).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  _testing: {
    completeHaulCycle,
    resolveArrivedHaulerEntities,
    hasSupportHaulerReachedDropOff,
    oreCustody,
  },
} = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));

const VELDSPAR = 1_230;
const NOW = 1_000_000;

// itemID 0 on the stack keeps sealHold away from the native cargo store: there
// is no world behind these tests and none is needed.
function buildMinerEntity(itemID, units = 100) {
  return {
    itemID,
    position: { x: 0, y: 0, z: 0 },
    nativeCargoItems: units > 0
      ? [{ itemID: 0, typeID: VELDSPAR, quantity: units, volume: 0.1 }]
      : [],
  };
}

function buildHaulerEntity(itemID, overrides = {}) {
  return {
    itemID,
    position: { x: 0, y: 0, z: 0 },
    nativeCargoItems: [],
    ...overrides,
  };
}

function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  return {
    systemID: 30_000_142,
    getEntityByID: (itemID) => byID.get(Number(itemID)) || null,
  };
}

function buildFleetRecord(overrides = {}) {
  return {
    fleetID: 4_242,
    minerEntityIDs: [9_001],
    haulerEntityIDs: [9_101],
    // No anchor position, so nothing tries to warp anybody home. The station ID
    // is what a delivery is credited against and that survives on its own.
    originAnchor: { stationID: 60_003_760, position: null },
    state: "hauling",
    haulCompleteAtMs: NOW,
    haulArrivalDeadlineAtMs: NOW + 30_000,
    haulerNextArrivalAtMs: 0,
    haulerReturnAtMs: 0,
    nextThinkAtMs: 0,
    ...overrides,
  };
}

function unitsInHold(entity) {
  return (entity.nativeCargoItems || []).reduce(
    (sum, item) => sum + Number(item.quantity || 0),
    0,
  );
}

test("a hauler that arrived empties the hold, and the record says a ship came for it", () => {
  oreCustody.resetLedger();
  const miner = buildMinerEntity(9_001, 100);
  const hauler = buildHaulerEntity(9_101);
  const fleetRecord = buildFleetRecord();

  const delivered = completeHaulCycle(
    buildScene([miner, hauler]),
    fleetRecord,
    NOW,
  );

  assert.equal(delivered, true);
  assert.equal(unitsInHold(miner), 0, "the hold emptied into the hauler");
  assert.equal(fleetRecord.state, "haulereturn");
  assert.equal(oreCustody.getLedgerSnapshot().deliveredUnits, 100);
  assert.equal(
    oreCustody.getDelivery(fleetRecord.lastDeliveryManifestID).trigger,
    "haul_cycle_pickup",
    "the trigger names the arrival, not the timer that used to stand in for it",
  );
});

test("a hauler killed in warp delivers nothing, and the miners keep their ore", () => {
  oreCustody.resetLedger();
  const miner = buildMinerEntity(9_001, 100);
  const fleetRecord = buildFleetRecord();

  // The hauler is simply not in the scene any more.
  const delivered = completeHaulCycle(buildScene([miner]), fleetRecord, NOW);

  assert.equal(delivered, false);
  assert.equal(unitsInHold(miner), 100, "nothing was taken off the miner");
  assert.equal(oreCustody.getLedgerSnapshot().deliveredUnits, 0);
  assert.equal(fleetRecord.state, "mining", "the fleet goes back to work");
  assert.ok(
    fleetRecord.haulerNextArrivalAtMs > NOW,
    "the haul is asked for again rather than dropped",
  );
});

test("a hauler still in warp is waited for rather than written off", () => {
  oreCustody.resetLedger();
  const miner = buildMinerEntity(9_001, 100);
  const hauler = buildHaulerEntity(9_101, { mode: "WARP" });
  const fleetRecord = buildFleetRecord();

  const delivered = completeHaulCycle(
    buildScene([miner, hauler]),
    fleetRecord,
    NOW,
  );

  assert.equal(delivered, false);
  assert.equal(unitsInHold(miner), 100);
  assert.equal(fleetRecord.state, "hauling", "the cycle is still running");
  assert.equal(fleetRecord.haulerNextArrivalAtMs, 0, "no retry was scheduled yet");
});

test("the wait for an arrival is bounded", () => {
  oreCustody.resetLedger();
  const miner = buildMinerEntity(9_001, 100);
  const hauler = buildHaulerEntity(9_101, { mode: "WARP" });
  const fleetRecord = buildFleetRecord();

  const delivered = completeHaulCycle(
    buildScene([miner, hauler]),
    fleetRecord,
    fleetRecord.haulArrivalDeadlineAtMs + 1,
  );

  assert.equal(delivered, false);
  assert.equal(unitsInHold(miner), 100);
  assert.equal(fleetRecord.state, "mining");
});

test("a miner out of reach of every hauler keeps its ore while the rest deliver", () => {
  oreCustody.resetLedger();
  const reachableMiner = buildMinerEntity(9_001, 100);
  // An abyssal run ID on one side and not the other is an interaction scope
  // these two ships do not share, which is the same test the jetcan pickup uses.
  const strandedMiner = buildMinerEntity(9_002, 40);
  strandedMiner.abyssalRunID = 77;
  const hauler = buildHaulerEntity(9_101);
  const fleetRecord = buildFleetRecord({
    minerEntityIDs: [9_001, 9_002],
  });

  const delivered = completeHaulCycle(
    buildScene([reachableMiner, strandedMiner, hauler]),
    fleetRecord,
    NOW,
  );

  assert.equal(delivered, true);
  assert.equal(unitsInHold(reachableMiner), 0);
  assert.equal(unitsInHold(strandedMiner), 40, "out of reach is not delivered");
  assert.equal(oreCustody.getLedgerSnapshot().deliveredUnits, 100);
});

test("only haulers that are present and out of warp count as arrived", () => {
  const present = buildHaulerEntity(9_101);
  const warping = buildHaulerEntity(9_102, { mode: "WARP" });
  // EveJS 261028's retail Destiny tick has no pendingWarp entity flag: a queued warp
  // is an action list entry and the ship is in WARP from the tick that starts it.
  const scene = buildScene([present, warping]);
  const fleetRecord = buildFleetRecord({
    haulerEntityIDs: [9_101, 9_102, 9_104],
  });

  assert.deepEqual(
    resolveArrivedHaulerEntities(scene, fleetRecord).map((entity) => entity.itemID),
    [9_101],
  );
});

test("a support hauler unloads where it landed, not where the clock said it would be", () => {
  const dropOff = { x: 1_000, y: 0, z: 0 };
  const fleetRecord = buildFleetRecord({
    originAnchor: { stationID: 60_003_760, position: dropOff },
  });

  assert.equal(
    hasSupportHaulerReachedDropOff(
      fleetRecord,
      buildHaulerEntity(9_101, { position: { x: 1_100, y: 0, z: 0 } }),
    ),
    true,
    "parked beside the drop-off",
  );
  assert.equal(
    hasSupportHaulerReachedDropOff(
      fleetRecord,
      buildHaulerEntity(9_101, { position: { x: 900_000, y: 0, z: 0 } }),
    ),
    false,
    "a system away is not a delivery",
  );
  assert.equal(
    hasSupportHaulerReachedDropOff(
      fleetRecord,
      buildHaulerEntity(9_101, { position: dropOff, mode: "WARP" }),
    ),
    false,
    "still in the tunnel",
  );
  assert.equal(hasSupportHaulerReachedDropOff(fleetRecord, null), false);
  assert.equal(
    hasSupportHaulerReachedDropOff(
      buildFleetRecord({ originAnchor: null }),
      buildHaulerEntity(9_101),
    ),
    true,
    "with no anchor to be near, being out of warp is the whole test",
  );
});
