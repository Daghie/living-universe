"use strict";
// #261 X3/X7: faction invention odds, decryptors, deterministic outcomes and
// finite blueprint-copy runs, through the real industry job functions.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const exoticIndustry = adapter.industry;
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const fake = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const CALDARI = ids.get("Datacore - Caldari Starship Engineering");
const GALLENTE = ids.get("Datacore - Gallentean Starship Engineering");
const MECHANICAL = ids.get("Datacore - Mechanical Engineering");
const decryptor = name => fake.decryptors.find(row => row.name === name);

// A synthetic T1 blueprint whose invention yields a T2 module blueprint.
const definitions = [
  { blueprintTypeID: 500, activities: { invention: { time: 3600, materials: [
    { typeID: MECHANICAL, quantity: 1 }, { typeID: CALDARI, quantity: 1 }],
  products: [{ typeID: 600, quantity: 10, probability: 0.34 }], skills: [{ typeID: 11433 }, { typeID: 21791 }] } } },
  { blueprintTypeID: 600, activities: { manufacturing: { products: [{ typeID: 700, quantity: 1 }] } } },
];
const index = invention.createInventionIndex({ definitions, isDatacore: typeID => fake.datacores.some(row => row.typeID === typeID) });

test.before(() => adapter._testing.install({ catalog: fake, index }));
test.after(() => adapter._testing.reset());

test("T2 invention recipes come from the published invention activity", () => {
  const recipe = index.get(700);
  assert.equal(recipe.kind, "t2-invention");
  assert.equal(recipe.inventedBlueprintTypeID, 600);
  assert.equal(recipe.baseProbability, 0.34);
  assert.equal(recipe.baseRuns, 10);
  assert.deepEqual(recipe.datacores.map(c => c.typeID), [MECHANICAL, CALDARI]);
  assert.equal(recipe.supported, true);
  assert.equal(index.get(500), null, "the T1 product is not invented");
});

test("odds: base x (1 + skills/30, encryption/40) x decryptor, clamped", () => {
  const recipe = index.get(700);
  const none = invention.probability(recipe, { skills: {} });
  assert.equal(none, 0.34);
  const skilled = invention.probability(recipe, { skills: { 11433: 4, 21791: 4 } });
  assert.ok(Math.abs(skilled - 0.34 * (1 + 4 / 30 + 4 / 40)) < 1e-12);
  const attainment = invention.probability(recipe, { skills: {} }, decryptor("Attainment Decryptor"));
  assert.ok(Math.abs(attainment - 0.34 * 1.8) < 1e-12);
  assert.equal(invention.probability({ ...recipe, baseProbability: 0.9 }, { skills: {} }, decryptor("Optimized Attainment Decryptor")), 1);
});

test("decryptors move runs and efficiency of the invented copy", () => {
  const recipe = index.get(700);
  assert.deepEqual(invention.inventedCopy(recipe), { runs: 10, materialEfficiency: 2, timeEfficiency: 4 });
  assert.deepEqual(invention.inventedCopy(recipe, decryptor("Attainment Decryptor")), { runs: 14, materialEfficiency: 1, timeEfficiency: 8 });
  const gila = invention.pirateResearchRecipe(catalog.getGood(17715), fake);
  assert.equal(gila.hullClass, "cruiser");
  assert.deepEqual(invention.inventedCopy(gila, decryptor("Augmentation Decryptor")), { runs: 10, materialEfficiency: 0, timeEfficiency: 6 });
});

test("decryptor choice: the best expected runs in local stock, never required", () => {
  const recipe = index.get(700);
  const all = fake.decryptors;
  assert.equal(invention.chooseDecryptor(recipe, { skills: {} }, all, () => 0), null);
  // Expected runs: Attainment 0.612 x 14 = 8.57 beats Augmentation 0.204 x 19 = 3.88.
  const choice = invention.chooseDecryptor(recipe, { skills: {} }, all, () => 1);
  assert.equal(choice.name, "Attainment Decryptor");
  // Augmentation alone still wins on a ten-run module: 0.204 x 19 = 3.88 > 3.4.
  const only = invention.chooseDecryptor(recipe, { skills: {} }, all,
    typeID => typeID === decryptor("Augmentation Decryptor").typeID ? 1 : 0);
  assert.equal(only.name, "Augmentation Decryptor");
  const worse = [{ typeID: 1, name: "Worse", probabilityMultiplier: 0.5, runs: 0, materialEfficiency: 0, timeEfficiency: 0 }];
  assert.equal(invention.chooseDecryptor(recipe, { skills: {} }, worse, () => 5), null,
    "a decryptor that lowers expected output is not spent");
});

test("success rolls are deterministic per job and match the chance over many jobs", () => {
  assert.equal(invention.rollSucceeds("LEI-00000001", 0.3), invention.rollSucceeds("LEI-00000001", 0.3));
  let successes = 0;
  for (let n = 0; n < 20_000; n += 1) if (invention.rollSucceeds(`LEI-${n}`, 0.26)) successes += 1;
  assert.ok(Math.abs(successes / 20_000 - 0.26) < 0.015, `observed ${successes / 20_000}`);
  assert.equal(invention.rollSucceeds("x", 0), false);
  assert.equal(invention.rollSucceeds("x", 1), true);
});

test("pirate hulls retain permanent access and their own NET at the native class quantity", () => {
  const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
  const gila = catalog.getGood(17715);
  assert.equal(gila.name, "Gila");
  const recipe = industry.getRecipe(gila, guristas.corporationID);
  assert.equal(recipe.permanentAccess, true);
  assert.equal(recipe.finiteRuns === true, false);
  const net = recipe.materials.find(m => m.typeID === 83469);
  assert.equal(net.quantityPerRun, 60, "cruiser: 60 own NET");
  assert.ok(!recipe.materials.some(m => [83467, 83468, 83471, 83472].includes(m.typeID)), "no other pirate's NET");
  const rattlesnake = industry.getRecipe(catalog.getGood(17918), guristas.corporationID);
  assert.equal(rattlesnake.materials.find(m => m.typeID === 83469).quantityPerRun, 160);
  assert.equal(catalog.getGood(83469).name, "Guristas NET Resonator", "exotic goods resolve through getGood");
  assert.equal(catalog.getGood(83469).targetQuantity, 0);
});

function fixture(balances) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const receipts = new Set();
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: balances.get(typeID) || 0, price: 1 });
  const adjustStock = async d => {
    if (!receipts.has(d.adjustmentID)) {
      const next = (balances.get(d.good.typeID) || 0) + d.deltaQuantity;
      assert.ok(next >= 0, `stock of ${d.good.typeID} went negative`);
      balances.set(d.good.typeID, next);
      receipts.add(d.adjustmentID);
    }
    return { success: true };
  };
  return { state, deps: { getStockRow, adjustStock, addEvent: () => {} } };
}

test("an invention attempt consumes local datacores once and a success yields one finite copy", async t => {
  const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
  const pilot = { pilotID: 7, name: "Inventor", skills: {} };
  t.mock.method(workforce, "choosePilot", () => pilot);
  const gila = catalog.getGood(17715);
  const recipe = industry.getRecipe(gila, guristas.corporationID);
  // Any catalogued station: these tests drive job functions, not base access.
  const station = { ...catalog.STATIONS[0], corporationID: guristas.corporationID };
  const balances = new Map([[CALDARI, 3], [GALLENTE, 3]]);
  const { state, deps } = fixture(balances);
  const candidate = { good: gila, recipe, station, runs: 1, outputQuantity: 1, inputs: [], demandDriven: true };
  const job = await industry._testing.startInvention(state, candidate, new Map(), deps, 1_000_000);
  assert.ok(job, "attempt installed");
  assert.equal(job.activity, "invention");
  assert.equal(job.status, "running");
  assert.equal(balances.get(CALDARI), 0);
  assert.equal(balances.get(GALLENTE), 0);
  assert.equal(job.inventionChance, 0.26);
  // A second attempt waits: the datacores are spent.
  const second = await industry._testing.startInvention(state, candidate, new Map(), deps, 1_000_001);
  assert.equal(second, null);
  assert.equal(state.metrics.industryInventionDeferred, 1);
  // Completion is a pure function of the job; replaying it changes nothing.
  const expected = invention.rollSucceeds(job.jobID, job.inventionChance);
  assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1), true);
  assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 2), false);
  const copies = Object.values(state.industryBlueprints).filter(b => b.productTypeID === gila.typeID);
  assert.equal(job.inventionSucceeded, expected);
  assert.equal(copies.length, expected ? 1 : 0);
  if (expected) {
    assert.equal(copies[0].original, false);
    assert.equal(copies[0].runsRemaining, 1);
    assert.deepEqual(exoticIndustry.factionCopies(state.industryBlueprints, guristas.corporationID, gila.typeID)
      .map(c => c.blueprintAssetID), [copies[0].blueprintAssetID], "the invented copy belongs to the faction");
  }
});

test("both invention outcomes: failure spends inputs and yields nothing; success yields its runs", () => {
  const find = want => { for (let n = 0; ; n += 1) if (invention.rollSucceeds(`T-${n}`, 0.3) === want) return `T-${n}`; };
  for (const succeed of [true, false]) {
    const state = stateStore.buildDefaultState();
    industry._testing.ensureIndustryState(state);
    const job = { jobID: find(succeed), status: "running", activity: "invention", corporationID: 1000127,
      stationID: 1, systemID: 2, blueprintTypeID: 700, blueprintName: "X Blueprint Copy", productTypeID: 700,
      productTypeName: "X", inventionChance: 0.3, inventionCopy: { runs: 14, materialEfficiency: 1, timeEfficiency: 8 },
      endsAtMs: 10 };
    assert.equal(industry._testing.completeInventionJob(state, job, {}, 11), true);
    const copies = Object.values(state.industryBlueprints);
    assert.equal(copies.length, succeed ? 1 : 0);
    if (succeed) assert.deepEqual([copies[0].runsRemaining, copies[0].materialEfficiency, copies[0].timeEfficiency], [14, 1, 8]);
    assert.equal(state.metrics[succeed ? "industryInventionSucceeded" : "industryInventionFailed"], 1);
  }
});

test("finite copies: lines fit their runs to the copy and spend them exactly once", async () => {
  const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
  const gila = catalog.getGood(17715);
  const recipe = industry.getRecipe(gila, guristas.corporationID);
  // Any catalogued station: these tests drive job functions, not base access.
  const station = { ...catalog.STATIONS[0], corporationID: guristas.corporationID };
  const balances = new Map(recipe.materials.map(m => [m.typeID, m.quantityPerRun * 5]));
  const { state, deps } = fixture(balances);
  const copy = industry._testing.createBlueprintAsset(state, { corporationID: guristas.corporationID, stationID: station.stationID,
    blueprintTypeID: recipe.blueprintTypeID, productTypeID: gila.typeID, productTypeName: gila.name, original: false,
    materialEfficiency: 0, timeEfficiency: 0, runsRemaining: 2 }, 1);
  const picked = exoticIndustry.pickCopy(Object.values(state.industryBlueprints), 3);
  assert.equal(picked.blueprintAssetID, copy.blueprintAssetID);
  const candidate = exoticIndustry.fitToCopy({ good: gila, recipe, station, runs: 3, outputQuantity: 3, inputs: [], demandDriven: true }, picked);
  assert.equal(candidate.runs, 2, "never more runs than the copy holds");
  const job = industry._testing.createManufacturingJob(state, candidate, picked, { pilotID: 1, name: "Maker", skills: {} },
    new Map(), deps.getStockRow, 2);
  assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, 2), true);
  assert.equal(copy.runsRemaining, 0);
  assert.equal(balances.get(83469), 60 * 3, "two hulls spent 120 of 300 NET");
  assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, 3), true);
  assert.equal(copy.runsRemaining, 0, "a replayed reservation does not spend runs twice");
  await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1);
  assert.equal(state.industryBlueprints[copy.blueprintAssetID], undefined, "an exhausted copy is gone");
  assert.equal(exoticIndustry.pickCopy(Object.values(state.industryBlueprints), 1), null);
});

test("an advanced line never falls back to an invented original", () => {
  const advanced = catalog.GOODS.find(good => good.name === "Taranis");
  const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
  const recipe = industry.getRecipe(advanced, guristas.corporationID);
  assert.equal(recipe.permanentAccess, false);
  // The scheduler routes finiteRuns lines to pickCopy/startInvention; the only
  // path that creates originals is not reachable for them. Guard the flag.
  assert.equal(recipe.finiteRuns, true);
  const blocked = exoticIndustry.finiteRecipe({ ...recipe, materials: [] }, advanced);
  assert.equal(blocked.finiteRuns, true);
});

test("earned copies count whatever blueprint type minted them; other factions' and originals do not", () => {
  const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
  const angel = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500011);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const make = (corporationID, blueprintTypeID, original) => industry._testing.createBlueprintAsset(state, { corporationID,
    stationID: 1, blueprintTypeID, productTypeID: 17715, productTypeName: "Gila", original, runsRemaining: 1 }, 1);
  const earned = make(guristas.corporationID, 17716 /* an older chain's real copy type */, false);
  make(angel.corporationID, 17715, false);
  make(guristas.corporationID, 17715, true);
  const copies = exoticIndustry.factionCopies(state.industryBlueprints, guristas.corporationID, 17715);
  assert.deepEqual(copies.map(c => c.blueprintAssetID), [earned.blueprintAssetID]);
  assert.deepEqual(exoticIndustry.factionCopies(state.industryBlueprints, 1, 17715), [], "not a faction employer");
});
