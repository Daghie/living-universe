"use strict";

// Every hauler of a hired mining crew works the cans.
//
// The on-grid support tick used to pick the first eligible hauler and ignore
// the rest, and while that one hauler was away delivering nobody collected at
// all, so a crew of three haulers worked like a crew of one and its cans piled
// up. Each hauler now claims its own can and runs its own delivery; these cases
// pin the claims and the independence.

// The mining operations module reaches the space runtime, which constructs the
// world and starts its 100 ms tick at import time unless this says otherwise.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const repoRoot = path.join(__dirname, "..", "..");
const npcService = require(path.join(repoRoot, "server/src/space/npc"));
const {
  _testing: {
    processOnGridMiningSupport,
    ensureSupportHaulerStates,
    syncLegacySupportHaulerFields,
    oreCustody,
  },
} = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));

const VELDSPAR = 1_230;
const NOW = 1_000_000;
const HAULER_A = 9_101;
const HAULER_B = 9_102;

function buildHauler(itemID, overrides = {}) {
  return {
    itemID,
    position: { x: 0, y: 0, z: 0 },
    nativeCargoItems: [],
    ...overrides,
  };
}

// A hold at the fallback hauler capacity (65,000 m3) is operationally full.
function fillHold(entity) {
  entity.nativeCargoItems = [
    { itemID: 0, typeID: VELDSPAR, quantity: 650_000, volume: 0.1 },
  ];
}

function buildCan(itemID, x) {
  return { itemID, position: { x, y: 0, z: 0 } };
}

// A grid with no world behind it: it records each tractor activation and
// answers every one with success.
function buildScene(entities) {
  const byID = new Map(entities.map((entity) => [entity.itemID, entity]));
  const activations = [];
  const deactivations = [];
  return {
    systemID: 30_000_142,
    activations,
    deactivations,
    add(entity) {
      byID.set(entity.itemID, entity);
    },
    remove(itemID) {
      byID.delete(itemID);
    },
    getEntityByID: (itemID) => byID.get(Number(itemID)) || null,
    activateGenericModule(session, moduleItem, effectName, options) {
      activations.push({
        haulerID: session.shipID,
        moduleID: moduleItem.itemID,
        targetID: options.targetID,
      });
      return { success: true };
    },
    followShipEntity() {
      return true;
    },
    deactivateGenericModule(session, moduleID) {
      deactivations.push({ haulerID: session.shipID, moduleID });
      return { success: true };
    },
  };
}

const hooks = {
  buildNpcPseudoSession: (entity) => ({ shipID: entity.itemID }),
  // No type dogma in this tree's test store, so the grid names each beam.
  resolveTractorModule: (entity) => ({
    moduleItem: { itemID: entity.itemID * 10 + 1 },
    effectRecord: { name: "tractorBeamCan" },
  }),
};

function buildFleetRecord(canIDs, overrides = {}) {
  const jetcanRecordsByID = {};
  for (const containerID of canIDs) {
    jetcanRecordsByID[String(containerID)] = {
      containerID,
      minerEntityID: 0,
      createdAtMs: NOW - 60_000,
      sealedAtMs: NOW - 30_000,
      tractorStartedAtMs: 0,
      pickupRangeReachedAtMs: 0,
      collectedAtMs: 0,
    };
  }
  return {
    fleetID: 4_343,
    onGridSupport: true,
    minerEntityIDs: [],
    haulerEntityIDs: [HAULER_A, HAULER_B],
    originAnchor: { stationID: 60_003_760, position: { x: 5e9, y: 0, z: 0 } },
    jetcanRecordsByID,
    activeJetcanIDByMinerID: {},
    jetcansCollected: 0,
    jetcanVolumeTransferredM3: 0,
    ...overrides,
  };
}

function claimOf(fleetRecord, containerID) {
  return fleetRecord.jetcanRecordsByID[String(containerID)].claimedByHaulerID || 0;
}

const warps = [];
let restore = [];
test.beforeEach(() => {
  oreCustody.resetLedger();
  const originalController = npcService.getControllerByEntityID;
  const originalWarp = npcService.runtime.warpToPoint;
  npcService.getControllerByEntityID = (entityID) =>
    [HAULER_A, HAULER_B].includes(Number(entityID)) ? { entityID } : null;
  npcService.runtime.warpToPoint = (entityID) => {
    warps.push(Number(entityID));
    return { success: true };
  };
  restore = [
    () => { npcService.getControllerByEntityID = originalController; },
    () => { npcService.runtime.warpToPoint = originalWarp; },
  ];
  warps.length = 0;
});
test.afterEach(() => {
  for (const undo of restore) undo();
});

test("two haulers beside the same cans each take a different one", () => {
  const scene = buildScene([
    buildHauler(HAULER_A),
    buildHauler(HAULER_B),
    buildCan(7_001, 1_000),
    buildCan(7_002, 2_000),
  ]);
  const fleetRecord = buildFleetRecord([7_001, 7_002]);

  processOnGridMiningSupport(scene, fleetRecord, NOW, hooks);

  assert.equal(scene.activations.length, 2, "both haulers put a beam out");
  const targets = scene.activations.map((entry) => entry.targetID);
  assert.equal(new Set(targets).size, 2, "never the same can");
  assert.deepEqual(
    scene.activations.map((entry) => [entry.haulerID, entry.targetID]),
    [[HAULER_A, 7_001], [HAULER_B, 7_002]],
    "the first takes the nearest, the second the nearest left",
  );
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_A);
  assert.equal(claimOf(fleetRecord, 7_002), HAULER_B);
  const states = ensureSupportHaulerStates(fleetRecord);
  assert.equal(states[String(HAULER_A)].tractorModuleID, HAULER_A * 10 + 1);
  assert.equal(states[String(HAULER_B)].tractorModuleID, HAULER_B * 10 + 1);

  // A second tick keeps each claim and fires no beam twice.
  processOnGridMiningSupport(scene, fleetRecord, NOW + 1_000, hooks);
  assert.equal(scene.activations.length, 2);
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_A);
  assert.equal(claimOf(fleetRecord, 7_002), HAULER_B);
});

test("a hauler away delivering does not stop its crewmate collecting", () => {
  const haulerA = buildHauler(HAULER_A);
  fillHold(haulerA);
  const scene = buildScene([
    haulerA,
    buildHauler(HAULER_B),
    buildCan(7_001, 1_000),
  ]);
  const fleetRecord = buildFleetRecord([7_001]);

  processOnGridMiningSupport(scene, fleetRecord, NOW, hooks);

  assert.deepEqual(warps, [HAULER_A], "the full hauler leaves to deliver");
  const states = ensureSupportHaulerStates(fleetRecord);
  assert.equal(states[String(HAULER_A)].state, "delivering");
  assert.equal(fleetRecord.supportHaulerState, "delivering", "the crew summary says so");
  assert.equal(fleetRecord.supportHaulerEntityID, HAULER_A);
  assert.deepEqual(
    scene.activations.map((entry) => [entry.haulerID, entry.targetID]),
    [[HAULER_B, 7_001]],
    "the empty hauler works the can the same tick",
  );

  // The delivery run is still under way when another can is sealed. The
  // crewmate keeps its can, and the new one waits for a free hauler rather
  // than for the delivery.
  haulerA.mode = "WARP";
  scene.add(buildCan(7_002, 500));
  fleetRecord.jetcanRecordsByID["7002"] = {
    containerID: 7_002,
    minerEntityID: 0,
    createdAtMs: NOW,
    sealedAtMs: NOW,
    tractorStartedAtMs: 0,
    pickupRangeReachedAtMs: 0,
    collectedAtMs: 0,
  };
  processOnGridMiningSupport(scene, fleetRecord, NOW + 1_000, hooks);
  assert.equal(states[String(HAULER_A)].state, "delivering");
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_B, "the crewmate kept its can");
  assert.equal(claimOf(fleetRecord, 7_002), 0, "a hauler in warp claims nothing");
});

test("a can is released when its hauler dies, and a crewmate takes it", () => {
  const scene = buildScene([
    buildHauler(HAULER_A),
    buildHauler(HAULER_B, { position: { x: 50_000, y: 0, z: 0 } }),
    buildCan(7_001, 1_000),
  ]);
  const fleetRecord = buildFleetRecord([7_001]);

  processOnGridMiningSupport(scene, fleetRecord, NOW, hooks);
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_A);
  assert.equal(fleetRecord.activeTractorHaulerID, HAULER_A);

  scene.remove(HAULER_A);
  processOnGridMiningSupport(scene, fleetRecord, NOW + 1_000, hooks);

  assert.equal(claimOf(fleetRecord, 7_001), HAULER_B);
  assert.equal(fleetRecord.activeTractorHaulerID, 0, "out of beam range, it closes first");
});

test("a can is released when its hauler leaves to deliver, and a crewmate takes it", () => {
  const haulerA = buildHauler(HAULER_A);
  const scene = buildScene([
    haulerA,
    buildHauler(HAULER_B),
    buildCan(7_001, 1_000),
  ]);
  const fleetRecord = buildFleetRecord([7_001]);

  processOnGridMiningSupport(scene, fleetRecord, NOW, hooks);
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_A);

  fillHold(haulerA);
  processOnGridMiningSupport(scene, fleetRecord, NOW + 1_000, hooks);

  assert.ok(
    scene.deactivations.some((entry) =>
      entry.haulerID === HAULER_A && entry.moduleID === HAULER_A * 10 + 1),
    "the leaving hauler's own beam is the one stopped",
  );
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_B);
  assert.deepEqual(
    scene.activations.map((entry) => [entry.haulerID, entry.targetID]),
    [[HAULER_A, 7_001], [HAULER_B, 7_001]],
  );
});

test("a record saved with one fleet-level hauler state reads as that hauler's", () => {
  const fleetRecord = buildFleetRecord([7_001], {
    supportHaulerState: "delivering",
    supportHaulerEntityID: HAULER_A,
    supportHaulerDeliveryCompleteAtMs: NOW + 5_000,
    supportHaulerArrivalDeadlineAtMs: NOW + 35_000,
    supportHaulerReturnAtMs: 0,
    supportHaulerReturnPosition: { x: 1, y: 2, z: 3 },
    activeTractorCanID: 7_001,
    activeTractorHaulerID: HAULER_B,
    activeTractorModuleID: 55,
  });

  const states = ensureSupportHaulerStates(fleetRecord);

  assert.equal(states[String(HAULER_A)].state, "delivering");
  assert.equal(states[String(HAULER_A)].deliveryCompleteAtMs, NOW + 5_000);
  assert.deepEqual(states[String(HAULER_A)].returnPosition, { x: 1, y: 2, z: 3 });
  assert.equal(states[String(HAULER_B)].tractorCanID, 7_001);
  assert.equal(states[String(HAULER_B)].tractorModuleID, 55);
  assert.equal(claimOf(fleetRecord, 7_001), HAULER_B, "the beam's can stays its hauler's");

  syncLegacySupportHaulerFields(fleetRecord);
  assert.equal(fleetRecord.supportHaulerState, "delivering");
  assert.equal(fleetRecord.supportHaulerEntityID, HAULER_A);
  assert.equal(fleetRecord.activeTractorHaulerID, HAULER_B);
});
