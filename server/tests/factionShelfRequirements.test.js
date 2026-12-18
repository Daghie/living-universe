"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createFactionRequirements } = require("../src/_secondary/factionRequirements");
const { createFactionPilotProductionUsage } = require("../src/_secondary/factionPilotProductionUsage");

// #296, owner decisions of 7 Oct 2026: a factory shelf-stocks only what its own
// faction's pilots fly and fit (and what builds those), and builds everything
// else only when something asks for it.
const owner = employers.EMPLOYERS.find(row => row.factionID === 500010);
const now = 1_800_000_000_000;
const good = name => {
  const row = catalog.GOODS.find(row => row.name === name);
  assert.ok(row, name);
  return row;
};
const required = good("'Arbalest' Cruise Launcher I");
const unrequired = good("200mm Prototype Gauss Gun");

function snapshot(typeIDs, state = "available") {
  const set = new Set(typeIDs);
  return Object.freeze({ state, revision: 1, has: (_faction, typeID) => set.has(Number(typeID)),
    types: () => set });
}
function station(usage, extra = {}) {
  return { ...catalog.STATIONS[0], corporationID: owner.corporationID, factionID: owner.factionID,
    factionResourceAccess: true, hubTier: "local", security: -0.4, pilotProductionUsage: usage,
    production: Object.fromEntries(Object.values(catalog.CATEGORY).map(category => [category, 1])),
    demand: {}, ...extra };
}
// Plenty of every input, an empty shelf of the two products under test.
const lots = (_map, _stationID, typeID) => ({ quantity: [required.typeID, unrequired.typeID].includes(Number(typeID)) ? 0 : 100_000_000, price: 1 });
const none = () => ({ quantity: 0, price: 1 });
const build = (state, row, item, options = {}, reader = lots) =>
  industry._testing.buildCandidate(state, new Map(), reader, row, item, now, options);
const freshState = () => {
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  return state;
};
// Both items are made here; only the first is required.
function ready(t) {
  t.mock.method(catalog, "getProducerCeiling", () => 10);
  return { row: station(snapshot([required.typeID])), state: freshState() };
}

test("a required item below its ceiling gets a shelf build and an unrequired one does not", t => {
  const { row, state } = ready(t);
  assert.ok(build(state, row, required), "required");
  assert.equal(build(state, row, unrequired), null, "unrequired");
  assert.equal(build(state, row, unrequired, { priorityDemandUnits: 0 }), null);
});

test("a demand-driven request for an unrequired item is still built, as before", t => {
  const { row, state } = ready(t);
  const candidate = build(state, row, unrequired, { priorityDemandUnits: 3 });
  assert.ok(candidate);
  assert.equal(candidate.demandDriven, true);
  assert.equal(candidate.shortage, 3);
});

test("the three-batch floor no longer shelves a zero-target item nobody requires", () => {
  const usage = snapshot([required.typeID]);
  const row = station(usage);
  const floored = [required, unrequired].filter(item => catalog.getTargetQuantity(row, item) === 0 &&
    catalog.getProducerCeiling(row, item) > 0);
  assert.ok(floored.length > 0, "an item with a zero target has a floor ceiling here");
  for (const item of floored) {
    const wanted = item.typeID === required.typeID;
    assert.equal(Boolean(build(freshState(), row, item)), wanted, `${item.name}: shelf build follows the requirement`);
    assert.ok(build(freshState(), row, item, { priorityDemandUnits: 1 }), `${item.name}: requests still build`);
  }
});

test("a station outside the faction rule, and a faction view that is not yet known, behave as stated", t => {
  t.mock.method(catalog, "getProducerCeiling", () => 10);
  const state = freshState();
  assert.ok(build(state, station(null), unrequired), "no faction view: unchanged");
  assert.ok(build(state, station(snapshot([]), { factionResourceAccess: false }), unrequired), "not a faction operator: unchanged");
  assert.equal(build(state, station(snapshot([required.typeID], "unavailable")), required), null,
    "provisional: a faction whose pilots are not known yet shelf-stocks nothing");
  assert.ok(build(state, station(snapshot([], "unavailable")), unrequired, { priorityDemandUnits: 1 }), "requests are unaffected");
});

test("what builds a required item is required too, all the way down, and minerals are not", () => {
  const part = { typeID: 90001, name: "Part", productionBatch: 5, category: "x" };
  const sub = { typeID: 90002, name: "Sub part", productionBatch: 5, category: "x" };
  const top = { typeID: 90003, name: "Top", productionBatch: 5, category: "x" };
  const mineral = { typeID: 34, name: "Tritanium", productionBatch: 0, category: catalog.CATEGORY.LOW_MINERAL };
  const goods = new Map([part, sub, top, mineral].map(row => [row.typeID, row]));
  const recipes = { 90003: [90001, 34], 90001: [90002] , 90002: [34] };
  const lookups = [];
  const requirements = createFactionRequirements({ getEmployer: employers.getEmployer, employers: employers.EMPLOYERS,
    getGood: typeID => goods.get(typeID), isManufactured: row => row.productionBatch > 0,
    getRecipe: (row, corporationID) => { lookups.push(corporationID); return { materials: (recipes[row.typeID] || []).map(typeID => ({ typeID })) }; },
    inventionInputs: row => row.typeID === 90003 ? [90004] : [] });
  goods.set(90004, { typeID: 90004, name: "Datacore stand-in", productionBatch: 1 });
  const set = requirements.forFaction(snapshot([90003]), owner.factionID);
  assert.deepEqual([...set].sort(), [90001, 90002, 90003, 90004]);
  assert.equal(set.has(34), false);
  assert.ok(lookups.every(id => employers.getEmployer(id)?.factionID === owner.factionID), "recipes are read for the faction's own corporation");
});

test("the stock-input planner and the candidate builder agree on what a faction needs", async t => {
  t.mock.method(catalog, "getProducerCeiling", (_row, item) => (item.typeID === required.typeID || item.typeID === unrequired.typeID ? 10 : 0));
  const row = station(snapshot([required.typeID]));
  const state = freshState();
  const result = await industry.collectStockInputNeeds(state, new Map(), none, [row], now,
    { workerIndex: { hasWorker: () => true }, maxProductsPerStation: 10 });
  const planned = result.needs.map(need => need.good.typeID);
  assert.deepEqual(planned, [required.typeID], "inputs are ordered only for the required item");
  const wouldBuild = catalog.GOODS.filter(item => build(state, row, item, {}, lots)).map(item => item.typeID);
  assert.deepEqual(wouldBuild, [required.typeID], "the scheduler shelf-builds exactly the same item");
});

test("the requirement set is built once per usage snapshot, never per station and item", t => {
  t.mock.method(catalog, "getProducerCeiling", () => 10);
  const usage = snapshot([required.typeID]);
  const state = freshState();
  const stations = Array.from({ length: 25 }, (_, i) => station(usage, { stationID: 60000000 + i }));
  const industryRequirements = industry._testing.factionRequirements;
  const before = industryRequirements.getWorkCounts();
  let considered = 0;
  for (const row of stations) for (const item of catalog.GOODS) { build(state, row, item, {}, none); considered++; }
  const after = industryRequirements.getWorkCounts();
  assert.equal(after.setsBuilt - before.setsBuilt, 1, "one set for one faction and one snapshot");
  assert.equal(after.lookups - before.lookups, considered, "every pair is a Set lookup");
  assert.ok(after.goodsVisited - before.goodsVisited < 200, "the set walk is bounded by the faction's own items");
  build(state, stations[0], required, {}, none);
  assert.equal(industryRequirements.getWorkCounts().setsBuilt, after.setsBuilt, "the same snapshot does not rebuild");
  build(state, station(snapshot([required.typeID])), required, {}, none);
  assert.equal(industryRequirements.getWorkCounts().setsBuilt, after.setsBuilt + 1, "a new snapshot rebuilds once");
});

test("the real usage index publishes each faction's granted types", () => {
  const usage = createFactionPilotProductionUsage({ resolveFit: () => null, getEmployer: employers.getEmployer });
  assert.equal(usage.snapshot().types(owner.factionID).size, 0);
  usage.replacePopulation({});
  const view = usage.snapshot();
  assert.equal(view.state, "available");
  assert.equal(view.types(owner.factionID).size, 0);
  assert.equal(typeof view.types, "function");
});

// Regression (reviewer, 7 Oct 2026): a flown item whose recipe cannot be read used to throw out of the
// whole set, so a stock-driven line for a flown premium / Tech 2 hull was never proposed.
test("an item whose recipe cannot be read does not drop what the faction flies", t => {
  const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
  const tech2 = good("Hammerhead II");
  const real = recipes.recipe;
  t.mock.method(recipes, "recipe", (item, ...rest) => {
    if (item.typeID === tech2.typeID) throw new Error("FACTION_REFINING_PROFILE_MISSING:test");
    return real(item, ...rest);
  });
  t.mock.method(catalog, "getProducerCeiling", () => 10);
  const row = station(snapshot([required.typeID, tech2.typeID]));
  const state = freshState();
  assert.ok(build(state, row, required), "the flown 'Arbalest' line is still proposed");
  const set = industry._testing.factionRequirements.forFaction(row.pilotProductionUsage, owner.factionID);
  assert.equal(set.has(tech2.typeID), true, "the Tech 2 item itself is required");
  assert.equal(set.has(required.typeID), true);
});
