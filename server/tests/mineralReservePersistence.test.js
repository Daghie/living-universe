"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createFakePersistenceStore } = require("./helpers/fakePersistenceStore");
const { createSplitStorage, V2_PATHS } = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
function fixture() {
  const database = createFakePersistenceStore();
  const defaults = () => ({ jobs: {}, industryJobs: {}, miningDeposits: {}, stationTrades: {}, industryPilots: {},
    industryBlueprints: {}, replacementDemands: {}, campaignDemands: {}, salvageSites: {}, salvageJobs: {},
    procurement: { orders: {} }, updatedAtMs: 1000, mineralReservePolicy: { revision: 2, capturedAtMs: 1000, factions: [] } });
  const storage = createSplitStorage({ database, tableName: "npcRuntimeState", normalizeState: raw => ({ ...defaults(), ...raw }), buildDefaultState: defaults });
  return { database, storage, state: defaults() };
}
test("policy has a separate row, ordinary saves leave it untouched, and a capture replaces it", () => {
  const { database, storage, state } = fixture();
  assert.equal(storage.writeState(state, {}, "/livingEconomy").success, true);
  assert.equal(storage.readComponents().meta.mineralReservePolicy, undefined);
  assert.deepEqual(storage.readSnapshot("/livingEconomy").state.mineralReservePolicy, state.mineralReservePolicy);
  const first = database.writes.filter(w => w.path === V2_PATHS.mineralPolicy).length;
  for (let i = 0; i < 10; i++) {
    state.updatedAtMs++;
    assert.equal(storage.writeState(state, { dirtyJobIDs: [] }, "/livingEconomy").success, true);
  }
  assert.equal(database.writes.filter(w => w.path === V2_PATHS.mineralPolicy).length, first);
  state.mineralReservePolicy.capturedAtMs++;
  assert.equal(storage.writeState(state, { dirtyJobIDs: [], mineralPolicyDirty: true }, "/livingEconomy").success, true);
  assert.equal(database.writes.filter(w => w.path === V2_PATHS.mineralPolicy).length, first + 1);
  assert.deepEqual(storage.readSnapshot("/livingEconomy").state.mineralReservePolicy, state.mineralReservePolicy);
});
test("a legacy meta policy survives the first delta save and upgrades only once", () => {
  const { database, storage, state } = fixture();
  storage.writeState(state, {}, "/livingEconomy");
  const components = storage.readComponents();
  components.meta.mineralReservePolicy = { revision: 1, capturedAtMs: 999, factions: [] };
  delete components.manifest.mineralPolicyRowRevision;
  database.write("npcRuntimeState", V2_PATHS.meta, components.meta);
  database.write("npcRuntimeState", V2_PATHS.manifest, components.manifest);
  database.remove("npcRuntimeState", V2_PATHS.mineralPolicy);
  const old = storage.readSnapshot("/livingEconomy").state;
  assert.equal(old.mineralReservePolicy.revision, 1);
  assert.equal(storage.writeState(old, { dirtyJobIDs: [] }, "/livingEconomy").success, true);
  assert.deepEqual(storage.readSnapshot("/livingEconomy").state.mineralReservePolicy, old.mineralReservePolicy);
  assert.equal(storage.readComponents().meta.mineralReservePolicy, undefined);
});
