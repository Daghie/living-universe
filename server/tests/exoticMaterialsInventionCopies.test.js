"use strict";
// #261 owner decision, 4 Oct 2026: each T2 invention attempt CONSUMES ONE RUN
// of a T1 blueprint copy. A faction without an idle T1 copy first copies its
// T1 original (the economy's ordinary copying job); copies serve the whole
// faction; pirate faction research needs no T1 copy. No reference data needed.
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

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const fake = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const MECHANICAL = ids.get("Datacore - Mechanical Engineering");
const ELECTRONIC = ids.get("Datacore - Electronic Engineering");
// Synthetic blueprints: T1 "Hammerhead I Blueprint" (1) invents blueprint 2,
// which manufactures Hammerhead II (2185). The T1 blueprint publishes its
// copying time and run limit.
const T1_BLUEPRINT = 1, T1_PRODUCT = 2183, T2_PRODUCT = 2185;
const definitions = [
  { blueprintTypeID: T1_BLUEPRINT, blueprintName: "Hammerhead I Blueprint", maxProductionLimit: 300, activities: {
    manufacturing: { time: 600, products: [{ typeID: T1_PRODUCT, quantity: 1 }] },
    copying: { time: 4800 },
    invention: { time: 3600, materials: [{ typeID: MECHANICAL, quantity: 1 }, { typeID: ELECTRONIC, quantity: 1 }],
      products: [{ typeID: 2, quantity: 10, probability: 0.34 }] } } },
  { blueprintTypeID: 2, activities: { manufacturing: { products: [{ typeID: T2_PRODUCT, quantity: 1 }] } } },
];
const index = invention.createInventionIndex({ definitions, isDatacore: typeID => fake.datacores.some(row => row.typeID === typeID) });
const guristas = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500010);
const angel = employers.EMPLOYERS.find(e => e.pirate && e.factionID === 500011);

test.before(() => adapter._testing.install({ catalog: fake, index }));
test.after(() => adapter._testing.reset());

function fixture(t, balances) {
  const pilot = { pilotID: 7, name: "Inventor", skills: {} };
  t.mock.method(workforce, "choosePilot", () => pilot);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const account = state.procurement.factions = { [guristas.factionID]: {
    factionID: guristas.factionID, cashISK: 10_000, escrowISK: 0 } };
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
  const good = catalog.getGood(T2_PRODUCT);
  const station = { ...catalog.STATIONS[0], corporationID: guristas.corporationID, factionResourceAccess: true };
  const candidate = { good, recipe: industry.getRecipe(good, guristas.corporationID), station, runs: 1,
    outputQuantity: 1, inputs: [], demandDriven: true };
  return { pilot, state, account: account[guristas.factionID], deps: { getStockRow, adjustStock, addEvent: () => {},
    quoteCopyInstallationCost: () => ({ totalCost: 740, cost: 400, tax: 100, sccSurcharge: 240 }),
    accountForCopyInstallation: () => account[guristas.factionID], checkpointCopyInstallation: () => true }, candidate, station };
}
const t1Copies = state => Object.values(state.industryBlueprints).filter(b => b.blueprintTypeID === T1_BLUEPRINT && !b.original);
const make = (state, corporationID, stationID, runs) => industry._testing.createBlueprintAsset(state, { corporationID, stationID,
  blueprintTypeID: T1_BLUEPRINT, blueprintName: "Hammerhead I Blueprint", productTypeID: T1_PRODUCT,
  productTypeName: "Hammerhead I", original: false, runsRemaining: runs }, 1);

test("a T2 recipe names the T1 copy it spends; pirate research spends none", () => {
  const recipe = index.get(T2_PRODUCT);
  assert.deepEqual([recipe.requiresSourceCopy, recipe.sourceBlueprintTypeID, recipe.sourceProductTypeID,
    recipe.sourceCopyingSeconds, recipe.sourceMaxProductionLimit], [true, T1_BLUEPRINT, T1_PRODUCT, 4800, 300]);
  const gila = invention.pirateResearchRecipe(catalog.getGood(17715), fake);
  assert.equal(gila.requiresSourceCopy, false, "pirate hull copies come from datacore faction research alone");
});

test("a planning slice selects only faction/source rows and observes live run and lock changes", t => {
  const f = fixture(t, new Map());
  const first = make(f.state, guristas.corporationID, f.station.stationID, 2);
  const tied = make(f.state, guristas.corporationID, f.station.stationID + 1, 2);
  const longer = make(f.state, guristas.corporationID, f.station.stationID, 5);
  make(f.state, angel.corporationID, f.station.stationID, 1);
  let unrelatedVisits = 0, walks = 0;
  for (let i = 0; i < 2000; i++) f.state.industryBlueprints[`unrelated-${i}`] = {
    blueprintAssetID: `unrelated-${i}`, corporationID: angel.corporationID,
    blueprintTypeID: 10000 + i, productTypeID: 20000 + i, runsRemaining: 1,
    get original() { unrelatedVisits++; return false; },
  };
  f.state.industryBlueprints = new Proxy(f.state.industryBlueprints, {
    ownKeys(target) { walks++; return Reflect.ownKeys(target); },
  });
  const lookup = adapter.industry.createBlueprintLookup(f.state.industryBlueprints);
  const pick = () => adapter.industry.pickSourceCopy(f.state.industryBlueprints,
    guristas.corporationID, T1_BLUEPRINT, lookup);
  assert.equal(pick(), first, "fewest runs, with the existing asset-ID tie order");
  first.inUseByJobID = "busy";
  assert.equal(pick(), tied, "locking a live copy changes the answer within the slice");
  tied.runsRemaining = 0;
  assert.equal(pick(), longer, "spent runs are not selected");
  for (let i = 0; i < 8; i++) {
    assert.equal(pick(), longer);
    assert.equal(adapter.industry.factionCopies(f.state.industryBlueprints,
      guristas.corporationID, T1_PRODUCT, lookup).length, 3, "busy and exhausted copies still belong to the faction");
  }
  assert.deepEqual({ walks, unrelatedVisits }, { walks: 1, unrelatedVisits: 2000 });
  // A new slice observes insertion, replacement, deletion and ownership changes.
  first.inUseByJobID = null;
  first.corporationID = angel.corporationID;
  delete f.state.industryBlueprints[longer.blueprintAssetID];
  f.state.industryBlueprints[tied.blueprintAssetID] = { ...tied, runsRemaining: 3 };
  const newest = make(f.state, guristas.corporationID, f.station.stationID, 1);
  const refreshed = adapter.industry.createBlueprintLookup(f.state.industryBlueprints);
  assert.equal(adapter.industry.pickSourceCopy(f.state.industryBlueprints,
    guristas.corporationID, T1_BLUEPRINT, refreshed), newest);
  assert.deepEqual(adapter.industry.factionCopies(f.state.industryBlueprints,
    guristas.corporationID, T1_PRODUCT, refreshed), [f.state.industryBlueprints[tied.blueprintAssetID], newest]);
});

test("without a T1 copy, the attempt first copies the faction's T1 original and spends no datacores", async t => {
  const balances = new Map([[MECHANICAL, 2], [ELECTRONIC, 2]]);
  const f = fixture(t, balances);
  const job = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.ok(job);
  assert.equal(job.activity, "copying");
  assert.equal(job.productTypeID, T1_PRODUCT);
  assert.equal(job.blueprintTypeID, T1_BLUEPRINT);
  assert.equal(job.inventionFor, T2_PRODUCT);
  assert.equal(job.copyRuns, invention.INVENTION_SOURCE_COPY_RUNS);
  assert.equal(job.status, "running");
  assert.equal(f.account.cashISK, 9_260, "one copying installation paid from faction cash");
  assert.equal(job.installationReceipt.amountISK, 740);
  assert.equal(require("../src/_secondary/factionMarkets/treasury").balance(f.account).balanced, true);
  // CCP's "EVE Industry - All you want to know": copying time is per run.
  // The run limit caps the copy's size; it does not divide its duration.
  const expected = Math.max(1, Math.round(4800 * 10 * workforce.scienceTimeMultiplier(f.pilot, "copying") *
    industry._testing.getTimeScale()));
  assert.equal(job.durationSeconds, expected);
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [2, 2], "copying has no input bill");
  const originals = Object.values(f.state.industryBlueprints).filter(b => b.original);
  assert.equal(originals.length, 1, "the faction's T1 original");
  assert.equal(originals[0].blueprintTypeID, T1_BLUEPRINT);
  assert.equal(originals[0].inUseByJobID, job.jobID);
  assert.equal(f.state.metrics.industryInventionT1CopyJobsStarted, 1);
  assert.equal(f.state.productionClocks[`${f.station.stationID}:${T2_PRODUCT}`], 1_000_000,
    "the T2 line rests an install interval while its T1 copy is cut");
  // While the original is copying, a second attempt waits instead of stacking copies.
  assert.equal(await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_001), null);
  assert.equal(f.state.metrics.industryInventionWaitingForT1Copy, 1);
  assert.equal(t1Copies(f.state).length, 0);
  // The copy lands at the factory and belongs to the faction.
  assert.equal(await industry._testing.completeJob(f.state, job, new Map(), f.deps, job.endsAtMs + 1), true);
  const copies = t1Copies(f.state);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].runsRemaining, 10);
  assert.equal(adapter.industry.pickSourceCopy(f.state.industryBlueprints, guristas.corporationID, T1_BLUEPRINT), copies[0]);
});

test("each attempt spends exactly one T1 copy run, once, and frees the copy at completion", async t => {
  const balances = new Map([[MECHANICAL, 5], [ELECTRONIC, 5]]);
  const f = fixture(t, balances);
  const copy = make(f.state, guristas.corporationID, f.station.stationID, 2);
  const first = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(first.activity, "invention");
  assert.equal(first.blueprintAssetID, copy.blueprintAssetID);
  assert.equal(first.sourceBlueprintTypeID, T1_BLUEPRINT);
  assert.equal(first.status, "running");
  assert.equal(copy.runsRemaining, 1, "one run per attempt");
  assert.equal(copy.inUseByJobID, first.jobID, "the copy is locked while the attempt runs");
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [4, 4]);
  // A replayed reservation spends neither a run nor a datacore again.
  assert.equal(await industry._testing.reserveInputs(f.state, first, new Map(), f.deps, 1_000_001), true);
  assert.equal(copy.runsRemaining, 1);
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [4, 4]);
  // Completion frees the copy whatever the roll; the T2 copy depends on the roll alone.
  await industry._testing.completeJob(f.state, first, new Map(), f.deps, first.endsAtMs + 1);
  assert.equal(copy.inUseByJobID, null);
  assert.equal(f.state.industryBlueprints[copy.blueprintAssetID], copy);
  assert.equal(adapter.industry.factionCopies(f.state.industryBlueprints, guristas.corporationID, T2_PRODUCT).length,
    invention.rollSucceeds(first.jobID, first.inventionChance) ? 1 : 0);
  // The last run: the copy is spent and removed when that attempt completes.
  const second = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, first.endsAtMs + 2);
  assert.equal(second.activity, "invention");
  assert.equal(copy.runsRemaining, 0);
  await industry._testing.completeJob(f.state, second, new Map(), f.deps, second.endsAtMs + 1);
  assert.equal(f.state.industryBlueprints[copy.blueprintAssetID], undefined, "an exhausted T1 copy is gone");
  assert.equal(f.state.metrics.industryInventionJobsStarted, 2);
});

test("insufficient faction money visibly holds copying; funding and repeated reservation pay exactly once", async t => {
  const balances = new Map([[MECHANICAL, 2], [ELECTRONIC, 2]]), f = fixture(t, balances);
  f.account.cashISK = 739.99;
  const job = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(job.status, "reserving");
  assert.equal(job.endsAtMs, 0);
  assert.equal(job.installationReceipt, undefined);
  assert.equal(f.account.cashISK, 739.99);
  const row = require("../src/space/npc/ambientTraffic/livingEconomyInspector").projectIndustryJob(job, 1_000_000);
  assert.match(row.lastError, /waiting-for-copy-installation-ISK: needs 740, wallet 739.99/);
  const treasury = require("../src/_secondary/factionMarkets/treasury");
  treasury.noteSource(f.account, "transfer", 1, 1_000_001);
  f.account.cashISK = 740;
  assert.equal(await industry._testing.reserveInputs(f.state, job, new Map(), f.deps, 1_000_002), true);
  assert.equal(job.status, "running");
  assert.equal(job.startedAtMs, 1_000_002);
  assert.equal(f.account.cashISK, 0);
  assert.equal(f.account.industryCopyInstallationISK, 740);
  const end = job.endsAtMs;
  for (let retry = 0; retry < 3; retry++) {
    assert.equal(await industry._testing.reserveInputs(f.state, job, new Map(), f.deps, 1_000_003 + retry), true);
    assert.equal(job.endsAtMs, end, "a replay keeps the original deadline");
  }
  assert.equal(f.state.metrics.industryJobsInstalled, 1);
  assert.equal(treasury.balance(f.account).balanced, true);
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [2, 2]);
});

test("a copy needing emergency cash keeps its original and worker held without a countdown", async t => {
  const f = fixture(t, new Map([[MECHANICAL, 2], [ELECTRONIC, 2]]));
  const treasury = require("../src/_secondary/factionMarkets/treasury");
  f.account.cashISK = 100;
  treasury.ensureLedger(f.account, 1);
  treasury.rebalance(f.account, [], 1);
  f.deps.quoteCopyInstallationCost = () => ({ totalCost: 97 });
  let fences = 0;
  f.deps.checkpointCopyInstallation = () => { fences++; return true; };
  const job = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(job.status, "reserving");
  assert.equal(job.endsAtMs, 0);
  assert.equal(job.installationReceipt, undefined);
  assert.equal(job.pilotID, f.pilot.pilotID);
  assert.equal(f.state.industryBlueprints[job.blueprintAssetID].inUseByJobID, job.jobID);
  const row = require("../src/space/npc/ambientTraffic/livingEconomyInspector").projectIndustryJob(job, 1_000_000);
  assert.equal(row.remainingMs, null);
  assert.match(row.lastError, /needs 97, wallet 100, spendable 95, emergency 5/);
  assert.equal(fences, 0);
  assert.equal(f.account.cashISK, 100);
  assert.equal(f.account.ledger.treasury.emergencyCents, 500);
  assert.equal(treasury.balance(f.account).balanced, true);

  treasury.noteSource(f.account, "transfer", 200, 1_000_001);
  f.account.cashISK += 2;
  assert.equal(await industry._testing.reserveInputs(f.state, job, new Map(), f.deps, 1_000_002), true);
  assert.equal(job.status, "running");
  assert.equal(job.startedAtMs, 1_000_002);
  assert.equal(job.lastError, null);
  assert.equal(job.installationReceipt.amountISK, 97);
  assert.equal(f.account.cashISK, 5);
  assert.equal(f.account.ledger.treasury.emergencyCents, 500);
  assert.equal(fences, 1);
  assert.equal(treasury.balance(f.account).balanced, true);
});

test("a lost payment-checkpoint reply stays held; cold replay fences the same debit and starts one job", async t => {
  const f = fixture(t, new Map([[MECHANICAL, 2], [ELECTRONIC, 2]]));
  let durable;
  f.deps.checkpointCopyInstallation = () => { durable = structuredClone(f.state); throw Error("lost checkpoint reply"); };
  const job = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(job.status, "reserving"); assert.equal(job.endsAtMs, 0);
  assert.match(job.lastError, /copy-installation-checkpoint-pending/);
  assert.equal(f.account.cashISK, 9_260);
  const cold = stateStore._testing.normalizeState(durable), replay = cold.industryJobs[job.jobID];
  const account = cold.procurement.factions[guristas.factionID];
  const deps = { ...f.deps, quoteCopyInstallationCost: () => { throw Error("must reuse saved quote"); },
    accountForCopyInstallation: () => account, checkpointCopyInstallation: () => true };
  assert.equal(await industry._testing.reserveInputs(cold, replay, new Map(), deps, 1_000_001), true);
  assert.equal(replay.status, "running");
  assert.equal(account.cashISK, 9_260); assert.equal(account.industryCopyInstallationISK, 740);
  assert.deepEqual(replay.installationReceipt, job.installationReceipt);
  assert.equal(require("../src/_secondary/factionMarkets/treasury").balance(account).balanced, true);
  await industry._testing.completeJob(cold, replay, new Map(), deps, replay.endsAtMs + 1);
  assert.equal(t1Copies(cold).length, 1);
  assert.equal(t1Copies(cold)[0].runsRemaining, 10);
  assert.equal(account.cashISK, 9_260);
});

test("T1 copies serve the whole faction: another base's copy is used, another faction's is not", async t => {
  const balances = new Map([[MECHANICAL, 2], [ELECTRONIC, 2]]);
  const f = fixture(t, balances);
  const foreign = make(f.state, angel.corporationID, f.station.stationID, 5);
  const busy = make(f.state, guristas.corporationID, f.station.stationID, 5);
  busy.inUseByJobID = "LEI-elsewhere";
  const remote = make(f.state, guristas.corporationID, f.station.stationID + 1, 3);
  const job = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(job.activity, "invention");
  assert.equal(job.blueprintAssetID, remote.blueprintAssetID, "a copy at another faction base");
  assert.equal(remote.runsRemaining, 2);
  assert.equal(foreign.runsRemaining, 5, "another faction's copy is never spent");
  assert.equal(busy.runsRemaining, 5, "a copy locked by another job is not spent");
});

test("a faction whose T1 original is already working waits, and pirate research still installs directly", async t => {
  const balances = new Map([[MECHANICAL, 2], [ELECTRONIC, 2], [ids.get("Datacore - Caldari Starship Engineering"), 3],
    [ids.get("Datacore - Gallentean Starship Engineering"), 3]]);
  const f = fixture(t, balances);
  const first = await industry._testing.startInvention(f.state, f.candidate, new Map(), f.deps, 1_000_000);
  assert.equal(first.activity, "copying");
  const gila = catalog.getGood(17715);
  const research = await industry._testing.startInvention(f.state, { ...f.candidate, good: gila,
    recipe: industry.getRecipe(gila, guristas.corporationID) }, new Map(), f.deps, 1_000_002);
  assert.equal(research.activity, "invention");
  assert.equal(research.blueprintAssetID, null, "pirate faction research spends no T1 copy");
});

test("two factories do not stack invent-ahead attempts for the same faction product", async t => {
  const balances = new Map([[MECHANICAL, 20], [ELECTRONIC, 20]]);
  const f = fixture(t, balances);
  const stations = catalog.STATIONS.slice(0, 2).map(s => ({ ...s,
    corporationID: guristas.corporationID, factionID: guristas.factionID, factionResourceAccess: true }));
  f.state.industryPilots = Object.fromEntries(stations.map((s, i) => [i + 1, {
    pilotID: i + 1, characterID: i + 1, name: "Inventor " + i, career: "manufacturer", skills: {},
    corporationID: s.corporationID, factionID: s.factionID, stationID: s.stationID,
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    researchSpecialization: true, scienceSlots: 1, manufacturingSlots: 1,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  }]));
  f.state.industryWorkforceSeededAtMs = 1; f.state.nextIndustryPilotNumber = 10;
  f.state.manufacturerIdentityBridge = { authoritative: true };
  t.mock.method(workforce, "choosePilot", (_state, stationID) =>
    Object.values(f.state.industryPilots).find(p => p.stationID === stationID));
  t.mock.method(catalog, "getProducerCeiling", (_station, good) => good.typeID === T2_PRODUCT ? 10 : 0);
  make(f.state, guristas.corporationID, stations[0].stationID, 5);
  make(f.state, guristas.corporationID, stations[1].stationID, 5);
  const deps = { ...f.deps, stations, allStations: stations, factionScoped: true };
  const now = 1_800_000_000_000;
  while (!invention.rollSucceeds(`LEI-${String(f.state.nextIndustryJobNumber).padStart(8, "0")}`,
    index.get(T2_PRODUCT).baseProbability)) f.state.nextIndustryJobNumber++;
  await industry.process(f.state, new Map(), deps, now);
  const jobs = Object.values(f.state.industryJobs);
  assert.equal(jobs.length, 1, "one pending attempt, rather than two future copies");
  assert.equal(jobs[0].activity, "invention");
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [19, 19]);
  assert.equal(t1Copies(f.state).reduce((sum, copy) => sum + copy.runsRemaining, 0), 9);
  await industry.process(f.state, new Map(), deps, now + 600_000);
  assert.equal(Object.keys(f.state.industryJobs).length, 1, "another pulse keeps the same pending attempt");
  await industry._testing.completeJob(f.state, jobs[0], new Map(), deps, jobs[0].endsAtMs + 1);
  await industry.process(f.state, new Map(), deps, jobs[0].endsAtMs + 600_000);
  assert.equal(Object.keys(f.state.industryJobs).length, 2, "one earned copy leaves two places for invent-ahead stock");
  assert.equal(adapter.industry.factionCopies(f.state.industryBlueprints, guristas.corporationID, T2_PRODUCT).length, 1);
  assert.deepEqual([balances.get(MECHANICAL), balances.get(ELECTRONIC)], [18, 18]);
});
