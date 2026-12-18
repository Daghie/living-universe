"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("every pirate factory derives finite mineral and ore targets and its faction can source Tritanium in an admitted corridor",
  { skip: world.available ? false : world.reason }, () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog"), owners = require(root + "factionProductionOwners");
  const refining = require(root + "livingEconomyReprocessing"), reprocessing = require("../src/services/reprocessing");
  const lendable = require(root + "livingLendableStock");
  const facilities = ledger.factionAccess.pirateFacilities().granted;
  for (const base of facilities) {
    const station = catalog.getFactionIndustryStation(base);
    // 2026-10-01 user rule: the existing empire basket is the floor at each
    // pirate industry base; recipe buffers and special Spodumain shelves ended.
    const expected = new Map([[34, 200000], [35, 100000], [36, 40000], [37, 16000], [38, 4000],
      [39, 1600], [40, 800], [1230, 2000000], [1228, 1000000], [1224, 500000],
      [18, 400000], [1227, 250000], [20, 150000], [16265, 2000]]);
    for (const [typeID, quantity] of expected) assert.equal(lendable.keepTarget(station, typeID), quantity, `${station.name}: ${catalog.getGood(typeID).name}`);
    // Owner's 2026-10-02 rule: modest Morphite floor and native whole-portion
    // Mercoxit shelves use the same real pirate factory reserve path.
    const morphite = catalog.GOODS.find(g => g.name === "Morphite");
    assert.equal(lendable.keepTarget(station, morphite.typeID), 200, station.name + ": Morphite");
    const baseYield = require("../src/space/worldData").getStationByID(base.stationID).reprocessingEfficiency || 0.5;
    const multiplier = require("../src/config").livingEconomyNpcRefineryEfficiencyPercent / 100;
    for (const [name, nativeYield] of [["Mercoxit", 140], ["Mercoxit II-Grade", 147], ["Mercoxit III-Grade", 154]]) {
      const ore = catalog.TRADE_GOODS.find(g => g.name === name);
      assert.equal(lendable.keepTarget(station, ore.typeID),
        100 * Math.ceil(200 / (nativeYield * baseYield * multiplier)), station.name + ": " + name);
      assert.ok(refining.describeOrePortion(reprocessing, ore.typeID, 0.5).perPortion.get(morphite.typeID) > 0);
    }
    // User decision A (2026-10-01): rare ores now have yield-derived shelves.
    assert.ok(lendable.keepTarget(station, 19) > 0, `${station.name}: normal Spodumain shelf`);
  }
  assert.equal(refining.describeOrePortion(reprocessing, 19, 0.5).perPortion.get(34), 24000);
  const factionIDs = [...new Set(facilities.map(row => row.factionID))];
  const provider = require(root + "livingLowsecExpeditionRuntime").createPirateSupplyTargets({
    hasSource: () => true, // Source presence is injected; this fixture tests factory targets and paths.
    world: require("../src/space/worldData"), reprocessing: () => reprocessing, efficiency: () => 0.5,
    supplyShortfalls: () => factionIDs.map(factionID => ({ factionID, mineralTypeID: 34, shortfall: 200000, factoryShortfall: 0 })),
  });
  const miners = Object.values(population.flights).filter(f => f.pirateMining && f.pirateMining.resource !== "moon");
  const targets = provider(miners);
  const authority = require(root + "livingLowsecCorridors").forWorld(require("../src/space/worldData"));
  for (const factionID of factionIDs) {
    const rows = miners.filter(f => f.homeFactionID === factionID)
      .flatMap(f => targets.get(`${f.homeCorporationID}:${f.currentSystemID}`) || []);
    assert.ok(rows.length, `faction ${factionID} has a finite yielding supply destination`);
    const admitted = new Set(authority.corridors.find(c => c.pirateFactionID === factionID).admitted.map(row => row.systemID));
    for (const row of rows) {
      assert.ok(row.proactive && row.requiresEscort);
      assert.ok(admitted.has(row.systemID), `faction ${factionID} stays inside its own admitted corridor`);
      assert.ok(refining.describeOrePortion(reprocessing, row.typeID, 0.5).perPortion.get(34) > 0);
      for (let i = 1; i < row.systemIDs.length; i++) assert.ok(authority.graph.get(row.systemIDs[i - 1]).includes(row.systemIDs[i]));
    }
  }
});

test("all five pirate HQ factories build from finite mining deposits, including held drop-off ore hauled by a real crew",
  { skip: world.available ? false : world.reason }, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const workforce = require(root + "livingEconomyIndustrialWorkforce");
  const stateStore = require(root + "livingEconomyState");
  const refining = require(root + "livingEconomyReprocessing");
  const mining = require(root + "livingEconomyMiningDemand");
  const stockInputs = require(root + "livingStockProductionInputs");
  const owners = require(root + "factionProductionOwners");
  const planning = require(root + "livingFactionPlanning");
  const materials = require("../src/_secondary/pirateFactoryMaterials");
  const pirateEconomy = require("../src/_secondary/pirateEconomy");
  const reprocessing = require("../src/services/reprocessing");
  const pool = ledger.factionResources;
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
    getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("public stock touched"); }, commitFactionSource: () => {} });
  const facilities = ledger.factionAccess.pirateFacilities().granted;
  assert.equal(new Set(facilities.map(f => f.factionID)).size, 5);
  const now = 1_800_000_000_000;
  // A real economy shares one run allocator across its factories. The fixture
  // must retain it too now that two factories can belong to the same employer.
  let nextReprocessingRunNumber = 1;
  for (const factory of facilities) {
    const station = catalog.getFactionIndustryStation(factory);
    let state = stateStore.buildDefaultState();
    state.nextReprocessingRunNumber = nextReprocessingRunNumber;
    industry._testing.ensureIndustryState(state);
    state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Factory worker", career: "manufacturer",
      corporationID: factory.corporationID, factionID: factory.factionID, stationID: factory.stationID, skills: {},
      identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
      industryWorkAvailability: { allocated: true, available: true, usable: true, schedulerEligible: true } } };
    state.nextIndustryPilotNumber = 10000;
    state.industryWorkforceSeededAtMs = 1;
    state.manufacturerIdentityBridge = { authoritative: true };
    // Isolate the mineral-fed assembly lines: source copies are already held,
    // and datacores remain absent. Retain every job/input assertion below.
    assert.ok(require("./helpers/industrySourceCopies")(state, station, state.industryPilots[1], now) > 0);
    const { needs } = await industry.collectStockInputNeeds(state, new Map(), supply.getStockRow, [station], now,
      { workerIndex: workforce.createWorkerIndex(state), maxProductsPerStation: 2, priorityRequirements: [] });
    assert.ok(needs.length, `${factory.name} has a stock line blocked on inputs`);
    const plan = stockInputs.buildPlan(state, { needs, stations: [station], getStockRow: supply.getStockRow, stockMap: new Map(), maxRows: 24 }, now);
    assert.ok(plan.rows.length);
    assert.ok(plan.rows.every(r => catalog.isMineralGood(catalog.getGood(r.typeID))), "fixture selects mineral-fed production");
    const account = { cashISK: 0 };
    const dropoff = factory.factionID === 500020 ? catalog.getStation(60012247) : null;
    if (dropoff) assert.equal(pool.canCreditAt(factory.corporationID, dropoff.stationID), false);
    let mined = 0, kept = 0, sold = 0, expectedISK = 0;
    const needed = new Map();
    for (const row of plan.rows) needed.set(row.typeID, (needed.get(row.typeID) || 0) + row.remainingQuantity);
    const d = { employer: owners.getEmployer, catalog, reprocessing, efficiency: () => 0.5,
      requirements: () => plan.rows, stations: [station], oreGoods: refining.listOreGoods(),
      available: (f, t, s) => pool.available(f, t, s), receipt: p => pool.getOperation(p.corporationID, p.token),
      account: () => account, good: catalog.getGood, checkpoint: () => {}, credit: request => pool.credit(request),
      canRetain: pool.canCreditAt, hold: request => pool.holdMiningOre(request) };
    for (const [typeID, quantity] of needed) {
      const choice = mining.chooseOreForMineral(typeID, quantity, 0.5, reprocessing, factory.factionID);
      assert.ok(choice, `mineable source for ${typeID}`);
      // #257 S2/S3, 3 Oct: an employer now has two factories. These are
      // distinct finite deposits, so their custody tokens include the dock.
      const deposit = { depositID: `pirate-world-${factory.factionID}-${factory.stationID}-${typeID}`, corporationID: factory.corporationID,
        destinationStationID: dropoff?.stationID || station.stationID,
        arrivalStationID: dropoff?.stationID || station.stationID, status: "pending", ore: [{ typeID: choice.ore.typeID, quantity: choice.oreUnits + 100 }] };
      state.miningDeposits[deposit.depositID] = deposit;
      d.keep = materials.createMaterialAllocator(state, d);
      pirateEconomy.settleDeposit(deposit, factory.corporationID, now, d);
      assert.equal(deposit.status, "delivered");
      mined += deposit.ore[0].quantity;
      kept += deposit.pirateOreSettlement.keptItems.reduce((sum, item) => sum + item.quantity, 0);
      sold += deposit.pirateOreSettlement.soldItems.reduce((sum, item) => sum + item.quantity, 0);
      expectedISK += deposit.grossMarketValue;
    }
    assert.equal(mined, kept + sold);
    assert.equal(sold, 0, "#254/#264 owner: refine all ore, including advanced and moon ore, 3 Oct 2026: all new ore is retained for refining");
    assert.equal(account.cashISK, 0, "no invented buyer pays for raw ore");
    assert.equal(account.cashISK, Math.round(expectedISK * 100) / 100);
    if (dropoff) {
      assert.equal(sold, 0); assert.equal(account.cashISK, 0);
      assert.equal(pool.available(factory.factionID, 1230, dropoff.stationID), 0);
      const flight = Object.values(population.flights).find(f => f.homeFactionID === factory.factionID &&
        ["hauler", "convoy"].includes(f.family) && population.actors[f.actorIDs[0]]?.role === "hauler");
      assert.ok(flight, "an authored Serpentis cargo crew carries the drop-off ore");
      const planner = require(root + "livingEconomyRoutePlanner");
      universe._testing.setRuntimeStateForTest(population, now);
      const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
      runtime._testing.setRuntimeStateForTest(state, now);
      const working = { ...population, flights: { [flight.flightID]: flight } };
      let docked = dropoff.stationID, serial = 0, routeAssignments = 0;
      flight.phase = "docked"; flight.currentSystemID = dropoff.systemID; flight.freightJobID = null;
      const logistics = require(root + "livingFactionLogistics").createFactionLogistics({
        catalog, routePlanner: planner, getLedger: () => ledger, getState: () => state,
        persist: () => true, markJob() {}, markFlight() {}, getDockedStationID: () => docked,
        // Domestic pirate access comes from the real economy port (see
        // docs/LIVING-ECONOMY-PERSISTENCE.md); no test permission override.
        getFlightLogisticsProfile: runtime._testing.getFlightLogisticsProfile,
        assignRoute(f, route, at) { routeAssignments++; return universe.plan.assignFreightRoute(f, route, at); },
        startReposition: () => false, completeJob(job, f, status) { job.status = status; f.freightJobID = null; },
        allocateJobID: () => 'dropoff-haul-' + factory.stationID + '-' + ++serial, getMaxActiveJobs: () => 16, getMaxJobsPerPulse: () => 4,
        requirements: () => plan.rows, resolveFit: () => null, reprocessing: () => reprocessing,
        efficiency: () => 0.5,
        allowsRoute: (living, f, route) => require(root + 'livingTerritorialPopulation').allowsRoute(living, f, route),
      });
      for (let trip = 0; trip < 40 && pool.listMiningDropoffs().length; trip++) {
        docked = dropoff.stationID; flight.phase = 'docked'; flight.currentSystemID = dropoff.systemID;
        const before = new Map();
        for (const row of pool.listMiningDropoffs()) before.set(row.typeID, pool.available(factory.factionID, row.typeID, station.stationID));
        const assigned = await logistics.plan(working, now + 10 + trip);
        assert.equal(assigned, 1, JSON.stringify({ profile: flight.logisticsProfile,
          crew: flight.actorIDs.map(id => population.actors[id]?.role), home: flight.operationalBaseStationID,
          failures: state.stageFailures, opportunities: require('../src/_secondary/miningDropoffFreight').opportunities({
            pool, access: ledger.factionAccess, catalog, routePlanner: planner, requirements: plan.rows,
            stationTransfer: require(root + "livingStationTransfer"),
            reprocessing, efficiency: () => 0.5, reportFailure: () => {},
          }).map(op => ({ type: op.good.typeID, route: op.routeSpec, legal: require(root + 'livingTerritorialPopulation').allowsRoute(working, flight, op.routeSpec),
            candidate: planner.chooseForFlight(flight, docked, [op], flight.logisticsProfile) })) }));
        const job = state.jobs[flight.freightJobID];
        assert.ok(job.miningDropoff); assert.equal(job.status, 'in_transit');
        assert.equal(job.sourceStationID, dropoff.stationID); assert.equal(job.destinationStationID, station.stationID);
        assert.equal(pool.available(factory.factionID, job.typeID, station.stationID), before.get(job.typeID) || 0,
          'departure does not teleport ore to the factory');
        state = structuredClone(state); runtime._testing.setRuntimeStateForTest(state, now + 20 + trip);
        flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
        flight.currentSystemID = station.systemID; docked = station.stationID;
        assert.equal(runtime.notifyStationArrival(flight, station.stationID, now + 30 + trip), true);
        logistics.reconcile(working, now + 40 + trip);
        const delivered = state.jobs[job.jobID]; assert.equal(delivered.status, 'delivered');
        assert.equal(pool.available(factory.factionID, job.typeID, station.stationID), (before.get(job.typeID) || 0) + job.quantity);
        logistics.reconcile(working, now + 41 + trip);
        assert.equal(pool.available(factory.factionID, job.typeID, station.stationID), (before.get(job.typeID) || 0) + job.quantity);
      }
      assert.deepEqual(pool.listMiningDropoffs(), []); assert.ok(routeAssignments > 0);
      assert.equal(pool.canCreditAt(factory.corporationID, dropoff.stationID), false);
    }
    const refineDeps = { ...supply, stations: [station], factionScoped: true, reprocessing, resolveEfficiency: () => 0.5,
      getStation: catalog.getStation, stockShortfallsByScope: plan.mineralShortfallsByScope };
    await refining.process(state, new Map(), refineDeps, now + 1);
    state = JSON.parse(JSON.stringify(state)); // restart between ore debit and mineral credit
    await refining.process(state, new Map(), refineDeps, now + 2);
    assert.ok(Object.values(state.reprocessingRuns).some(r => r.status === "settled"));
    for (let pulse = 3; pulse <= 10 && [...needed].some(([typeID, quantity]) => pool.available(factory.factionID, typeID, station.stationID) < quantity); pulse++) {
      await refining.process(state, new Map(), refineDeps, now + pulse);
    }
    nextReprocessingRunNumber = state.nextReprocessingRunNumber;
    for (const [typeID, quantity] of needed) assert.ok(pool.available(factory.factionID, typeID, station.stationID) >= quantity,
      JSON.stringify({ faction: factory.factionID, typeID, needed: quantity, available: pool.available(factory.factionID, typeID, station.stationID),
        runs: Object.values(state.reprocessingRuns).map(r => [r.oreTypeID, r.oreUnits, r.status, r.outputs]),
        deposits: Object.values(state.miningDeposits).map(d => d.pirateOreSettlement) }));
    await industry.process(state, new Map(), { ...supply, stations: [station], allStations: [station], factionScoped: true,
      priorityRequirements: [], addEvent: () => {} }, now + 3);
    const jobs = Object.values(state.industryJobs);
    assert.ok(jobs.some(j => j.status === "running" && j.stationID === factory.stationID && j.pilotID === 1), `${factory.name} installs a job`);
    for (const job of jobs) {
      assert.equal(planning.scope(job.corporationID), `faction:${factory.factionID}`);
      assert.ok(job.inputs.every(input => input.quantity > 0));
    }
  }
});
