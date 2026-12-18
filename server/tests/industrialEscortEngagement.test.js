"use strict";

// The escort fleet tick: follow the owner, attack what the owner attacks,
// defend the owner when someone comes for them. Runs against the real NPC
// controller registry and the real manual-order plumbing; only the scene is
// faked, because target locks are plain ID lists read off it.
// Must precede every product import (see industrialCombatCrews.test.js).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));
const npcBehaviorLoop = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop"));
const miningOperations = require(path.join(
  repoRoot,
  "server/src/services/mining/miningNpcOperations",
));

// The escort tick reaches the drone runtime through a lazy require, so a stub
// in the module cache is enough to see what it asks for. The real module costs
// half a second and 84 modules to load, which is longer than this whole suite.
const droneRuntimePath = require.resolve(
  path.join(repoRoot, "server/src/services/drone/droneRuntime.js"),
);
const droneLaunches = [];
let nextStubDroneEntityID = 5_000;
require.cache[droneRuntimePath] = {
  id: droneRuntimePath,
  filename: droneRuntimePath,
  loaded: true,
  exports: {
    spawnTransientNpcDroneWing(scene, controllerEntity, targetEntity, entries, options) {
      const droneEntityIDs = (Array.isArray(entries) ? entries : [])
        .flatMap((entry) => Array.from({ length: entry.quantity }, () => {
          nextStubDroneEntityID += 1;
          const droneEntity = {
            itemID: nextStubDroneEntityID,
            kind: "drone",
            typeID: entry.typeID,
            controllerID: controllerEntity.itemID,
            position: { x: 0, y: 0, z: 0 },
          };
          scene.addStubEntity(droneEntity);
          return droneEntity.itemID;
        }));
      droneLaunches.push({
        controllerID: controllerEntity.itemID,
        targetID: targetEntity.itemID,
        entries,
        nowMs: options && options.nowMs,
        droneEntityIDs,
      });
      return { success: true, droneEntityIDs };
    },
  },
};

const {
  tickEscortFleet,
  syncEscortDroneEngagement,
  miningFleetStateByID,
} = miningOperations._testing;

function registerMiningFleetRecord(fleetRecord) {
  miningFleetStateByID.set(fleetRecord.fleetID, fleetRecord);
}

function unregisterMiningFleetRecord(fleetRecord) {
  miningFleetStateByID.delete(fleetRecord.fleetID);
}

const OWNER_CHARACTER_ID = 42;
const OWNER_SHIP_ID = 9_001;
const ESCORT_ENTITY_IDS = [7_000, 7_001, 7_002];

// Guns cycling on a target, which is what the engagement rules read. A lock is
// a separate thing and deliberately means nothing to them.
function firingAt(entity, ...targetIDs) {
  entity.activeModuleEffects = new Map(
    targetIDs.map((targetID, index) => [
      index + 1,
      { moduleID: index + 1, targetID, weaponFamily: "hybridTurret" },
    ]),
  );
  return entity;
}

function buildScene({
  ownerTargets = [],
  ownerTargeters = [],
  ownerFiringAt = [],
  extraEntities = {},
} = {}) {
  const entities = new Map();
  const put = (entity) => entities.set(entity.itemID, entity);
  put(firingAt(
    { itemID: OWNER_SHIP_ID, kind: "ship", ownerID: OWNER_CHARACTER_ID, position: { x: 0, y: 0, z: 0 } },
    ...ownerFiringAt,
  ));
  for (const entityID of ESCORT_ENTITY_IDS) {
    put({ itemID: entityID, kind: "ship", nativeNpc: true, position: { x: 0, y: 0, z: 0 } });
  }
  for (const entity of Object.values(extraEntities)) {
    put(entity);
  }
  return {
    systemID: 7,
    getEntityByID(entityID) {
      return entities.get(Number(entityID) || 0) || null;
    },
    // The grid sweep the engagement rules read. No bubbles in a fake scene, so
    // the whole scene is the neighborhood.
    getDynamicEntities() {
      return [...entities.values()];
    },
    addStubEntity(entity) {
      put(entity);
    },
    removeDynamicEntity(entityID) {
      entities.delete(Number(entityID) || 0);
      return { success: true };
    },
    getTargetsForEntity(entity) {
      return entity && entity.itemID === OWNER_SHIP_ID ? [...ownerTargets] : [];
    },
    getTargetersForEntity(entity) {
      return entity && entity.itemID === OWNER_SHIP_ID ? [...ownerTargeters] : [];
    },
  };
}

function buildRat(itemID, position = { x: 1, y: 0, z: 0 }) {
  return { itemID, kind: "ship", nativeNpc: true, bounty: 15_000, position };
}

function registerEscortControllers() {
  for (const entityID of ESCORT_ENTITY_IDS) {
    npcRegistry.unregisterController(entityID);
    npcRegistry.registerController({
      entityID,
      systemID: 7,
      runtimeKind: "nativeCombat",
      operatorKind: "industrial_hireling",
    });
  }
}

function buildFleetRecord(overrides = {}) {
  return {
    fleetID: 501,
    fleetKind: "escort",
    state: "escorting",
    targetShipID: OWNER_SHIP_ID,
    createdByCharacterID: OWNER_CHARACTER_ID,
    combatEntityIDs: [...ESCORT_ENTITY_IDS],
    minerEntityIDs: [...ESCORT_ENTITY_IDS],
    haulerEntityIDs: [],
    ...overrides,
  };
}

function manualOrders() {
  return ESCORT_ENTITY_IDS.map(
    (entityID) => npcRegistry.getControllerByEntityID(entityID).manualOrder,
  );
}

test("with nothing hostile around, every escort follows the owner, weapons cold", () => {
  registerEscortControllers();
  const scene = buildScene();
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow");
    assert.equal(order.targetID, OWNER_SHIP_ID);
    // A follow order makes the followed ship the controller's target; the one
    // ship an escort must never shoot is the owner it follows.
    assert.equal(order.allowWeapons, false);
  }
});

test("the wing attacks what the owner is shooting", () => {
  registerEscortControllers();
  const rat = buildRat(8_100);
  const scene = buildScene({
    ownerFiringAt: [rat.itemID],
    extraEntities: { rat },
  });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, rat.itemID);
    assert.equal(order.allowWeapons, true);
  }
});

test("a lock the owner has not fired on is not an engagement", () => {
  registerEscortControllers();
  // A player locks things they have no intention of shooting: a wreck's
  // neighbor, a ship they are identifying, a hauler they are hailing. A wing
  // that opens fire on a lock picks the fight for them.
  const bystander = {
    itemID: 8_150, kind: "ship", nativeNpc: true, position: { x: 1, y: 0, z: 0 },
  };
  const scene = buildScene({
    ownerTargets: [bystander.itemID],
    ownerTargeters: [bystander.itemID],
    extraEntities: { bystander },
  });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow");
    assert.equal(order.targetID, OWNER_SHIP_ID);
    assert.equal(order.allowWeapons, false);
  }
});

test("the wing attacks what the owner's drones are shooting", () => {
  registerEscortControllers();
  // Half the ships in the game do their damage this way. A wing that only
  // reads gun cycles sits idle beside a drone boat.
  const rat = buildRat(8_100);
  const ownDrone = {
    itemID: 8_300,
    kind: "drone",
    ownerID: OWNER_CHARACTER_ID,
    controllerID: OWNER_SHIP_ID,
    droneCombat: { targetID: rat.itemID },
    position: { x: 1, y: 0, z: 0 },
  };
  const scene = buildScene({ extraEntities: { rat, ownDrone } });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, rat.itemID);
  }
});

test("defending the owner outranks the owner's own target", () => {
  registerEscortControllers();
  const rat = buildRat(8_100);
  const attacker = firingAt(
    { itemID: 8_200, kind: "ship", nativeNpc: true, bounty: 15_000, position: { x: 2, y: 0, z: 0 } },
    OWNER_SHIP_ID,
  );
  const scene = buildScene({
    ownerFiringAt: [rat.itemID],
    extraEntities: { rat, attacker },
  });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, attacker.itemID, "the owner's attacker comes first");
  }
});

test("the owner's own possessions are never engagement targets", () => {
  registerEscortControllers();
  // The owner shooting their own drone (or a wing member appearing in the
  // targeter list) must not read as hostility.
  const ownDrone = {
    itemID: 8_300, kind: "drone", ownerID: OWNER_CHARACTER_ID, position: { x: 1, y: 0, z: 0 },
  };
  const scene = buildScene({
    ownerFiringAt: [ownDrone.itemID],
    ownerTargeters: [ESCORT_ENTITY_IDS[0]],
    extraEntities: { ownDrone },
  });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow");
    assert.equal(order.targetID, OWNER_SHIP_ID);
  }
});

test("with nothing else to do the wing clears rats off the grid", () => {
  registerEscortControllers();
  const nearRat = buildRat(8_100, { x: 12_000, y: 0, z: 0 });
  const farRat = buildRat(8_101, { x: 40_000, y: 0, z: 0 });
  const scene = buildScene({ extraEntities: { farRat, nearRat } });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, nearRat.itemID, "the nearest rat to the employer");
  }
});

test("a rat across the grid does not pull the wing off its employer", () => {
  registerEscortControllers();
  // An engaged hull holds an orbit on its target, so a fight picked 300 km out
  // is a wing that has left the ship it is paid to guard.
  const rat = buildRat(8_100, { x: 300_000, y: 0, z: 0 });
  const scene = buildScene({ extraEntities: { rat } });
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow");
    assert.equal(order.targetID, OWNER_SHIP_ID);
  }
});

test("a bounty is not a target: another hired crew is left alone", () => {
  registerEscortControllers();
  // Hireling hulls carry bounties like rats do. Shooting the mining crew its
  // employer is also paying for would be the wing's worst possible reading of
  // "any rat on the grid".
  const crewHull = buildRat(8_400, { x: 5_000, y: 0, z: 0 });
  const crewFleetRecord = {
    fleetID: 777,
    fleetKind: "mining",
    minerEntityIDs: [crewHull.itemID],
    haulerEntityIDs: [],
  };
  registerMiningFleetRecord(crewFleetRecord);
  try {
    const scene = buildScene({ extraEntities: { crewHull } });
    tickEscortFleet(scene, buildFleetRecord(), 1_000);
    for (const order of manualOrders()) {
      assert.equal(order.type, "follow");
      assert.equal(order.targetID, OWNER_SHIP_ID);
    }
  } finally {
    unregisterMiningFleetRecord(crewFleetRecord);
  }
});

test("aggression against the wing itself is answered", () => {
  registerEscortControllers();
  const aggressor = { itemID: 8_400, kind: "ship", nativeNpc: true, position: { x: 3, y: 0, z: 0 } };
  const scene = buildScene({ extraEntities: { aggressor } });
  // A rat shot escort 7000 moments ago; the damage hook recorded it on the
  // controller, the same signal mining defense reads.
  const controller = npcRegistry.getControllerByEntityID(ESCORT_ENTITY_IDS[0]);
  controller.lastAggressorID = aggressor.itemID;
  controller.lastAggressedAtMs = 900;
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, aggressor.itemID);
  }
});

// ---------------------------------------------------------------------------
// Drones. The escort Moa carries three lights because its 200mm railguns
// cannot hit a frigate at an orbit -- 0.3% by the game's own turret formula.
// ---------------------------------------------------------------------------

function armWithDroneFlight(scene, {
  droneTypeID = 2_466,
  launchCount = 3,
  targetSizeClasses = ["frigate", "destroyer"],
  entityIDs = [ESCORT_ENTITY_IDS[0]],
} = {}) {
  for (const entityID of entityIDs) {
    const entity = scene.getEntityByID(entityID);
    entity.droneBay = [{ typeID: droneTypeID, quantity: launchCount, role: "defense" }];
    entity.defenseFlights = [{
      flightID: "test_light",
      droneTypeID,
      launchCount,
      priority: 10,
      targetSizeClasses,
    }];
  }
}

test("an engaged wing puts the doctrine's drone flight on its target", () => {
  registerEscortControllers();
  droneLaunches.length = 0;
  // Radius, not group name: the isolated test store has no item types, and a
  // 40 m hull reads as a frigate either way.
  const rat = { ...buildRat(8_100), radius: 40 };
  const scene = buildScene({ ownerFiringAt: [rat.itemID], extraEntities: { rat } });
  armWithDroneFlight(scene);
  const fleetRecord = buildFleetRecord();

  tickEscortFleet(scene, fleetRecord, 1_000);
  assert.equal(droneLaunches.length, 1, "only the hull with a bay launches");
  assert.deepEqual(droneLaunches[0].entries, [{ typeID: 2_466, quantity: 3 }]);
  assert.equal(droneLaunches[0].controllerID, ESCORT_ENTITY_IDS[0]);
  assert.equal(droneLaunches[0].targetID, rat.itemID);

  // Drones already in space are left alone.
  tickEscortFleet(scene, fleetRecord, 2_000);
  assert.equal(droneLaunches.length, 1, "a flight is not relaunched every think");
});

test("drones follow the wing onto its next target, and come in when the fight ends", () => {
  registerEscortControllers();
  droneLaunches.length = 0;
  const rat = { ...buildRat(8_100), radius: 40 };
  const nextRat = { ...buildRat(8_101, { x: 2_000, y: 0, z: 0 }), radius: 40 };
  const scene = buildScene({
    ownerFiringAt: [rat.itemID],
    extraEntities: { rat, nextRat },
  });
  armWithDroneFlight(scene);
  const fleetRecord = buildFleetRecord();
  tickEscortFleet(scene, fleetRecord, 1_000);
  const firstFlight = droneLaunches[0];
  assert.ok(firstFlight);

  // The employer switches guns to the other rat. Retargeting a transient NPC
  // flight in place is not on offer, so the old drones go and a new flight
  // launches on the new target.
  const owner = scene.getEntityByID(OWNER_SHIP_ID);
  firingAt(owner, nextRat.itemID);
  tickEscortFleet(scene, fleetRecord, 2_000);
  assert.equal(droneLaunches.length, 2);
  assert.equal(droneLaunches[1].targetID, nextRat.itemID);
  for (const droneEntityID of firstFlight.droneEntityIDs) {
    assert.equal(scene.getEntityByID(droneEntityID), null, "the first flight left the grid");
  }

  // Fight over: nothing hostile, nothing to shoot, no drones in space.
  firingAt(owner);
  scene.removeDynamicEntity(rat.itemID);
  scene.removeDynamicEntity(nextRat.itemID);
  tickEscortFleet(scene, fleetRecord, 3_000);
  for (const droneEntityID of droneLaunches[1].droneEntityIDs) {
    assert.equal(scene.getEntityByID(droneEntityID), null);
  }
  assert.deepEqual(fleetRecord.escortDroneEntityIDsByControllerID, {});
});

test("a hull with no flight for the target's size just shoots", () => {
  registerEscortControllers();
  droneLaunches.length = 0;
  // A battleship-class rat: the guns are 80% to hit it, and the light flight
  // the doctrine authored is for frigates and destroyers.
  const rat = { ...buildRat(8_100), radius: 500 };
  const scene = buildScene({ ownerFiringAt: [rat.itemID], extraEntities: { rat } });
  armWithDroneFlight(scene);
  const fleetRecord = buildFleetRecord();
  tickEscortFleet(scene, fleetRecord, 1_000);
  assert.equal(droneLaunches.length, 0);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, rat.itemID);
  }
});

test("a wing whose employer left the grid takes its drones with it", () => {
  registerEscortControllers();
  droneLaunches.length = 0;
  const rat = { ...buildRat(8_100), radius: 40 };
  const scene = buildScene({ ownerFiringAt: [rat.itemID], extraEntities: { rat } });
  armWithDroneFlight(scene);
  const fleetRecord = buildFleetRecord();
  tickEscortFleet(scene, fleetRecord, 1_000);
  const flight = droneLaunches[0];
  assert.ok(flight);

  scene.removeDynamicEntity(OWNER_SHIP_ID);
  tickEscortFleet(scene, fleetRecord, 2_000);
  for (const droneEntityID of flight.droneEntityIDs) {
    assert.equal(
      scene.getEntityByID(droneEntityID), null,
      "drones left behind on a grid have nothing flying them",
    );
  }
});

test("no drone bay, no launch, and no error", () => {
  registerEscortControllers();
  droneLaunches.length = 0;
  const rat = { ...buildRat(8_100), radius: 40 };
  const scene = buildScene({ ownerFiringAt: [rat.itemID], extraEntities: { rat } });
  const fleetRecord = buildFleetRecord();
  const result = syncEscortDroneEngagement(scene, fleetRecord, rat, 1_000);
  assert.equal(result.launched, 0);
  assert.equal(droneLaunches.length, 0);
});

test("a manual attack order lets an NPC escort engage an NPC rat, and only that rat", () => {
  // The behavior loop's friendly-fire gate blocks NPC-vs-NPC combat outright.
  // A manual attack order is a server-side operator's explicit intent -- a
  // hired escort's engagement order -- and must open the gate for exactly the
  // ordered target, nothing else.
  const { isFriendlyCombatTarget } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", npcEntityType: "npc" };
  const rat = { itemID: 8_100, kind: "ship", npcEntityType: "npc" };
  const bystander = { itemID: 8_101, kind: "ship", npcEntityType: "npc" };

  npcRegistry.unregisterController(escort.itemID);
  npcRegistry.registerController({
    entityID: escort.itemID,
    systemID: 7,
    runtimeKind: "nativeCombat",
    operatorKind: "industrial_hireling",
  });
  assert.equal(
    isFriendlyCombatTarget(escort, rat), true,
    "without an order, NPC-vs-NPC stays friendly",
  );

  const controller = npcRegistry.getControllerByEntityID(escort.itemID);
  controller.manualOrder = { type: "attack", targetID: rat.itemID };
  assert.equal(
    isFriendlyCombatTarget(escort, rat), false,
    "the ordered target is a legitimate combat target",
  );
  assert.equal(
    isFriendlyCombatTarget(escort, bystander), true,
    "the order opens the gate for the ordered target only",
  );
  npcRegistry.unregisterController(escort.itemID);
});

// ---------------------------------------------------------------------------
// The behavior loop's half of it: what a warp-follow order decides. The warp
// itself needs the live scene registry and is not exercised here -- only the
// decision that precedes it.
// ---------------------------------------------------------------------------

const AU_METERS = 149_597_870_700;

function buildFollowOrder(overrides = {}) {
  return {
    type: "follow",
    targetID: OWNER_SHIP_ID,
    movementMode: "follow",
    followRangeMeters: 2_500,
    warpFollowRangeMeters: 150_000,
    ...overrides,
  };
}

test("a follower inside its warp range stays sublight", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  const owner = { itemID: OWNER_SHIP_ID, kind: "ship", position: { x: 60_000, y: 0, z: 0 } };
  assert.equal(
    resolveManualFollowWarpDestination(escort, buildFollowOrder(), owner),
    null,
    "60 km is a burn, not a warp",
  );
});

test("a follower warps to where its employer is going, not where they were", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  const owner = {
    itemID: OWNER_SHIP_ID,
    kind: "ship",
    mode: "WARP",
    position: { x: 5_000, y: 0, z: 0 },
    // 261028: a warp is a Ball in mode WARP whose goto point (targetPoint) is
    // the destination; there is no warpState.
    targetPoint: { x: 30 * AU_METERS, y: 0, z: 0 },
  };
  const destination = resolveManualFollowWarpDestination(escort, buildFollowOrder(), owner);
  assert.ok(destination, "an employer 30 AU out is a warp");
  // Within a formation spread of the employer's destination -- following the
  // hole they left behind would land the wing 30 AU from the fight.
  const offsetMeters = Math.hypot(
    destination.x - (30 * AU_METERS),
    destination.y,
    destination.z,
  );
  assert.ok(
    offsetMeters > 0 && offsetMeters < 10_000,
    `expected a formation offset, got ${offsetMeters} m`,
  );
});

test("an aligning employer is not a departing one", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  // Aligning to a celestial points `targetPoint` at the celestial while the
  // ship is still on the grid. Reading that as a destination sent the wing 30
  // AU away before its employer had committed to anything.
  const aligningOwner = {
    itemID: OWNER_SHIP_ID,
    kind: "ship",
    mode: "GOTO",
    position: { x: 5_000, y: 0, z: 0 },
    targetPoint: { x: 30 * AU_METERS, y: 0, z: 0 },
  };
  assert.equal(
    resolveManualFollowWarpDestination(escort, buildFollowOrder(), aligningOwner),
    null,
  );

  // The same ship one keypress later: committed to the warp, not yet moving.
  // 261028: WarpTo puts the Ball in mode WARP at once (aligning, with a
  // negative effectStamp); there is no pendingWarp.
  const departingOwner = {
    ...aligningOwner,
    mode: "WARP",
    effectStamp: -1,
  };
  assert.ok(
    resolveManualFollowWarpDestination(escort, buildFollowOrder(), departingOwner),
    "a committed warp is a departure the wing leaves with",
  );
});

test("a wing left behind on the grid still warps to its employer", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  // Employer 30 AU out, sublight, going nowhere: a hull that missed the warp
  // has to be able to catch up.
  const owner = {
    itemID: OWNER_SHIP_ID,
    kind: "ship",
    mode: "STOP",
    position: { x: 30 * AU_METERS, y: 0, z: 0 },
    targetPoint: { x: 30 * AU_METERS, y: 0, z: 0 },
  };
  const destination = resolveManualFollowWarpDestination(escort, buildFollowOrder(), owner);
  assert.ok(destination);
  assert.ok(
    Math.hypot(destination.x - (30 * AU_METERS), destination.y, destination.z) < 10_000,
  );
});

test("a wing warping to one point lands as a formation, not a stack", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const owner = {
    itemID: OWNER_SHIP_ID,
    kind: "ship",
    position: { x: 30 * AU_METERS, y: 0, z: 0 },
  };
  const destinations = ESCORT_ENTITY_IDS.map((entityID) => (
    resolveManualFollowWarpDestination(
      { itemID: entityID, kind: "ship", position: { x: 0, y: 0, z: 0 } },
      buildFollowOrder(),
      owner,
    )
  ));
  assert.ok(destinations.every(Boolean));
  const distinct = new Set(destinations.map((point) => JSON.stringify(point)));
  assert.equal(distinct.size, ESCORT_ENTITY_IDS.length, "no two hulls share a coordinate");
  // The offset is derived from itemID, so a hull keeps its slot across ticks.
  assert.deepEqual(
    resolveManualFollowWarpDestination(
      { itemID: ESCORT_ENTITY_IDS[0], kind: "ship", position: { x: 0, y: 0, z: 0 } },
      buildFollowOrder(),
      owner,
    ),
    destinations[0],
  );
});

test("an order without a warp-follow range never warps", () => {
  const { resolveManualFollowWarpDestination } = npcBehaviorLoop.__testing;
  const escort = { itemID: 7_000, kind: "ship", position: { x: 0, y: 0, z: 0 } };
  const owner = {
    itemID: OWNER_SHIP_ID,
    kind: "ship",
    position: { x: 30 * AU_METERS, y: 0, z: 0 },
  };
  assert.equal(
    resolveManualFollowWarpDestination(
      escort,
      buildFollowOrder({ warpFollowRangeMeters: 0 }),
      owner,
    ),
    null,
    "every other NPC in the game keeps its old behavior",
  );
  assert.equal(
    resolveManualFollowWarpDestination(
      escort,
      buildFollowOrder({ type: "attack" }),
      owner,
    ),
    null,
    "chasing a target across the system is not a follow order's job",
  );
});

test("a hull already in warp is left alone", () => {
  const { isEntityWarping } = npcBehaviorLoop.__testing;
  assert.equal(isEntityWarping({ mode: "WARP" }), true);
  // Committed but not yet moving still counts: a movement command issued now
  // cancels the warp before it starts. 261028: that is mode WARP with a
  // negative effectStamp, not a pendingWarp flag.
  assert.equal(isEntityWarping({ mode: "WARP", effectStamp: -2 }), true);
  assert.equal(isEntityWarping({ mode: "STOP" }), false);
});

test("a follow order licences the wing to warp; an attack order does not", () => {
  registerEscortControllers();
  const scene = buildScene();
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow");
    assert.ok(
      order.warpFollowRangeMeters > 0,
      "sublight follow cannot close a warp; the order has to permit one",
    );
  }

  const rat = buildRat(8_100);
  const engagedScene = buildScene({
    ownerFiringAt: [rat.itemID],
    extraEntities: { rat },
  });
  tickEscortFleet(engagedScene, buildFleetRecord(), 2_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "attack");
    assert.equal(
      order.warpFollowRangeMeters, 0,
      "a hull holding an orbit on a target has nothing to warp after",
    );
  }
});

test("an employer entering warp ends the engagement", () => {
  registerEscortControllers();
  const rat = buildRat(8_100);
  const attacker = firingAt(
    { itemID: 8_200, kind: "ship", nativeNpc: true, bounty: 15_000, position: { x: 2, y: 0, z: 0 } },
    OWNER_SHIP_ID,
  );
  const scene = buildScene({
    ownerFiringAt: [rat.itemID],
    extraEntities: { rat, attacker },
  });
  // The owner is leaving. Staying to finish a fight the ship they are paid to
  // guard has already left is how a wing gets stranded behind its contract.
  const owner = scene.getEntityByID(OWNER_SHIP_ID);
  owner.mode = "WARP";
  owner.targetPoint = { x: 400_000_000, y: 0, z: 0 };

  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  for (const order of manualOrders()) {
    assert.equal(order.type, "follow", "the employer outranks the target");
    assert.equal(order.targetID, OWNER_SHIP_ID);
    assert.ok(order.warpFollowRangeMeters > 0);
  }
});

test("when the owner's ship leaves the grid, orders are cleared", () => {
  registerEscortControllers();
  const scene = buildScene();
  tickEscortFleet(scene, buildFleetRecord(), 1_000);
  // Owner warps off: their ship no longer resolves in this scene.
  const emptyScene = {
    ...scene,
    getEntityByID(entityID) {
      return Number(entityID) === OWNER_SHIP_ID ? null : scene.getEntityByID(entityID);
    },
  };
  tickEscortFleet(emptyScene, buildFleetRecord(), 2_000);
  for (const order of manualOrders()) {
    assert.equal(order, null);
  }
});
