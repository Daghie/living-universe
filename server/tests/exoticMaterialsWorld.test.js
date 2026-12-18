"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("native invention preserves its Manufacturer and spends finite inputs and copy runs across restart", {
  skip: world.available ? false : world.reason,
}, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const pilotsBefore = JSON.stringify(population.actors);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const adapter = require(root + "livingExoticMaterials");
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const stateStore = require(root + "livingEconomyState");
  const checkpoint = require(root + "livingFactionCheckpoint").checkpoint;
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const good = catalog.getGood(itemTypeIDByName("Hammerhead II"));
  const factory = ledger.factionAccess.productionStations().find(row => row.factionID === 500010);
  assert.ok(factory, "an authorized Guristas factory");
  let state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const worker = { pilotID: 1, characterID: 1, name: "Inventor", career: "manufacturer",
    corporationID: factory.corporationID, factionID: factory.factionID, stationID: factory.stationID,
    manufacturerIdentityID: "manufacturer:exotic-test", authoritativeManufacturerID: "manufacturer:exotic-test",
    skills: {}, identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    researchSpecialization: true, scienceSlots: 1, manufacturingSlots: 1,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
  state.industryPilots = { 1: worker };
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const pool = ledger.factionResources;
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
    getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw Error("invention reached public stock"); },
    commitFactionSource: details => checkpoint({ markRecord: () => {}, markMeta: () => {}, markClocks: () => {},
      persist: () => { assert.equal(stateStore.writeState(state).success, true); stateStore.flushDurably(); return true; } }, details),
  });
  const station = supply.stations().find(row => row.stationID === factory.stationID);
  const recipe = industry.getRecipe(good, factory.corporationID);
  const invention = require("../src/_secondary/exoticMaterials/factionInvention");
  const research = invention.recipeFor(good, { catalog: adapter.getCatalog(), index: adapter.getIndex() });
  assert.equal(research.kind, "t2-invention");
  const items = [...recipe.materials.map(row => ({ typeID: row.typeID, quantity: row.quantityPerRun * (research.baseRuns + 2) })),
    ...research.datacores.map(row => ({ typeID: row.typeID, quantity: row.quantity }))];
  pool.credit({ corporationID: factory.corporationID, stationID: factory.stationID,
    token: "finite-exotic-test-inputs", items });
  const at = typeID => pool.available(factory.factionID, typeID, factory.stationID);
  const candidate = { station, good, recipe, runs: research.baseRuns + 1,
    outputQuantity: (research.baseRuns + 1) * recipe.productQuantityPerRun, inputs: [], demandDriven: true };
  const deps = { ...supply, addEvent: () => {} };
  const nowMs = 1_800_000_000_000;
  // Owner decision 4 Oct 2026: each attempt spends one run of a faction T1
  // copy. Two runs: one for the successful attempt, one for the failed one.
  assert.equal(research.requiresSourceCopy, true);
  const t1 = industry._testing.createBlueprintAsset(state, { corporationID: factory.corporationID,
    stationID: factory.stationID, systemID: factory.systemID, blueprintTypeID: research.sourceBlueprintTypeID,
    blueprintName: research.sourceBlueprintName, productTypeID: research.sourceProductTypeID,
    productTypeName: "T1 source", original: false, runsRemaining: 2 }, nowMs - 1);
  // Select a successful deterministic job ID without changing the native odds.
  while (!invention.rollSucceeds(`LEI-${String(state.nextIndustryJobNumber).padStart(8, "0")}`, research.baseProbability)) {
    state.nextIndustryJobNumber += 1;
  }
  const job = await industry._testing.startInvention(state, candidate, new Map(), deps, nowMs);
  assert.ok(job, "real stock and an authoritative scientist install an invention job");
  assert.equal(job.status, "running");
  assert.equal(job.manufacturerIdentityID, worker.manufacturerIdentityID);
  assert.equal(job.authoritativeManufacturerID, worker.manufacturerIdentityID);
  assert.ok(research.datacores.every(row => at(row.typeID) === 0), "datacores spent");
  assert.equal(at(good.typeID), 0, "an attempt grants no finished hull");
  assert.deepEqual(Object.keys(state.industryBlueprints), [t1.blueprintAssetID], "an attempt grants no copy");
  assert.equal(job.blueprintAssetID, t1.blueprintAssetID);
  assert.equal(t1.runsRemaining, 1, "the attempt spent one T1 copy run");
  assert.equal(stateStore.writeState(state).success, true);
  stateStore.flushDurably();
  state = stateStore.readState();
  const restoredJob = state.industryJobs[job.jobID];
  assert.equal(restoredJob.manufacturerIdentityID, worker.manufacturerIdentityID);
  await industry._testing.reserveInputs(state, restoredJob, new Map(), deps, nowMs + 1);
  assert.ok(research.datacores.every(row => at(row.typeID) === 0), "no replayed debit");
  assert.equal(state.industryBlueprints[t1.blueprintAssetID].runsRemaining, 1, "no replayed T1 copy run");
  const succeeded = invention.rollSucceeds(restoredJob.jobID, restoredJob.inventionChance);
  assert.equal(succeeded, true, "the selected job exercises success and manufacturing");
  await industry._testing.completeJob(state, restoredJob, new Map(), deps, restoredJob.endsAtMs + 1);
  await industry._testing.completeJob(state, restoredJob, new Map(), deps, restoredJob.endsAtMs + 2);
  const copies = adapter.industry.factionCopies(state.industryBlueprints, factory.corporationID, good.typeID);
  assert.equal(copies.length, succeeded ? 1 : 0);
  assert.equal(at(good.typeID), 0, "completion creates only a copy on success");
  if (succeeded) {
    const copy = copies[0];
    assert.equal(copy.runsRemaining, research.baseRuns);
    const build = industry._testing.createManufacturingJob(state, adapter.industry.fitToCopy(candidate, copy), copy,
      state.industryPilots[1], new Map(), supply.getStockRow, restoredJob.endsAtMs + 3);
    assert.ok(build);
    await industry._testing.reserveInputs(state, build, new Map(), deps, build.createdAtMs);
    assert.equal(copy.runsRemaining, 0);
    assert.equal(stateStore.writeState(state).success, true);
    stateStore.flushDurably();
    state = stateStore.readState();
    const restoredBuild = state.industryJobs[build.jobID];
    await industry._testing.reserveInputs(state, restoredBuild, new Map(), deps, build.createdAtMs + 1);
    assert.equal(state.industryBlueprints[copy.blueprintAssetID].runsRemaining, 0, "runs spent once across reload");
    await industry._testing.completeJob(state, restoredBuild, new Map(), deps, restoredBuild.endsAtMs + 1);
    await industry._testing.completeJob(state, restoredBuild, new Map(), deps, restoredBuild.endsAtMs + 2);
    assert.equal(at(good.typeID), research.baseRuns * recipe.productQuantityPerRun, "only the earned runs build output, credited once");
    assert.equal(state.industryBlueprints[copy.blueprintAssetID], undefined, "exhausted copy removed");
    for (const input of restoredBuild.inputs) {
      const supplied = items.find(item => item.typeID === input.typeID).quantity;
      assert.equal(at(input.typeID), supplied - input.quantity, "manufacturing consumes its recorded finite bill");
    }
  }
  // A native failure also survives reload: spent cores stay spent and nothing is minted.
  pool.credit({ corporationID: factory.corporationID, stationID: factory.stationID,
    token: "finite-failed-invention-test-inputs", items: research.datacores });
  while (invention.rollSucceeds(`LEI-${String(state.nextIndustryJobNumber).padStart(8, "0")}`, research.baseProbability)) {
    state.nextIndustryJobNumber += 1;
  }
  const failed = await industry._testing.startInvention(state, candidate, new Map(), deps, nowMs + 1_000_000);
  assert.ok(failed);
  assert.equal(stateStore.writeState(state).success, true);
  stateStore.flushDurably();
  state = stateStore.readState();
  const restoredFailure = state.industryJobs[failed.jobID];
  await industry._testing.completeJob(state, restoredFailure, new Map(), deps, restoredFailure.endsAtMs + 1);
  await industry._testing.completeJob(state, restoredFailure, new Map(), deps, restoredFailure.endsAtMs + 2);
  assert.equal(restoredFailure.inventionSucceeded, false);
  assert.equal(Object.keys(state.industryBlueprints).length, 0);
  assert.equal(at(good.typeID), research.baseRuns * recipe.productQuantityPerRun);
  assert.ok(research.datacores.every(row => at(row.typeID) === 0));
  assert.equal(JSON.stringify(population.actors), pilotsBefore, "existing pilots and their fits stay unchanged");
});
