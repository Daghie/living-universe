"use strict";

// A CRAB death owns its rolled wreck before its NPC graph is retired. The
// checkpoint is stored with the actor, so a failed child deletion or a restart
// cannot turn that accepted death back into a healthy encounter member.
const database = require("../../gameStore");
const log = require("../../utils/logger");
const { isDeepStrictEqual } = require("node:util");
const native = () => require("./nativeNpcStore");
const uncertainPublications = new Set();
// Only an issued transient corpse with an unacknowledged Corp row holds a
// runtime callback. Its durable loss is always owned by the operation.
const pendingCaptureAcks = new WeakMap();
const clone = value => JSON.parse(JSON.stringify(value));
const checked = result => {
  if (!result?.success) throw new Error(result?.errorMsg || "NPC_DEATH_RECOVERY_PENDING");
  return result.data;
};

function readPlan(record) {
  const plan = record?.nativeDeathWreck;
  if (!plan || plan.version !== 1 || plan.entityID !== record.entityID ||
      plan.systemID !== record.systemID || plan.typeID !== record.typeID ||
      plan.wreck?.sourceEntityID !== record.entityID || plan.wreck.systemID !== record.systemID ||
      !Number.isSafeInteger(plan.wreck.wreckID) || plan.wreck.wreckID <= 0 ||
      !Array.isArray(plan.items) || plan.items.some(item => item.wreckID !== plan.wreck.wreckID)) {
    throw new Error("NPC_DEATH_PLAN_INVALID");
  }
  return plan;
}

function fenceActor(record) {
  if (record.transient !== true) checked(database.flushTableSync("npcEntities"));
}

function isPendingWreck(record) {
  if (record?.corpEncounterWreckRef) {
    const ref = record.corpEncounterWreckRef;
    try {
      const receipt = readAuthoredReceipt(ref);
      return receipt?.wreckPublished !== Number(record.wreckID);
    } catch (_) { return true; }
  }
  if (!record?.nativeDeathEntityID) return false;
  const actor = native().getNativeEntity(record.nativeDeathEntityID);
  if (!actor) return false; // Actor retirement follows durable publication.
  return uncertainPublications.has(actor.entityID) || actor.nativeDeathWreck?.published !== true;
}

function settleRetainedActor(record, plan) {
  if (plan.wreck.issuedVictory?.retainedActor === true) {
    checked(require("./nativeNpcService").retireRequiredDungeonActor(record, "destroyed", plan.wreck.createdAtMs));
  }
}

function publish(record) {
  if (!record?.nativeDeathWreck) return { success: true, handled: false };
  try {
    record = native().getNativeEntity(record.entityID);
    if (!record) return { success: true, handled: true, retired: true };
    const plan = readPlan(record);
    fenceActor(record);
    settleRetainedActor(record, plan);
    if (plan.published === true) {
      uncertainPublications.delete(record.entityID);
      return { success: true, handled: true, data: plan };
    }
    publishManifest(plan);
    uncertainPublications.add(record.entityID);
    checked(native().upsertNativeEntity({ ...record,
      nativeDeathWreck: { ...plan, published: true },
    }, { transient: record.transient }));
    fenceActor(record);
    uncertainPublications.delete(record.entityID);
    return { success: true, handled: true, data: { ...plan, published: true } };
  } catch (error) {
    return { success: false, errorMsg: error.message };
  }
}

function publishManifest(plan) {
  const existing = database.read("npcWrecks", "/wrecks/" + plan.wreck.wreckID);
  if (existing.success && !isDeepStrictEqual(existing.data, plan.wreck)) {
    throw new Error("NPC_DEATH_WRECK_CONFLICT");
  }
  if (!existing.success && existing.errorMsg !== "ENTRY_NOT_FOUND") checked(existing);
  checked(native().upsertNativeWreck(plan.wreck, { transient: plan.wreck.transient }));
  for (const item of plan.items) {
    const prior = database.read("npcWreckItems", `/items/${item.wreckItemID}`);
    if (prior.success && !isDeepStrictEqual(prior.data, item)) throw new Error("NPC_DEATH_LOOT_CONFLICT");
    if (!prior.success && prior.errorMsg !== "ENTRY_NOT_FOUND") checked(prior);
    checked(native().upsertNativeWreckItem(item, { transient: plan.wreck.transient }));
  }
  if (plan.wreck.transient !== true) {
    checked(database.flushTableSync("npcWrecks"));
    checked(database.flushTableSync("npcWreckItems"));
  }
}

function settle(scene, record) {
  try {
    record = native().getNativeEntity(record.entityID);
    if (!record) return { success: true, data: { retired: true } };
    const plan = readPlan(record);
    if (!scene || Number(scene.systemID) !== plan.systemID || scene.sceneKey !== plan.sceneKey) {
      throw new Error("NPC_DEATH_SCENE_MISMATCH");
    }
    fenceActor(record);
    settleRetainedActor(record, plan);
    const entity = scene.getEntityByID(record.entityID);
    if (entity) {
      const acknowledge = pendingCaptureAcks.get(entity);
      if (acknowledge) {
        checked(acknowledge());
        pendingCaptureAcks.delete(entity);
      }
      entity.destructionState = "destroyed";
      entity.destroyed = true;
      entity.destroying = false;
      checked(require("../runtime").removeDynamicEntity(scene.sceneDescriptor || scene.systemID, record.entityID, {
        sceneDescriptor: scene.sceneDescriptor, allowSessionOwned: false,
        persistSpaceState: false, terminalDestructionEffectID: 3,
      }));
    }
    require("./npcRegistry").unregisterController(record.entityID);
    const publication = publish(record);
    if (!publication.success) return publication;
    // Publication has its own durable acknowledgement. It is safe to expose
    // this wreck even when retiring one of the actor's child rows was refused.
    const wreck = native().getNativeWreck(plan.wreck.wreckID);
    const now = scene.getCurrentSimTimeMs();
    if (wreck && wreck.expiresAtMs > now && !scene.getEntityByID(wreck.wreckID)) {
      const projected = require("./nativeNpcWreckService").spawnNativeWreck(scene.systemID, wreck.wreckID, { scene });
      if (!projected.success) return projected;
    }
    // Keep the terminal source as the retry owner until projection succeeds.
    return native().removeNativeEntityCascade(record.entityID);
  } catch (error) {
    return { success: false, errorMsg: error.message };
  }
}

function commit(scene, entity, record, { wreck, items, rolledLootEntries, destroyedFighterCount, captureLoss }) {
  try {
    const observedHits = {};
    for (const [hullItemID, latest] of Object.entries(record.corpIssuedVolleyByHull || {})) {
      for (const hit of [latest, ...Object.values(latest.priorImpacts || {})]) {
        observedHits[hit.token] = { hullItemID: Number(hullItemID), opID: hit.opID, characterID: hit.characterID };
      }
    }
    const impactHistory = Object.keys(observedHits).length > 0
      ? { birth: record.createdAtMs, typeID: record.typeID, hits: observedHits } : null;
    const plan = { version: 1, entityID: record.entityID, systemID: record.systemID,
      typeID: record.typeID, sceneKey: scene.sceneKey, published: false,
      wreck: { ...clone(wreck), nativeDeathEntityID: record.entityID,
        ...(impactHistory ? { issuedImpactHistory: impactHistory } : {}) },
      items: items.map(item => ({ ...clone(item), nativeDeathEntityID: record.entityID })),
      rolledLootEntries: clone(rolledLootEntries), destroyedFighterCount };
    const next = { ...record, conditionState: { ...entity.conditionState, damage: 1 }, nativeDeathWreck: plan };
    // Reserve the manifest IDs before a durable actor refers to them. An
    // issued transient ship persists the loss through its operation owner.
    if (!captureLoss) checked(database.flushTablesSync(["npcWrecks", "npcWreckItems"]));
    checked(native().upsertNativeEntity(next, { transient: record.transient }));
    try {
      fenceActor(next);
      if (captureLoss) {
        const acknowledge = () => captureLoss(scene, () => settle(scene, next));
        const captured = acknowledge();
        if (captured?.pending) {
          pendingCaptureAcks.set(entity, acknowledge);
          return captured;
        }
        checked(captured);
      }
    } catch (error) {
      // A refused checkpoint has not accepted a death. Restore its preimage
      // before the combat caller makes the existing projection targetable.
      checked(native().upsertNativeEntity(record, { transient: record.transient }));
      fenceActor(record);
      throw error;
    }
    const result = settle(scene, next);
    if (!result.success) log.warn(`[NativeNpcDeath] Cleanup pending entity=${record.entityID}: ${result.errorMsg}`);
    // The accepted terminal checkpoint, rather than successful garbage
    // collection, owns combat credit. Recovery never awards another kill.
    return { success: true, pendingCleanup: !result.success, data: {
      wreck: plan.wreck, shipID: record.entityID, destroyedFighterCount,
      wreckItems: plan.items, rolledLootEntries: plan.rolledLootEntries,
    } };
  } catch (error) {
    return { success: false, errorMsg: error.message };
  }
}

function recoverScene(scene) {
  for (const record of native().listNativeEntitiesForSystem(scene.systemID)) {
    if (!record.nativeDeathWreck || record.nativeDeathWreck.sceneKey !== scene.sceneKey) continue;
    const result = settle(scene, record);
    if (!result.success) log.warn(`[NativeNpcDeath] Recovery pending entity=${record.entityID}: ${result.errorMsg}`);
  }
}


const authoredReceipts = () => require("../../services/dungeon/corpCombatReceipts");

function readAuthoredReceipt(ref) {
  const instance = require("../../services/dungeon/dungeonRuntime").getPersistedInstance(ref.instanceID);
  const receipt = instance?.spawnState?.encounterStatesByKey?.[ref.planKey]?.issuedCombatDeaths?.[ref.slot];
  return receipt?.token === ref.token ? receipt : null;
}

function settleAuthored(scene, plan) {
  const ref = plan.wreck.corpEncounterWreckRef;
  const receipt = readAuthoredReceipt(ref);
  if (receipt?.wreckPublished === plan.wreck.wreckID) return;
  if (!isDeepStrictEqual(receipt?.wreckPlan, plan) || plan.wreck.sceneKey !== scene.sceneKey ||
      plan.wreck.systemID !== scene.systemID) throw new Error("ISSUED_ENCOUNTER_WRECK_MISMATCH");
  const store = native();
  const record = store.getNativeEntity(receipt.targetID);
  if (record?.transient === true && record.createdAtMs === receipt.birth &&
      record.dungeonSiteInstanceID === ref.instanceID && record.dungeonSpawnEntryKey === ref.slot) {
    const live = scene.getEntityByID(receipt.targetID);
    if (live && live.dungeonSiteInstanceID === ref.instanceID && live.dungeonSpawnEntryKey === ref.slot) {
      checked(require("../runtime").removeDynamicEntity(scene.sceneDescriptor || scene.systemID, receipt.targetID, {
        sceneDescriptor: scene.sceneDescriptor, allowSessionOwned: false,
        persistSpaceState: false, terminalDestructionEffectID: 3,
      }));
    }
    require("./npcRegistry").unregisterController(receipt.targetID);
    checked(store.removeNativeEntityCascade(receipt.targetID));
  }
  publishManifest(plan);
  if (!authoredReceipts().finishIssuedEncounterWreck(ref, plan.wreck.wreckID)) {
    throw new Error("ISSUED_ENCOUNTER_WRECK_PENDING");
  }
  if (plan.wreck.expiresAtMs > scene.getCurrentSimTimeMs() && !scene.getEntityByID(plan.wreck.wreckID)) {
    checked(require("./nativeNpcWreckService").spawnNativeWreck(scene.systemID, plan.wreck.wreckID, { scene }));
  }
}

function commitAuthored(scene, entity, { wreck, items, scope, rolledLootEntries, destroyedFighterCount }) {
  const ref = { instanceID: scope.siteInstanceID, planKey: scope.authored.planKey,
    slot: scope.spawnEntryKey, token: wreck.issuedVictory.token };
  const plan = { wreck: { ...clone(wreck), corpEncounterWreckRef: ref },
    items: items.map(item => ({ ...clone(item), corpEncounterWreckRef: ref })) };
  try {
    checked(database.flushTablesSync(["npcWrecks", "npcWreckItems"]));
    if (!authoredReceipts().acceptIssuedEncounterDeath(scene, entity, scope, wreck.issuedVictory,
      scene.getCurrentSimTimeMs(), plan)) return { success: false, errorMsg: "ISSUED_ENCOUNTER_DEATH_PENDING" };
  } catch (error) {
    return { success: false, errorMsg: error.message };
  }
  let pendingCleanup = false;
  try { settleAuthored(scene, plan); }
  catch (error) {
    pendingCleanup = true;
    log.warn("[NativeNpcDeath] Authored wreck pending: " + error.message);
  }
  return { success: true, pendingCleanup, data: { wreck: plan.wreck, shipID: entity.itemID,
    destroyedFighterCount, wreckItems: plan.items, rolledLootEntries } };
}

function recoverAuthored(scene, instance) {
  for (const encounter of Object.values(instance.spawnState?.encounterStatesByKey || {})) {
    for (const receipt of Object.values(encounter.issuedCombatDeaths || {})) {
      if (receipt.wreckPlan) settleAuthored(scene, receipt.wreckPlan);
    }
  }
}

module.exports = { commitAuthored, recoverAuthored, commit, publish, settle, recoverScene, isPendingWreck };
