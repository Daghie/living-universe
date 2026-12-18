"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("a real population hauler collects a paid market purchase through native route and arrival authority", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const root = "../src/space/npc/ambientTraffic/", nowMs = 1700000000000;
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, nowMs);
  universe._testing.setRuntimeStateForTest(population, nowMs);
  const economy = require(root + "livingEconomyRuntime");
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort(), ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog"), planner = require(root + "livingEconomyRoutePlanner");
  const ore = catalog.PROCUREMENT_INPUT_GOODS.find(good => good.name === "Veldspar");
  assert.ok(ore);
  let selected;
  for (const flight of Object.values(population.flights)) {
    if (!["hauler", "convoy"].includes(flight.family)) continue;
    const home = catalog.getStation(flight.operationalBaseStationID);
    const employer = home && ledger.factionAccess.atStation(home.stationID, "industry");
    if (!employer) continue;
    for (const foreign of catalog.STATIONS) {
      if (foreign.stationID === home.stationID) continue;
      const route = planner.buildRouteSpec(home, foreign);
      if (!route || route.riskBand !== "highsec" || route.systemIDs.length > 13) continue;
      flight.phase = "docked"; flight.materialized = false; flight.currentSystemID = home.systemID;
      flight.currentNodeIndex = 0; flight.direction = 1; flight.freightJobID = null; flight.freightReposition = null;
      flight.dynamicRouteSpec = route; flight.routeID = route.routeID;
      const living = { ...population, flights: { [flight.flightID]: flight } };
      const input = { corporationID: employer.corporationID, stationID: foreign.stationID,
        destinationStationID: home.stationID, typeID: ore.typeID, typeName: ore.name,
        volume: ore.volume, quantity: 10, price: 1, orderID: "701" };
      const reservation = port.stationCollection.reserve(input, living, nowMs);
      if (reservation) { selected = { flight, home, foreign, employer, living, input, reservation }; break; }
    }
    if (selected) break;
  }
  assert.ok(selected, "a real industrial hauler can visit a public market inside its own faction territory on the initial highsec policy");
  const { flight, home, foreign, employer, living, input, reservation } = selected;
  require(root + "livingFactionAccounts").ensureAccount(state.procurement, employer.corporationID, 1000, nowMs);
  const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
  const original = marketDaemonClient.call; let fills = 0;
  marketDaemonClient.call = async method => {
    if (method === "GetOrder") return { source: "seed", state: "open", owner_id: 0, row: {
      order_id: "701", station_id: foreign.stationID, type_id: ore.typeID, price: 1, vol_remaining: 10, bid: false } };
    if (method === "FillOrder") { fills++; return { price: 1, filled_quantity: 10, vol_remaining: 0, state: "filled" }; }
    throw Error(`Unexpected market call ${method}`);
  };
  try {
    const exchange = port.getStationExchange();
    const trade = await exchange.buy({ ...input, collection: { jobID: reservation.jobID } });
    port.stationCollection.reconcile(living, nowMs + 1);
    const job = state.jobs[reservation.jobID];
    assert.equal(job.status, "in_transit"); assert.equal(fills, 0);
    flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
    flight.currentSystemID = flight.dynamicRouteSpec.systemIDs.at(-1);
    assert.equal(economy.notifyStationArrival(flight, foreign.stationID, nowMs + 1000), true);
    port.stationCollection.reconcile(living, nowMs + 1001);
    await exchange.recover();
    assert.equal(fills, 1); assert.equal(ledger.factionResources.available(employer.factionID, ore.typeID, home.stationID), 0);
    port.stationCollection.reconcile(living, nowMs + 2000);
    assert.equal(job.destinationStationID, home.stationID); assert.equal(job.status, "in_transit");
    flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
    flight.currentSystemID = flight.dynamicRouteSpec.systemIDs.at(-1);
    assert.equal(economy.notifyStationArrival(flight, home.stationID, nowMs + 3000), true);
    port.stationCollection.reconcile(living, nowMs + 3001);
    assert.equal(trade.status, "settled");
    assert.equal(ledger.factionResources.available(employer.factionID, ore.typeID, home.stationID), 10);
    assert.equal(ledger.factionResources.available(employer.factionID, ore.typeID, foreign.stationID), 0);
  } finally {
    marketDaemonClient.call = original;
    require("../src/services/market/marketProxyService").__testHooks.stopMarketExpiryPollerForTests();
  }
});

test("paid finite inputs feed a real blueprint job and a 400-pilot trading review stays bounded", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const root = "../src/space/npc/ambientTraffic/", nowMs = 1700000000000;
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, nowMs);
  const economy = require(root + "livingEconomyRuntime");
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  const port = economy._testing.buildPulsePort(), ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog"), industry = require(root + "livingEconomyIndustry");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...port, ledger });
  const station = supply.stations().find(s => s.factionResourceAccess && catalog.GOODS.some(g =>
    g.category === catalog.CATEGORY.AMMO && catalog.getProducerCeiling(s, g) > 0 && industry.getRecipe(g)?.materials.length));
  assert.ok(station);
  const good = catalog.GOODS.find(g => g.category === catalog.CATEGORY.AMMO &&
    catalog.getProducerCeiling(station, g) > 0 && industry.getRecipe(g)?.materials.length);
  assert.ok(good);
  const recipe = industry.getRecipe(good), stock = new Map();
  const blueprint = industry._testing.createBlueprintAsset(state, { corporationID: station.corporationID,
    stationID: station.stationID, blueprintTypeID: recipe.blueprintTypeID, productTypeID: good.typeID,
    original: false, runsRemaining: 1, materialEfficiency: 0, timeEfficiency: 0 }, nowMs);
  const pilot = { pilotID: 1, name: "Finite supply manufacturer", skills: {} };
  state.industryPilots[1] = pilot;
  const candidate = { station, good, recipe, runs: 1, outputQuantity: recipe.productQuantityPerRun };
  assert.equal(industry._testing.createManufacturingJob(state, candidate, blueprint, pilot, stock, supply.getStockRow, nowMs), null);
  const accounts = require(root + "livingFactionAccounts");
  accounts.ensureAccount(state.procurement, station.corporationID, 10000000, nowMs);
  const exchange = require(root + "livingStationExchange").createStationExchange({ state,
    checkpoint: () => port.commitFactionSource({ sourceRecords: [] }), pool: ledger.factionResources,
    accountFor: id => accounts.accountFor(state.procurement, id), canUseStation: () => true,
    market: async () => {}, purchase: async row => ({ quantity: row.quantity, price: row.price }) });
  let cost = 0;
  for (const material of recipe.materials) {
    cost += material.quantityPerRun;
    await exchange.buy({ corporationID: station.corporationID, stationID: station.stationID,
      typeID: material.typeID, quantity: material.quantityPerRun, price: 1, orderID: `input:${material.typeID}` });
  }
  const job = industry._testing.createManufacturingJob(state, candidate, blueprint, pilot, stock, supply.getStockRow, nowMs);
  assert.ok(job);
  const dependencies = { ...supply, addEvent: () => {} };
  assert.equal(await industry._testing.reserveInputs(state, job, stock, dependencies, nowMs), true);
  assert.equal(await industry._testing.completeJob(state, job, stock, dependencies, job.endsAtMs + 1), true);
  assert.equal(ledger.factionResources.available(station.factionID, good.typeID, station.stationID), recipe.productQuantityPerRun);
  assert.equal(accounts.accountFor(state.procurement, station.corporationID).cashISK, 10000000 - cost);
  assert.equal(blueprint.runsRemaining, 0);
  for (const material of recipe.materials) assert.equal(ledger.factionResources.available(station.factionID, material.typeID, station.stationID), 0);

  const stage = require(root + "livingEconomyPulseStages/21-stationTrading");
  const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
  const original = marketDaemonClient.call;
  let calls = 0, writes = 0;
  const measured = { ...port, stationTradingEnabled: () => true,
    commitFactionSource: request => { writes++; return port.commitFactionSource(request); } };
  marketDaemonClient.call = async method => { assert.equal(method, "GetOrders"); calls++; return { buys: [], sells: [] }; };
  const cpu = process.cpuUsage(), started = performance.now();
  try {
    for (let review = 0; review < 5; review++) await stage.run({ port: measured, livingState: population, nowMs,
      pass: new Map([["planningShard", { regionID: station.regionID, stations: catalog.STATIONS.filter(s => s.regionID === station.regionID) }]]) });
    assert.ok(calls > 0 && calls <= 80);
    assert.equal(writes, 5, "read-only reviews batch their metadata checkpoint");
    const elapsedCpu = process.cpuUsage(cpu);
    t.diagnostic(JSON.stringify({ pilots: Object.keys(population.actors).length, reviews: 5,
      elapsedMs: performance.now() - started, cpuMs: (elapsedCpu.user + elapsedCpu.system) / 1000,
      bookCalls: calls, metadataCheckpoints: writes, note: "Empty books; actual production planner and durable metadata, no live tick." }));
  } finally { marketDaemonClient.call = original; }
});
