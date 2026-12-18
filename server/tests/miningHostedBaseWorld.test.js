"use strict";

require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const nowMs = 1_700_000_000_000;
let fixture;

async function fresh() {
  if (fixture) return fixture;
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger });
  const population = universe.plan.buildPopulationPlan(1000, nowMs);
  universe._testing.setRuntimeStateForTest(population, nowMs);
  ledger.factionAccess.configure(population);
  let marketCalls = 0;
  // An explicit private client: these faction stages must never reach a daemon.
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("HOSTED_BASE_TEST_MARKET_CALL"); } },
  });
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, nowMs);
  fixture = { ledger, universe, population, economy, state, port, policy,
    catalog: require(root + "livingEconomyCatalog"), marketCalls: () => marketCalls };
  return fixture;
}

function reserve(f, factionID) {
  const request = f.policy.mining.shortages.find(row => row.factionID === factionID && row.oreTypeID === 1230);
  assert.ok(request, `faction ${factionID}: missing fresh Veldspar request`);
  const miner = f.policy.factions.find(row => row.factionID === factionID).miners
    .find(row => row.corporationID === request.corporationID);
  assert.ok(miner);
  return { request, flight: f.population.flights[miner.flightID], station: f.catalog.getStation(request.stationID) };
}

function claim(f, flight, station, missionID, typeID = 1230, resourceFamily = "ore", quantity = 100) {
  return f.universe.missions.claimMinerFlightForMission(flight.flightID, missionID, typeID, {
    corporationID: flight.homeCorporationID, factionID: flight.homeFactionID,
    stationID: station.stationID, destinationSystemID: station.systemID,
    resourceFamily, requestedUnits: quantity,
  });
}

function arrive(f, flight, station, typeID, quantity, cycleID, resourceFamily = "ore", options = {}) {
  flight.currentSystemID = station.systemID;
  flight.miningManifest = { cycleID, cycleNumber: 1, systemID: station.systemID,
    completedAtMs: nowMs + 1, resourceFamily,
    ore: [{ typeID, quantity, typeName: f.catalog.getGood(typeID).name, volume: f.catalog.getGood(typeID).volume }] };
  return f.economy.notifyMiningArrival(flight, station.stationID, nowMs + 2, { resourceFamily, ...options });
}

test("all four fresh empire Veldspar requests are claimed by docked wings and refined at their hosted bases", { skip }, async t => {
  const f = await fresh(), stockMap = new Map(), deliveries = [];
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...f.port, ledger: f.ledger });
  for (const factionID of [500001, 500002, 500003, 500004]) {
    await t.test(String(factionID), () => {
      const { request, flight, station } = reserve(f, factionID);
      assert.equal(flight.phase, "docked");
      assert.equal(flight.materialized, false);
      assert.ok(flight.missionID == null, "a fresh eligible wing has no mission claim");
      assert.notEqual(station.corporationID, request.corporationID);
      assert.equal(request.shortage, 60000);
      const result = claim(f, flight, station, `MM-hosted-${factionID}`, 1230, "ore", request.shortage);
      assert.equal(result.success, true, result.errorMsg);
      assert.equal(flight.missionCorporationID, request.corporationID);
      assert.equal(flight.missionDestinationStationID, request.stationID);
      assert.equal(arrive(f, flight, station, 1230, request.shortage, `hosted-${factionID}`), true);
      const deposit = f.state.miningDeposits[flight.miningManifest.depositID];
      assert.equal(deposit.arrivalStationID, station.stationID);
      assert.equal(deposit.destinationStationID, station.stationID);
      assert.equal(deposit.corporationID, request.corporationID);
      assert.equal(deposit.creditRawOre, true);
      assert.equal(f.ledger.factionResources.available(factionID, 1230, station.stationID), 0);
      deliveries.push({ factionID, request, flight, station, deposit });
    });
  }
  assert.equal(deliveries.length, 4, "every empire must reach station custody");
  await f.economy._testing.processPendingMiningDeposits(f.population, stockMap, nowMs + 3, null, supply.adjustStocks);
  for (const { factionID, request, station, deposit } of deliveries) {
    assert.equal(deposit.status, "delivered", deposit.lastError);
    assert.equal(f.ledger.factionResources.available(factionID, 1230, station.stationID), request.shortage);
    assert.equal(f.ledger.factionResources.available(factionID, 34, station.stationID), 0);
  }
  const raw = await f.port.refreshMineralPolicy(f.population, nowMs + 60000);
  assert.ok(raw.factions.filter(row => row.factionID <= 500004)
    .every(row => row.minerals.find(mineral => mineral.typeID === 34).ready === 0), "raw ore is not ready Tritanium");
  await require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
    port: f.port, pass: new Map([["stockMap", stockMap]]), nowMs: nowMs + 60001,
  });
  // Refinery custody deliberately commits the source debit and output credit
  // on separate passes. The pending promise must not count as ready stock.
  const pending = await f.port.refreshMineralPolicy(f.population, nowMs + 120000);
  assert.ok(pending.factions.filter(row => row.factionID <= 500004)
    .every(row => row.minerals.find(mineral => mineral.typeID === 34).ready === 0));
  assert.equal(Object.values(f.state.reprocessingRuns).filter(run => run.status === "pending").length, 4);
  await require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
    port: f.port, pass: new Map([["stockMap", stockMap]]), nowMs: nowMs + 120001,
  });
  const refined = await f.port.refreshMineralPolicy(f.population, nowMs + 180000);
  for (const { factionID, request, station } of deliveries) {
    const portion = f.port.reprocessingStage.describeOrePortion(f.port.getReprocessing(), 1230,
      f.port.getNpcRefineryEfficiency(station.stationID));
    const expected = Math.floor(request.shortage / portion.portionSize) * portion.perPortion.get(34);
    assert.ok(expected > 0);
    assert.equal(f.ledger.factionResources.available(factionID, 1230, station.stationID), 0);
    assert.equal(f.ledger.factionResources.available(factionID, 34, station.stationID), expected);
    assert.equal(refined.factions.find(row => row.factionID === factionID).minerals.find(row => row.typeID === 34).ready, expected);
    const runs = Object.values(f.state.reprocessingRuns).filter(run => run.stationID === station.stationID);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "settled", runs[0].lastError);
    // The shared faction shelf may be refined by the station's industrial
    // employer. The miner still owns its delivery receipt; neither changes
    // physical station ownership or moves the cargo to another dock.
    const refiner = require(root + "factionProductionOwners").getEmployer(runs[0].corporationID);
    assert.equal(refiner.factionID, factionID);
    assert.equal(f.ledger.factionAccess.authorize(refiner, station.stationID), true);
    t.diagnostic(JSON.stringify({ factionID, stationID: station.stationID, requestedOre: request.shortage, readyTritanium: expected }));
  }
  const balances = f.ledger.factionResources.listBalances();
  await f.economy._testing.processPendingMiningDeposits(f.population, stockMap, nowMs + 180001, null, supply.adjustStocks);
  await require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
    port: f.port, pass: new Map([["stockMap", stockMap]]), nowMs: nowMs + 180002,
  });
  assert.deepEqual(f.ledger.factionResources.listBalances(), balances, "settlement/refining replay duplicated stock");
  assert.equal(f.marketCalls(), 0);
  const corporations = f.population.corporateTerritories.corporations;
  t.diagnostic(JSON.stringify({ authorityCompanies: corporations.length,
    maxBasesPerCompany: Math.max(...corporations.map(row => row.bases.length)),
    explicitHostingRows: f.population.corporateTerritories.rules.hosting.length,
    empireHostingRule: f.population.corporateTerritories.rules.empireHostingRule }));
});

test("all five pirate reserve requests retain their physically owned destinations through native arrivals", { skip }, async t => {
  const f = await fresh();
  for (const factionID of [500010, 500011, 500012, 500019, 500020]) {
    const { request, flight, station } = reserve(f, factionID);
    assert.equal(station.corporationID, request.corporationID);
    const result = claim(f, flight, station, `MM-owned-${factionID}`, 1230, "ore", request.shortage);
    assert.deepEqual(result, { success: false, errorMsg: "DEDICATED_PIRATE_MINER" });
    assert.ok(flight.missionID == null, "the dedicated wing never takes an ordinary claim");
    assert.equal(arrive(f, flight, station, 1230, request.shortage, `owned-${factionID}`, "ore", {
      destinationStationID: station.stationID, destinationSystemID: station.systemID,
      destinationCorporationID: request.corporationID, destinationFactionID: factionID, creditRawOre: true,
    }), true);
    const deposit = f.state.miningDeposits[flight.miningManifest.depositID];
    assert.equal(deposit.arrivalStationID, station.stationID);
    assert.equal(deposit.destinationStationID, station.stationID);
    assert.equal(deposit.corporationID, request.corporationID);
    assert.equal(deposit.supplierCorporationID, request.corporationID);
    assert.deepEqual(deposit.ore.map(row => [row.typeID, row.quantity]), [[1230, request.shortage]]);
    t.diagnostic(JSON.stringify({ factionID, stationID: station.stationID, corporationID: request.corporationID }));
  }
});

test("ordinary claims and arrival accept other ore, ice, gas, moon ore, minerals and materials at a hosted base", { skip }, async t => {
  const f = await fresh(), { flight, station } = reserve(f, 500001), before = new Map();
  for (const [typeID, resourceFamily] of [[1228, "ore"], [16265, "ice"], [30370, "gas"],
    [45490, "ore"], [34, "ore"], [3689, "ore"]]) {
    f.universe.missions.releaseMinerFlightClaim(flight.flightID);
    const good = f.catalog.getGood(typeID);
    assert.ok(good);
    before.set(typeID, f.ledger.factionResources.available(flight.homeFactionID, typeID, station.stationID));
    const result = claim(f, flight, station, `MM-material-${typeID}`, typeID, resourceFamily);
    assert.equal(result.success, true, `${good.name}: ${result.errorMsg}`);
    assert.equal(arrive(f, flight, station, typeID, 100, `material-${typeID}`, resourceFamily), true, good.name);
    const deposit = f.state.miningDeposits[flight.miningManifest.depositID];
    assert.equal(deposit.destinationStationID, station.stationID);
    assert.equal(deposit.corporationID, flight.homeCorporationID);
    assert.deepEqual(deposit.ore.map(row => [row.typeID, row.quantity]), [[typeID, 100]]);
    t.diagnostic(good.name);
  }
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...f.port, ledger: f.ledger });
  await f.economy._testing.processPendingMiningDeposits(f.population, new Map(), nowMs + 180003, null, supply.adjustStocks);
  for (const [typeID, quantity] of before) {
    assert.equal(f.ledger.factionResources.available(flight.homeFactionID, typeID, station.stationID), quantity + 100);
    assert.equal(f.state.miningDeposits[`LEM-material-${typeID}`].status, "delivered");
  }
  const balances = f.ledger.factionResources.listBalances();
  await f.economy._testing.processPendingMiningDeposits(f.population, new Map(), nowMs + 180004, null, supply.adjustStocks);
  assert.deepEqual(f.ledger.factionResources.listBalances(), balances);
  assert.equal(f.marketCalls(), 0);
});

test("foreign stations, same-faction stations without a base, and revoked bases still refuse ordinary claims and delivery", { skip }, async () => {
  const f = await fresh(), { flight, station } = reserve(f, 500001);
  f.universe.missions.releaseMinerFlightClaim(flight.flightID);
  const employer = require(root + "factionProductionOwners").getEmployer(flight.homeCorporationID);
  const world = require("../src/space/worldData");
  const unrelated = world.getStations().map(row => f.catalog.getStation(row.stationID))
    .find(row => row.factionID === flight.homeFactionID && !f.ledger.factionAccess.authorize(employer, row.stationID));
  assert.ok(unrelated, "a same-faction NPC station without an authorized mining base is required");
  for (const denied of [reserve(f, 500002).station, unrelated]) {
    assert.deepEqual(claim(f, flight, denied, "MM-denied"),
      { success: false, errorMsg: "MINER_DESTINATION_CORPORATION_MISMATCH" });
    assert.equal(flight.missionID, null);
  }
  assert.equal(claim(f, flight, station, "MM-revoked").success, true);
  const rules = f.population.corporateTerritories.rules;
  const savedRule = rules.empireHostingRule, savedHosting = rules.hosting;
  try {
    rules.empireHostingRule = 0;
    rules.hosting = [];
    // A destination approved at claim time must be checked again at arrival.
    assert.equal(arrive(f, flight, station, 1230, 100, "revoked"), false);
    f.universe.missions.releaseMinerFlightClaim(flight.flightID);
    assert.deepEqual(claim(f, flight, station, "MM-after-revocation"),
      { success: false, errorMsg: "MINER_DESTINATION_CORPORATION_MISMATCH" });
  } finally {
    rules.empireHostingRule = savedRule;
    rules.hosting = savedHosting;
  }
  assert.equal(claim(f, flight, station, "MM-restored").success, true);
});
