"use strict";

// Fresh-world journey for Angel Cartel (issue #300). The manufacturing need for an
// ice product is a FIXTURE need: Angel's real recipes use no ice product today, so
// the reserve policy is told it needs Heavy Water. Everything after that is the
// production path: demand stage -> request -> planner -> refit from stock -> travel
// to a Curse field that came into being without any player -> harvest -> return ->
// delivery to Angel's own station -> custody credit.
// NOT run: raw-ice refining (the scheduled refinery lists CATEGORY.ORE only) and
// market settlement; both are outside this change and no market is reachable here.
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables([
  "dungeonAuthority", "dungeonClientContent",
]) || false : linked.reason;
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const ANGEL = 500011, HEAVY_WATER = 16272;

test("an Angel wing refits for ice, mines a Curse field and delivers to its own station", { skip }, async t => {
  const space = require("../src/space/runtime");
  const miningState = require("../src/services/mining/miningRuntimeState");
  const resourceSites = require("../src/services/mining/miningResourceSiteService");
  const iceAuthority = require("../src/services/mining/iceSystemAuthority");
  const worldData = require("../src/space/worldData");
  const catalog = require(root + "livingEconomyCatalog");
  const universeStore = require(root + "livingUniverseState");
  const economyStore = require(root + "livingEconomyState");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const now = Date.now();
  let marketCalls = 0;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("PIRATE_ICE_JOURNEY_MARKET_CALL"); } },
  });
  const runtime = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space, livingEconomyRuntime: economy, corporationStockLedger: ledger,
    config: { miningMissionsEnabled: true, livingUniverseMaterializationsPerTick: 2 },
  });
  const population = runtime.plan.buildPopulationPlan(1000, now);
  runtime._testing.setRuntimeStateForTest(population, now);
  ledger.factionAccess.configure(population);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(population, now).deficits, 0);
  const economyState = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(economyState, now);
  assert.equal(universeStore.writeState(population, { force: true, fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);

  // 1. Ten Curse ice fields exist in the authority; none has been materialized by a player.
  const curse = iceAuthority.listIceSystemAuthorityRows().filter(row => row.regionID === 10000012);
  assert.equal(curse.reduce((sum, row) => sum + row.slotCount, 0), 10);
  assert.equal(curse.length, 9);

  // 2. The need (fixture) -> demand stage -> an open raw-ice request.
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, now);
  const angel = policy.factions.find(row => row.factionID === ANGEL);
  const material = angel.materials.find(row => row.typeID === HEAVY_WATER);
  assert.equal(material.need, 0, "Angel's real recipes need no ice product");
  Object.assign(material, { need: 30000, covered: 0, needShortfall: 30000 }); // FIXTURE NEED
  const stage = require(root + "livingEconomyPulseStages/23-miningStockDemand");
  const pass = () => new Map([["stockMap", new Map()], ["planningShard", { stations: [], regionID: 0 }]]);
  await stage.run({ port, pass: pass(), nowMs: now + 1000 });
  await stage.run({ port, pass: pass(), nowMs: now + 1000 + port.getMiningDemandBlockedForMs() + 1 });
  const demand = Object.values(economyState.miningDemands).find(row => row.factionID === ANGEL && row.resourceFamily === "ice");
  assert.ok(demand, "Angel raises an ice request");
  const raw = catalog.getGood(demand.oreTypeID);
  assert.equal(raw.category, "raw_ice");
  const curseTypeIDs = new Set(curse.flatMap(row => row.iceTypeIDs));
  assert.ok(curseTypeIDs.has(demand.oreTypeID), `${raw.name} must be an ice type found in Curse`);
  const station = catalog.getStation(demand.stationID);
  assert.equal(station.corporationID, demand.corporationID);
  assert.equal(station.systemID, 30001048, "Angel's wings are based in Litom");

  // 3. Plan and claim as the mining mission service does.
  const missionID = "MM-angel-ice";
  const units = 40; // trimmed from the real request so the trip fits the test clock
  const request = { missionID, typeID: demand.oreTypeID, typeName: demand.oreTypeName, requestedUnits: units,
    corporationID: demand.corporationID, stationID: demand.stationID, destinationStationID: demand.stationID,
    destinationSystemID: demand.systemID, factionID: ANGEL, resourceFamily: "ice", nowMs: now + 2000 };
  // Discovery is incremental: the mission service re-asks every planning turn.
  let plan, turns = 0;
  do {
    plan = runtime.missions.planKnownSpaceIce({ ...request, nowMs: request.nowMs + 1000 * turns });
    turns += 1;
  } while (!plan.success && /BACKLOG/.test(String(plan.errorMsg)) && turns < 200);
  t.diagnostic(`planning turns: ${turns}`);
  assert.equal(plan.success, true, JSON.stringify({ ...plan, data: plan.data && { ...plan.data, diagnostics: {
    ...plan.data.diagnostics, fleetRejections: undefined } } }));
  const flight = population.flights[plan.data.flightID];
  assert.equal(flight.homeFactionID, ANGEL);
  assert.equal(flight.currentSystemID, 30001048);
  const fieldSystem = plan.data.systemID;
  const inCurse = worldData.getSolarSystemByID(fieldSystem)?.regionID === 10000012;
  t.diagnostic(JSON.stringify({ raw: raw.name, fieldSystem, inCurse, route: plan.data.routeID }));
  assert.equal(inCurse, true, "the field chosen is one of the Curse ice fields");
  const actors = flight.actorIDs.map(id => population.actors[id]);
  const oldFitTokens = actors.map(actor => actor.stockReservationID);
  const claimRequest = { ...request, routeID: plan.data.routeID, systemID: plan.data.systemID,
    icePlan: plan.data, iceClaim: plan.data.claim };
  const reserved = runtime.missions.claimMinerFlightForMission(flight.flightID, missionID, request.typeID,
    { ...request, dynamicIceJourney: true });
  assert.equal(reserved.errorMsg, "DEDICATED_PIRATE_MINER");
  assert.ok(!flight.missionID, "pirate ice does not take an ordinary mining claim");
  const claimed = runtime.missions.claimKnownSpaceIce(claimRequest);
  assert.equal(claimed.success, true, JSON.stringify(claimed));
  assert.equal(flight.knownSpaceIceExpedition.pirate, true);
  assert.equal(flight.knownSpaceIceExpedition.destinationStationID, station.stationID);
  assert.ok(actors.some(actor => actor.miningFitRole === "ice"), "the wing refitted to its ice fit from stock");
  assert.ok(actors.every((actor, i) => actor.miningFitRole !== "ice" || actor.stockReservationID !== oldFitTokens[i]),
    "a refit draws a new issued fit");

  // 4. Fly it: depart, travel, mine the finite Curse field, return and deliver.
  const scene = () => space.ensureScene(flight.currentSystemID);
  let tick = now + 3000;
  const rows = () => miningState.readPersistedSystemEntities(fieldSystem);
  const before = Object.values(rows()).filter(row => Number(row.yieldTypeID) === demand.oreTypeID)
    .reduce((sum, row) => sum + Math.max(0, Number(row.remainingQuantity) || 0), 0);
  assert.ok(before > 0, "the Curse field holds finite ice that no player created");
  try {
    for (let i = 0; i < 400 && !flight.knownSpaceIceExpedition?.depositID; i++) {
      runtime.journeys.tick(space, flight, tick);
      runtime.expeditions.tick(tick);
      tick = Math.max(tick + 60_000, Number(flight.nextTransitionAtMs) || tick);
    }
    const operation = flight.knownSpaceIceExpedition;
    assert.ok(operation?.depositID, JSON.stringify({ error: flight.lastError, operation, journey: flight.missionJourney }));
    const deposit = economyState.miningDeposits[operation.depositID];
    assert.ok(deposit, "a durable deposit exists");
    assert.equal(deposit.arrivalStationID, station.stationID);
    assert.equal(deposit.destinationStationID, station.stationID);
    assert.equal(deposit.corporationID, demand.corporationID);
    assert.equal(deposit.creditRawOre, true);
    const after = Object.values(rows()).filter(row => Number(row.yieldTypeID) === demand.oreTypeID)
      .reduce((sum, row) => sum + Math.max(0, Number(row.remainingQuantity) || 0), 0);
    assert.ok(after < before, "mining debited the Curse field");
    const accounting = flight.miningManifest.virtualMiningAccounting;
    assert.equal(accounting.unassignedDepletedUnits, 0);

    // 5. Credit the delivery (isolated economy, no market) and prove idempotence.
    const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...port, ledger });
    const stock = () => ledger.factionResources.available(ANGEL, demand.oreTypeID, station.stationID);
    assert.equal(stock(), 0);
    await economy._testing.processPendingMiningDeposits(population, new Map(), tick + 1000, null, supply.adjustStocks);
    assert.equal(economyState.miningDeposits[operation.depositID].status, "delivered",
      economyState.miningDeposits[operation.depositID].lastError);
    const credited = stock();
    // REPLACES "credited equals accounting.transferredUnits": since #279 a wing mines until
    // its hold is full (several cycles, possibly beyond the request) and the accounting
    // object holds only the last cycle's transaction. The deposit is the custody record:
    // it must equal what the dock received, and no more than the field gave up.
    const depositUnits = economyState.miningDeposits[operation.depositID].ore
      .reduce((sum, row) => sum + row.quantity, 0);
    assert.equal(credited, depositUnits, "delivered blocks equal the deposit");
    assert.ok(accounting.transferredUnits <= credited);
    assert.ok(credited <= before - after, "nothing is credited that the field did not give up");
    assert.ok(credited > 0);
    await economy._testing.processPendingMiningDeposits(population, new Map(), tick + 2000, null, supply.adjustStocks);
    assert.equal(stock(), credited, "settlement replay does not duplicate stock");
    t.diagnostic(JSON.stringify({ fieldSystem, mined: before - after, creditedBlocks: credited }));

    // 6. Refining (existing ore stage, now also for pirate docks): blocks awaiting
    //    refining, a pending run and the finished product are each counted once.
    const demandPort = require("../src/space/npc/ambientTraffic/livingPirateIceDemand").forPort(port);
    const portion = port.reprocessingStage.describeOrePortion(port.getReprocessing(), demand.oreTypeID,
      port.getNpcRefineryEfficiency(station.stationID));
    const wholePortions = Math.floor(credited / portion.portionSize);
    const expectedHW = Math.floor(portion.perPortion.get(HEAVY_WATER) * wholePortions);
    const expectedLeftover = credited - wholePortions * portion.portionSize;
    assert.ok(expectedHW > 0);
    let clock = tick + 3_600_000;
    const heavy = async need => {
      clock += 3_600_000;
      const fresh = await port.refreshMineralPolicy(population, clock);
      const row = fresh.factions.find(f => f.factionID === ANGEL).materials.find(m => m.typeID === HEAVY_WATER);
      assert.equal(row.need, 0, "real recipes still need no Heavy Water");
      Object.assign(row, { need, needShortfall: Math.max(0, need - row.covered) }); // FIXTURE NEED
      return { policy: fresh, row };
    };
    const need = expectedHW + 30000; // FIXTURE: larger than what the trip delivered, so something is still uncovered
    let state = await heavy(need);
    assert.equal(state.row.covered, expectedHW, "blocks awaiting refining count once, as the product they will yield");
    const asked = demandPort.shortages(state.policy, []).filter(row => row.factionID === ANGEL && row.factoryShortfall > 0);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].shortage, Math.ceil((need - expectedHW) / portion.perPortion.get(HEAVY_WATER)) * portion.portionSize,
      "the next request asks only for what is still uncovered");
    const refine = stageClock => require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
      port, pass: new Map([["stockMap", new Map()]]), nowMs: stageClock });
    const products = () => ledger.factionResources.available(ANGEL, HEAVY_WATER, station.stationID);
    assert.equal(products(), 0);
    await refine(clock + 1);
    const runs = Object.values(economyState.reprocessingRuns).filter(r => r.stationID === station.stationID && r.oreTypeID === demand.oreTypeID);
    assert.equal(runs.length, 1, "exactly one refining run for the delivered blocks");
    state = await heavy(need);
    assert.equal(state.row.covered, expectedHW, "a pending run is counted once, not as blocks plus promised product");
    for (let i = 2; i < 6 && runs[0].status !== "settled"; i++) await refine(clock + i);
    assert.equal(runs[0].status, "settled", runs[0].lastError);
    assert.equal(products(), expectedHW, "exact refined Heavy Water at the reprocessing yield");
    assert.equal(stock(), expectedLeftover, "only whole portions are refined; any leftover stays raw");
    const balances = ledger.factionResources.listBalances();
    await refine(clock + 20); await refine(clock + 21);
    assert.deepEqual(ledger.factionResources.listBalances(), balances, "replaying the stage refines nothing more");
    assert.equal(Object.values(economyState.reprocessingRuns).filter(r => r.stationID === station.stationID && r.oreTypeID === demand.oreTypeID).length, 1);
    state = await heavy(expectedHW);
    assert.equal(state.row.covered, expectedHW, "the product is counted once");
    assert.equal(state.row.needShortfall, 0, "the need is now cleared by product");
    assert.deepEqual(demandPort.shortages(state.policy, []).filter(row => row.factionID === ANGEL && row.mineralTypeID === HEAVY_WATER), [],
      "no further Heavy Water request; other products keep their own minimum");
    t.diagnostic(JSON.stringify({ refinedHeavyWater: expectedHW, leftoverBlocks: expectedLeftover }));
    assert.equal(marketCalls, 0);
    assert.equal(economyStore.writeState(economyState, { force: true, fullRewrite: true }).success, true);
  } finally {
    runtime.machines.cleanupPhysicalFlight(flight);
  }
});
