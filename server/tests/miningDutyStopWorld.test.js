"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";

test("played-shape duty wings unload before four Veldspar deliveries and rare/moon order departures", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const space = require("../src/space/runtime");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { assert.fail("a native mining replay must not contact a market"); } } });
  const notifyMiningArrival = economy.notifyMiningArrival;
  t.mock.method(economy, "notifyMiningArrival", (flight, ...args) => {
    assert.equal(flight.phase, "docked", "station custody begins after the native dock transition");
    assert.equal(flight.materialized, false);
    return notifyMiningArrival(flight, ...args);
  });
  const siteJourneys = require("../src/_secondary/miningSiteJourney"), createSiteJourney = siteJourneys.createMiningSiteJourney;
  let ordinarySites;
  t.mock.method(siteJourneys, "createMiningSiteJourney", d => (ordinarySites = createSiteJourney(d)));
  const makeRuntime = () => require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger,
    livingEconomyRuntime: economy, spaceRuntime: space, config: { miningMissionsEnabled: true } });
  let runtime = makeRuntime();
  let clock = 1792000000000;
  let population = runtime.plan.buildPopulationPlan(5000, clock);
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
  const makeAuthority = () => require("../src/_secondary/miningMissions/miningMissionAuthority").createMiningMissionAuthority({
    store, minerFleet: require("../src/_secondary/miningMissions/miningMissionFleetAdapter").createMiningMissionFleetAdapter({
      livingUniverse: { missions: runtime.missions }, listOffGridMineables: query => offGrid.listOffGridMineables(query) }), clock: () => 0,
    resourceIntelligence: { systemsForResourceType: (id, family) => intelligence.systemsForResourceType(id, family) } });
  let authority = makeAuthority();
  const world = require("../src/space/worldData");
  const territory = require(root + "livingTerritorialPopulation");
  const phases = [];
  function advance(flight) {
    clock = Math.max(clock + 60000, flight.nextTransitionAtMs || clock);
    const route = runtime.plan.getRouteDefinition(flight.routeID);
    assert.equal(territory.runFlight(population, flight, route, world, clock,
      () => {
        const journeyTicked = runtime.journeys.tick(space, flight, clock);
        if (ordinarySites.tick(space, flight, clock) || journeyTicked) return true;
        runtime.machines.tickVirtual(space, route, flight, clock); return true;
      }, () => false), true,
      `${flight.flightID}: ${flight.lastTransitionReason}`);
    phases.push(flight.phase);
  }
  // A settlement pass is one economy pulse. Live pulses are seconds apart, so the persistence worker has
  // finished the previous step's batch before the next checkpoint hands its rows over; this loop runs the
  // next pass about 0.4 s later. Under lane load (two world files on six capped cores) that batch was still
  // in flight, every checkpoint fell back to the 250 ms sync fence and timed out, and the deposit stayed
  // pending for all 2000 steps (gate 3, 5 Dec: 'docked' !== 'duty' after 416 s). Wait for the store's
  // own durable flush first, as the gap between pulses does; no assertion or step budget changes.
  async function settle() {
    assert.equal((await require("../src/gameStore").flushDurable()).success, true, "the previous step's writes reach disk");
    await economy._testing.processPendingMiningDeposits(population, new Map(), clock + 1, null, supply.adjustStocks);
  }
  try {
    const cases = [500001, 500002, 500003, 500004].map(factionID => ({ factionID, typeID: 1230, tier: "competent" }));
    const namedType = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName;
    cases.push({ factionID: 500001, typeID: namedType("Spodumain"), tier: "experienced" },
      { factionID: 500001, typeID: namedType("Dark Ochre"), tier: "specialist" },
      { factionID: 500004, typeID: namedType("Glistening Bitumens"), tier: "experienced" });
    for (const { factionID, typeID, tier } of cases) {
      const want = policy.mining.shortages.find(row => row.factionID === factionID && row.oreTypeID === 1230);
      assert.equal(want?.shortage, 60000);
      const candidates = Object.values(population.flights).filter(f => f.family === "miner" && f.homeFactionID === factionID &&
        f.homeCorporationID === want.corporationID &&
        f.tier === tier && (typeID !== 1230 || f.operationalBaseStationID === want.stationID) &&
        runtime.plan.getRouteDefinition(f.routeID)?.kind === "duty" &&
        runtime.plan.getRouteDefinition(f.routeID)?.resourceFamily === "ore" &&
        // An earlier case leaves its flight frozen mid-trip. A wing that shares that system is held at departure by the
        // one-ore-operation-per-system rule (livingMiningDuty.holdDeparture), which only a frozen fixture can make
        // permanent. Pick a wing that rule does not hold; every assertion below is unchanged.
        !require(root + "livingMiningDuty").hasOtherOreOperation(population.flights, f));
      // Smaller native systems reach the same finite mixed-load boundary with
      // fewer warm-up trips; no rock quantities or fits are changed.
      if (typeID !== 1230) candidates.sort((a, b) =>
        world.getAsteroidBeltsForSystem(a.currentSystemID).length - world.getAsteroidBeltsForSystem(b.currentSystemID).length ||
        a.flightID.localeCompare(b.flightID));
      let flight = candidates[0];
      assert.ok(flight, "use the cargo-stalled duty tiers seen in play, not the first entry wing");
      if (flight.missionID === "fixture-other-work") flight.missionID = null;
      phases.length = 0;
      for (let step = 0; step < 100 && flight.phase !== "duty"; step++) advance(flight);
      assert.equal(flight.phase, "duty", JSON.stringify({ factionID, typeID, flightID: flight.flightID,
        route: runtime.plan.getRouteDefinition(flight.routeID), journey: flight.missionJourney, site: flight.miningSiteJourney }));
      // The played belts have already had many full trips removed. A fresh
      // belt's first load can be one exactly fitting ore and misses the fault.
      for (let step = 0; step < 2000 && !(flight.phase === "duty" &&
          new Set(flight.miningManifest.ore.map(row => row.volume)).size > 1); step++) {
        advance(flight);
        await settle();
      }
      assert.equal(flight.phase, "duty", JSON.stringify({ factionID, typeID, flightID: flight.flightID,
        route: runtime.plan.getRouteDefinition(flight.routeID), journey: flight.missionJourney, site: flight.miningSiteJourney,
        manifest: flight.miningManifest }));
      assert.ok(flight.miningManifest.ore.length > 1, "native depletion must first produce the played mixed cargo");
      phases.length = 0;
      const oldCycle = flight.miningManifest.cycleID;
      const stationID = typeID === 1230 ? want.stationID : flight.operationalBaseStationID;
      const requested = authority.requestMission({ corporationID: flight.homeCorporationID, factionID,
        stationID, destinationSystemID: world.getStationByID(stationID).solarSystemID,
        typeID, requestedUnits: typeID === 1230 ? 60000 : 400,
        resourceFamily: "ore", reason: "manufacturing-material-requirement", nowMs: clock });
      assert.equal(requested.success, true, requested.errorMsg);
      const missionID = requested.data.missionID;
      for (const other of Object.values(population.flights)) if (other !== flight && other.family === "miner" &&
          other.homeFactionID === factionID && !other.missionID) other.missionID = "fixture-other-work";
      for (let pass = 0; !store.getMission(missionID).nextStopFlightID && pass < 10; pass++)
        authority.tick({ nowMs: clock + pass * 30000 + 1 });
      assert.equal(store.getMission(missionID).nextStopFlightID, flight.flightID);
      if (factionID === 500001 && typeID === 1230) {
        const saved = structuredClone(flight), storage = require(root + "livingUniverseState");
        const savedHolds = flight.actorIDs.map(id => structuredClone(population.actors[id].miningHold));
        assert.equal(storage.writeState(population, { force: true, fullRewrite: true }).success, true);
        assert.equal(storage.flushDurably().success, true);
        population = storage.readState();
        flight = population.flights[saved.flightID];
        assert.deepEqual(flight.miningOrderNextStop, saved.miningOrderNextStop);
        assert.deepEqual(flight.miningManifest, saved.miningManifest);
        runtime = makeRuntime(); runtime._testing.setRuntimeStateForTest(population, clock);
        runtime._testing.recoverLoadedState(population, clock);
        authority = makeAuthority(); authority.resume();
        assert.deepEqual(flight.miningOrderNextStop, saved.miningOrderNextStop,
          "restarting flight and mission owners preserves the booking's progress deadline");
        assert.deepEqual(flight.actorIDs.map(id => population.actors[id].miningHold), savedHolds,
          "each pilot retains its own exact cargo through the restart");
      }
      for (let step = 0; step < 150 && flight.phase !== "docked"; step++) advance(flight);
      const held = runtime.machines.sumFlightMiningHolds(flight);
      t.diagnostic(JSON.stringify({ factionID, typeID, flightID: flight.flightID, tier: flight.tier,
        phases, held, manifest: flight.miningManifest, pilots: flight.actorIDs.map(id => {
          const actor = population.actors[id];
          const fitted = require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(actor);
          return { id, role: actor.role, capacity: require(root + "livingMiningDuty").miningHoldCapacityM3(fitted, fitted.cargoCapacityM3),
            hold: runtime.machines.getActorMiningHold(actor) };
        }) }));
      assert.equal(flight.phase, "docked", "a nearly full mixed hold must finish the original trip and reach its booked stop");
      assert.equal(flight.miningManifest.cycleID, oldCycle);
      await settle();
      const oldDeposit = structuredClone(state.miningDeposits[flight.miningManifest.depositID]);
      assert.equal(oldDeposit.status, "delivered");
      assert.ok(oldDeposit.ore.length > 1, "ordinary duty mines the mixed native belt");
      const before = ledger.factionResources.available(factionID, 1230, want.stationID);
      authority.tick({ nowMs: clock + 2 });
      for (let pass = 0; typeID !== 1230 && store.getMission(missionID).phase === "planning" && pass < 100; pass++) {
        clock += 30000; advance(flight); authority.tick({ nowMs: clock + 2 });
      }
      assert.equal(store.getMission(missionID).phase, "assigned", store.getMission(missionID).lastError);
      assert.equal(store.getMission(missionID).flightID, flight.flightID);
      if (typeID !== 1230 && flight.lowsecExpedition?.ownerID === missionID) {
        assert.equal(flight.lowsecExpedition.typeID, typeID);
        const escort = population.flights[flight.lowsecExpedition.escortFlightID];
        assert.ok(escort);
        for (let step = 0; ["rendezvous", "forming"].includes(flight.lowsecExpedition.status) && step < 300; step++) {
          clock += 60000;
          for (const wing of [flight, escort]) for (let due = 0; wing.missionJourney &&
              wing.nextTransitionAtMs <= clock && due < 64; due++) {
            const at = wing.nextTransitionAtMs;
            assert.equal(territory.runFlight(population, wing, runtime.plan.getRouteDefinition(wing.routeID), world, at,
              () => runtime.journeys.tick(space, wing, at), () => false), true, wing.lastTransitionReason);
          }
          runtime.expeditions.tick(clock); authority.tick({ nowMs: clock + 2 });
        }
        assert.equal(flight.lowsecExpedition.status, "outbound", JSON.stringify(flight.lowsecExpedition));
        assert.deepEqual(state.miningDeposits[oldDeposit.depositID], oldDeposit);
        t.diagnostic(JSON.stringify({ factionID, typeID, flightID: flight.flightID, missionID,
          phase: store.getMission(missionID).phase, trip: flight.lowsecExpedition.status,
          escortID: escort.flightID, systemID: store.getMission(missionID).systemID,
          ordinaryDepositID: oldDeposit.depositID }));
        continue;
      }
      if (typeID !== 1230) {
        // R4 moon ore can be served by an ordinary permitted highsec duty,
        // without an expedition. Prove actual extraction on that native owner.
        assert.equal(flight.missionTypeID, typeID);
        for (let step = 0; !(flight.miningManifest?.requestedTypeID === typeID &&
            flight.miningManifest.virtualMiningAccounting?.transferredUnits > 0) && step < 160; step++) {
          advance(flight); await settle(); authority.tick({ nowMs: clock + 2 });
        }
        assert.equal(flight.miningManifest.requestedTypeID, typeID);
        assert.ok(flight.miningManifest.virtualMiningAccounting.transferredUnits > 0);
        assert.deepEqual(state.miningDeposits[oldDeposit.depositID], oldDeposit);
        t.diagnostic(JSON.stringify({ factionID, typeID, flightID: flight.flightID, missionID,
          phase: store.getMission(missionID).phase, nativePhase: flight.phase, stationID,
          minedUnits: flight.miningManifest.virtualMiningAccounting.transferredUnits,
          ordinaryDepositID: oldDeposit.depositID }));
        continue;
      }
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
      assert.equal(complete.phase, "complete", JSON.stringify(complete));
      assert.ok(complete.deliveredUnits >= 60000);
      const deposit = state.miningDeposits[flight.miningManifest.depositID];
      assert.equal(deposit.status, "delivered");
      assert.equal(deposit.destinationStationID, want.stationID);
      assert.equal(deposit.requestedTypeID, 1230);
      assert.equal(ledger.factionResources.available(factionID, 1230, want.stationID) - before, complete.deliveredUnits);
      assert.deepEqual(state.miningDeposits[oldDeposit.depositID], oldDeposit);
      assert.equal([...receipts.values()].reduce((sum, receipt) => sum + receipt.transferredUnits, 0), complete.deliveredUnits);
      for (const receipt of receipts.values()) {
        assert.equal(receipt.unassignedDepletedUnits, 0);
        assert.equal(receipt.depletedUnits + receipt.criticalUnits, receipt.transferredUnits + receipt.wastedUnits);
      }
      const balances = ledger.factionResources.listBalances();
      await settle(); authority.tick({ nowMs: clock + 3 });
      assert.deepEqual(ledger.factionResources.listBalances(), balances, "replaying arrivals cannot duplicate ore");
      t.diagnostic(JSON.stringify({ factionID, flightID: flight.flightID, missionID, stationID: want.stationID,
        deliveredUnits: complete.deliveredUnits, ordinaryDepositID: oldDeposit.depositID, depositID: deposit.depositID }));
    }
  } finally { space._testing.clearScenes(); }
});
