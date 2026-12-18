"use strict";
// #261/#262 owner decisions of 4 Oct 2026 that were already true as built,
// proved through the production code: pirate hull copies come from datacore
// faction research (2), invention happens where the datacores are (7),
// decryptors are spent automatically only when they help (8), the rig
// salvage drop weights stay as built (10), and every invention and T1
// copying job stays with its Manufacturer. No reference data needed.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const salvager = require("../src/space/modules/salvagerRuntime");

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const fake = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const MECHANICAL = ids.get("Datacore - Mechanical Engineering");
const ELECTRONIC = ids.get("Datacore - Electronic Engineering");
const CALDARI = ids.get("Datacore - Caldari Starship Engineering");
const GALLENTE = ids.get("Datacore - Gallentean Starship Engineering");
const ATTAINMENT = ids.get("Attainment Decryptor");
const T1_BLUEPRINT = 1, T1_PRODUCT = 2183, T2_PRODUCT = 2185, GILA = 17715;
const index = invention.createInventionIndex({
  definitions: [
    { blueprintTypeID: T1_BLUEPRINT, blueprintName: "Hammerhead I Blueprint", maxProductionLimit: 300, activities: {
      manufacturing: { time: 600, products: [{ typeID: T1_PRODUCT, quantity: 1 }] }, copying: { time: 4800 },
      invention: { time: 3600, materials: [{ typeID: MECHANICAL, quantity: 1 }, { typeID: ELECTRONIC, quantity: 1 }],
        products: [{ typeID: 2, quantity: 10, probability: 0.34 }] } } },
    { blueprintTypeID: 2, activities: { manufacturing: { products: [{ typeID: T2_PRODUCT, quantity: 1 }] } } },
  ],
  isDatacore: typeID => fake.datacores.some(row => row.typeID === typeID),
});
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);

test.before(() => adapter._testing.install({ catalog: fake, index }));
test.after(() => adapter._testing.reset());

// A real Manufacturer: the scientist an invention or copying job is booked to.
const manufacturer = () => ({ pilotID: 7, characterID: 7, name: "Inventor", career: "manufacturer", skills: {},
  manufacturerIdentityID: "manufacturer:owner-decisions", authoritativeManufacturerID: "manufacturer:owner-decisions" });

function fixture(t, stockByStation) {
  const pilot = manufacturer();
  t.mock.method(workforce, "choosePilot", () => pilot);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID,
    quantity: stockByStation.get(Number(stationID))?.get(typeID) || 0, price: 1 });
  const adjustStock = async d => {
    const shelf = stockByStation.get(Number(d.station.stationID));
    shelf.set(d.good.typeID, (shelf.get(d.good.typeID) || 0) + d.deltaQuantity);
    return { success: true };
  };
  state.procurement.factions = { [guristas.factionID]: { factionID: guristas.factionID, cashISK: 10_000, escrowISK: 0 } };
  return { pilot, state, deps: { getStockRow, adjustStock, addEvent: () => {},
    quoteCopyInstallationCost: () => ({ totalCost: 740 }),
    accountForCopyInstallation: () => state.procurement.factions[guristas.factionID],
    checkpointCopyInstallation: () => true } };
}
const [SOURCE, OTHER] = catalog.STATIONS;
const stationAt = row => ({ ...row, corporationID: guristas.corporationID, factionResourceAccess: true });
const candidateFor = (good, station) => ({ good, recipe: industry.getRecipe(good, guristas.corporationID), station,
  runs: 1, outputQuantity: 1, inputs: [], demandDriven: true });

test("decision 2: pirate hull copies come from datacore faction research", async t => {
  const gila = catalog.getGood(GILA);
  const research = invention.recipeFor(gila, { catalog: fake, index });
  assert.equal(research.kind, "pirate-research");
  assert.deepEqual(research.datacores.map(core => core.typeID).sort(), [CALDARI, GALLENTE].sort());
  assert.equal(research.requiresSourceCopy, false);
  const f = fixture(t, new Map([[SOURCE.stationID, new Map([[CALDARI, 3], [GALLENTE, 3]])]]));
  const job = await industry._testing.startInvention(f.state, candidateFor(gila, stationAt(SOURCE)), new Map(), f.deps, 1_000);
  assert.equal(job.activity, "invention");
  assert.equal(job.inventionKind, "pirate-research");
  assert.deepEqual(job.inputs.map(input => [input.typeID, input.quantity]).sort((a, b) => a[0] - b[0]),
    [[CALDARI, 3], [GALLENTE, 3]].sort((a, b) => a[0] - b[0]), "cruiser research: 3 of each faction datacore");
});

test("decision 7: invention happens where the datacores are, never against another base's stock", async t => {
  const hammerhead = catalog.getGood(T2_PRODUCT);
  const stock = new Map([[SOURCE.stationID, new Map([[MECHANICAL, 1], [ELECTRONIC, 1]])], [OTHER.stationID, new Map()]]);
  const f = fixture(t, stock);
  industry._testing.createBlueprintAsset(f.state, { corporationID: guristas.corporationID, stationID: SOURCE.stationID,
    blueprintTypeID: T1_BLUEPRINT, productTypeID: T1_PRODUCT, productTypeName: "Hammerhead I", original: false,
    runsRemaining: 5 }, 1);
  const away = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(OTHER)), new Map(), f.deps, 1_000);
  assert.equal(away, null, "a base without datacores does not invent, though the faction holds them elsewhere");
  assert.equal(f.state.metrics.industryInventionDeferred, 1);
  assert.equal(adapter.industry.inventionReady({ good: hammerhead, recipe: industry.getRecipe(hammerhead, guristas.corporationID),
    available: () => 0 }), false, "no invent-ahead candidate without local datacores either");
  const home = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)), new Map(), f.deps, 1_001);
  assert.equal(home.activity, "invention");
  assert.equal(home.stationID, SOURCE.stationID);
  assert.deepEqual([stock.get(SOURCE.stationID).get(MECHANICAL), stock.get(SOURCE.stationID).get(ELECTRONIC)], [0, 0]);
});

test("decision 8: a decryptor is spent automatically only when it improves the attempt", async t => {
  const hammerhead = catalog.getGood(T2_PRODUCT);
  for (const [decryptors, expected] of [[1, ATTAINMENT], [0, 0]]) {
    const shelf = new Map([[MECHANICAL, 1], [ELECTRONIC, 1], [ATTAINMENT, decryptors]]);
    const f = fixture(t, new Map([[SOURCE.stationID, shelf]]));
    industry._testing.createBlueprintAsset(f.state, { corporationID: guristas.corporationID, stationID: SOURCE.stationID,
      blueprintTypeID: T1_BLUEPRINT, productTypeID: T1_PRODUCT, productTypeName: "Hammerhead I", original: false,
      runsRemaining: 1 }, 1);
    const job = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)), new Map(), f.deps, 1_000);
    assert.equal(job.decryptorTypeID, expected);
    assert.equal(job.inputs.some(input => input.typeID === ATTAINMENT), expected !== 0);
    assert.equal(shelf.get(ATTAINMENT), 0, expected ? "the helpful decryptor was spent" : "none in stock, none needed");
    if (expected) {
      assert.deepEqual(job.inventionCopy, { runs: 14, materialEfficiency: 1, timeEfficiency: 8 });
      assert.ok(Math.abs(job.inventionChance - 0.34 * 1.8) < 1e-12);
    }
  }
  // A decryptor that would lower the expected runs stays in stock.
  const recipe = index.get(T2_PRODUCT);
  const worse = [{ typeID: 1, name: "Worse", probabilityMultiplier: 0.5, runs: 0, materialEfficiency: 0, timeEfficiency: 0 }];
  assert.equal(invention.chooseDecryptor(recipe, { skills: {} }, worse, () => 9), null);
});

test("decision 10: the two rig salvage drop weights stay as built", () => {
  const pools = salvager._testing.SALVAGE_POOLS_BY_FACTION;
  const weight = (faction, typeID) => pools[faction].find(entry => entry.typeID === typeID && !entry.minSize)?.weight;
  assert.deepEqual([weight("blood", 25592), weight("sansha", 25592), weight("guristas", 25594), weight("serpentis", 25594)],
    [6, 6, 6, 6]);
  assert.equal(weight("guristas", 25592), undefined);
  assert.equal(weight("blood", 25594), undefined);
});

test("invention and its T1 copying step stay with the Manufacturer who runs them", async t => {
  const hammerhead = catalog.getGood(T2_PRODUCT);
  const shelf = new Map([[MECHANICAL, 1], [ELECTRONIC, 1]]);
  const f = fixture(t, new Map([[SOURCE.stationID, shelf]]));
  const copying = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)), new Map(), f.deps, 1_000);
  assert.equal(copying.activity, "copying");
  for (const job of [copying]) {
    assert.equal(job.pilotID, f.pilot.pilotID);
    assert.equal(job.manufacturerIdentityID, "manufacturer:owner-decisions");
    assert.equal(job.authoritativeManufacturerID, "manufacturer:owner-decisions");
  }
  await industry._testing.completeJob(f.state, copying, new Map(), f.deps, copying.endsAtMs + 1);
  const attempt = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)), new Map(), f.deps,
    copying.endsAtMs + 2);
  assert.equal(attempt.activity, "invention");
  assert.equal(attempt.pilotID, f.pilot.pilotID);
  assert.equal(attempt.manufacturerIdentityID, "manufacturer:owner-decisions");
  assert.equal(attempt.authoritativeManufacturerID, "manufacturer:owner-decisions");
});

test("invention cannot mint an unregistered T1 original merely because nobody claims its design", async t => {
  const hammerhead = catalog.getGood(T2_PRODUCT);
  const shelf = new Map([[MECHANICAL, 1], [ELECTRONIC, 1]]);
  const f = fixture(t, new Map([[SOURCE.stationID, shelf]]));
  const plan = adapter.industry.planInvention;
  t.mock.method(adapter.industry, "planInvention", options => {
    const result = plan(options);
    return { ...result, recipe: { ...result.recipe, sourceProductTypeID: 999001,
      sourceBlueprintTypeID: 999002, sourceBlueprintName: "Unregistered T1 Blueprint" } };
  });
  assert.equal(adapter.industry.sourceCopyCandidate(candidateFor(hammerhead, stationAt(SOURCE)),
    { ...index.get(T2_PRODUCT), sourceProductTypeID: 999001 }).factionT1Authority, false);
  const job = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)),
    new Map(), f.deps, 1_000);
  assert.equal(job, null, "no real original and no permanent faction recipe: the source stays blocked");
  assert.equal(f.state.metrics.industryInventionWaitingForT1Original, 1);
  assert.equal(Object.keys(f.state.industryBlueprints).length, 0);
  assert.equal(Object.keys(f.state.industryJobs).length, 0);
  assert.deepEqual([shelf.get(MECHANICAL), shelf.get(ELECTRONIC)], [1, 1]);
});

test("a recorded builder grant unlocks that T1 source without granting another design or spending datacores", async t => {
  const hammerhead = catalog.getGood(T2_PRODUCT), shelf = new Map([[MECHANICAL, 1], [ELECTRONIC, 1]]);
  const f = fixture(t, new Map([[SOURCE.stationID, shelf]])), plan = adapter.industry.planInvention;
  t.mock.method(adapter.industry, "planInvention", options => {
    const result = plan(options);
    return { ...result, recipe: { ...result.recipe, sourceProductTypeID: 999001,
      sourceBlueprintTypeID: 999002, sourceBlueprintName: "Granted T1 Blueprint" } };
  });
  f.state.industryT1AccessGrants[guristas.factionID] = { revision: 1, factionID: guristas.factionID,
    receiptID: `faction-invention-t1-access:v1:${guristas.factionID}`, sources: { 999002: 999001 } };
  const job = await industry._testing.startInvention(f.state, candidateFor(hammerhead, stationAt(SOURCE)),
    new Map(), f.deps, 1000);
  assert.equal(job.activity, "copying"); assert.equal(job.status, "running");
  assert.equal(job.blueprintTypeID, 999002);
  assert.equal(Object.values(f.state.industryBlueprints).filter(bp => bp.original).length, 1);
  assert.deepEqual([shelf.get(MECHANICAL), shelf.get(ELECTRONIC)], [1, 1]);
  assert.equal(adapter.t1Access.permits(f.state, guristas.corporationID,
    { sourceBlueprintTypeID: 999003, sourceProductTypeID: 999004 }), false);
});
