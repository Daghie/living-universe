"use strict";
// An escort's drones never go after the wing it escorts.
//
// Installer D1 (03 Nov 2026, bundle 19 on 7ac4174c): Archangels escorts carrying Warrior II
// launched their drones at their own Angel mining wing; the wing took shield damage, called for
// help on the drone and left. The escort hull holds a follow order on a miner hull, the follow
// order sets the controller's current target to that miner and promotes it to nativeCombat, and
// the traffic drone sweep (syncFlightDroneEngagement) launched at currentTargetID with no enemy
// check. Spec: internal-docs/reviewers/fights/SPEC-escort-drones-own-client-20261103.md.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const ANGEL = 500011;
const WARRIOR_II = 2486;
let nextStageAtMs = 1_800_000_000_000;

// The real population's Angel mining wing and its own escort, dispatched, flown to the site and
// materialized beside a passive pilot. Everything after this is the grid ticking.
function stageAngelWing(t, clock) {
  // Real scenes survive each test; their movement clock cannot run backwards.
  clock.now = Math.max(clock.now, nextStageAtMs);
  nextStageAtMs = clock.now + 3_600_000;
  const space = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const drones = require("../src/services/drone/droneRuntime");
  const ops = require("../src/services/mining/miningNpcOperations");
  const fightLoss = require("../src/space/combat/fightLossRecord");
  t.mock.method(Date, "now", () => clock.now);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space,
    config: { miningMissionsEnabled: true, livingUniversePirateMiningSliceMs: 0 },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [], getPirateMiningShortfalls: () => [],
    },
  });
  const state = universe.plan.buildPopulationPlan(1000, clock.now);
  const pairs = Object.values(state.flights).filter(f => f.homeFactionID === ANGEL && f.pirateMining?.resource === "moon")
    .map(miner => [miner, Object.values(state.flights).find(f => f.pirateMiningEscort &&
      f.homeCorporationID === miner.homeCorporationID && f.currentSystemID === miner.currentSystemID)])
    .filter(([, escort]) => escort);
  assert.ok(pairs.length, "the real population has an Angel mining wing with its own escort");
  const [miner, escort] = pairs[0];
  state.flights = Object.fromEntries([miner, escort].map(f => [f.flightID, f]));
  const actorIDs = new Set([miner, escort].flatMap(f => f.actorIDs));
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([id]) => actorIDs.has(id)));
  universe._testing.setRuntimeStateForTest(state, clock.now);
  const stock = universe.machines.getCorporationStockLedger();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, clock.now).deficits, 0);
  universe.expeditions.dispatchPirates(clock.now);
  assert.equal(miner.lowsecExpedition?.escortFlightID, escort.flightID,
    "the native dispatcher pairs the Angel mining wing with its escort");
  const step = () => {
    clock.now += 60_000;
    for (const f of [miner, escort]) {
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= clock.now && i < 64; i++) {
        require(root + "livingTerritorialPopulation").runFlight(state, f,
          universe.plan.getRouteDefinition(f.routeID), require("../src/space/worldData"),
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
    universe.expeditions.tick(clock.now);
  };
  for (let i = 0; miner.lowsecExpedition.status !== "mining" && i < 1000; i++) step();
  assert.equal(miner.lowsecExpedition.status, "mining", JSON.stringify(miner.lowsecExpedition));
  const scene = space.ensureScene(miner.currentSystemID);
  t.mock.method(scene, "getCurrentSimTimeMs", () => clock.now);
  scene.sessions.set(920000999, { characterID: 920000999 });
  t.mock.method(scene, "broadcastAddBalls", () => {});
  t.after(() => {
    scene.sessions.clear();
    for (const f of [miner, escort]) universe.machines.cleanupPhysicalFlight(f);
    fightLoss._testing.stopSweepTimer();
  });
  step(); step();
  assert.equal(miner.materialized, true, "the passive pilot brings the miner onto the grid");
  assert.equal(escort.materialized, true, "the passive pilot brings its escort onto the grid");
  // D1's escorts carried five Warrior II each. A fresh plan's authored Angel escort has an empty
  // bay until a stock refit fills it, so the played loadout is put back by hand: the sweep reads
  // only the actor's bay.
  for (const id of escort.actorIDs) state.actors[id].droneBay = [{ typeID: WARRIOR_II, quantity: 5 }];
  // Every drone wing the sweep puts into space, with what it was sent at.
  const launches = [];
  const spawn = drones.spawnTransientNpcDroneWing;
  t.mock.method(drones, "spawnTransientNpcDroneWing", (s, controller, target, entries, options) => {
    const result = spawn(s, controller, target, entries, options);
    launches.push({ controllerID: controller?.itemID, targetID: target?.itemID, atMs: clock.now,
      targetFlightID: target?.livingUniverseFlightID || null, success: result?.success === true,
      droneEntityIDs: result?.droneEntityIDs || [], ...(result?.errorMsg ? { errorMsg: result.errorMsg } : {}) });
    return result;
  });
  const losses = [];
  const recordLoss = fightLoss.recordCombatLoss;
  t.mock.method(fightLoss, "recordCombatLoss", loss => { losses.push(loss); return recordLoss(loss); });
  const tick = () => {
    clock.now += 1000;
    universe.expeditions.tick(clock.now);
    ops.tickScene(scene, clock.now, { autoMineEnabled: true });
    require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(scene,
      [...miner.entityIDs, ...escort.entityIDs], clock.now);
    universe.machines.syncFlightDroneEngagement(space, clock.now);
    drones.tickScene(scene, clock.now);
    scene.tick(clock.now);
  };
  return { space, npc, universe, state, miner, escort, scene, launches, losses, tick };
}

const shieldOf = entity => Number(entity?.conditionState?.shieldCharge ?? 1);

function besideEscorts(w, offsetMeters) {
  const hulls = w.escort.entityIDs.map(id => w.scene.getEntityByID(id));
  const center = hulls.reduce((p, hull) => ({ x: p.x + hull.position.x / hulls.length,
    y: p.y + hull.position.y / hulls.length, z: p.z + hull.position.z / hulls.length }), { x: 0, y: 0, z: 0 });
  return { ...center, x: center.x + offsetMeters };
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

test("D1: an Angel escort with Warrior II never sends its drones at its own mining wing", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const minerIDs = [...w.miner.entityIDs], escortIDs = [...w.escort.entityIDs];
  const wingIDs = new Set([...minerIDs, ...escortIDs]);
  const shieldsBefore = minerIDs.map(id => shieldOf(w.scene.getEntityByID(id)));
  const startedAt = clock.now;
  for (let second = 0; second < 90; second++) w.tick();
  const follows = escortIDs.map(id => w.npc.getControllerByEntityID(id)?.manualOrder)
    .filter(order => order?.type === "follow").map(order => order.targetID);
  const droneTargets = w.scene.getDynamicEntities?.().filter(e => e.kind === "drone")
    .map(e => ({ droneID: e.itemID, controllerID: e.controllerID, targetID: e.targetID ?? e.droneTargetID ?? null })) || [];
  const onWing = w.launches.filter(row => row.success && wingIDs.has(row.targetID));
  console.log("D1_EVIDENCE", JSON.stringify({ elapsedMs: clock.now - startedAt,
    minerFlightID: w.miner.flightID, minerEntityIDs: minerIDs,
    escortFlightID: w.escort.flightID, escortEntityIDs: escortIDs, escortFollowTargets: follows,
    launches: w.launches, launchesOnWing: onWing, droneTargets,
    shieldsBefore, shieldsAfter: minerIDs.map(id => shieldOf(w.scene.getEntityByID(id))),
    expedition: w.miner.lowsecExpedition.status, minerPhase: w.miner.phase,
    minerMaterialized: w.miner.materialized, fightLossCount: w.losses.length }));
  assert.equal(clock.now - startedAt, 90_000);
  assert.ok(follows.length > 0 && follows.every(id => minerIDs.includes(id)),
    "the row is real: the escort hulls hold follow orders on the miner hulls");
  assert.deepEqual(onWing, [], "no drone wing is launched at a wing or escort hull");
  assert.deepEqual(minerIDs.map(id => shieldOf(w.scene.getEntityByID(id))), shieldsBefore,
    "no miner hull takes damage");
  assert.equal(w.miner.lowsecExpedition.status, "mining", "the wing does not leave");
  assert.equal(w.miner.materialized, true, "the wing is still on the grid");
  assert.deepEqual(w.losses, [], "no FightLoss is booked");
});

// The control: the fix must not cost the escort its drones in a real fight. A hostile Caldari
// NPC hull shoots a miner; the miner's threat memory is what the escort's protection reads, the escort is
// ordered at the attacker and its drones go out at it inside the existing sweep.
test("D1 control: the same escort's drones launch at a hostile shooting its miner", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const minerIDs = [...w.miner.entityIDs], escortIDs = [...w.escort.entityIDs];
  const victim = w.scene.getEntityByID(minerIDs[0]);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t, w, clock, victim);
  const { hostile } = attacker;
  assert.ok(escortIDs.every(id => distance(hostile.position, w.scene.getEntityByID(id).position) < 10_000),
    "fixture: the real attacker starts inside 10 km of every escort, within their 20 km drone range");
  for (let second = 0; second < 5; second++) w.tick();
  assert.deepEqual(w.launches, [], "nothing launches before the hostile shoots");
  let firstLaunchAt = 0;
  const shotAt = clock.now;
  attacker.start();
  for (let second = 0; second < 30 && !firstLaunchAt; second++) {
    attacker.tick();
    if (w.launches.some(row => row.success)) firstLaunchAt = clock.now;
  }
  attacker.proveDamage();
  console.log("D1_CONTROL_EVIDENCE", JSON.stringify({ hostileID: hostile.itemID, victimID: victim.itemID,
    secondsToLaunch: firstLaunchAt ? (firstLaunchAt - shotAt) / 1000 : null, launches: w.launches,
    escortTargets: escortIDs.map(id => w.npc.getControllerByEntityID(id)?.currentTargetID) }));
  assert.ok(firstLaunchAt, "the escort launches while the hostile is shooting its miner");
  assert.ok(w.launches.filter(row => row.success).every(row => row.targetID === hostile.itemID),
    "every wing goes at the hostile");
  assert.ok(w.launches.every(row => !minerIDs.includes(row.targetID) && !escortIDs.includes(row.targetID)));
});

test("D1 range: an escort retains its real attacker outside drone range and launches once it comes inside 20 km", { skip }, t => {
  const clock = { now: 1_800_000_000_000 };
  const w = stageAngelWing(t, clock);
  const types = require("../src/services/inventory/itemTypeRegistry");
  const rifter = types.listShipTypeIDs().map(x => types.resolveItemByTypeID(x.typeID))
    .find(x => x.name === "Rifter" && x.published);
  const hostile = w.space._testing.buildShipEntityForTesting({ characterID: 0, corporationID: 1000035 }, {
    itemID: 9988400012778, typeID: rifter.typeID, groupID: rifter.groupID, categoryID: 6,
    spaceState: { position: besideEscorts(w, 60_000), mode: "STOP" }, radius: 50 }, w.miner.currentSystemID);
  Object.assign(hostile, { nativeNpc: true, npcEntityType: "npc", corporationID: 1000035, ownerID: 1000035 });
  w.scene.dynamicEntities.set(hostile.itemID, hostile);
  t.after(() => w.scene.dynamicEntities.delete(hostile.itemID));
  const escorts = w.escort.entityIDs.map(id => w.scene.getEntityByID(id));
  const victim = w.scene.getEntityByID(w.miner.entityIDs[0]);
  // Initialize both the entity and its native movement snapshot on this grid.
  // A position-only edit leaves range checks reading the previous motion plan.
  escorts.forEach((h, i) => assert.equal(w.scene.teleportDynamicEntityToPoint(h,
    { ...victim.position, x: victim.position.x + 3000 + i * 1000 }, { direction: { x: 1, y: 0, z: 0 } }).success, true));
  assert.equal(w.scene.teleportDynamicEntityToPoint(hostile, besideEscorts(w, 60_000),
    { direction: { x: 1, y: 0, z: 0 } }).success, true);
  // The sweep uses the controller's current target, falling back to its retained preferred
  // target while acquisition is pending; a drone range refusal must preserve that intent.
  const targetOf = hull => {
    const c = w.npc.getControllerByEntityID(hull.itemID);
    return c.currentTargetID || c.preferredTargetID;
  };
  const rangeOf = hull => require("../src/space/destiny/authority/sceneRangeDecision")
    .getSceneSurfaceDistance(w.scene, hull, hostile, { nowMs: clock.now });
  for (let second = 0; second < 3; second++) {
    // Advance the scene before its combat work, as the server does. The expedition helper's
    // sweep precedes scene.tick and can otherwise sample an unavailable future position.
    clock.now += 1000;
    w.scene.tick(clock.now);
    assert.equal(w.npc.noteNpcIncomingAggression(victim, hostile, clock.now).success, true);
    for (const hull of escorts) assert.equal(w.npc.noteNpcIncomingAggression(hull, hostile, clock.now).success, true);
    w.universe.protection.engage(w.miner, [w.escort], { ownerID: "drone-range-row" }, clock.now);
    w.universe.machines.syncFlightDroneEngagement(w.space, clock.now);
    assert.ok(escorts.every(h => distance(h.position, hostile.position) > 20_000), "attacker still outside drone control range");
    assert.ok(escorts.every(h => Number.isFinite(rangeOf(h)) && rangeOf(h) > 20_000), "real range authority sees the distant attacker");
    console.log("D1_RANGE_TARGETS", JSON.stringify({ second: second + 1, expected: hostile.itemID,
      actual: escorts.map(targetOf), ranges: escorts.map(rangeOf), launches: w.launches }));
    assert.ok(escorts.every(h => targetOf(h) === hostile.itemID),
      "a drone range refusal never clears the escort's combat target");
    assert.equal(w.launches.filter(row => row.success).length, 0, "no drone launches beyond 20 km");
  }
  // R2b approved05Nov18:10: pending control readiness stops before spawn.
  assert.equal(w.launches.length, 0, "the readiness/control gate prevents premature spawn or reservation");
  assert.equal(w.scene.teleportDynamicEntityToPoint(hostile, besideEscorts(w, 3000),
    { direction: { x: 1, y: 0, z: 0 } }).success, true);
  clock.now += 1000;
  w.scene.tick(clock.now);   // The accepted teleport is applied before the first in-range sweep.
  assert.ok(escorts.every(h => distance(h.position, hostile.position) < 20_000));
  const enteredAt = clock.now;
  w.universe.machines.syncFlightDroneEngagement(w.space, clock.now);
  // R2b: real native ticks after final control legality; no lock/order priming.
  while (w.launches.filter(row => row.success).length < escorts.length && clock.now < enteredAt + 7000) {
    clock.now += 1000;
    w.scene.tick(clock.now);
    require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(w.scene, w.escort.entityIDs, clock.now);
    w.universe.machines.syncFlightDroneEngagement(w.space, clock.now);
  }
  const launched = w.launches.filter(row => row.success);
  assert.equal(launched.length, escorts.length, "the next sweep launches every escort's wing inside range");
  assert.ok(launched.every(row => row.atMs >= enteredAt + 600 && row.atMs <= enteredAt + 7000));
  const orderedLaunches = launched.toSorted((a, b) => a.atMs - b.atMs);
  assert.ok(orderedLaunches.slice(1).every((row, index) => row.atMs - orderedLaunches[index].atMs >= 600));
  assert.ok(launched.every(row => row.targetID === hostile.itemID));
  assert.ok(escorts.every(h => targetOf(h) === hostile.itemID));
  console.log("D1_RANGE_EVIDENCE", JSON.stringify({ hostileID: hostile.itemID, launches: w.launches,
    escortTargets: escorts.map(targetOf) }));
});

test.after(() => require("../src/gameStore").shutdown("escort-drones-own-client-world-test"));
