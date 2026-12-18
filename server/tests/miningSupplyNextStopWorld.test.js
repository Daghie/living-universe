"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";

test("an empire home wing finishes, unloads and takes a rare-ore order at its next stop", { skip: reference.available ? false : reference.reason }, async t => {
  const space = require("../src/space/runtime");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("ISOLATED_NEXT_STOP_MARKET_CALL"); } } });
  const runtime = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger,
    livingEconomyRuntime: economy, spaceRuntime: space, config: { miningMissionsEnabled: true } });
  let clock = 1_792_000_000_000;
  const population = runtime.plan.buildPopulationPlan(1000, clock);
  runtime._testing.setRuntimeStateForTest(population, clock);
  ledger.factionAccess.configure(population);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(population, clock).deficits, 0);
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, clock);
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, clock);
  const { isUpperMiningWing } = require("../src/_secondary/miningMissions/miningOrderOwnership");
  const flight = Object.values(population.flights).find(f => f.family === "miner" && f.homeFactionID === 500001 &&
    !f.pirateMining && isUpperMiningWing(f) && runtime.plan.getRouteDefinition(f.routeID)?.kind === "duty");
  assert.ok(flight);
  const route = runtime.plan.getRouteDefinition(flight.routeID);
  const summary = () => runtime.missions.listMinerFlightSummaries().filter(f => f.flightID === flight.flightID);
  // Other wings model the busy home crews reported by the investigation. Only
  // the selected wing is advanced; none is granted ore or moved to serve a test.
  for (const other of Object.values(population.flights)) if (other.family === "miner" && other !== flight &&
      other.homeFactionID === flight.homeFactionID) other.phase = "duty";
  try {
    for (let step = 0; step < 30 && flight.phase !== "duty"; step++) {
      clock = Math.max(clock + 60000, flight.nextTransitionAtMs || clock);
      runtime.machines.runScheduledFlights(space, clock, 10000);
    }
    assert.equal(flight.phase, "duty");
    assert.ok(flight.miningManifest);
    const originalCycle = flight.miningManifest.cycleID;
    const originalType = flight.missionTypeID;
    const { createMiningMissionStore } = require("../src/_secondary/miningMissions/miningMissionStore");
    const store = createMiningMissionStore();
    const { createMiningMissionFleetAdapter } = require("../src/_secondary/miningMissions/miningMissionFleetAdapter");
    const adapter = createMiningMissionFleetAdapter({ livingUniverse: { missions: { ...runtime.missions,
      listMinerFlightSummaries: summary } } });
    const intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
    const authority = require("../src/_secondary/miningMissions/miningMissionAuthority").createMiningMissionAuthority({
      store, minerFleet: adapter, clock: () => 0,
      resourceIntelligence: { systemsForResourceType: (id, family) => intelligence.systemsForResourceType(id, family) } });
    const rare = policy.mining.shortages.find(row => row.factionID === 500001 && row.oreTypeID === 19);
    assert.ok(rare && rare.shortage > 300, "Spodumain uses whole-wing sizing rather than the old 300 units");
    const request = authority.requestMission({ corporationID: flight.homeCorporationID, factionID: flight.homeFactionID,
      stationID: rare.stationID, destinationSystemID: rare.systemID, typeID: rare.oreTypeID, resourceFamily: "ore",
      requestedUnits: rare.shortage, reason: "manufacturing-material-requirement", nowMs: clock });
    assert.equal(request.success, true, request.errorMsg);
    const missionID = request.data.missionID;
    authority.tick({ nowMs: clock + 1 });
    assert.equal(store.getMission(missionID).nextStopFlightID, flight.flightID);
    assert.equal(flight.miningManifest.cycleID, originalCycle);
    assert.equal(flight.missionTypeID, originalType, "the current trip is not redirected to rare ore");
    for (let step = 0; step < 60 && flight.phase !== "docked"; step++) {
      clock = Math.max(clock + 60000, flight.nextTransitionAtMs || clock);
      runtime.machines.runScheduledFlights(space, clock, 10000);
    }
    assert.equal(flight.phase, "docked", JSON.stringify({ reason: flight.lastTransitionReason,
      error: flight.miningManifest?.lastError, journey: flight.missionJourney?.status,
      hold: runtime.machines.sumFlightMiningHolds(flight), completedAtMs: flight.miningManifest?.completedAtMs,
      transition: flight.miningSiteTransition, siteJourney: flight.miningSiteJourney,
      estimate: flight.miningManifest?.virtualEstimate, accounted: flight.miningManifest?.virtualAccountedMs,
      pilots: flight.actorIDs.map(id => {
        const actor = population.actors[id], fitted = require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(actor);
        return { role: actor.role, capacity: require(root + "livingMiningDuty").miningHoldCapacityM3(fitted, fitted.cargoCapacityM3),
          hold: runtime.machines.getActorMiningHold(actor) };
      }) }));
    const manifest = structuredClone(flight.miningManifest), deposit = state.miningDeposits[manifest.depositID];
    assert.ok(deposit && deposit.ore.length > 0, "the ordinary trip really mined and unloaded");
    assert.equal(runtime.machines.sumFlightMiningHolds(flight).length, 0);
    const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...port, ledger });
    await economy._testing.processPendingMiningDeposits(population, new Map(), clock + 1, null, supply.adjustStocks);
    assert.equal(deposit.status, "delivered", deposit.lastError);
    const delivered = structuredClone(deposit.ore);
    const universeStore = require(root + "livingUniverseState");
    assert.equal(universeStore.writeState(population, { force: true, fullRewrite: true }).success, true);
    assert.equal(universeStore.flushDurably().success, true);
    assert.equal(universeStore.readState().flights[flight.flightID].miningOrderNextStop.missionID, missionID,
      "the booking survives the production split-store write/read");
    clock = Math.max(clock + 60000, flight.nextTransitionAtMs);
    runtime.machines.tickVirtual(space, route, flight, clock);
    assert.equal(flight.phase, "docked", "the home duty waits after its deposit instead of leaving again");
    authority.tick({ nowMs: clock + 1 });
    const mission = store.getMission(missionID);
    assert.equal(mission.phase, "assigned", mission.lastError);
    assert.equal(mission.flightID, flight.flightID);
    assert.equal(flight.lowsecExpedition.typeID, 19);
    assert.deepEqual(deposit.ore, delivered, "rare-order assignment preserves the home deposit's exact receipt");
    assert.equal(flight.miningOrderNextStop, undefined);
    t.diagnostic(JSON.stringify({ factionID: 500001, flightID: flight.flightID, ordinaryDeposit: deposit.depositID,
      homeOre: delivered, rareUnits: rare.shortage, rareSystem: mission.systemID, phase: flight.lowsecExpedition.status }));
  } finally { space._testing.clearScenes(); }
});
