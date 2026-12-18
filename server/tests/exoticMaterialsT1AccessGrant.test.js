"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const { createT1AccessGrant } = require("../src/_secondary/exoticMaterials/t1AccessGrant");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");

function fixture() {
  let reads = 0;
  const goods = [100, 101, 102].map(typeID => ({ typeID, factionRecipe: { kind: "advanced" } }));
  const sources = new Map(goods.map(good => [good.typeID, { requiresSourceCopy: true,
    sourceBlueprintTypeID: good.typeID + 1000, sourceProductTypeID: good.typeID + 2000 }]));
  const api = createT1AccessGrant({ goods, factionIDs: [1, 2], recipeFor: good => { reads++; return sources.get(good.typeID); },
    factionOf: corp => Number(corp) < 30 ? 1 : 2,
    mayBuild: (station, good) => good.typeID !== 102 || station.corporationID === 20,
    holdsOriginal: (_state, _faction, recipe) => recipe.sourceProductTypeID === 2100 });
  const stations = [20, 30].map(corporationID => ({ corporationID, stationID: corporationID, factionResourceAccess: true }));
  return { api, stations, sources, reads: () => reads };
}

test("the recorded grant covers only products the faction already may build and removes original waits", () => {
  const f = fixture(), state = stateStore.buildDefaultState();
  assert.equal(f.api.complete(state), false);
  assert.equal(f.api.grant(state, f.stations, 100), 2);
  assert.equal(f.api.complete(state), true);
  assert.deepEqual(Object.values(state.industryT1AccessGrants).map(r => [r.factionID, r.products.length,
    r.waitingBefore, r.waitingAfter]), [[1, 3, 2, 0], [2, 2, 1, 0]]);
  assert.equal(f.api.permits(state, 20, f.sources.get(102)), true);
  assert.equal(f.api.permits(state, 30, f.sources.get(102)), false, "no new factory permission is invented");
  assert.equal(f.api.permits(state, 20, { sourceBlueprintTypeID: 1102, sourceProductTypeID: 9999 }), false);
  assert.equal(Object.keys(state.industryBlueprints).length, 0, "access grants no stock item or T2 original");
  const receipts = structuredClone(state.industryT1AccessGrants), reads = f.reads();
  for (let boot = 0; boot < 3; boot++) {
    const cold = stateStore._testing.normalizeState(structuredClone(state));
    assert.equal(f.api.grant(cold, [...f.stations].reverse(), 999 + boot), 0);
    assert.deepEqual(cold.industryT1AccessGrants, receipts);
  }
  assert.equal(f.reads(), reads, "receipted factions do not repeatedly inspect the recipe catalog");
  const partial = structuredClone(state); delete partial.industryT1AccessGrants[2];
  assert.equal(f.api.complete(partial), false);
  partial.industryT1AccessGrants[2] = { revision: 1, factionID: 1 };
  assert.equal(f.api.complete(partial), false, "a receipt for another faction is not completion");
});

test("existing faction originals count before the grant, including a sister employer's original", () => {
  const f = fixture(), state = stateStore.buildDefaultState();
  state.industryBlueprints.old = { corporationID: 21, blueprintTypeID: 1101, original: true };
  f.api.grant(state, f.stations, 100);
  assert.equal(state.industryT1AccessGrants[1].waitingBefore, 1);
  assert.equal(state.industryT1AccessGrants[2].waitingBefore, 1, "another faction's original grants no access");
});

test("the access receipt and original rights survive an actual economy write and reload", () => {
  const f = fixture(), state = stateStore.buildDefaultState();
  f.api.grant(state, f.stations, 100);
  state.createdAtMs = 1;
  assert.equal(stateStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const cold = stateStore.readState();
  assert.equal(f.api.grant(cold, f.stations, 200), 0);
  assert.deepEqual(cold.industryT1AccessGrants, state.industryT1AccessGrants);
  assert.equal(f.api.permits(cold, 20, f.sources.get(102)), true);
});

test("a catalog upgrade preserves permanent access and a paid copying job with its original and worker", () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  let disk = stateStore.buildDefaultState(); disk.catalogRevision = runtime.CATALOG_REVISION - 1;
  const f = fixture(); f.api.grant(disk, f.stations, 100);
  const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.factionID === 500010);
  const account = { factionID: owner.factionID, cashISK: 1000, escrowISK: 0 };
  const treasury = require("../src/_secondary/factionMarkets/treasury");
  treasury.grantOpening(account, 100, 1, { existingWorld: true });
  treasury.noteSink(account, "tax", 7400, 2); account.cashISK -= 74;
  disk.procurement.factions = { [owner.factionID]: account };
  disk.industryJobs["LEI-00000001"] = { jobID: "LEI-00000001", corporationID: owner.corporationID,
    status: "reserving", activity: "copying", blueprintAssetID: "source", pilotID: 1, copyInstallationRequired: true,
    installationQuote: { totalCost: 74 }, installationReceipt: { jobID: "LEI-00000001", amountISK: 74 } };
  disk.industryBlueprints.source = { blueprintAssetID: "source", corporationID: owner.corporationID,
    blueprintTypeID: 2184, original: true, inUseByJobID: "LEI-00000001" };
  disk.industryPilots[1] = { pilotID: 1, corporationID: owner.corporationID, factionID: owner.factionID,
    career: "manufacturer", identityStatus: "authoritative", countsAsPopulation: true };
  const expected = structuredClone({ access: disk.industryT1AccessGrants, jobs: disk.industryJobs,
    blueprints: disk.industryBlueprints, account });
  const store = { ...stateStore, readState: () => structuredClone(disk),
    writeState: state => { disk = structuredClone(state); return { success: true }; }, flushDurably: () => ({ success: true }) };
  for (let boot = 0; boot < 2; boot++) runtime.createLivingEconomyRuntime({ stateStore: store,
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } }).getStatus();
  assert.deepEqual(disk.industryT1AccessGrants, expected.access);
  assert.deepEqual(disk.industryJobs, expected.jobs);
  assert.deepEqual(disk.industryBlueprints, expected.blueprints);
  assert.ok(disk.industryPilots[1], "the paid job's assigned worker survives");
  assert.equal(disk.procurement.factions[owner.factionID].cashISK, expected.account.cashISK);
  assert.equal(treasury.balance(disk.procurement.factions[owner.factionID]).balanced, true);
});
