"use strict";

// Pirate ice refining through the real pulse stage and the real reserve policy
// (owner, 8 Oct 2026). Raw ice is delivered to each pirate faction's own station
// by the production arrival path, then refined by the existing ore stage. The need
// for Heavy Water is a FIXTURE need (no pirate recipe needs ice today). Empire raw
// ice must be left exactly alone.
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";
const nowMs = 1_700_000_000_000;
const GLACIAL = 16263, WHITE_GLAZE = 16265, HEAVY_WATER = 16272, BLOCKS = 100;
let fixture;

async function fresh() {
  if (fixture) return fixture;
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger });
  const population = universe.plan.buildPopulationPlan(1000, nowMs);
  universe._testing.setRuntimeStateForTest(population, nowMs);
  ledger.factionAccess.configure(population);
  let marketCalls = 0;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("PIRATE_ICE_REFINING_MARKET_CALL"); } },
  });
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  const port = economy._testing.buildPulsePort();
  const policy = await port.refreshMineralPolicy(population, nowMs);
  fixture = { ledger, universe, population, economy, state, port, policy, clock: nowMs,
    catalog: require(root + "livingEconomyCatalog"), marketCalls: () => marketCalls };
  return fixture;
}

function base(f, factionID) {
  const miner = f.policy.factions.find(row => row.factionID === factionID).miners[0];
  return { flight: f.population.flights[miner.flightID], station: f.catalog.getStation(miner.stationID) };
}

async function deliver(f, factionID, typeID, label) {
  const { flight, station } = base(f, factionID);
  f.universe.missions.releaseMinerFlightClaim(flight.flightID);
  const claim = f.universe.missions.claimMinerFlightForMission(flight.flightID, `MM-${label}`, typeID, {
    corporationID: flight.homeCorporationID, factionID: flight.homeFactionID, stationID: station.stationID,
    destinationSystemID: station.systemID, resourceFamily: "ice", requestedUnits: BLOCKS });
  if (flight.pirateMining) assert.equal(claim.errorMsg, "DEDICATED_PIRATE_MINER");
  else assert.equal(claim.success, true, claim.errorMsg);
  const good = f.catalog.getGood(typeID);
  flight.currentSystemID = station.systemID;
  flight.miningManifest = { cycleID: label, cycleNumber: 1, systemID: station.systemID, completedAtMs: f.clock + 1,
    resourceFamily: "ice", ore: [{ typeID, quantity: BLOCKS, typeName: good.name, volume: good.volume }] };
  assert.equal(f.economy.notifyMiningArrival(flight, station.stationID, f.clock + 2, { resourceFamily: "ice",
    destinationStationID: station.stationID, destinationSystemID: station.systemID,
    destinationCorporationID: flight.homeCorporationID, destinationFactionID: factionID,
    creditRawOre: true }), true);
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...f.port, ledger: f.ledger });
  await f.economy._testing.processPendingMiningDeposits(f.population, new Map(), f.clock + 3, null, supply.adjustStocks);
  f.universe.missions.releaseMinerFlightClaim(flight.flightID);
  return { flight, station };
}

const refine = (f, step) => require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
  port: f.port, pass: new Map([["stockMap", new Map()]]), nowMs: f.clock + 100 + step });

test("(v) every pirate faction: delivered raw ice is refined at its own station and clears a fixture need", { skip }, async t => {
  const f = await fresh();
  const supplyOf = (id, typeID, stationID) => f.ledger.factionResources.available(id, typeID, stationID);
  for (const factionID of [500010, 500011, 500012, 500019, 500020]) {
    await t.test(String(factionID), async () => {
      const { station } = await deliver(f, factionID, GLACIAL, `pirate-ice-${factionID}`);
      assert.equal(supplyOf(factionID, GLACIAL, station.stationID), BLOCKS, "blocks credited at the faction's own station");
      const portion = f.port.reprocessingStage.describeOrePortion(f.port.getReprocessing(), GLACIAL,
        f.port.getNpcRefineryEfficiency(station.stationID));
      const whole = Math.floor(BLOCKS / portion.portionSize);
      const expected = new Map([...portion.perPortion].map(([typeID, amount]) => [typeID, Math.floor(amount * whole)]));
      const before = new Map([...expected.keys()].map(typeID => [typeID, supplyOf(factionID, typeID, station.stationID)]));
      // The need is fixture; `covered` is the real policy sum, counting the blocks once.
      f.clock += 3_600_000;
      let policy = await f.port.refreshMineralPolicy(f.population, f.clock);
      let row = policy.factions.find(r => r.factionID === factionID).materials.find(m => m.typeID === HEAVY_WATER);
      assert.equal(row.need, 0);
      assert.equal(row.covered, before.get(HEAVY_WATER) + expected.get(HEAVY_WATER), "waiting blocks are counted as their product, once");
      for (let step = 0; step < 6; step++) await refine(f, step);
      const runs = Object.values(f.state.reprocessingRuns).filter(r => r.stationID === station.stationID && r.oreTypeID === GLACIAL);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, "settled", runs[0].lastError);
      for (const [typeID, quantity] of expected) {
        assert.equal(supplyOf(factionID, typeID, station.stationID), before.get(typeID) + quantity, `product ${typeID}`);
      }
      assert.equal(supplyOf(factionID, GLACIAL, station.stationID), BLOCKS - whole * portion.portionSize);
      const balances = f.ledger.factionResources.listBalances();
      for (let step = 10; step < 13; step++) await refine(f, step);
      assert.deepEqual(f.ledger.factionResources.listBalances(), balances, "replay refines nothing more");
      f.clock += 3_600_000;
      policy = await f.port.refreshMineralPolicy(f.population, f.clock);
      row = policy.factions.find(r => r.factionID === factionID).materials.find(m => m.typeID === HEAVY_WATER);
      assert.equal(row.covered, before.get(HEAVY_WATER) + expected.get(HEAVY_WATER), "product counted once after refining");
      const need = row.covered; // FIXTURE NEED equal to what landed
      Object.assign(row, { need, needShortfall: Math.max(0, need - row.covered) });
      assert.deepEqual(require(root + "livingPirateIceDemand").forPort(f.port).shortages(policy, [])
        .filter(row => row.factionID === factionID && row.mineralTypeID === HEAVY_WATER), [],
        "the Heavy Water need is cleared; other products keep their independent minimum");
    });
  }
  assert.equal(f.marketCalls(), 0);
});

test("(iv) an empire station refines delivered ice into its exact native products once", { skip }, async () => {
  const f = await fresh();
  const { station } = await deliver(f, 500001, WHITE_GLAZE, "empire-ice");
  const pool = f.ledger.factionResources;
  assert.equal(pool.available(500001, WHITE_GLAZE, station.stationID), BLOCKS);
  const portion = f.port.reprocessingStage.describeOrePortion(f.port.getReprocessing(), WHITE_GLAZE,
    f.port.getNpcRefineryEfficiency(station.stationID));
  const whole = Math.floor(BLOCKS / portion.portionSize);
  const before = new Map([...portion.perPortion].map(([id]) => [id, pool.available(500001, id, station.stationID)]));
  for (let step = 0; step < 6; step++) await refine(f, 200 + step);
  const runs = Object.values(f.state.reprocessingRuns).filter(r => r.oreTypeID === WHITE_GLAZE);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, "settled", runs[0].lastError);
  assert.equal(pool.available(500001, WHITE_GLAZE, station.stationID), BLOCKS - whole * portion.portionSize);
  for (const [id, amount] of portion.perPortion) assert.equal(pool.available(500001, id, station.stationID),
    before.get(id) + Math.floor(amount * whole));
  const after = pool.listBalances();
  await refine(f, 210); await refine(f, 211);
  assert.deepEqual(pool.listBalances(), after, "replay cannot duplicate empire products");
  assert.equal(f.marketCalls(), 0);
});
