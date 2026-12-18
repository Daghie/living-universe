"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { collectionFixture } = require("./helpers/manufacturerCollection");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const bridge = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");

test("jobs continue and start while the Manufacturer flies; delivery enables invention, whose earned copy is spent by production", async t => {
  const f = collectionFixture();
  const names = new Map(exoticCatalog.DATACORES.map((name, n) => [name, 10000 + n]));
  names.set("Datacore - Mechanical Engineering", 10); names.set("Datacore - Electronic Engineering", 11);
  exoticCatalog.DECRYPTORS.forEach((row, n) => names.set(row.name, 11000 + n));
  for (const row of exoticCatalog.PIRATE_FACTIONS) names.set(row.ingredient, row.expectedTypeID);
  for (const row of exoticCatalog.RELIC_LOOT) names.set(row.name, row.expectedTypeID);
  const exotic = exoticCatalog.createExoticCatalog({ resolveName: name => names.get(name) });
  const product = catalog.GOODS.find(row => row.name === "Hammerhead II");
  const source = catalog.GOODS.find(row => row.name === "Hammerhead I");
  const index = invention.createInventionIndex({ definitions: [
    { blueprintTypeID: 900001, maxProductionLimit: 300, activities: { copying: { time: 48000 },
      manufacturing: { products: [{ typeID: source.typeID, quantity: 1 }] }, invention: { time: 3600,
        materials: f.plan.datacores, products: [{ typeID: 900002, quantity: 10, probability: 1 }] } } },
    { blueprintTypeID: 900002, activities: { manufacturing: { products: [{ typeID: product.typeID, quantity: 1 }] } } },
  ] });
  adapter._testing.install({ catalog: exotic, index }); t.after(() => adapter._testing.reset());
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const station = { ...catalog.STATIONS[0], stationID: 100, systemID: 1, corporationID: f.actor.corporationID,
    factionID: f.actor.factionID, production: { drones: 1 } };
  const getStation = catalog.getStation;
  t.mock.method(catalog, "getStation", id => Number(id) === 100 ? station : getStation(id));
  const worker = { pilotID: 1, name: "travelling Manufacturer", stationID: 100, corporationID: f.actor.corporationID,
    factionID: f.actor.factionID, authoritativeActorID: "m", manufacturerIdentityID: "living-manufacturer:m",
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    skills: { 3387: 3, 3406: 3 }, manufacturingSlots: 4, scienceSlots: 4 };
  worker.industryWorkAvailability = bridge.buildIndustryWorkAvailability(worker, new Map([[100, station]]));
  state.industryPilots = { 1: worker }; state.manufacturerIdentityBridge = { authoritative: true };
  t.mock.method(workforce, "choosePilot", () => worker);
  const getStockRow = (_map, id, typeID) => ({ quantity: f.pool.available(f.actor.factionID, typeID, id), price: 1 });
  const adjustments = new Set();
  const deps = { getStockRow, stations: [station], addEvent() {}, adjustStock: async row => {
    if (!adjustments.has(row.adjustmentID)) {
      const details = { corporationID: f.actor.corporationID, stationID: row.station.stationID,
        token: row.adjustmentID, items: [{ typeID: row.good.typeID, quantity: Math.abs(row.deltaQuantity) }] };
      if (row.deltaQuantity < 0) {
        assert.equal(f.pool.reserve(details).success, true); assert.equal(f.pool.consume(details).success, true);
      } else assert.equal(f.pool.credit(details).success, true);
      adjustments.add(row.adjustmentID);
    }
    return { success: true };
  } };
  const t1Recipe = { blueprintTypeID: 900001, productQuantityPerRun: 1, timePerRunSeconds: 1,
    maxProductionLimit: 300, materials: [{ typeID: 34, typeName: "Tritanium", quantityPerRun: 1 }], permanentAccess: true };
  const original = industry._testing.createBlueprintAsset(state, { corporationID: f.actor.corporationID,
    stationID: 100, blueprintTypeID: 900001, productTypeID: source.typeID, original: true }, 1);
  f.credit([{ typeID: 34, quantity: 100 }], "factory-inputs", 100);
  const candidate = { good: source, recipe: t1Recipe, station, runs: 1, outputQuantity: 1, inputs: [], demandDriven: true };
  // Permanent T1 manufacturing uses the scheduler's authority handle; the
  // actual original is retained for copying, rather than spent as a finite copy.
  const permanent = { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 };
  const first = industry._testing.createManufacturingJob(state, candidate, permanent, worker, new Map(), getStockRow, 1);
  assert.equal(await industry._testing.reserveInputs(state, first, new Map(), deps, 1), true);
  f.credit(f.plan.datacores); f.service.tick(2); f.journeys.tick({}, f.flight, 2);
  assert.equal(f.flight.manufacturerTrip.status, "outbound");
  worker.currentSystemID = 2; worker.manufacturerTrip = f.flight.manufacturerTrip;
  assert.equal(workforce.isSchedulablePilotRow(worker, "manufacturing"), true, "travel never removes the existing work authority");
  assert.equal(await industry._testing.completeJob(state, first, new Map(), deps, first.endsAtMs + 1), true);
  assert.equal(f.pool.available(f.actor.factionID, source.typeID, 100), 1);
  const second = industry._testing.createManufacturingJob(state, candidate, permanent, worker, new Map(), getStockRow, 3);
  assert.ok(second); assert.equal(await industry._testing.reserveInputs(state, second, new Map(), deps, 3), true);
  assert.equal(second.status, "running", "a new slot starts while its pilot is away");
  const finite = adapter.industry.finiteRecipe({ ...t1Recipe, blueprintTypeID: 900002 }, product);
  const advanced = { ...candidate, good: product, recipe: finite };
  const sourceCopy = industry._testing.createBlueprintAsset(state, { corporationID: f.actor.corporationID,
    stationID: 100, blueprintTypeID: 900001, productTypeID: source.typeID, original: false, runsRemaining: 2 }, 1);
  assert.equal(await industry._testing.startInvention(state, advanced, new Map(), deps, 4), null, "nothing invents from cores at the remote source");
  f.plans([]); f.until(() => f.flight.lastManufacturerTrip?.status === "delivered", 2);
  const job = await industry._testing.startInvention(state, advanced, new Map(), deps, 1000000);
  assert.ok(job); assert.equal(job.activity, "invention"); assert.equal(job.stationID, 100);
  assert.equal(f.balance(10, 100), 0); assert.equal(f.balance(11, 100), 0);
  assert.equal(sourceCopy.runsRemaining, 1, "a qualifying T1 copy supplies the invention attempt");
  assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1), true);
  assert.equal(job.inventionSucceeded, true);
  const copy = adapter.industry.factionCopies(state.industryBlueprints, f.actor.corporationID, product.typeID)[0];
  assert.ok(copy); assert.equal(copy.original, false); assert.equal(copy.runsRemaining, 10);
  const build = industry._testing.createManufacturingJob(state, advanced, copy, worker, new Map(), getStockRow, job.endsAtMs + 2);
  assert.ok(build); assert.equal(await industry._testing.reserveInputs(state, build, new Map(), deps, job.endsAtMs + 2), true);
  assert.equal(copy.runsRemaining, 9); assert.equal(build.productTypeID, product.typeID);
  assert.equal(build.status, "running");
  worker.capsuleerRecovery = { phase: "cloning" };
  // Provisional #275: retain the base scheduler's facility-backed eligibility
  // during recovery. The bridge's operational check is stricter; changing the
  // factory scheduler to that rule needs an owner decision, not a travel fix.
  assert.equal(bridge.isIndustryWorkSchedulable(worker), false);
  assert.equal(workforce.isSchedulablePilotRow(worker, "manufacturing"), true, "the current factory scheduler's lost/replacing rule is retained");
});
