"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

test("R1: a materialized Guristas mining wing never launches at its own real escort", { skip }, t => {
  const space = require("../src/space/runtime");
  const npc = require("../src/space/npc/npcService");
  const drones = require("../src/services/drone/droneRuntime");
  const ops = require("../src/services/mining/miningNpcOperations");
  const fightLoss = require("../src/space/combat/fightLossRecord");
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space,
    config: { miningMissionsEnabled: true },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
    },
  });
  const state = universe.plan.buildPopulationPlan(1000, now);
  const miner = Object.values(state.flights).find(f =>
    f.homeFactionID === 500010 && f.pirateMining?.resource === "moon");
  assert.ok(miner, "the real population contains a Guristas moon-mining wing");
  const escort = Object.values(state.flights).find(f => f.pirateMiningEscort &&
    f.homeCorporationID === miner.homeCorporationID && f.currentSystemID === miner.currentSystemID);
  assert.ok(escort, "its authored Guristas escort is based with the miner");
  // Exercise only these two real wings, retaining the native routes, actors, fits and territory.
  state.flights = Object.fromEntries([miner, escort].map(f => [f.flightID, f]));
  const actorIDs = new Set([miner, escort].flatMap(f => f.actorIDs));
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([id]) => actorIDs.has(id)));
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  universe.expeditions.dispatchPirates(now);
  assert.equal(miner.lowsecExpedition?.escortFlightID, escort.flightID,
    "the native dispatcher pairs the real mining and escort wings");
  const step = () => {
    now += 60_000;
    for (const f of [miner, escort]) {
      for (let i = 0; f.missionJourney && f.nextTransitionAtMs <= now && i < 64; i++) {
        require(root + "livingTerritorialPopulation").runFlight(state, f,
          universe.plan.getRouteDefinition(f.routeID), require("../src/space/worldData"),
          f.nextTransitionAtMs, () => universe.journeys.tick(space, f, f.nextTransitionAtMs), () => false);
      }
    }
    universe.expeditions.tick(now);
  };
  for (let i = 0; miner.lowsecExpedition.status !== "mining" && i < 1000; i++) step();
  assert.equal(miner.lowsecExpedition.status, "mining", JSON.stringify(miner.lowsecExpedition));
  const scene = space.ensureScene(miner.currentSystemID);
  t.mock.method(scene, "getCurrentSimTimeMs", () => now);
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
  assert.equal(escort.currentSystemID, miner.currentSystemID);
  const minerIDs = [...miner.entityIDs], escortIDs = [...escort.entityIDs];
  const minerHulls = minerIDs.map(id => scene.getEntityByID(id));
  const escortHulls = escortIDs.map(id => scene.getEntityByID(id));
  assert.ok(minerHulls.every(e => e?.warFactionID === 500010));
  assert.ok(escortHulls.every(e => e?.warFactionID === 500010));
  assert.ok(escortHulls.every(e => npc.getControllerByEntityID(e.itemID)?.operatorKind !== "asteroidBeltRat"));
  const fleet = ops.getManagedMiningFleet(miner.miningFleetID,
    { operatorKind: "living_universe", operatorID: miner.flightID });
  assert.ok(fleet, "native expedition materialization registers the mining fleet");
  assert.equal(fleet.state, "mining");
  const launches = [], losses = [];
  const launch = drones.launchManagedTransientNpcDroneFlight;
  t.mock.method(drones, "launchManagedTransientNpcDroneFlight", (s, controller, flight, options = {}) => {
    const result = launch(s, controller, flight, options);
    launches.push({ controllerID: controller.itemID, controllerRole: controller.npcRole,
      controllerFlightID: controller.livingUniverseFlightID,
      targetID: options.targetEntity?.itemID, targetRole: options.targetEntity?.npcRole,
      targetFlightID: options.targetEntity?.livingUniverseFlightID,
      task: options.task || "combat", success: result.success, droneEntityIDs: result.droneEntityIDs || [] });
    return result;
  });
  const recordLoss = fightLoss.recordCombatLoss;
  t.mock.method(fightLoss, "recordCombatLoss", loss => { losses.push(loss); return recordLoss(loss); });
  const actorLosses = escort.actorIDs.map(id => Number(state.actors[id].losses) || 0);
  const startedAt = now;
  for (let second = 0; second < 60; second++) {
    now += 1000;
    ops.tickScene(scene, now, { autoMineEnabled: true });
    require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(scene, [...minerIDs, ...escortIDs], now);
    drones.tickScene(scene, now);
    scene.tick(now);
  }
  const combatLaunches = launches.filter(row => row.task === "combat" && row.success);
  console.log("R1_EVIDENCE", JSON.stringify({ elapsedMs: now - startedAt,
    minerFlightID: miner.flightID, minerEntityIDs: minerIDs,
    escortFlightID: escort.flightID, escortEntityIDs: escortIDs,
    launches, minerControlledEscortAttacks: combatLaunches.filter(row =>
      minerIDs.includes(row.controllerID) && escortIDs.includes(row.targetID)),
    fleetState: fleet.state, responseTargetID: fleet.responseTargetID,
    lostEscortEntityIDs: escortIDs.filter(id => !scene.getEntityByID(id)), fightLossCount: losses.length }));
  assert.equal(now - startedAt, 60_000);
  assert.deepEqual(launches, [], "no drone flight may launch at the passive wing's own escort");
  assert.equal(fleet.state, "mining");
  assert.equal(Number(fleet.responseTargetID) || 0, 0);
  assert.ok(escortIDs.every(id => scene.getEntityByID(id)), "every escort hull survives");
  assert.deepEqual(escort.actorIDs.map(id => Number(state.actors[id].losses) || 0), actorLosses);
  assert.deepEqual(losses, [], "no FightLoss is booked");
});

test.after(() => require("../src/gameStore").shutdown("miner-own-escort-world-test"));
