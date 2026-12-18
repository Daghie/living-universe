"use strict";

// The slice of LU's miningRuntimeState that idle mining and the off-grid
// cycle read, over eve.js's miningRuntimeState table.
//
// Raw eve.js persists a roid's state only once somebody mines it in a scene,
// and has no way to mine a belt nobody is in. LU added both; this is that
// half, built from raw's own pieces:
//
//   readPersistedSystemEntities       raw's, unchanged
//   ensurePersistedAsteroidBaselines  LU's: a full-quantity row for every roid
//                                     of a belt that has none. The roids come
//                                     from raw's own belt generator
//                                     (asteroidService populateBeltField, the
//                                     one a live scene runs, so the IDs and
//                                     ore match what a pilot would find) and
//                                     their state from raw's
//                                     ensureSceneMiningState, run on a scene
//                                     with no one in it and nothing else.
//                                     Existing rows always win.
//   applyPersistedMiningBatch         LU's virtualMiningTransactions (vendored
//                                     unchanged): one keyed, idempotent
//                                     transaction against the persisted rows.
//   syncPersistedMiningBatchToScene   LU's, over raw's ensureSceneMiningState
//                                     and updateMineableState.
//   isMoonRockAvailable               always: raw has no moon belts.

const { createVirtualMiningTransactionService } = require("../../../src/services/mining/virtualMiningTransactions");

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// deps: { runtimeState (raw miningRuntimeState), getBeltsForSystem,
// populateBeltField, repository (a table repository that may write the
// mining table), tableName, log }
function createMiningState(deps = {}) {
  const { runtimeState, getBeltsForSystem, populateBeltField, repository } = deps;
  for (const [name, value] of Object.entries({ runtimeState, getBeltsForSystem, populateBeltField, repository })) {
    if (!value) throw new TypeError(`createMiningState requires ${name}`);
  }
  const tableName = deps.tableName || runtimeState.MINING_RUNTIME_TABLE || "miningRuntimeState";
  const log = deps.log || null;
  // Belts whose baselines this process has seeded: a belt is generated once.
  const seeded = new Set();

  const transactions = createVirtualMiningTransactionService({ repository, tableName });

  function readPersistedSystemEntities(systemID) {
    return runtimeState.readPersistedSystemEntities(systemID) || {};
  }

  // A scene that holds only the generated roids, for raw's state builder.
  function logicalScene(systemID) {
    const byID = new Map();
    return {
      systemID,
      staticEntities: [],
      addStaticEntity(entity) {
        const entityID = toInt(entity && entity.itemID, 0);
        if (entityID <= 0 || byID.has(entityID)) return false;
        byID.set(entityID, entity);
        this.staticEntities.push(entity);
        return true;
      },
      removeStaticEntity: () => true,
      getEntityByID: (entityID) => byID.get(toInt(entityID, 0)) || null,
    };
  }

  function ensurePersistedAsteroidBaselines(systemID, options = {}) {
    const normalizedSystemID = toInt(systemID, 0);
    if (normalizedSystemID <= 0) return { success: false, errorMsg: "SOLAR_SYSTEM_NOT_FOUND" };
    const wanted = new Set((Array.isArray(options.beltIDs) ? options.beltIDs : [])
      .map((beltID) => toInt(beltID, 0)).filter((beltID) => beltID > 0));
    const belts = (getBeltsForSystem(normalizedSystemID) || [])
      .filter((belt) => wanted.size === 0 || wanted.has(toInt(belt && belt.itemID, 0)))
      .filter((belt) => !seeded.has(`${normalizedSystemID}:${toInt(belt && belt.itemID, 0)}`));
    if (belts.length === 0) return { success: true, data: { systemID: normalizedSystemID, seededCount: 0 } };

    let seededCount = 0;
    try {
      const scene = logicalScene(normalizedSystemID);
      for (const belt of belts) populateBeltField(scene, belt);
      const cache = runtimeState.ensureSceneMiningState(scene);
      const existing = readPersistedSystemEntities(normalizedSystemID);
      const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
      for (const state of cache && cache.byEntityID ? cache.byEntityID.values() : []) {
        const entityID = toInt(state && state.entityID, 0);
        if (entityID <= 0 || existing[String(entityID)]) continue;
        if (!runtimeState.writePersistedSystemEntity(normalizedSystemID, entityID, { ...cloneValue(state), updatedAtMs: nowMs })) {
          return { success: false, errorMsg: "ASTEROID_BASELINE_WRITE_FAILED" };
        }
        seededCount += 1;
      }
    } catch (error) {
      if (log) log.warn(`[PlayerCorpSim] belt baselines for ${normalizedSystemID} failed: ${error.message}`);
      return { success: false, errorMsg: "ASTEROID_BASELINE_BUILD_FAILED" };
    }
    for (const belt of belts) seeded.add(`${normalizedSystemID}:${toInt(belt && belt.itemID, 0)}`);
    return { success: true, data: { systemID: normalizedSystemID, seededCount } };
  }

  function syncPersistedMiningBatchToScene(scene, transaction, options = {}) {
    if (!scene || !transaction || !Array.isArray(transaction.results)) {
      return { success: false, errorMsg: "MINING_SCENE_SYNC_INPUT_INVALID" };
    }
    const cache = runtimeState.ensureSceneMiningState(scene);
    if (!cache) return { success: false, errorMsg: "MINING_SCENE_STATE_NOT_FOUND" };
    const persisted = readPersistedSystemEntities(scene.systemID);
    let syncedCount = 0;
    for (const row of transaction.results) {
      const entityID = toInt(row && row.entityID, 0);
      if (entityID <= 0 || toInt(row && row.acceptedQuantity, 0) <= 0) continue;
      const state = persisted[String(entityID)];
      if (!state) continue;
      const entity = typeof scene.getEntityByID === "function" ? scene.getEntityByID(entityID) : null;
      if (!entity) {
        cache.byEntityID.set(entityID, cloneValue(state));
        if (cache.persistedByEntityID) cache.persistedByEntityID[String(entityID)] = cloneValue(state);
        syncedCount += 1;
        continue;
      }
      const updated = runtimeState.updateMineableState(scene, entity, state, {
        broadcast: options.broadcast === true,
        nowMs: options.nowMs,
      });
      if (updated && updated.success === true) syncedCount += 1;
    }
    return { success: true, data: { systemID: toInt(scene.systemID, 0), syncedCount } };
  }

  return Object.freeze({
    applyPersistedMiningBatch: (request, options) => transactions.applyPersistedMiningBatch(request, options),
    ensurePersistedAsteroidBaselines,
    isMoonRockAvailable: () => true,
    readPersistedMiningTransaction: (systemID, transactionID) => transactions.readTransaction(systemID, transactionID),
    readPersistedSystemEntities,
    syncPersistedMiningBatchToScene,
  });
}

module.exports = { createMiningState };
