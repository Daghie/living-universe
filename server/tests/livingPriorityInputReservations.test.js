"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const referenceData = require("./helpers/referenceData");
referenceData.linkReferenceData();
const referenceSkip = referenceData.requireTables(["itemTypes", "industryBlueprints", "reprocessingStatic"]);
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS
  .find(row => row.factionID === 500001);
const NOW = 1_800_000_000_000;
const good = name => { const row = catalog.GOODS.find(g => g.name === name); assert.ok(row, name); return row; };
const hull = good("Kestrel"), moduleGood = good("Damage Control I");
test.after(() => database._closeSqliteForTests());

function fixture(t, { copyOnly = false } = {}) {
  const station = { ...catalog.STATIONS[0], corporationID: owner.corporationID,
    factionID: owner.factionID, factionResourceAccess: true, hubTier: "local", demand: {}, production: {} };
  const product = copyOnly ? good("Damage Control II") : hull;
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Manufacturer", career: "manufacturer",
    corporationID: owner.corporationID, factionID: owner.factionID, stationID: station.stationID,
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const balances = new Map();
  const requirements = [];
  for (const [index, item] of [product, moduleGood].entries()) {
    const recipe = industry.getRecipe(item, station.corporationID);
    assert.ok(recipe?.materials.length);
    const age = NOW - (2 - index) * 1000;
    const demandID = `LER-${String(index + 1).padStart(8, "0")}`;
    state.replacementDemands[demandID] = { demandID, createdAtMs: age, status: "pending",
      corporationID: owner.corporationID, stationID: station.stationID, shipTypeID: product.typeID,
      requirements: [{ typeID: item.typeID, quantity: 1 }] };
    requirements.push({ demandID, typeID: item.typeID, stationID: station.stationID,
      corporationID: owner.corporationID, remainingQuantity: 1, demandCreatedAtMs: age,
      requirementKind: index ? "fitting" : "hull", preferredProducerStationID: station.stationID });
    for (const material of recipe.materials) {
      balances.set(material.typeID, Math.max(balances.get(material.typeID) || 0, material.quantityPerRun * 2));
      requirements.push({ demandID: `${demandID}:input:${item.typeID}:${material.typeID}`, parentDemandID: demandID,
        demandKind: "production_input", stationID: station.stationID, corporationID: owner.corporationID,
        typeID: material.typeID, outputTypeID: item.typeID, remainingQuantity: material.quantityPerRun,
        outputRequirementKind: index ? "fitting" : "hull", demandCreatedAtMs: age });
    }
  }
  t.mock.method(catalog, "getProducerCeiling", (_station, item) => [product.typeID, moduleGood.typeID].includes(item.typeID) ? 1 : 0);
  const deps = { stations: [station], allStations: [station], factionScoped: true, priorityRequirements: requirements,
    getStockRow: (_map, _stationID, typeID) => ({ quantity: balances.get(typeID) || 0, price: 1 }),
    adjustStock: async row => { const next = (balances.get(row.good.typeID) || 0) + row.deltaQuantity;
      assert.ok(next >= 0); balances.set(row.good.typeID, next); return { success: true }; },
    addEvent: () => {}, reportFailure: (_stage, _item, error) => { throw error; } };
  return { state, station, product, requirements, balances, deps,
    reservations: (current = state) => industry._testing.buildPriorityInputReservations(requirements,
      { economyState: current, stations: [station], readQuantity: (_s, typeID) => balances.get(typeID) || 0 }),
    candidates: (current = state) => industry._testing.buildCandidates(current, new Map(), deps.getStockRow, NOW,
      { ...deps, workerIndex: workforce.createWorkerIndex(current) }),
  };
}

test("a hull with an entirely absent ingredient releases all claims and the real service builds the module", { skip: referenceSkip }, async t => {
  const f = fixture(t);
  f.balances.set(37, 0);
  f.balances.set(34, 2000);
  const raw = industry._testing.buildPriorityInputReservations(f.requirements);
  assert.equal(raw.get(f.station.stationID).get(34).outputTypeID, hull.typeID, "original rule reproduces the blocked mineral");
  assert.equal(industry._testing.buildCandidate(f.state, new Map(), f.deps.getStockRow, f.station, moduleGood, NOW,
    { priorityDemandUnits: 1, priorityInputReserveByTypeID:
      industry._testing.getPriorityInputReserveByTypeID(raw, f.station.stationID, moduleGood.typeID) }), null);
  const reservations = f.reservations();
  assert.equal(reservations.get(f.station.stationID).get(34).outputTypeID, moduleGood.typeID);
  assert.ok([...reservations.get(f.station.stationID).values()].every(row => row.outputTypeID !== hull.typeID));
  assert.equal((await industry.process(f.state, new Map(), f.deps, NOW)).installed, 1);
  const [job] = Object.values(f.state.industryJobs);
  assert.equal(job.productTypeID, moduleGood.typeID);
  assert.equal(job.status, "running");
  assert.equal(f.balances.get(34), 938);
  assert.equal(await industry._testing.completeJob(f.state, job, new Map(), f.deps, job.endsAtMs + 1), true);
  assert.equal(f.balances.get(moduleGood.typeID), 1);
});

test("missing input arrival restores the same old hull claim; an incomplete big bill keeps positive inputs", { skip: referenceSkip }, async t => {
  const f = fixture(t);
  f.balances.set(37, 0); f.balances.set(34, 2000);
  const ages = f.requirements.map(row => row.demandCreatedAtMs);
  assert.equal(f.reservations().get(f.station.stationID).get(34).outputTypeID, moduleGood.typeID);
  f.balances.set(37, 1);
  const holder = f.reservations().get(f.station.stationID).get(34);
  assert.equal(holder.outputTypeID, hull.typeID);
  assert.equal(holder.remainingQuantity, 32000, "positive but insufficient stock retains today's large-order rule");
  assert.deepEqual(f.requirements.map(row => row.demandCreatedAtMs), ages);
  assert.deepEqual(await f.candidates(), [], "the big bill still holds Tritanium from the younger module");
});

test("cached blueprint-ineligible owners release even when output covers their order; a remote faction copy restores eligibility", { skip: referenceSkip }, async t => {
  const f = fixture(t, { copyOnly: true });
  f.balances.set(f.product.typeID, 1);
  const recipe = industry.getRecipe(f.product, owner.corporationID);
  const shared = recipe.materials.find(material => industry.getRecipe(moduleGood, owner.corporationID)
    .materials.some(other => other.typeID === material.typeID)).typeID;
  assert.equal(f.reservations().get(f.station.stationID).get(shared).outputTypeID, moduleGood.typeID);
  assert.ok((await f.candidates()).some(row => row.good.typeID === moduleGood.typeID));
  const copy = industry._testing.createBlueprintAsset(f.state, { corporationID: owner.corporationID,
    stationID: f.station.stationID + 1, blueprintTypeID: recipe.blueprintTypeID,
    productTypeID: f.product.typeID, original: false, runsRemaining: 1 }, NOW);
  assert.equal(f.reservations().get(f.station.stationID).get(shared).outputTypeID, f.product.typeID);
  copy.inUseByJobID = "another-job";
  assert.equal(f.reservations().get(f.station.stationID).get(shared).outputTypeID, moduleGood.typeID);
  copy.inUseByJobID = null; copy.runsRemaining = 0;
  assert.equal(f.reservations().get(f.station.stationID).get(shared).outputTypeID, moduleGood.typeID);
});

test("save/reload preserves age and rebuilds released and restored reservations from real storage", async t => {
  const f = fixture(t);
  f.balances.set(37, 0);
  assert.equal(stateStore.writeState(f.state).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const loaded = stateStore.readState();
  assert.notEqual(loaded, f.state);
  assert.deepEqual(loaded.replacementDemands, f.state.replacementDemands);
  assert.equal(f.reservations(loaded).get(f.station.stationID).get(34).outputTypeID, moduleGood.typeID);
  f.balances.set(37, 1);
  assert.equal(f.reservations(loaded).get(f.station.stationID).get(34).outputTypeID, hull.typeID);
});

test("the reservation caller indexes unrelated blueprints once and reads each station/material once", t => {
  const f = fixture(t);
  for (let i = 0; i < 5000; i++) f.state.industryBlueprints[`unrelated-${i}`] = {
    blueprintAssetID: `unrelated-${i}`, factionID: 500011, productTypeID: 900000 + i,
    blueprintTypeID: 800000 + i, original: false, runsRemaining: 1,
  };
  let walks = 0, reads = 0;
  f.state.industryBlueprints = new Proxy(f.state.industryBlueprints, {
    ownKeys(target) { walks++; return Reflect.ownKeys(target); },
  });
  const rows = [...f.requirements];
  for (let i = 0; i < 1000; i++) rows.push(...f.requirements.map(row => ({ ...row, demandID: `${row.demandID}-repeat-${i}` })));
  const result = industry._testing.buildPriorityInputReservations(rows, { economyState: f.state, stations: [f.station],
    readQuantity: (_station, typeID) => { reads++; return f.balances.get(typeID) || 0; } });
  assert.equal(result.get(f.station.stationID).get(34).outputTypeID, hull.typeID);
  assert.equal(walks, 1);
  assert.equal(reads, 4, "four distinct mineral balances despite thousands of repeated requests");
});
