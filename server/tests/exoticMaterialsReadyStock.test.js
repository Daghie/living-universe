"use strict";
// Owner, 23 Oct 2026 (#275): ready copies are independent of finished stock
// and premium spares. Real candidate/scheduler/reservation/completion paths;
// only the published recipes use small deterministic fixture bills.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const stateStore = require(root + "livingEconomyState");
const recipes = require(root + "factionProductionRecipes");
const adapter = require(root + "livingExoticMaterials");
const employers = require(root + "factionProductionOwners");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const { createFactionPilotProductionUsage } = require("../src/_secondary/factionPilotProductionUsage");
const owner = employers.EMPLOYERS.find(row => row.factionID === 500010);
const CERBERUS = catalog.GOODS.find(good => good.name === "Cerberus").typeID;
const DC2 = catalog.GOODS.find(good => good.name === "Damage Control II").typeID;
const MSE2 = catalog.GOODS.find(good => good.name === "Medium Shield Extender II").typeID;
const MORPHITE = 11399, EPOCH = 1_800_000_000_000;
const ids = new Map(exoticCatalog.DATACORES.map((name, i) => [name, 9000 + i]));
const fake = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const coreIDs = [...ids.values()].slice(0, 2);
const products = [DC2, MSE2, CERBERUS];
const definitions = products.flatMap((productTypeID, i) => [
  { blueprintTypeID: 80_000 + i * 2, maxProductionLimit: 100, activities: {
    manufacturing: { products: [{ typeID: 70_000 + i, quantity: 1 }] }, copying: { time: 60 },
    invention: { time: 60, materials: coreIDs.map(typeID => ({ typeID, quantity: 2 })),
      products: [{ typeID: 80_001 + i * 2, quantity: 1, probability: 1 }] } } },
  { blueprintTypeID: 80_001 + i * 2, activities: {
    manufacturing: { products: [{ typeID: productTypeID, quantity: 1 }] } } },
]);
const index = invention.createInventionIndex({ definitions, isDatacore: typeID => coreIDs.includes(typeID) });
test.before(() => adapter._testing.install({ catalog: fake, index }));
test.after(() => adapter._testing.reset());

function fixture(t, selected = [DC2], { premiumPilots = 10, full = true } = {}) {
  const realRecipe = recipes.recipe;
  t.mock.method(recipes, "recipe", (good, ...rest) => selected.includes(Number(good?.typeID)) ? {
    blueprintTypeID: index.get(good.typeID).inventedBlueprintTypeID, blueprintName: `${good.name} Blueprint Copy`,
    productTypeID: good.typeID, productTypeName: good.name, productQuantityPerRun: 1,
    timePerRunSeconds: 60, maxProductionLimit: 10, permanentAccess: false, finiteRuns: true,
    materials: [{ typeID: MORPHITE, typeName: "Morphite", quantityPerRun: 100 }],
  } : realRecipe(good, ...rest));
  t.mock.method(catalog, "getProducerCeiling", (_station, good) => selected.includes(good.typeID) ? 10 : 0);
  const usage = createFactionPilotProductionUsage({ getEmployer: employers.getEmployer,
    resolveFit: actor => ({ shipTypeID: actor.shipTypeID, items: [
      { typeID: actor.shipTypeID, quantity: 1 }, { typeID: DC2, quantity: 1 }, { typeID: MSE2, quantity: 1 },
    ] }) });
  usage.replacePopulation(Array.from({ length: 100 }, (_, n) => ({ actorID: `ready-${n}`,
    corporationID: owner.corporationID, factionID: owner.factionID, shipTypeID: n < premiumPilots ? CERBERUS : 621 })));
  const station = { ...catalog.STATIONS[0], corporationID: owner.corporationID, factionID: owner.factionID,
    security: -0.4, hubTier: "local", demand: {}, production: { [catalog.CATEGORY.SHIP]: 1 },
    seedBaseStock: false, factionResourceAccess: true, pilotProductionUsage: usage.snapshot() };
  let state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Ready researcher", career: "manufacturer",
    corporationID: owner.corporationID, factionID: owner.factionID, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    researchSpecialization: true, scienceSlots: 1, manufacturingSlots: 1,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10; state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  for (const typeID of selected) industry._testing.createBlueprintAsset(state, {
    corporationID: owner.corporationID, stationID: station.stationID,
    blueprintTypeID: index.get(typeID).sourceBlueprintTypeID, productTypeID: 70_000 + products.indexOf(typeID),
    original: false, runsRemaining: 100,
  }, 1);
  const stock = new Map([[MORPHITE, 100_000], ...coreIDs.map(typeID => [typeID, 100]),
    ...selected.map(typeID => [typeID, full ? 100 : 0])]);
  const receipts = new Set();
  const deps = {
    getStockRow: (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: stock.get(typeID) || 0, price: 1 }),
    adjustStock: async change => {
      if (!receipts.has(change.adjustmentID)) {
        const next = (stock.get(change.good.typeID) || 0) + change.deltaQuantity;
        assert.ok(next >= 0);
        stock.set(change.good.typeID, next); receipts.add(change.adjustmentID);
      }
      return { success: true };
    },
    addEvent() {}, stations: [station], allStations: [station], factionScoped: false,
  };
  const ready = typeID => adapter.industry.factionCopies(state.industryBlueprints, owner.corporationID, typeID)
    .filter(copy => copy.runsRemaining > 0);
  const jobs = () => Object.values(state.industryJobs).filter(job => selected.includes(job.productTypeID));
  const pulse = now => industry.process(state, new Map(), deps, now);
  const finish = async job => {
    assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1), true);
    return job.endsAtMs + 600_000;
  };
  return { get state() { return state; }, stock, deps, ready, jobs, pulse, finish,
    restart() { state = JSON.parse(JSON.stringify(state)); industry._testing.ensureIndustryState(state); } };
}

test("a full-stock faction invents three ready copies, stops, then replaces a consumed copy", async t => {
  const f = fixture(t);
  let now = EPOCH;
  for (let n = 1; n <= 3; n++) {
    await f.pulse(now);
    const job = f.jobs().at(-1);
    assert.equal(job.activity, "invention"); assert.equal(job.status, "running");
    assert.equal(f.jobs().length, n);
    now = await f.finish(job);
    assert.equal(f.ready(DC2).length, n);
    assert.equal(f.stock.get(DC2), 100, "full finished stock never grows");
  }
  const cores = coreIDs.map(typeID => f.stock.get(typeID));
  f.restart();
  await f.pulse(now); await f.pulse(now + 1);
  assert.equal(f.jobs().length, 3, "three unused copies stop attempts across restart and replay");
  assert.deepEqual(coreIDs.map(typeID => f.stock.get(typeID)), cores);
  f.stock.set(DC2, 0);
  await f.pulse(now + 600_000);
  const build = f.jobs().at(-1);
  assert.equal(build.activity, "manufacturing");
  assert.equal(f.ready(DC2).length, 2, "a real build consumes one one-run copy");
  now = await f.finish(build);
  f.stock.set(DC2, 100);
  await f.pulse(now);
  assert.equal(f.jobs().length, 5); assert.equal(f.jobs().at(-1).activity, "invention");
  await f.finish(f.jobs().at(-1));
  assert.equal(f.ready(DC2).length, 3);
});

test("items get first copies before seconds and thirds even with full finished stock", async t => {
  const f = fixture(t, [DC2, MSE2]);
  let now = EPOCH;
  for (let n = 0; n < 6; n++) {
    await f.pulse(now);
    const job = f.jobs().at(-1);
    assert.equal(job.activity, "invention");
    now = await f.finish(job);
    const counts = [f.ready(DC2).length, f.ready(MSE2).length];
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `copy round ${counts}`);
  }
  assert.deepEqual([f.ready(DC2).length, f.ready(MSE2).length], [3, 3]);
  await f.pulse(now); assert.equal(f.jobs().length, 6);
});

test("a premium spare allows Cerberus invention; losing it builds immediately from a ready copy", async t => {
  const f = fixture(t, [CERBERUS], { full: false });
  f.stock.set(CERBERUS, 1);
  let now = EPOCH;
  for (let n = 1; n <= 3; n++) {
    await f.pulse(now);
    const job = f.jobs().at(-1);
    assert.equal(job.activity, "invention");
    now = await f.finish(job);
    assert.equal(f.ready(CERBERUS).length, n);
    assert.equal(f.stock.get(MORPHITE), 100_000, "spare blocks every manufacturing input spend");
  }
  await f.pulse(now);
  assert.equal(f.jobs().length, 3, "spare blocks building and three copies stop invention");
  f.stock.set(CERBERUS, 0);
  const readyIDs = new Set(f.ready(CERBERUS).map(copy => copy.blueprintAssetID));
  await f.pulse(now + 600_000);
  const build = f.jobs().at(-1);
  assert.equal(build.activity, "manufacturing"); assert.equal(build.status, "running");
  assert.equal(build.premiumSpare, true); assert.equal(build.productQuantity, 1);
  assert.ok(readyIDs.has(build.blueprintAssetID), "no T1 copying or invention wait before building");
  assert.equal(f.ready(CERBERUS).length, 2);
  const balance = f.stock.get(MORPHITE);
  f.restart(); await f.pulse(now + 600_001);
  assert.equal(f.jobs().length, 4); assert.equal(f.stock.get(MORPHITE), balance, "replay spends the bill once");
  now = await f.finish(f.jobs().at(-1));
  await f.pulse(now);
  assert.equal(f.jobs().length, 5); assert.equal(f.jobs().at(-1).activity, "invention", "the consumed copy is replenished with a spare held again");
  await f.finish(f.jobs().at(-1)); assert.equal(f.ready(CERBERUS).length, 3);
});

test("above the premium pilot cap, invention still prepares a copy while building remains refused", async t => {
  const f = fixture(t, [CERBERUS], { full: false, premiumPilots: 14 });
  await f.pulse(EPOCH);
  assert.equal(f.jobs().length, 1); assert.equal(f.jobs()[0].activity, "invention");
  const now = await f.finish(f.jobs()[0]);
  await f.pulse(now);
  assert.ok(f.jobs().every(job => job.activity === "invention"));
  assert.equal(f.stock.get(MORPHITE), 100_000);
});

test("unknown pilot usage grants no speculative premium research or datacore spend", async t => {
  const f = fixture(t, [CERBERUS], { full: false });
  delete f.deps.stations[0].pilotProductionUsage;
  const before = coreIDs.map(typeID => f.stock.get(typeID));
  await f.pulse(EPOCH);
  assert.equal(f.jobs().length, 0);
  assert.deepEqual(coreIDs.map(typeID => f.stock.get(typeID)), before);
});

test("an invention reservation and completion replay after restart create and spend once", async t => {
  const f = fixture(t);
  await f.pulse(EPOCH);
  const first = f.jobs()[0], sourceID = first.blueprintAssetID;
  const coreBalances = coreIDs.map(typeID => f.stock.get(typeID));
  const sourceRuns = f.state.industryBlueprints[sourceID].runsRemaining;
  f.restart(); await f.pulse(EPOCH + 1);
  const job = f.jobs()[0];
  assert.equal(f.jobs().length, 1);
  assert.equal(await industry._testing.reserveInputs(f.state, job, new Map(), f.deps, EPOCH + 2), true);
  assert.deepEqual(coreIDs.map(typeID => f.stock.get(typeID)), coreBalances);
  assert.equal(f.state.industryBlueprints[sourceID].runsRemaining, sourceRuns);
  await f.finish(job);
  f.restart(); const finished = f.jobs()[0];
  assert.equal(await industry._testing.completeJob(f.state, finished, new Map(), f.deps, finished.endsAtMs + 2), false);
  assert.equal(f.ready(DC2).length, 1);
  assert.deepEqual(coreIDs.map(typeID => f.stock.get(typeID)), coreBalances);
});
