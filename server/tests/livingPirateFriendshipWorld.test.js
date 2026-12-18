"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

// SPEC-pirate-friendship-ongrid-20261103 rows W1 / W2 (owner rule of 02 Nov 2026). A real Angel Cartel mining wing
// and its real escort reach their site through the native expedition; on the grid the escort's hulls are then
// re-employed as another LU pirate wing (Guristas: a friend; Blood Raiders: hostile to all) for 3 sim minutes.
const GURISTAS = { corporationID: 1000127, factionID: 500010 };
const BLOOD_RAIDERS = { corporationID: 1000134, factionID: 500012 };

function angelMinersBeside(t, other) {
  const space = require("../src/space/runtime");
  const drones = require("../src/services/drone/droneRuntime");
  const ops = require("../src/services/mining/miningNpcOperations");
  const fightLoss = require("../src/space/combat/fightLossRecord");
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space,
    config: { miningMissionsEnabled: true, livingUniversePirateMiningSliceMs: 0 },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false,
      shouldHoldReplacementFlight: () => false, shouldHoldMiningFlight: () => false,
      notifyStationArrival() {}, getLowsecMiningShortfalls: () => [],
    },
  });
  const state = universe.plan.buildPopulationPlan(1000, now);
  const miner = Object.values(state.flights).find(f =>
    f.homeFactionID === 500011 && f.pirateMining?.resource === "moon");
  assert.ok(miner, "the real population contains an Angel Cartel moon-mining wing");
  const escort = Object.values(state.flights).find(f => f.pirateMiningEscort &&
    f.homeCorporationID === miner.homeCorporationID && f.currentSystemID === miner.currentSystemID);
  assert.ok(escort, "its authored Angel escort is based with the miner");
  state.flights = Object.fromEntries([miner, escort].map(f => [f.flightID, f]));
  const actorIDs = new Set([miner, escort].flatMap(f => f.actorIDs));
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([id]) => actorIDs.has(id)));
  universe._testing.setRuntimeStateForTest(state, now);
  const stock = universe.machines.getCorporationStockLedger();
  stock.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).deficits, 0);
  universe.expeditions.dispatchPirates(now);
  assert.equal(miner.lowsecExpedition?.escortFlightID, escort.flightID);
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
  assert.equal(miner.materialized, true);
  assert.equal(escort.materialized, true);
  const minerIDs = [...miner.entityIDs], otherIDs = [...escort.entityIDs];
  const hulls = ids => ids.map(id => scene.getEntityByID(id)).filter(Boolean);
  // Re-employ the second wing: flight, actors and hulls read the other faction's corporation.
  escort.homeCorporationID = other.corporationID;
  escort.homeFactionID = other.factionID;
  for (const id of escort.actorIDs) Object.assign(state.actors[id], other);
  for (const e of hulls(otherIDs)) Object.assign(e, { corporationID: other.corporationID, warFactionID: other.factionID });
  const fleet = ops.getManagedMiningFleet(miner.miningFleetID,
    { operatorKind: "living_universe", operatorID: miner.flightID });
  assert.ok(fleet);
  assert.equal(fleet.state, "mining");
  const launches = [], locks = [];
  const launch = drones.launchManagedTransientNpcDroneFlight;
  t.mock.method(drones, "launchManagedTransientNpcDroneFlight", (s, controller, flight, options = {}) => {
    const result = launch(s, controller, flight, options);
    launches.push({ controllerID: controller.itemID, targetID: options.targetEntity?.itemID,
      task: options.task || "combat", success: result.success });
    return result;
  });
  const condition = ids => hulls(ids).map(e => JSON.stringify(e.conditionState || {}));
  const before = { miners: condition(minerIDs), other: condition(otherIDs) };
  for (let second = 0; second < 180; second++) {
    now += 1000;
    ops.tickScene(scene, now, { autoMineEnabled: true });
    require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(scene, [...minerIDs, ...otherIDs], now);
    drones.tickScene(scene, now);
    scene.tick(now);
    for (const e of hulls([...minerIDs, ...otherIDs])) {
      for (const targetID of scene.getTargetsForEntity(e) || []) {
        const id = Number(targetID?.itemID ?? targetID);
        if (minerIDs.includes(e.itemID) ? otherIDs.includes(id) : minerIDs.includes(id)) locks.push([e.itemID, id]);
      }
    }
  }
  return { fleet, minerIDs, otherIDs, launches, locks, before, after: { miners: condition(minerIDs), other: condition(otherIDs) } };
}

test("W1: an Angel mining wing and a Guristas LU wing share a grid for 3 sim minutes without a lock, shot or drone", { skip }, t => {
  const r = angelMinersBeside(t, GURISTAS);
  console.log("W1_EVIDENCE", JSON.stringify({ launches: r.launches, locks: r.locks.length, fleetState: r.fleet.state }));
  assert.deepEqual(r.launches.filter(row => row.task === "combat"), [], "the miners launch no defence drones");
  assert.deepEqual(r.locks, [], "no lock either way");
  assert.deepEqual(r.after, r.before, "no damage either way");
  assert.equal(r.fleet.state, "mining");
});

test("W2 control: the same grid with a Blood Raiders LU wing: the miners defend", { skip }, t => {
  const r = angelMinersBeside(t, BLOOD_RAIDERS);
  console.log("W2_EVIDENCE", JSON.stringify({ launches: r.launches, locks: r.locks.length, fleetState: r.fleet.state }));
  assert.ok(r.launches.some(row => row.task === "combat" && r.otherIDs.includes(row.targetID)),
    "the miners launch defence drones at the Blood Raiders hulls");
});

test.after(() => require("../src/gameStore").shutdown("pirate-friendship-world-test"));
