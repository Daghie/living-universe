"use strict";

// Pirate factions and ice (issue #300): authorization and demand.
// The need for an ice product is a FIXTURE need here: today no pirate faction's
// real recipes use an ice product, so the tests write a shelf-free manufacturing
// need into the captured reserve policy, the same field the real policy fills from
// measured use and the recovery burst.
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const nowMs = 1_700_000_000_000;
const PIRATES = [500010, 500011, 500012, 500019, 500020];
const HEAVY_WATER = 16272;
let fixture;

async function fresh() {
  if (fixture) return fixture;
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    corporationStockLedger: ledger, config: { miningMissionsEnabled: true },
  });
  const population = universe.plan.buildPopulationPlan(1000, nowMs);
  universe._testing.setRuntimeStateForTest(population, nowMs);
  ledger.factionAccess.configure(population);
  // Fresh-world issue of every wing's real fit and spare kits, so refit is possible.
  assert.equal(universe.machines.ensureCorporationStockGenesis(population, nowMs).deficits, 0);
  let marketCalls = 0;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("PIRATE_ICE_TEST_MARKET_CALL"); } },
  });
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, nowMs);
  fixture = { ledger, universe, population, economy, state, port, policy,
    catalog: require(root + "livingEconomyCatalog"), marketCalls: () => marketCalls };
  return fixture;
}

function stage() { return require(root + "livingEconomyPulseStages/23-miningStockDemand"); }
function run(f, at) {
  return stage().run({ port: f.port, nowMs: at, pass: new Map([["stockMap", new Map()],
    ["planningShard", { stations: [], regionID: 0 }]]) });
}
function faction(f, id) { return f.policy.factions.find(row => row.factionID === id); }
function setNeed(f, id, typeID, need) {
  const material = faction(f, id).materials.find(row => row.typeID === typeID);
  assert.ok(material, `faction ${id}: ice product ${typeID} must be a policy material`);
  Object.assign(material, { need, covered: 0, needShortfall: need });
}
function clearNeeds(f) {
  for (const group of f.policy.factions) for (const m of group.materials) {
    if (f.catalog.getGood(m.typeID)?.category === "ice_product") {
      m.covered = f.policy.config.iceProductMinimum;
      if (m.need !== undefined) Object.assign(m, { need: 0, needShortfall: 0 });
    }
  }
  f.state.miningDemands = {};
  f.state.miningDemandWatch = {};
}
function iceDemands(f, id) {
  return Object.values(f.state.miningDemands).filter(d => d.factionID === id && d.resourceFamily === "ice" && d.status === "open");
}
async function raise(f, at) {
  const wait = f.port.getMiningDemandBlockedForMs();
  await run(f, at);
  await run(f, at + wait + 1);
}

test("every pirate faction's policy carries a shelf-free manufacturing need for ice products only", { skip }, async () => {
  const f = await fresh();
  for (const id of PIRATES) {
    const iceRows = faction(f, id).materials.filter(m => m.need !== undefined);
    assert.equal(iceRows.length, 7, `faction ${id}: seven ice products`);
    assert.ok(iceRows.every(m => m.need === 0 && m.needShortfall === 0),
      `faction ${id}: real recipes and fits need no ice product, whatever the shelf target says`);
    assert.ok(faction(f, id).materials.find(m => m.typeID === HEAVY_WATER).working > 0,
      "the generic shelf target still exists and is not used for pirates");
  }
  for (const id of [500001, 500002, 500003, 500004]) {
    assert.ok(faction(f, id).materials.every(m => m.need === undefined), "empire policy rows are unchanged");
  }
});

test("(iii) a covered small minimum and no manufacturing need raise no additional pirate ice request", { skip }, async () => {
  const f = await fresh();
  clearNeeds(f);
  await raise(f, nowMs + 1000);
  for (const id of PIRATES) assert.equal(iceDemands(f, id).length, 0, `faction ${id}`);
  assert.equal(Object.values(f.state.miningDemands).filter(d => d.resourceFamily === "ice" && PIRATES.includes(d.factionID)).length, 0);
});

test("(i) with a fixture need, each pirate faction raises a raw-ice request its own docked wing is accepted for", { skip }, async t => {
  const f = await fresh();
  const catalog = f.catalog;
  for (const id of PIRATES) {
    await t.test(String(id), async () => {
      clearNeeds(f);
      setNeed(f, id, HEAVY_WATER, 30000);
      await raise(f, nowMs + 600000 + id);
      const demands = iceDemands(f, id);
      assert.ok(demands.length >= 1, "an ice request must be raised");
      for (const other of PIRATES.filter(x => x !== id)) assert.equal(iceDemands(f, other).length, 0);
      const demand = demands[0];
      const raw = catalog.getGood(demand.oreTypeID);
      assert.equal(raw.category, "raw_ice");
      assert.ok(demand.requestedUnits > 0);
      assert.equal(demand.mineralTypeID, HEAVY_WATER, "the request names the product the factory needs");
      const station = catalog.getStation(demand.stationID);
      assert.equal(station.corporationID, demand.corporationID, "delivery goes to the faction's own station");
      const request = { missionID: `MM-pirate-ice-${id}`, typeID: demand.oreTypeID, typeName: demand.oreTypeName,
        requestedUnits: demand.requestedUnits, corporationID: demand.corporationID, stationID: demand.stationID,
        destinationStationID: demand.stationID, destinationSystemID: demand.systemID, factionID: demand.factionID,
        resourceFamily: "ice", nowMs: nowMs + 700000 };
      // Discovery is incremental: the mission service re-asks every planning turn.
      let plan, turns = 0;
      do {
        plan = f.universe.missions.planKnownSpaceIce({ ...request, nowMs: request.nowMs + 1000 * turns });
        turns += 1;
      } while (!plan.success && /BACKLOG/.test(String(plan.errorMsg)) && turns < 200);
      assert.equal(plan.success, true, JSON.stringify(plan));
      assert.notEqual(plan.errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER");
      const chosen = f.population.flights[plan.data.flightID];
      assert.equal(chosen.homeFactionID, id, "the wing is the faction's own");
      assert.equal(chosen.homeCorporationID, demand.corporationID);
      assert.equal(chosen.phase, "docked");
      assert.equal(plan.data.pirateTrip, true, "dedicated wings use pirate ice trips");
      const own = (plan.data.diagnostics?.fleetRejections || [])
        .filter(row => f.population.flights[row.flightID]?.homeFactionID === id);
      assert.deepEqual(own.filter(row => ["DESTINATION_NOT_AUTHORIZED", "NO_VALID_RESOURCE_WORK"].includes(row.reason)), []);
      t.diagnostic(JSON.stringify({ id, raw: raw.name, units: demand.requestedUnits, flight: chosen.flightID }));
    });
  }
});

test("(iv) a pirate wing is still refused for a station of another faction or an unrelated station", { skip }, async () => {
  const f = await fresh();
  const world = require("../src/space/worldData");
  const catalog = f.catalog;
  const owners = require(root + "factionProductionOwners");
  const angel = faction(f, 500011);
  const miner = angel.miners[0];
  const own = catalog.getStation(miner.stationID);
  const flight = f.population.flights[miner.flightID];
  const base = { corporationID: own.corporationID, factionID: 500011, typeID: 16265, typeName: "White Glaze",
    requestedUnits: 2, resourceFamily: "ice", missionID: "MM-denied", nowMs };
  const foreign = catalog.getStation(60000880); // Caldari Navy station
  const unrelated = world.getStations().map(row => catalog.getStation(row.stationID))
    .find(row => row && row.corporationID !== own.corporationID && row.stationID !== own.stationID &&
      !owners.EMPLOYERS.some(e => e.pirate && e.corporationID === row.corporationID));
  for (const denied of [foreign, unrelated]) {
    const plan = f.universe.missions.planKnownSpaceIce({ ...base, stationID: denied.stationID,
      destinationStationID: denied.stationID, destinationSystemID: denied.systemID });
    assert.equal(plan.errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER", `station ${denied.stationID}`);
    f.universe.missions.releaseMinerFlightClaim(flight.flightID);
    assert.deepEqual(f.universe.missions.claimMinerFlightForMission(flight.flightID, "MM-denied", 16265,
      { ...base, stationID: denied.stationID, destinationStationID: denied.stationID, destinationSystemID: denied.systemID,
        dynamicIceJourney: true }),
    { success: false, errorMsg: "DEDICATED_PIRATE_MINER" });
  }
  // a pirate corporation may not supply for another pirate faction's station
  const other = faction(f, 500010).miners[0];
  const otherStation = catalog.getStation(other.stationID);
  const cross = f.universe.missions.planKnownSpaceIce({ ...base, stationID: otherStation.stationID,
    destinationStationID: otherStation.stationID, destinationSystemID: otherStation.systemID,
    corporationID: otherStation.corporationID, factionID: 500010 });
  assert.equal(cross.success, true, "Guristas' own request is served");
  assert.equal(f.population.flights[cross.data.flightID].homeFactionID, 500010,
    "only a Guristas wing is ever chosen for a Guristas station, never an Angel wing");
  assert.equal(f.universe.missions.claimMinerFlightForMission(flight.flightID, "MM-cross", 16265,
    { ...base, corporationID: otherStation.corporationID, factionID: 500010, stationID: otherStation.stationID,
      destinationStationID: otherStation.stationID, destinationSystemID: otherStation.systemID,
      dynamicIceJourney: true }).success, false, "Angel never delivers ice to Guristas");
  assert.equal(f.marketCalls(), 0);
});
