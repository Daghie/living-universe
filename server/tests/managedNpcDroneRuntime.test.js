"use strict";

// The managed NPC drone lane, in the fast lane.
//
// These seven functions were called by the mining crew's drone defence and the industrial
// hireling's dematerialise path for months and defined nowhere, so every managed crew's
// `typeof` guard failed and every crew ran away instead of fighting. What follows is the
// half nothing had ever executed.
//
// The stock ledger's shape is not invented here either. verifyIndustrialHirelingContracts.js
// defines a fake of these three functions inline and drives a whole
// materialise/lose/stand-down/restart cycle through it; these cases hold the real ones to
// that fake's behaviour, so the two halves cannot drift apart silently.
//
// `space/runtime` is stubbed in the require cache before droneRuntime loads, so this stays in
// the fast lane: it is the one dependency that would drag a real scene in, and all the managed
// lane wants from it is a spawner. The stub goes in *after* helpers/testEnv, because testEnv
// refuses to run once anything under server/src is in the cache -- and a planted cache entry
// counts.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const HOBGOBLIN_TYPE_ID = 2454;
const RAT_TYPE_ID = 23334;
const BARGE_TYPE_ID = 22544;

let nextSpawnedItemID = 900_000;
const runtimePath = require.resolve(path.join(__dirname, "../src/space/runtime"));
require.cache[runtimePath] = {
  id: runtimePath,
  filename: runtimePath,
  loaded: true,
  exports: {
    spawnDynamicShip(systemID, descriptor) {
      nextSpawnedItemID += 1;
      const entity = {
        ...descriptor,
        itemID: nextSpawnedItemID,
        systemID,
        position: { x: 0, y: 0, z: 0 },
        ...(descriptor.spaceState || {}),
      };
      activeScene.entities.set(entity.itemID, entity);
      return { success: true, data: { entity } };
    },
  },
};

const droneRuntime = require(path.join(__dirname, "../src/services/drone/droneRuntime"));
const {
  clearManagedNpcDroneState,
  getManagedDroneLedger,
  listManagedFlightsForController,
} = droneRuntime._testing;

let activeScene = null;

function createScene() {
  const entities = new Map();
  const scene = {
    systemID: 30000142,
    simTimeMs: 0,
    entities,
    droneEntityIDs: new Set(),
    removed: [],
    getEntityByID(entityID) {
      return entities.get(Number(entityID)) || null;
    },
    removeDynamicEntity(entityID) {
      scene.removed.push(Number(entityID));
      entities.delete(Number(entityID));
      scene.droneEntityIDs.delete(Number(entityID));
      return true;
    },
    broadcastAddBalls() {},
    // Everything assignDroneCombatTask reaches for once a drone is on the grid. None of it is
    // under test here -- the drone's movement and destiny plumbing is the player lane's, and
    // this file is about which drones exist and who owns them.
    orbitShipEntity() { return { success: true }; },
    stopShipEntity() { return { success: true }; },
    getCurrentSimTimeMs() { return scene.simTimeMs; },
    getCurrentDestinyStamp() { return 1; },
    flushDirectDestinyNotificationBatchIfIdle() {},
    broadcastSpecialFx() {},
    buildModeUpdates() { return []; },
    sendRemoveBallsToSession() {},
    getAllVisibleEntities() { return [...entities.values()]; },
    clearOutgoingTargetLocksExcept() {},
    resolveDungeonInstanceVisibilityForSession() { return true; },
  };
  return scene;
}

function createController(itemID = 71_001, droneBay = [{ typeID: HOBGOBLIN_TYPE_ID, quantity: 5 }]) {
  return {
    itemID,
    typeID: BARGE_TYPE_ID,
    kind: "ship",
    nativeNpc: true,
    ownerID: 0,
    npcPilotCharacterID: 2_120_000_001,
    radius: 100,
    position: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    governedDroneBay: droneBay,
  };
}

function createRat(itemID = 99_001) {
  return {
    itemID,
    typeID: RAT_TYPE_ID,
    kind: "ship",
    nativeNpc: true,
    mode: "STOP",
    radius: 40,
    position: { x: 3_000, y: 0, z: 0 },
    // hasDamageableHealth reads these off the entity, not off the type. A rat without them is
    // not a legal drone target and every launch refuses.
    shieldCapacity: 400,
    armorHP: 400,
    structureHP: 400,
    conditionState: { shieldCharge: 1, armorDamage: 0, damage: 0 },
  };
}

function setUp() {
  clearManagedNpcDroneState();
  activeScene = createScene();
  const controller = createController();
  const rat = createRat();
  activeScene.entities.set(controller.itemID, controller);
  activeScene.entities.set(rat.itemID, rat);
  return { scene: activeScene, controller, rat };
}

const FLIGHT_OF_FIVE = { droneTypeID: HOBGOBLIN_TYPE_ID, launchCount: 5 };

test("a launch puts drones on the grid and takes them out of the bay", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const result = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene,
    controller,
    FLIGHT_OF_FIVE,
    { targetEntity: rat, nowMs: 1_000, ownerKind: "managed_industrial_mining_fleet", ownerID: 71 },
  );
  assert.equal(result.success, true);
  assert.equal(result.launchedCount, 5);
  assert.ok(result.flightID);
  // The mining side reads launchResult.stock straight into the contract, so it must be there
  // on the launch result itself and not only behind the callback.
  assert.deepEqual(result.stock.countByStatus, { available: 0, deployed: 5, lost: 0 });
  assert.equal(result.stock.units.every((unit) => unit.deployedFlightID === result.flightID), true);
  assert.equal(result.droneEntityIDs.length, 5);
  for (const droneEntityID of result.droneEntityIDs) {
    const drone = scene.getEntityByID(droneEntityID);
    assert.ok(drone, "launched drone is not on the grid");
    assert.equal(drone.transientNpcDrone, true);
    assert.equal(drone.controllerID, controller.itemID);
  }
});

test("a bay of five will not fly six, and an empty bay refuses outright", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const first = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );
  assert.equal(first.launchedCount, 5);
  const second = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_001 },
  );
  assert.equal(second.success, false);
  assert.equal(second.errorMsg, "NPC_DRONE_STOCK_EXHAUSTED");

  const bayless = createController(71_009, []);
  scene.entities.set(bayless.itemID, bayless);
  const nothingToLaunch = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, bayless, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_002 },
  );
  assert.equal(nothingToLaunch.success, false);
  assert.equal(nothingToLaunch.errorMsg, "NPC_DRONE_STOCK_NOT_FOUND");
});

test("a recall brings the drones home and the units back to available", { skip }, () => {
  const { scene, controller, rat } = setUp();
  let closedFlightID = "";
  const launched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE,
    {
      targetEntity: rat,
      nowMs: 1_000,
      onFlightClosed(event) { closedFlightID = event.flightID; },
    },
  );
  const recalled = droneRuntime.recallManagedTransientNpcDroneFlight(
    scene, controller, { flightID: launched.flightID, reason: "threat_clear" },
  );
  assert.equal(recalled.success, true);
  assert.equal(recalled.data.recalledCount, 5);
  assert.equal(closedFlightID, launched.flightID);
  assert.deepEqual(recalled.data.stock.countByStatus, { available: 5, deployed: 0, lost: 0 });
  assert.equal(scene.removed.length, 5);
  assert.equal(listManagedFlightsForController(controller.itemID).length, 0);
  // Recalled, so the bay is full again and the same flight can go back out.
  const relaunched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 2_000 },
  );
  assert.equal(relaunched.launchedCount, 5);
});

test("a drone that leaves the grid is a drone that died, and the loss is reported once", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const losses = [];
  const stockEvents = [];
  const launched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE,
    {
      targetEntity: rat,
      nowMs: 1_000,
      onDroneLost(event) { losses.push(event); },
      onStockChanged(event) { stockEvents.push(event); },
    },
  );
  scene.entities.delete(launched.droneEntityIDs[0]);
  scene.entities.delete(launched.droneEntityIDs[1]);

  const engaged = droneRuntime.engageManagedTransientNpcDroneFlight(
    scene, controller, rat, { flightID: launched.flightID, nowMs: 1_500 },
  );
  assert.equal(engaged.success, true);
  assert.equal(engaged.engagedCount, 3);
  assert.equal(losses.length, 1);
  assert.equal(losses[0].lostCount, 2);
  const lossEvent = stockEvents.find((event) => event.outcome === "lost");
  assert.ok(lossEvent, "no stock event carried the loss");
  assert.deepEqual(lossEvent.stock.countByStatus, { available: 0, deployed: 3, lost: 2 });

  // A second engage finds nothing new to mourn.
  droneRuntime.engageManagedTransientNpcDroneFlight(
    scene, controller, rat, { flightID: launched.flightID, nowMs: 1_600 },
  );
  assert.equal(losses.length, 1);

  // A lost unit is not resurrected by bringing the survivors home.
  const recalled = droneRuntime.recallManagedTransientNpcDroneFlight(
    scene, controller, { flightID: launched.flightID },
  );
  assert.deepEqual(recalled.data.stock.countByStatus, { available: 3, deployed: 0, lost: 2 });
});

test("a flight whose every drone is gone closes itself rather than reporting an engagement", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const launched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );
  for (const droneEntityID of launched.droneEntityIDs) {
    scene.entities.delete(droneEntityID);
  }
  const engaged = droneRuntime.engageManagedTransientNpcDroneFlight(
    scene, controller, rat, { flightID: launched.flightID, nowMs: 1_500 },
  );
  // maintainManagedFleetDroneDefense counts a failure here as DEFENSE_FLIGHT_MISSING and
  // retreats the fleet, which is the right answer once the whole flight is dead.
  assert.equal(engaged.success, false);
  assert.equal(engaged.errorMsg, "NPC_DRONE_FLIGHT_EMPTY");
  assert.equal(listManagedFlightsForController(controller.itemID).length, 0);
  assert.deepEqual(
    getManagedDroneLedger(controller.itemID).countByStatus,
    { available: 0, deployed: 0, lost: 5 },
  );
});

test("engaging an unknown flight, or a target with no health, refuses without touching stock", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const launched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );
  assert.equal(
    droneRuntime.engageManagedTransientNpcDroneFlight(
      scene, controller, rat, { flightID: "npc-drone-flight:nobody:1" },
    ).errorMsg,
    "NPC_DRONE_FLIGHT_NOT_FOUND",
  );
  // A flight belongs to its controller; another hull cannot fly it.
  const stranger = createController(71_077);
  assert.equal(
    droneRuntime.engageManagedTransientNpcDroneFlight(
      scene, stranger, rat, { flightID: launched.flightID },
    ).errorMsg,
    "NPC_DRONE_FLIGHT_NOT_FOUND",
  );
  assert.equal(
    droneRuntime.engageManagedTransientNpcDroneFlight(
      scene, controller, { itemID: 5, typeID: 0 }, { flightID: launched.flightID },
    ).errorMsg,
    "NPC_DRONE_ENGAGE_TARGET_INVALID",
  );
  assert.deepEqual(
    getManagedDroneLedger(controller.itemID).countByStatus,
    { available: 0, deployed: 5, lost: 0 },
  );
});

test("cleanup closes every flight a controller has, and takes a bare entity ID", { skip }, () => {
  const { scene, controller, rat } = setUp();
  // Two hulls of a crew, one flight each. Cleanup is per controller, so the second must survive
  // the first being cleaned up -- recallManagedFleetDefensiveDrones walks a whole fleet.
  const second = createController(71_002);
  scene.entities.set(second.itemID, second);
  droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );
  droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, second, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );

  // The mining side passes `controllerEntity || entityID`, so a hull already off the grid
  // arrives here as a number.
  const cleaned = droneRuntime.cleanupManagedTransientNpcDroneFlightsForController(
    scene, controller.itemID, { reason: "recall" },
  );
  assert.equal(cleaned.success, true);
  assert.equal(cleaned.data.closedCount, 1);
  assert.equal(listManagedFlightsForController(controller.itemID).length, 0);
  assert.equal(listManagedFlightsForController(second.itemID).length, 1);
  assert.deepEqual(
    getManagedDroneLedger(controller.itemID).countByStatus,
    { available: 5, deployed: 0, lost: 0 },
  );
});

test("export initializes a ledger from the governed drone bay, in the shape the contract stores", { skip }, () => {
  const { scene, controller } = setUp();
  const missing = droneRuntime.exportManagedNpcDroneStock(scene, controller);
  assert.equal(missing.success, false);
  // industrialHirelingRuntime.persistFleetManagedDroneStock matches on this substring to mean
  // "this hull has no stock, move on to the next one" rather than failing the stand-down.
  assert.ok(missing.errorMsg.includes("DRONE_STOCK_NOT_FOUND"));

  const initialized = droneRuntime.exportManagedNpcDroneStock(scene, controller, {
    initialize: true,
    nowMs: 5_000,
    stockID: "industrial-hireling:8700000000000001",
  });
  assert.equal(initialized.success, true);
  const stock = initialized.data.stock;
  assert.equal(stock.schemaVersion, 1);
  assert.equal(stock.stockID, "industrial-hireling:8700000000000001");
  assert.equal(stock.systemID, scene.systemID);
  assert.equal(stock.controllerID, controller.itemID);
  assert.equal(stock.controllerTypeID, BARGE_TYPE_ID);
  assert.deepEqual(stock.countByStatus, { available: 5, deployed: 0, lost: 0 });
  assert.deepEqual(stock.units[0], {
    unitIndex: 0,
    unitID: `${HOBGOBLIN_TYPE_ID}:1`,
    typeID: HOBGOBLIN_TYPE_ID,
    status: "available",
    deployedFlightID: "",
    deployedAtMs: 0,
    lostAtMs: 0,
    lossReason: "",
  });
  assert.equal(
    stock.definitionSignature,
    stock.units.map((unit) => `${unit.unitID}=${unit.typeID}`).join("|"),
  );
  // A snapshot is a copy: mutating it must not reach back into the ledger.
  stock.units[0].status = "lost";
  assert.equal(getManagedDroneLedger(controller.itemID).units[0].status, "available");
});

test("import re-homes a snapshot, keeps losses and returns deployed drones to the bay", { skip }, () => {
  const { scene, controller } = setUp();
  const snapshot = {
    schemaVersion: 1,
    stockID: "industrial-hireling:old",
    systemID: 30000001,
    controllerID: 5_555,
    controllerTypeID: 1,
    createdAtMs: 10,
    updatedAtMs: 20,
    countByStatus: { available: 0, deployed: 1, lost: 1 },
    units: [
      {
        unitIndex: 0,
        unitID: `${HOBGOBLIN_TYPE_ID}:1`,
        typeID: HOBGOBLIN_TYPE_ID,
        status: "lost",
        deployedFlightID: "",
        deployedAtMs: 0,
        lostAtMs: 15,
        lossReason: "destroyed",
      },
      {
        unitIndex: 1,
        unitID: `${HOBGOBLIN_TYPE_ID}:2`,
        typeID: HOBGOBLIN_TYPE_ID,
        status: "deployed",
        deployedFlightID: "flight:survivor",
        deployedAtMs: 18,
        lostAtMs: 0,
        lossReason: "",
      },
    ],
  };
  const imported = droneRuntime.importManagedNpcDroneStock(scene, controller, snapshot, {
    nowMs: 6_000,
    stockID: "industrial-hireling:new",
  });
  assert.equal(imported.success, true);
  const stock = imported.data.stock;
  assert.equal(stock.stockID, "industrial-hireling:new");
  assert.equal(stock.controllerID, controller.itemID);
  assert.equal(stock.controllerTypeID, BARGE_TYPE_ID);
  assert.equal(stock.systemID, scene.systemID);
  assert.equal(stock.createdAtMs, 10);
  // A drone in space when the crew went virtual was never destroyed; it comes back in the bay.
  assert.deepEqual(stock.countByStatus, { available: 1, deployed: 0, lost: 1 });
  assert.equal(stock.units[1].deployedFlightID, "");
  assert.equal(stock.units[0].lossReason, "destroyed");
  assert.equal(stock.units[0].lostAtMs, 15);

  assert.equal(
    droneRuntime.importManagedNpcDroneStock(scene, controller, { units: "no" }).errorMsg,
    "NPC_DRONE_STOCK_INVALID_SNAPSHOT",
  );
});

test("forget hands back a final snapshot, recalls what is still flying, and drops the ledger", { skip }, () => {
  const { scene, controller, rat } = setUp();
  droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, { droneTypeID: HOBGOBLIN_TYPE_ID, launchCount: 3 },
    { targetEntity: rat, nowMs: 1_000 },
  );
  const forgotten = droneRuntime.forgetManagedNpcDroneStock(scene, controller, {
    force: true,
    outcome: "recalled",
    reason: "industrial-hireling-dematerialized",
    broadcast: false,
    nowMs: 7_000,
  });
  assert.equal(forgotten.success, true);
  assert.deepEqual(forgotten.data.countByStatus ?? forgotten.data.stock.countByStatus, {
    available: 5,
    deployed: 0,
    lost: 0,
  });
  assert.equal(scene.removed.length, 3);
  assert.equal(getManagedDroneLedger(controller.itemID), null);
  assert.equal(listManagedFlightsForController(controller.itemID).length, 0);
  // Forgetting twice is an error, not a silent success: the caller persists what it is handed.
  assert.equal(
    droneRuntime.forgetManagedNpcDroneStock(scene, controller).errorMsg,
    "NPC_DRONE_STOCK_NOT_FOUND",
  );
});

test("a stand-down and a rematerialise carry the bay across, losses included", { skip }, () => {
  const { scene, controller, rat } = setUp();
  const launched = droneRuntime.launchManagedTransientNpcDroneFlight(
    scene, controller, FLIGHT_OF_FIVE, { targetEntity: rat, nowMs: 1_000 },
  );
  scene.entities.delete(launched.droneEntityIDs[0]);
  droneRuntime.engageManagedTransientNpcDroneFlight(
    scene, controller, rat, { flightID: launched.flightID, nowMs: 1_500 },
  );
  const persisted = droneRuntime.forgetManagedNpcDroneStock(scene, controller, {
    nowMs: 2_000,
  }).data.stock;
  assert.deepEqual(persisted.countByStatus, { available: 4, deployed: 0, lost: 1 });

  // The crew comes back as a different hull entity with a different item ID, which is exactly
  // what a rematerialise is.
  clearManagedNpcDroneState();
  const rebuiltScene = createScene();
  activeScene = rebuiltScene;
  const rebuiltController = createController(81_001);
  rebuiltScene.entities.set(rebuiltController.itemID, rebuiltController);
  const imported = droneRuntime.importManagedNpcDroneStock(
    rebuiltScene, rebuiltController, persisted, { nowMs: 3_000 },
  );
  assert.deepEqual(imported.data.stock.countByStatus, { available: 4, deployed: 0, lost: 1 });

  // Four left in the bay, so a flight of five flies four.
  const rat2 = createRat(99_002);
  rebuiltScene.entities.set(rat2.itemID, rat2);
  const relaunched = droneRuntime.launchManagedTransientNpcDroneFlight(
    rebuiltScene, rebuiltController, FLIGHT_OF_FIVE, { targetEntity: rat2, nowMs: 3_100 },
  );
  assert.equal(relaunched.success, true);
  assert.equal(relaunched.launchedCount, 4);
});
