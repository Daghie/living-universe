"use strict";

// b20-flee-drones (spec SPEC-fleeing-worker-no-drones-20261104, FROZEN 04 Nov 2026).
//
// A hauler or miner under fire runs and does not shoot back (owner Q3, 28 Oct 2026), and an
// escape takes its drones in before it goes (owner, 3 Nov 2026). Drones shooting ARE shooting
// back: they give the hull a weapons timer, and the jump or dock that is its way out then waits.
// Owner live b19 log (6NJ8-V 11:48): a Guristas miner flight in a mission jump-back was shot,
// onHit promoted its hulls to nativeCombat, and the traffic launcher sent their drones out.
//
// A: the traffic launcher (syncFlightDroneEngagement) never launches for a worker role
//    (npcEngagementPolicy RUN_WITHOUT_RETURNING_FIRE), escaping or not, and scoops any wing out.
// B: a worker hull that holds the escape lease (flightEscapeUntilMs, scene clock) also has its
//    mining fleet stopped -- the PREPARE step's stopWork -- which recalls the belt-defence and
//    mining drones and takes the fleet out of the belt-defence scan (IPL K5).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createLivingUniverseRuntime } = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const npcEngagementPolicy = require(path.join(repoRoot, "server/src/space/npc/npcEngagementPolicy"));
const world = require("./helpers/livingWorld");

const SYSTEM_ID = 30_000_142;
const HULL_ID = 7_201;
const PLAYER_ID = 9_600;
const NOW_MS = 1_800_000_000_000;
const MINING_FLEET_ID = 77;
const DRONE_BAY = [{ typeID: 2_185, quantity: 2 }, { typeID: 2_454, quantity: 3 }];
const WORKER_ROLES = ["hauler", "market_operator", "manufacturer", "miner", "ice_miner", "shuttle",
  "courier", "mining_support", "salvager"];

function buildDroneRuntime() {
  const launches = [];
  let nextDroneEntityID = 61_000;
  return {
    launches,
    spawnTransientNpcDroneWing(scene, controllerEntity, targetEntity, entries) {
      const droneEntityIDs = entries.flatMap(entry => Array.from({ length: entry.quantity }, () => {
        nextDroneEntityID += 1;
        scene.addStubEntity({ itemID: nextDroneEntityID, kind: "drone", typeID: entry.typeID,
          controllerID: controllerEntity.itemID });
        return nextDroneEntityID;
      }));
      launches.push({ controllerID: controllerEntity.itemID, targetID: targetEntity && targetEntity.itemID });
      return { success: true, droneEntityIDs };
    },
  };
}

function buildNpcService(controllers) {
  return {
    getControllerByEntityID: id => controllers.get(Number(id) || 0) || null,
    setBehaviorOverrides() {},
    wakeNpcController() {},
    destroyNpcControllerByEntityID(id) { controllers.delete(Number(id) || 0); return { success: true }; },
  };
}

// The scene clock is its own: on a restored world it is hours away from the LU runtime clock.
function buildScene(entities, sceneNowMs = NOW_MS) {
  const byID = new Map(entities.map(entity => [entity.itemID, entity]));
  const removed = [];
  const scene = {
    systemID: SYSTEM_ID,
    removed,
    sceneNowMs,
    sessions: new Map(),
    getCurrentSimTimeMs: () => scene.sceneNowMs,
    getEntityByID: id => byID.get(Number(id) || 0) || null,
    getDynamicEntities: () => [...byID.values()],
    addStubEntity(entity) { byID.set(entity.itemID, entity); },
    removeDynamicEntity(id) { removed.push(Number(id) || 0); byID.delete(Number(id) || 0); return { success: true }; },
  };
  return scene;
}

// The mining fleet seam: what the stopWork path calls, and a belt-defence wing that relaunches
// on every think while its fleet is registered and mining -- scanLivingMiningThreat's shape.
function buildMiningOperations(scene) {
  const fleets = new Map([[MINING_FLEET_ID, { fleetID: MINING_FLEET_ID, state: "mining" }]]);
  const ops = {
    fleets,
    cleanups: [],
    beltDefenceLaunches: 0,
    beltDefenceDroneIDs: [],
    getManagedMiningFleet: id => fleets.get(Number(id)) || null,
    finalizeOnGridMiningSupport() { return null; },
    getNpcOreCargoItems() { return []; },
    recallFleetMiningDrones() {},
    cleanupMiningFleetSupport(_scene, fleetID, options) {
      ops.cleanups.push({ fleetID: Number(fleetID), unregister: options && options.unregister === true });
      for (const id of ops.beltDefenceDroneIDs) scene.removeDynamicEntity(id);
      ops.beltDefenceDroneIDs = [];
      if (options && options.unregister) fleets.delete(Number(fleetID));
      return { droneFlightCount: 1 };
    },
    // One mining-fleet think with a belt rat on grid.
    thinkWithBeltRat() {
      const fleet = fleets.get(MINING_FLEET_ID);
      if (!fleet || !["mining", "defending"].includes(fleet.state) || ops.beltDefenceDroneIDs.length) return;
      ops.beltDefenceLaunches += 1;
      const id = 64_000 + ops.beltDefenceLaunches;
      scene.addStubEntity({ itemID: id, kind: "drone", controllerID: HULL_ID });
      ops.beltDefenceDroneIDs.push(id);
      fleet.state = "defending";
    },
  };
  return ops;
}

// One hull of the given role, promoted to nativeCombat and pointed at the player.
function setup({ role = "miner", family = "miner", phase = "duty_live", routeKind = "duty",
  sceneNowMs = NOW_MS, miningFleetID = 0, withMiningOps = false, hull = {} } = {}) {
  const droneRuntime = buildDroneRuntime();
  const controllers = new Map();
  const hullEntity = { itemID: HULL_ID, kind: "ship", nativeNpc: true, systemID: SYSTEM_ID,
    livingUniverseFlightID: "flee-flight", npcRole: role, ...hull };
  const scene = buildScene([hullEntity, { itemID: PLAYER_ID, kind: "ship", ownerID: 4_343 }], sceneNowMs);
  const miningOps = withMiningOps ? buildMiningOperations(scene) : null;
  const universe = createLivingUniverseRuntime({
    droneRuntime,
    npcService: buildNpcService(controllers),
    log: { info() {}, warn() {}, debug() {}, error() {} },
    ...(miningOps ? { miningNpcOperations: miningOps } : {}),
  });
  const actor = world.actor("flee_actor", { role, currentSystemID: SYSTEM_ID, liveEntityID: HULL_ID,
    droneBay: DRONE_BAY });
  const { flight } = world.installUniverse({
    actors: [actor],
    flights: [world.flight("flee-flight", [actor], { family, currentSystemID: SYSTEM_ID, phase, materialized: true,
      routeID: "flee-route", entityIDs: [HULL_ID], leadEntityID: HULL_ID, miningFleetID })],
    runtime: universe,
  });
  // After the world install: installing a world rebuilds the route index.
  if (routeKind) {
    universe._testing.setRouteDefinitionsForTest([{ routeID: "flee-route", kind: routeKind, systemID: SYSTEM_ID,
      systemIDs: [SYSTEM_ID], dutyAnchorID: 1, endpointStationIDs: [100, 100] }]);
  }
  controllers.set(HULL_ID, { entityID: HULL_ID, runtimeKind: "nativeCombat", currentTargetID: PLAYER_ID,
    preferredTargetID: PLAYER_ID });
  const spaceRuntime = { scenes: new Map([[SYSTEM_ID, scene]]) };
  const sweep = (nowMs = NOW_MS) => universe.machines.syncFlightDroneEngagement(spaceRuntime, nowMs);
  return { universe, droneRuntime, controllers, hull: hullEntity, scene, actor, flight, miningOps, sweep };
}

// A traffic wing already out (launched before the rule, or by a hull before it was a worker).
// Recorded as livingDeploymentCondition.recordLaunchedDrones does: entity ID -> type, bay cloned.
function putWingOut(t) {
  const types = { 62_001: 2_185, 62_002: 2_185, 62_003: 2_454 };
  const ids = Object.keys(types).map(Number);
  for (const id of ids) t.scene.addStubEntity({ itemID: id, kind: "drone", typeID: types[id], controllerID: HULL_ID });
  t.actor.liveDroneEntityIDs = [...ids];
  t.actor.launchedDroneTypes = { ...types };
  t.actor.remainingDroneBay = DRONE_BAY.map(row => ({ ...row }));
  return ids;
}

const bayCount = actor => Object.fromEntries((actor.remainingDroneBay || actor.droneBay)
  .map(row => [row.typeID, row.quantity]));

// The escape lease as both worker escapes stamp it: scene clock + 6 s, renewed every pass.
function stampLease(t) { t.hull.flightEscapeUntilMs = t.scene.sceneNowMs + 6_000; }

test("export: RUN_WITHOUT_RETURNING_FIRE is the worker role set, and promoted workers keep their guns off (D1/D3)", () => {
  const roles = npcEngagementPolicy.RUN_WITHOUT_RETURNING_FIRE;
  assert.ok(roles instanceof Set, "npcEngagementPolicy exports the worker role set");
  assert.deepEqual([...roles].sort(), [...WORKER_ROLES].sort());
  for (const role of WORKER_ROLES) {
    assert.equal(npcEngagementPolicy.getPromotionOverrides({ npcRole: role }).autoActivateWeapons, false,
      `${role}: 0 weapon activations at the player`);
  }
});

test("D6: a worker shot by a player while NOT escaping launches 0 traffic drones", () => {
  for (const role of WORKER_ROLES) {
    const t = setup({ role, family: role === "miner" ? "miner" : "freight" });
    for (let i = 0; i < 5; i += 1) t.sweep(NOW_MS + i * 1_000);
    assert.equal(t.droneRuntime.launches.length, 0, `${role}: no traffic drone launch`);
    assert.deepEqual(t.actor.liveDroneEntityIDs || [], []);
  }
});

test("D1: a fleeing miner (mission jump-back lease) scoops its wing on the first sweep and launches 0", () => {
  const t = setup({ role: "miner", phase: "gate_dwell", routeKind: "network" });
  t.flight.missionJourney = { status: "outbound" };
  const ids = putWingOut(t);
  stampLease(t);
  t.sweep(NOW_MS);
  assert.deepEqual([...t.scene.removed].sort(), ids, "every drone is off the grid within the first sweep (< 1 s)");
  assert.deepEqual(t.actor.liveDroneEntityIDs, []);
  for (let i = 1; i <= 10; i += 1) { t.scene.sceneNowMs += 1_000; stampLease(t); t.sweep(NOW_MS + i * 1_000); }
  assert.equal(t.droneRuntime.launches.length, 0, "0 launches for the whole escape");
  assert.equal(t.scene.getDynamicEntities().filter(e => e.kind === "drone").length, 0, "0 drones in space at the jump");
});

test("D2: a hauler flight in a livingFlightEscape jump-back scoops its wing and launches 0", () => {
  const t = setup({ role: "hauler", family: "freight", phase: "gate_dwell", routeKind: "network" });
  const ids = putWingOut(t);
  stampLease(t);
  t.sweep(NOW_MS);
  assert.deepEqual([...t.scene.removed].sort(), ids);
  t.sweep(NOW_MS + 1_000);
  assert.equal(t.droneRuntime.launches.length, 0);
});

test("D4: the escape scoop loses no drone: bay after = bay before the fight minus drones actually killed", () => {
  const kept = setup({ role: "miner", phase: "gate_dwell", routeKind: "network" });
  putWingOut(kept);
  stampLease(kept);
  kept.sweep(NOW_MS);
  assert.deepEqual(bayCount(kept.actor), { 2185: 2, 2454: 3 }, "no drone killed: the whole bay comes back");
  assert.deepEqual(kept.actor.launchedDroneTypes, {});

  const lost = setup({ role: "hauler", family: "freight", phase: "gate_dwell", routeKind: "network" });
  putWingOut(lost);
  lost.scene.removeDynamicEntity(62_002);   // one Hammerhead killed by the player before the escape
  lost.scene.removed.length = 0;
  stampLease(lost);
  lost.sweep(NOW_MS);
  assert.deepEqual(lost.scene.removed.sort(), [62_001, 62_003], "the two survivors are scooped");
  assert.deepEqual(bayCount(lost.actor), { 2185: 1, 2454: 3 }, "bay = before (5) minus the 1 killed");
  assert.equal(lost.scene.getDynamicEntities().filter(e => e.kind === "drone").length, 0, "0 left in space at the jump");
});

test("D3: a scrammed miner (stay) shot again and again launches 0 drones for 60 s", () => {
  const t = setup({ role: "miner" });
  for (let i = 0; i < 60; i += 1) {
    stampLease(t);
    t.controllers.get(HULL_ID).currentTargetID = PLAYER_ID;   // shot again: retargets the player
    t.sweep(NOW_MS + i * 1_000);
    t.scene.sceneNowMs += 1_000;
  }
  assert.equal(t.droneRuntime.launches.length, 0);
});

test("B + K5 / D8: a leased miner's belt-defence drones are scooped and belt defence does not relaunch for 60 s", () => {
  const t = setup({ role: "miner", miningFleetID: MINING_FLEET_ID, withMiningOps: true });
  t.miningOps.thinkWithBeltRat();
  assert.equal(t.miningOps.beltDefenceLaunches, 1, "fixture: a real belt rat brings the belt-defence wing out");
  stampLease(t);                    // the player shoots: the escape stamps its lease
  t.sweep(NOW_MS);
  assert.deepEqual(t.miningOps.cleanups, [{ fleetID: MINING_FLEET_ID, unregister: true }],
    "the PREPARE stopWork runs once: belt-defence + mining drones recalled, fleet out of the scan");
  assert.equal(t.flight.miningFleetID, 0);
  assert.equal(t.scene.getDynamicEntities().filter(e => e.kind === "drone").length, 0, "ALL its drones are scooped");
  for (let i = 1; i <= 60; i += 1) {
    t.scene.sceneNowMs += 1_000;
    stampLease(t);
    t.miningOps.thinkWithBeltRat();
    t.sweep(NOW_MS + i * 1_000);
  }
  assert.equal(t.miningOps.beltDefenceLaunches, 1, "0 belt-defence launches after the scoop");
  assert.equal(t.miningOps.cleanups.length, 1, "once per escape episode, not per sweep");
  assert.equal(t.droneRuntime.launches.length, 0);
});

// IPL 18cdfc64 question: a MISSION-JOURNEY mining wing (livingMissionEscape, mining_expedition) keeps its home
// duty routeID -- miningSiteJourney stores homeRouteID: flight.routeID and no journey/expedition module reassigns
// flight.routeID -- so the stopWork's route.kind === "duty" check holds for it too.
test("D8 journey wing: a leased mining_expedition wing near a rat stops its fleet once; belt defence does not relaunch", () => {
  const t = setup({ role: "miner", phase: "duty_live", miningFleetID: MINING_FLEET_ID, withMiningOps: true });
  t.flight.missionJourney = { ownerID: "mission-1", kind: "mining_expedition", status: "arrived", stage: "holding" };
  t.flight.miningSiteJourney = { ownerID: "cycle-1", homeRouteID: t.flight.routeID, status: "mining" };
  t.flight.lowsecExpedition = { ownerID: "mission-1", status: "mining", minerFlightID: t.flight.flightID };
  t.miningOps.thinkWithBeltRat();
  stampLease(t);                    // livingMissionEscape stamps the lease while the episode is not docked
  for (let i = 0; i < 60; i += 1) {
    t.sweep(NOW_MS + i * 1_000);
    t.scene.sceneNowMs += 1_000;
    stampLease(t);
    t.miningOps.thinkWithBeltRat();
  }
  assert.equal(t.miningOps.cleanups.length, 1, "the journey wing's fleet is stopped once");
  assert.equal(t.miningOps.beltDefenceLaunches, 1, "0 belt-defence relaunches after the scoop");
  assert.equal(t.scene.getDynamicEntities().filter(e => e.kind === "drone").length, 0);
});

test("B on the scene clock: a restored world whose scene clock is 40 h behind the runtime clock still scoops", () => {
  const t = setup({ role: "miner", miningFleetID: MINING_FLEET_ID, withMiningOps: true,
    sceneNowMs: NOW_MS - 40 * 3_600_000 });
  stampLease(t);
  t.sweep(NOW_MS);
  assert.equal(t.miningOps.cleanups.length, 1, "the lease is read on the scene clock it was stamped on");
});

test("C1: a miner NOT escaping keeps its belt-defence wing at a real belt rat", () => {
  const t = setup({ role: "miner", miningFleetID: MINING_FLEET_ID, withMiningOps: true });
  t.miningOps.thinkWithBeltRat();
  t.hull.flightEscapeUntilMs = t.scene.sceneNowMs - 1;   // an expired lease is no escape
  for (let i = 0; i < 5; i += 1) t.sweep(NOW_MS + i * 1_000);
  assert.equal(t.miningOps.cleanups.length, 0);
  assert.equal(t.flight.miningFleetID, MINING_FLEET_ID);
  assert.equal(t.miningOps.beltDefenceDroneIDs.length, 1, "the belt-defence wing stays out");
});

test("a leased worker with no route or no mining fleet is scooped without touching any fleet", () => {
  const t = setup({ role: "hauler", family: "freight", routeKind: null, miningFleetID: MINING_FLEET_ID,
    withMiningOps: true });
  putWingOut(t);
  stampLease(t);
  assert.doesNotThrow(() => t.sweep(NOW_MS));
  assert.equal(t.miningOps.cleanups.length, 0);
  assert.deepEqual(t.actor.liveDroneEntityIDs, []);
});

test("D7: a docked mission escape leaves 0 drones of the flight in space", () => {
  const t = setup({ role: "miner", phase: "gate_dwell", routeKind: "network" });
  const ids = putWingOut(t);
  stampLease(t);
  t.scene.removeDynamicEntity(HULL_ID);   // docked: the hull leaves the scene
  t.scene.removed.length = 0;
  t.sweep(NOW_MS);
  assert.deepEqual([...t.scene.removed].sort(), ids);
  assert.equal(t.scene.getDynamicEntities().filter(e => e.kind === "drone").length, 0);
});

test("C2: a fighting pirate wing still launches its drones at its player target", () => {
  const t = setup({ role: "pirate", family: "pirate", phase: "gate_dwell", routeKind: "network",
    hull: { livingUniversePirate: true } });
  t.sweep(NOW_MS);
  assert.equal(t.droneRuntime.launches.length, 1);
  assert.equal(t.droneRuntime.launches[0].targetID, PLAYER_ID);
});

test("C4: a non-worker hull holding a lease (leaving wing) keeps its drones: the lease scoop is worker roles only", () => {
  const t = setup({ role: "combat", family: "pirate", phase: "gate_dwell", routeKind: "network",
    miningFleetID: MINING_FLEET_ID, withMiningOps: true });
  stampLease(t);
  t.sweep(NOW_MS);
  stampLease(t);
  t.sweep(NOW_MS + 1_000);
  assert.equal(t.droneRuntime.launches.length, 1, "launched once and left out");
  assert.equal(t.scene.removed.length, 0);
  assert.equal(t.miningOps.cleanups.length, 0);
});

test("C5: a scrammed staying fighter wing (no lease) keeps its drones", () => {
  const t = setup({ role: "escort", family: "escort", phase: "gate_dwell", routeKind: "network" });
  for (let i = 0; i < 3; i += 1) t.sweep(NOW_MS + i * 1_000);
  assert.equal(t.droneRuntime.launches.length, 1);
  assert.equal(t.scene.removed.length, 0);
});

// D5 (spec, unchanged behaviour; also livingDroneRecall.test.js W1/W3): the fighter side of an escape.
test("D5 control: a C1 fighter leave still scoops at align, and an escort that fights keeps its drones", () => {
  // A leaving fighter (fighterEscape: combatEscape, no live hunt) whose flight is aligning out.
  const leaving = setup({ role: "combat", family: "pirate", phase: "aligning", routeKind: "network",
    hull: { combatEscape: true } });
  const ids = putWingOut(leaving);
  leaving.sweep(NOW_MS);
  assert.deepEqual(leaving.scene.removed.sort(), ids, "the leave scoops its wing at align");
  assert.deepEqual(bayCount(leaving.actor), { 2185: 2, 2454: 3 }, "no drone lost");
  assert.equal(leaving.droneRuntime.launches.length, 0);

  const escort = setup({ role: "escort", family: "escort", phase: "gate_dwell", routeKind: "network" });
  for (let i = 0; i < 3; i += 1) escort.sweep(NOW_MS + i * 1_000);
  assert.equal(escort.droneRuntime.launches.length, 1, "the fighting escort launches once");
  assert.equal(escort.actor.liveDroneEntityIDs.length, 5, "and keeps its wing out");
  assert.equal(escort.scene.removed.length, 0);
});
