"use strict";
require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const test = require("node:test");
const assert = require("node:assert/strict");
// By id, not by filename. The numeric prefix is a reading aid, and renumbering the
// pulse is allowed to change it -- requiring it by path made this file the one
// thing a renumber broke, with a MODULE_NOT_FOUND naming the old number and
// nothing else.
const stage = (() => {
  const nodePath = require("node:path");
  const { listStageFiles, stagesDirectory } = require(
    "../src/space/npc/ambientTraffic/livingEconomyPulseRegistry");
  const found = listStageFiles()
    .map((name) => require(nodePath.join(stagesDirectory(), name)))
    .find((descriptor) => descriptor.id === "miningStockDemand");
  assert.ok(found, 'no pulse stage declares id "miningStockDemand"');
  return found;
})();
const miningDemand = require("../src/space/npc/ambientTraffic/livingEconomyMiningDemand");
const reserve = require("../src/space/npc/ambientTraffic/livingLowsecMiningDemand");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const employers = require("../src/services/corporation/empireEmployers");
const reference = require("./helpers/referenceData").linkWorldData();

test("public stock and rotating market regions cannot erase the bounded faction mining reserve", () => {
  const employer = employers.EMPLOYERS.find(e => e.specialty === "mining");
  const station = { ...employer, stationID: 100, systemID: 1, regionID: 10, reprocessingEfficiency: 0.5 };
  const quantities = new Map();
  const ledger = { factionAccess: { stations: () => [station], authorize: () => true },
    factionResources: { available: (_faction, type) => quantities.get(type) || 0 } };
  const state = { metrics: {}, miningDemands: {} };
  let held = [], region = 10;
  const port = { miningDemand, runtimeState: state, getCorporationStockLedger: () => ledger,
    catalog: { getStation: () => station }, getStockRow: () => ({ quantity: 10000000 }),
    listUncreditedCustodyStock: () => held, listReplacementRequirements: () => [], getStockInputPlan: () => ({ rows: [] }),
    procurement: { listOreShortages: () => [] }, getMiningDemandBlockedForMs: () => 1000, addEvent() {},
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger, catalog: port.catalog, getStockRow: port.getStockRow }) };
  const pass = { get: key => key === "stockMap" ? new Map() : { regionID: region, stations: [] } };
  assert.equal(stage.run({ port, pass, nowMs: 1 }).raised, 0);
  region = 20;
  assert.equal(stage.run({ port, pass, nowMs: 1001 }).raised, 4);
  const demands = miningDemand.listOpenDemands(state);
  // Decision A replaces the old 500-unit advanced-ore buffers with the shared
  // yield-derived floors (packaging/docs/PIRATE-MINING.md#stock-targets).
  const target = typeID => catalog.getGood(typeID).oreReserveYield
    ? catalog.getReserveTargetQuantity(station, catalog.getGood(typeID)) : 0;
  assert.ok(demands.every(d => d.corporationID === employer.corporationID && d.requestedUnits === target(d.oreTypeID)));
  assert.equal(reserve.ORES.length, 81, "#254/#264 owner, 3 Oct 2026: every mineral must be minable adds three Mercoxit grades");
  assert.ok(reserve.ORES.every(id => !catalog.isProcurementGood(catalog.getGood(id))));
  // A return already in custody counts before its delayed stock adjustment arrives.
  held = reserve.ORES.map(typeID => ({ typeID, quantity: target(typeID), stationID: 101, corporationID: employer.corporationID }));
  assert.equal(stage.run({ port, pass, nowMs: 2001 }).raised, 0);
  assert.equal(Object.keys(state.miningDemandWatch).length, 0);
  held = []; reserve.ORES.forEach(id => quantities.set(id, target(id)));
  assert.equal(stage.run({ port, pass, nowMs: 3001 }).raised, 0);
});

test("new advanced recipes ask for refined inputs rather than multiplying raw grade shelves (#254/#264 owner, 3 Oct 2026: refine all ore, including advanced and moon ore)", { skip: reference.available ? false : reference.reason }, () => {
  const employer = employers.EMPLOYERS.find(e => e.specialty === "mining");
  const station = { ...employer, stationID: 100, systemID: 1, reprocessingEfficiency: 0.5 };
  const good = catalog.TRADE_GOODS.find(entry => entry.factionRecipe?.kind === "advanced");
  assert.ok(good, "an authored advanced equipment recipe is required");
  const recipe = require("../src/space/npc/ambientTraffic/factionProductionRecipes").recipe(good, catalog);
  const baseline = reserve.shortages([station], new Map(), () => ({ quantity: 0 }));
  const requirements = [{ corporationID: employer.corporationID, typeID: good.typeID, remainingQuantity: good.factionRecipe.output * 100 }];
  const held = recipe.materials.map(input => ({ corporationID: employer.corporationID,
    stationID: 101, typeID: input.typeID, quantity: input.quantityPerRun }));
  const gaps = reserve.shortages([station], new Map(), () => ({ quantity: 0 }), held, requirements);
  assert.ok(recipe.materials.every(input => catalog.getGood(input.typeID).category !== "ore"));
  assert.deepEqual(gaps, baseline, "refined recipe inputs cannot create new raw shelves in the legacy helper");
  assert.equal(gaps.length, 21);
  assert.ok(!gaps.some(row => require("../src/_secondary/moonBeltPolicy").ore(row.oreTypeID)), "no 500-unit moon shelves during policy bootstrap");
  assert.ok(!gaps.some(row => [22, 1223, 1225].includes(row.oreTypeID)));
});

test("the policy stage requests cargo-sized ore through Inquest miners and never a minerless Serpentis factory", () => {
  const state = { metrics: {}, miningDemands: {}, mineralReservePolicy: {
    config: { iceProductMinimum: 100 },
    factions: [{ factionID: 500020, miners: [{ corporationID: 1000157, stationID: 60013993 }],
      materials: catalog.TRADE_GOODS.filter(good => good.category === catalog.CATEGORY.ICE_PRODUCT)
        .map(good => ({ typeID: good.typeID, covered: 100 })) }],
    mining: { shortages: [{ factionID: 500020, corporationID: 1000157, stationID: 60013993,
      beneficiaryCorporationID: 1000135, oreTypeID: 11396, shortage: 100, mineralTypeID: 11399, mineralShortfall: 500000 }] } } };
  const port = { runtimeState: state, miningDemand, getCorporationStockLedger: () => ({}),
    catalog: { ...catalog, getStation: () => ({ stationID: 60013993, systemID: 30004623 }) },
    getStockInputPlan: () => ({ rows: [], blockedShortfalls: [] }),
    procurement: { listOreShortages: () => [] }, getStockRow() {}, listReplacementRequirements: () => [],
    listUncreditedCustodyStock: () => [], getMiningDemandBlockedForMs: () => 0 };
  const pass = { get: key => key === "stockMap" ? new Map() : { regionID: 1, stations: [] } };
  assert.equal(stage.run({ port, pass, nowMs: 1 }).raised, 1);
  const [demand] = miningDemand.listOpenDemands(state);
  assert.equal(demand.corporationID, 1000157);
  assert.equal(demand.beneficiaryCorporationID, 1000135);
  assert.equal(demand.requestedUnits, 100);
  assert.equal(demand.mineralTypeID, 11399);
  assert.equal(stage.run({ port, pass, nowMs: 2 }).raised, 0);
});
test("pending faction cargo covers one raw input once and equipment work remains bounded to ten runs", t => {
  // Fixture coverage stays in the fast lane even when native refined bills need reference data.
  const employer = employers.EMPLOYERS.find(e => e.specialty === "mining");
  const station = { ...employer, stationID: 100, systemID: 1 }, oreTypeID = reserve.ORES[0];
  const good = { typeID: 900001, factionRecipe: { kind: "advanced", output: 100 } };
  const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
  let recipeReads = 0, stockReads = 0;
  t.mock.method(recipes, "recipe", () => { recipeReads++; return { materials: [{ typeID: oreTypeID, quantityPerRun: 1000 }] }; });
  const mockCatalog = { getGood: id => id === good.typeID ? good : { typeID: id }, getReserveTargetQuantity: () => 0 };
  const held = [101, 102].map(stationID => ({ stationID, corporationID: employer.corporationID, typeID: oreTypeID, quantity: 3000 }));
  const rows = reserve.shortages([station], new Map(), () => { stockReads++; return { quantity: 0 }; }, held,
    [{ corporationID: employer.corporationID, typeID: good.typeID, remainingQuantity: 100000 }], mockCatalog);
  const row = rows.find(r => r.oreTypeID === oreTypeID);
  assert.equal(row.shortage, 4000, "10,000 required minus 6,000 real pending cargo");
  assert.equal(row.factoryShortfall, 4000);
  assert.equal(recipeReads, 1); assert.equal(stockReads, 1, "zero targets do no stock work; only the explicit input needs a lookup");
});
