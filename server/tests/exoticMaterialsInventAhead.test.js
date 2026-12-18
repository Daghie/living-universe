"use strict";
// #261 owner decision, 4 Oct 2026: factions may invent copies AHEAD of having
// the line's other materials; an invented copy then waits for materials.
// Driven through the real candidate builder and scheduler with a Guristas Gila
// line with its saved legacy pirate research recipe. No reference data needed.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const fake = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const index = invention.createInventionIndex({ definitions: [] });
const CALDARI = ids.get("Datacore - Caldari Starship Engineering");
const GALLENTE = ids.get("Datacore - Gallentean Starship Engineering");
const GILA = 17715, NET = 83469;
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
const legacyRecipes = require("./fixtures/pirateOriginalLegacyRecipes.json").recipes;
const legacyGood = good => Number(good?.typeID) === GILA
  ? { ...good, factionRecipe: legacyRecipes[GILA] } : good;

test.before(() => adapter._testing.install({ catalog: fake, index }));
test.after(() => adapter._testing.reset());
// The emergency producer scan asks for a Gila recipe without a corporation;
// with no refining reference data only the Guristas (funded) bill resolves.
const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
const realRecipe = recipes.recipe;
test.beforeEach(t => t.mock.method(recipes, "recipe", (good, cat, available, runs, corporationID) =>
  realRecipe(legacyGood(good), cat, available, runs, Number(good?.typeID) === GILA ? corporationID || guristas.corporationID : corporationID)));

// A Guristas nullsec factory: the only place a Gila may be assembled.
const station = { ...catalog.STATIONS[0], corporationID: guristas.corporationID, factionID: guristas.factionID,
  security: -0.4, hubTier: "local", demand: {}, production: { [catalog.CATEGORY.SHIP]: 1 },
  seedBaseStock: false, factionResourceAccess: true };
const gila = legacyGood(catalog.getGood(GILA));

function fixture(stockRows) {
  const stock = new Map(stockRows);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Inventor", career: "manufacturer",
    corporationID: guristas.corporationID, factionID: guristas.factionID, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    researchSpecialization: true, scienceSlots: 1, manufacturingSlots: 1,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: stock.get(typeID) || 0, price: 1 });
  const deps = {
    getStockRow,
    adjustStock: async d => { stock.set(d.good.typeID, (stock.get(d.good.typeID) || 0) + d.deltaQuantity); return { success: true }; },
    addEvent: () => {}, stations: [station], allStations: [station], factionScoped: false,
    // One pilot lost a Gila: a replacement demand, so the line is demand-driven.
    priorityRequirements: [{ typeID: GILA, remainingQuantity: 1, requirementKind: "hull", demandKind: "replacement",
      stationID: station.stationID, corporationID: guristas.corporationID, preferredProducerStationID: station.stationID }],
  };
  return { state, stock, deps, gilaJobs: () => Object.values(state.industryJobs).filter(job => job.productTypeID === GILA) };
}
const research = () => invention.pirateResearchRecipe(gila, fake);
const datacoreRows = () => research().datacores.map(core => [core.typeID, core.quantity]);

test("a line short of its materials stays a candidate for invention only when its datacores are here", () => {
  const recipe = industry.getRecipe(gila, guristas.corporationID);
  assert.equal(recipe.finiteRuns, true);
  for (const [rows, expected] of [[datacoreRows(), true], [[], false]]) {
    const { state, deps } = fixture(rows);
    const short = [];
    const candidate = industry._testing.buildCandidate(state, new Map(), deps.getStockRow, station, gila, 1_800_000_000_000,
      { priorityDemandUnits: 1, onShortInputs: record => short.push(record) });
    assert.equal(short.length, 1, "the stock-input planner still asks for the line's materials");
    assert.ok(short[0].inputs.some(input => input.typeID === NET && input.quantity === 60));
    if (expected) {
      assert.equal(candidate.inventAhead, true);
      assert.equal(candidate.demandDriven, true);
    } else {
      assert.equal(candidate, null, "no datacores: nothing to invent ahead");
    }
  }
  // With every material present the line is an ordinary candidate.
  const { state, deps } = fixture([...recipe.materials.map(m => [m.typeID, m.quantityPerRun]), ...datacoreRows()]);
  const ready = industry._testing.buildCandidate(state, new Map(), deps.getStockRow, station, gila, 1_800_000_000_000,
    { priorityDemandUnits: 1 });
  assert.ok(ready);
  assert.equal(ready.inventAhead, undefined);
});

test("the scheduler invents a copy ahead of the hull's materials and builds nothing", async () => {
  const f = fixture(datacoreRows());
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
  const jobs = f.gilaJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].activity, "invention", "an invention attempt, not a manufacturing line");
  assert.equal(jobs[0].status, "running");
  assert.ok(research().datacores.every(core => f.stock.get(core.typeID) === 0), "the attempt spent its datacores");
  assert.equal(f.stock.get(NET) || 0, 0, "no material was needed or spent");
  assert.equal(f.state.metrics.industryInventionJobsStarted, 1);
});

test("three usable copies wait for materials; busy copies count, and materials later consume a waiting copy", async () => {
  const f = fixture(datacoreRows());
  const copy = industry._testing.createBlueprintAsset(f.state, { corporationID: guristas.corporationID,
    stationID: station.stationID, blueprintTypeID: GILA, productTypeID: GILA, productTypeName: "Gila", original: false,
    materialEfficiency: 0, timeEfficiency: 4, runsRemaining: 1 }, 1);
  for (let i = 0; i < 2; i++) industry._testing.createBlueprintAsset(f.state, { corporationID: guristas.corporationID,
    stationID: station.stationID, blueprintTypeID: GILA, productTypeID: GILA, productTypeName: "Gila", original: false,
    runsRemaining: 1 }, 1);
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
  assert.equal(f.gilaJobs().length, 0);
  assert.equal(copy.runsRemaining, 1);
  assert.ok(research().datacores.every(core => f.stock.get(core.typeID) === core.quantity), "datacores kept");
  // A copy busy elsewhere still occupies one of the three stock places.
  copy.inUseByJobID = "LEI-elsewhere";
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000 + 10 * 60_000);
  assert.equal(f.gilaJobs().length, 0);
  // Once the materials arrive, the waiting copy builds the hull.
  copy.inUseByJobID = null;
  for (const material of industry.getRecipe(gila, guristas.corporationID).materials) {
    f.stock.set(material.typeID, material.quantityPerRun);
  }
  await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000 + 20 * 60_000);
  const jobs = f.gilaJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].activity, "manufacturing");
  assert.equal(jobs[0].blueprintAssetID, copy.blueprintAssetID);
  assert.equal(f.stock.get(NET), 0, "the hull consumed its own NET");
});

test("one or two usable copies allow another invent-ahead attempt; exhausted and foreign copies do not count", async () => {
  for (const held of [1, 2]) {
    const f = fixture(datacoreRows());
    for (let i = 0; i < held + 1; i++) {
      const copy = industry._testing.createBlueprintAsset(f.state, {
        corporationID: guristas.corporationID, stationID: station.stationID, blueprintTypeID: GILA,
        productTypeID: GILA, original: false, runsRemaining: 10 }, 1);
      if (i === held) copy.runsRemaining = 0; // Real consumption leaves a busy exhausted copy until completion.
    }
    const foreign = employers.EMPLOYERS.find(e => e.factionID === 500011);
    industry._testing.createBlueprintAsset(f.state, { corporationID: foreign.corporationID,
      stationID: station.stationID, blueprintTypeID: GILA, productTypeID: GILA, original: false, runsRemaining: 10 }, 1);
    await industry.process(f.state, new Map(), f.deps, 1_800_000_000_000);
    assert.equal(f.gilaJobs().length, 1, `${held} usable copies leave room for an attempt`);
    assert.equal(f.gilaJobs()[0].activity, "invention");
    assert.equal(f.gilaJobs()[0].status, "running");
    assert.ok(research().datacores.every(core => f.stock.get(core.typeID) === 0));
  }
});

test("a pirate faction at its cap builds exactly one premium spare before its fit exists", async t => {
  const ceiling = catalog.getProducerCeiling;
  t.mock.method(catalog, "getProducerCeiling", (factory, good) => good.typeID === GILA ? ceiling(factory, good) : 0);
  const recipe = industry.getRecipe(gila, guristas.corporationID);
  const f = fixture(recipe.materials.map(m => [m.typeID, m.quantityPerRun]));
  const usage = require("../src/_secondary/factionPilotProductionUsage").createFactionPilotProductionUsage({
    getEmployer: employers.getEmployer, resolveFit: actor => ({ shipTypeID: actor.shipTypeID,
      items: [{ typeID: actor.shipTypeID, quantity: 1 }, { typeID: 2185, quantity: 5 }] }) });
  usage.replacePopulation(Array.from({ length: 100 }, (_, n) => ({ actorID: `pirate-spare:${n}`,
    corporationID: guristas.corporationID, factionID: guristas.factionID, shipTypeID: n < 10 ? GILA : 621 })));
  const factory = { ...station, pilotProductionUsage: usage.snapshot() };
  const copy = industry._testing.createBlueprintAsset(f.state, { corporationID: guristas.corporationID,
    stationID: station.stationID, blueprintTypeID: GILA, productTypeID: GILA, original: false, runsRemaining: 3 }, 1);
  const deps = { ...f.deps, stations: [factory], allStations: [factory], priorityRequirements: [] };
  await industry.process(f.state, new Map(), deps, 1_800_000_000_000);
  assert.equal(f.gilaJobs().length, 1);
  assert.equal(f.gilaJobs()[0].activity, "manufacturing");
  assert.equal(f.gilaJobs()[0].status, "running");
  assert.equal(f.gilaJobs()[0].premiumSpare, true);
  assert.equal(f.gilaJobs()[0].productQuantity, 1);
  assert.equal(copy.runsRemaining, 2);
  assert.equal(f.stock.get(NET), 0, "the hull's own bill remains reserved and consumed");
  assert.equal(f.stock.get(2185) || 0, 0, "no full fit is present or granted");
  for (const material of recipe.materials) f.stock.set(material.typeID, material.quantityPerRun);
  await industry.process(f.state, new Map(), deps, 1_800_000_000_000 + 600_000);
  assert.equal(f.gilaJobs().length, 1, "the running spare stops another pirate spare");
  assert.equal(copy.runsRemaining, 2);
});

test("skipped finite candidates share blueprint lookup work across unrelated assets", async t => {
  const ceiling = catalog.getProducerCeiling;
  t.mock.method(catalog, "getProducerCeiling", (factory, good) => good.typeID === GILA ? ceiling(factory, good) : 0);
  async function measure(unrelatedCount) {
    const f = fixture(datacoreRows());
    const stations = Array.from({ length: 8 }, (_, i) => ({ ...station, stationID: 60000000 + i }));
    f.state.industryPilots = Object.fromEntries(stations.map((factory, i) => [i + 1, {
      ...f.state.industryPilots[1], pilotID: i + 1, characterID: i + 1, stationID: factory.stationID,
    }]));
    for (let i = 0; i < 3; i++) industry._testing.createBlueprintAsset(f.state, {
      corporationID: guristas.corporationID, stationID: stations[0].stationID,
      blueprintTypeID: GILA, productTypeID: GILA, original: false, runsRemaining: 1,
    }, 1);
    let unrelatedVisits = 0, inventoryWalks = 0;
    for (let i = 0; i < unrelatedCount; i++) f.state.industryBlueprints[`unrelated-${i}`] = {
      blueprintAssetID: `unrelated-${i}`, corporationID: 42, productTypeID: 1000000 + i,
      blueprintTypeID: 2000000 + i, runsRemaining: 1,
      get original() { unrelatedVisits++; return false; },
    };
    f.state.industryBlueprints = new Proxy(f.state.industryBlueprints, {
      ownKeys(target) { inventoryWalks++; return Reflect.ownKeys(target); },
    });
    await industry.process(f.state, new Map(), { ...f.deps, stations, allStations: stations,
      priorityRequirements: stations.map(factory => ({ ...f.deps.priorityRequirements[0],
        stationID: factory.stationID, preferredProducerStationID: factory.stationID })),
    }, 1_800_000_000_000);
    assert.equal(Object.keys(f.state.industryJobs).length, 0, "three held copies keep every factory waiting for materials");
    assert.ok(research().datacores.every(core => f.stock.get(core.typeID) === core.quantity));
    return { inventoryWalks, unrelatedVisits };
  }
  const small = await measure(0), large = await measure(2000);
  assert.equal(small.inventoryWalks, 1, "eight skipped candidates build one shared index");
  assert.equal(large.inventoryWalks, small.inventoryWalks, "unrelated assets do not add inventory walks");
  assert.equal(large.unrelatedVisits, 2000, "unrelated rows are visited only by the shared index build");
});
