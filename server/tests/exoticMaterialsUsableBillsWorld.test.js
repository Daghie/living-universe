"use strict";
require("./helpers/testEnv")({ livingUniverse: true, livingEconomy: true });
// #275, owner 18 Oct 2026, on a freshly generated world with the installed
// invention bills: the datacore lane of an empire whose researchers work away
// from the source generates only fields its usable bills need, and within a
// week of online time it completes the bills of the four mining-fit modules
// the owner named on 8 Oct, at an unchanged rate.
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("a fresh world's datacore lane supplies only usable bills and completes the mining-module bills", {
  skip: reference.available ? false : reference.reason,
}, t => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const epoch = 1_800_000_000_000, population = universe.plan.buildPopulationPlan(1000, epoch);
  universe._testing.setRuntimeStateForTest(population, epoch);
  const ledger = universe.machines.getCorporationStockLedger(); ledger.factionAccess.configure(population);
  assert.equal(universe.machines.ensureCorporationStockGenesis(population, epoch).deficits, 0);
  const usage = universe.inspect.getPilotProductionUsage();
  const industry = require(root + "livingEconomyIndustry"), exotic = require(root + "livingExoticMaterials");
  const state = require(root + "livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  economy._testing.setRuntimeStateForTest(state, epoch);
  economy.syncManufacturerActors(Object.values(population.actors).filter(actor => actor.role === "manufacturer"), epoch);
  economy.prepareIndustryT1Access(usage, epoch);
  const pool = ledger.factionResources, catalog = exotic.getCatalog(), index = exotic.getIndex();
  const owners = require(root + "factionProductionOwners");
  const review = exotic.researchBills.review({ state, usage, ledger });
  // An empire whose researchers work away from the source (trips carry its cores).
  const factionID = [500001, 500002, 500004, 500003].find(id => review.source(id) && !review.staffed(id));
  assert.ok(factionID, "an empire with researchers away from its datacore source");
  const usable = new Set(), named = new Map();
  const names = ["Damage Control II", "Medium Shield Extender II", "Modulated Strip Miner II", "Mining Laser Upgrade II"];
  for (const worker of review.workers.filter(row => exotic.industry.factionOf(row.corporationID) === factionID &&
      Number(row.stationID) !== Number(review.source(factionID).stationID))) {
    for (const bill of review.billsAt(worker)) {
      if (!review.startable(bill)) continue;
      for (const core of bill.datacores) usable.add(core.typeID);
      if (names.includes(bill.good.name)) named.set(bill.good.name, bill);
    }
  }
  assert.ok(named.size >= 1, "at least one owner-named module is a usable bill");
  let onlineMs = 0, now = epoch + 1000;
  const scoped = { ...ledger, factionResources: { ...pool, usageSnapshot: () => ({ clock: { onlineMs } }) } };
  const employers = owners.EMPLOYERS.filter(row => row.factionID === factionID);
  const stage = require("../src/_secondary/exoticMaterials/exoticStage");
  // The lost-write detector serialises the whole corporation stock table at every lane fence
  // and again at the next read: 86% of a case that took 230-500 s, and 24 s without it. It stays
  // armed for the first 75 runs (six simulated hours) of every lane and this bill review,
  // which include the datacore lane's first two credits, at minutes 185 and 365.
  // miningRefitResearchWorld.test.js runs the same accrual writes with it armed throughout.
  const database = require("../src/gameStore"), armed = database.isMutationDetectorEnabled();
  t.after(() => database.setMutationDetectorEnabled(armed));
  for (let minute = 0; minute <= 7 * 1440; minute += 5) {
    if (minute === 6 * 60 + 15) database.setMutationDetectorEnabled(false);
    stage.run({ ledger: scoped, usage, nowMs: now, catalog, index, employers, goods: require(root + "factionProductionGoods.json"),
      state, livingState: population, researchBills: exotic.researchBills, reportFailure: (_s, _i, error) => { throw error; } });
    now += 300_000; onlineMs += 300_000;
  }
  database.setMutationDetectorEnabled(armed);
  const lane = pool.readExoticSource(`${factionID}:datacore`);
  for (const row of catalog.datacores) {
    const held = pool.available(factionID, row.typeID);
    if (held > 0) assert.ok(usable.has(row.typeID), `${row.name} is not needed by any usable bill`);
  }
  assert.equal(lane.generated, Math.floor(7 * lane.lastRatePerDay + 1e-9), "the daily rate is unchanged");
  for (const [name, bill] of named) {
    assert.ok(bill.datacores.every(core => pool.available(factionID, core.typeID, lane.stationID) >= core.quantity),
      `${name}: a complete bill waits at the source for a collection trip`);
  }
  const plans = economy.planManufacturerResearchCollections().filter(plan => plan.factionID === factionID);
  assert.ok(plans.length > 0, "the collection planner fetches one of these bills");
});
