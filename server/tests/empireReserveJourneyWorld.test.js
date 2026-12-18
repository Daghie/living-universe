"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";

test("four empire Veldspar orders retain their booked wing after its ordinary deposit and deliver real mined ore", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const space = require("../src/space/runtime");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  let marketCalls = 0;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("ISOLATED_RESERVE_MARKET_CALL"); } } });
  const runtime = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger,
    livingEconomyRuntime: economy, spaceRuntime: space, config: { miningMissionsEnabled: true } });
  let clock = 1792000000000;
  const population = runtime.plan.buildPopulationPlan(1000, clock);
  runtime._testing.setRuntimeStateForTest(population, clock);
  ledger.factionAccess.configure(population);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(population, clock).deficits, 0);
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, clock);
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, clock);
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...port, ledger });
  const store = require("../src/_secondary/miningMissions/miningMissionStore").createMiningMissionStore();
  const intelligence = require("../src/services/mining/miningResourceIntelligence").getDefaultResourceIntelligenceService();
  const offGrid = require("../src/services/mining/miningOffGridCycle");
  const { createMiningMissionFleetAdapter } = require("../src/_secondary/miningMissions/miningMissionFleetAdapter");
  const adapter = createMiningMissionFleetAdapter({ livingUniverse: { missions: runtime.missions },
    listOffGridMineables: query => offGrid.listOffGridMineables(query) });
  const authority = require("../src/_secondary/miningMissions/miningMissionAuthority").createMiningMissionAuthority({
    store, minerFleet: adapter, clock: () => 0,
    resourceIntelligence: { systemsForResourceType: (id, family) => intelligence.systemsForResourceType(id, family) } });
  async function settle() {
    await economy._testing.processPendingMiningDeposits(population, new Map(), clock + 1, null, supply.adjustStocks);
  }
  function advance(flight) {
    clock = Math.max(clock + 60000, flight.nextTransitionAtMs || clock);
    const route = runtime.plan.getRouteDefinition(flight.routeID);
    assert.equal(require(root + "livingTerritorialPopulation").runFlight(population, flight, route,
      require("../src/space/worldData"), clock,
      () => { runtime.machines.tickVirtual(space, route, flight, clock); return true; }, () => false), true,
      `${flight.flightID}: ${flight.lastTransitionReason}`);
  }
  try {
    for (const factionID of [500001, 500002, 500003, 500004]) {
      const want = policy.mining.shortages.find(row => row.factionID === factionID && row.oreTypeID === 1230);
      assert.ok(want && want.shortage === 60000);
      const flight = Object.values(population.flights).find(f => f.family === "miner" && f.homeFactionID === factionID &&
        f.operationalBaseStationID === want.stationID && runtime.plan.getRouteDefinition(f.routeID)?.kind === "duty");
      assert.ok(flight);
      for (let step = 0; step < 100 && flight.phase !== "duty"; step++) advance(flight);
      assert.equal(flight.phase, "duty");
      const oldCycle = flight.miningManifest.cycleID;
      const requested = authority.requestMission({ corporationID: flight.homeCorporationID, factionID,
        stationID: want.stationID, destinationSystemID: want.systemID, typeID: 1230, requestedUnits: 60000,
        resourceFamily: "ore", reason: "manufacturing-material-requirement", nowMs: clock });
      assert.equal(requested.success, true, requested.errorMsg);
      const missionID = requested.data.missionID;
      for (const other of Object.values(population.flights)) if (other !== flight &&
          other.family === "miner" && other.operationalBaseStationID === want.stationID)
        other.missionID = "fixture-other-work";
      authority.tick({ nowMs: clock + 1 });
      for (let pass = 1; !store.getMission(missionID).nextStopFlightID && pass < 10; pass++)
        authority.tick({ nowMs: clock + pass * 30000 + 1 });
      assert.equal(store.getMission(missionID).nextStopFlightID, flight.flightID);
      for (let step = 0; step < 150 && flight.phase !== "docked"; step++) advance(flight);
      assert.equal(flight.phase, "docked");
      await settle();
      const oldDeposit = structuredClone(state.miningDeposits[flight.miningManifest.depositID]);
      assert.equal(oldDeposit.status, "delivered");
      assert.equal(flight.miningManifest.cycleID, oldCycle);
      const before = ledger.factionResources.available(factionID, 1230, want.stationID);
      authority.tick({ nowMs: clock + 2 });
      const assigned = store.getMission(missionID);
      assert.equal(assigned.phase, "assigned", assigned.lastError);
      assert.equal(assigned.flightID, flight.flightID);
      authority.tick({ nowMs: clock + 3 });
      assert.equal(store.getMission(missionID).phase, "assigned", "the previous duty deposit cannot finish this new order");
      assert.equal(flight.missionID, missionID);
      const receipts = new Map();
      for (let step = 0; step < 160 && store.getMission(missionID).phase !== "complete"; step++) {
        advance(flight);
        const receipt = flight.miningManifest?.virtualMiningAccounting;
        if (receipt?.transactionID && flight.miningManifest.cycleID !== oldCycle)
          receipts.set(receipt.transactionID, structuredClone(receipt));
        await settle();
        authority.tick({ nowMs: clock + 2 });
      }
      const complete = store.getMission(missionID);
      assert.equal(complete.phase, "complete", JSON.stringify({ mission: complete, phase: flight.phase, manifest: flight.miningManifest }));
      assert.ok(complete.deliveredUnits >= 60000);
      const deposit = state.miningDeposits[flight.miningManifest.depositID];
      assert.ok(deposit, "the order has its own durable arrival receipt");
      assert.equal(deposit.status, "delivered");
      assert.equal(deposit.destinationStationID, want.stationID);
      assert.equal(deposit.requestedTypeID, 1230);
      assert.deepEqual(deposit.ore.map(row => row.typeID), [1230]);
      assert.equal(ledger.factionResources.available(factionID, 1230, want.stationID) - before, complete.deliveredUnits);
      assert.deepEqual(state.miningDeposits[oldDeposit.depositID], oldDeposit);
      for (const receipt of receipts.values()) {
        assert.equal(receipt.unassignedDepletedUnits, 0);
        assert.equal(receipt.depletedUnits + receipt.criticalUnits, receipt.transferredUnits + receipt.wastedUnits);
      }
      assert.equal([...receipts.values()].reduce((sum, receipt) => sum + receipt.transferredUnits, 0), complete.deliveredUnits,
        "the station receipt contains exactly the ore transferred by native finite mining");
      const balances = ledger.factionResources.listBalances();
      await settle(); authority.tick({ nowMs: clock + 3 });
      assert.deepEqual(ledger.factionResources.listBalances(), balances, "arrival replay cannot credit twice");
      t.diagnostic(JSON.stringify({ factionID, flightID: flight.flightID, missionID, stationID: want.stationID,
        deliveredUnits: complete.deliveredUnits, ordinaryDepositID: oldDeposit.depositID, depositID: deposit.depositID }));
    }
    assert.equal(marketCalls, 0);
  } finally { space._testing.clearScenes(); }
});
