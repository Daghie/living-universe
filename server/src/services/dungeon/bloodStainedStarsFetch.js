"use strict";

// A captured kill accepts one objective-cargo grant. Freeze that intent before
// inventory custody, then resume it from the scene tick without needing to
// destroy the actor again after a held fence or a process restart.
const runtime = () => require("./dungeonRuntime");
const completedGrants = new Set();
const signature = intent => JSON.stringify([intent?.grantKey, intent?.shipID, intent?.typeID,
  intent?.quantity, intent?.acceptedAtMs, intent?.grantedAtMs]);

function context(input) {
  const instance = runtime().getInstance(input.instanceID);
  const template = instance && require("./dungeonAuthority").getTemplateByID(instance.templateID);
  const policy = template && require("./bloodStainedStarsRuntime").contract(template);
  const fetch = template?.populationHints?.fetchObjective;
  const characterID = Number(instance?.ownership?.missionOwnerCharacterID || instance?.ownership?.characterID);
  return instance && policy && fetch?.mechanic === "auto_cargo_on_trigger_kill" && characterID > 0
    ? { instance, template, fetch, characterID } : null;
}

function validIntent(intent, owner) {
  return intent?.version === 1 && Number.isSafeInteger(intent.shipID) && intent.shipID > 0 &&
    intent.characterID === owner.characterID && intent.typeID === owner.fetch.objectiveTypeID &&
    intent.quantity === owner.fetch.objectiveQuantity &&
    intent.grantKey === `blood-fetch:${owner.instance.instanceID}:${owner.characterID}` &&
    Number.isFinite(intent.acceptedAtMs) && intent.acceptedAtMs > 0;
}

function buildIntent(owner, shipID, nowMs) {
  const existing = owner.instance.spawnState?.bloodFetchObjective;
  if (existing) return validIntent(existing, owner) ? existing : null;
  const intent = { version: 1, characterID: owner.characterID, shipID: Number(shipID),
    typeID: owner.fetch.objectiveTypeID, quantity: owner.fetch.objectiveQuantity,
    grantKey: `blood-fetch:${owner.instance.instanceID}:${owner.characterID}`,
    acceptedAtMs: Math.max(1, Number(nowMs) || Date.now()) };
  return validIntent(intent, owner) ? intent : null;
}

function prepareRetirement(instance, actor, nowMs) {
  const owner = context(instance), trigger = owner?.fetch?.triggerEntity;
  if (!owner) return { success: true, handled: false, patch: {} };
  if (actor.dungeonSpawnEntryKey !== trigger?.spawnEntryKey ||
      actor.dungeonEncounterKey !== `instance:${instance.instanceID}:${trigger.encounterKey}` ||
      Number(actor.typeID) !== Number(trigger.typeID)) return { success: true, handled: true, patch: {} };
  const hull = require("../character/characterState").getActiveShipRecord(owner.characterID);
  const intent = buildIntent(owner, hull?.itemID, nowMs);
  return intent ? { success: true, handled: true, patch: { bloodFetchObjective: intent } }
    : { success: false, errorMsg: "BLOOD_FETCH_DEATH_INTENT_INVALID" };
}

function isGranted(input) {
  const intent = input?.spawnState?.bloodFetchObjective;
  if (!(input?.spawnState?.fetchObjectiveGrantedAtMs > 0) || !(input?.objectiveSatisfiedAtMs > 0) ||
      !(intent?.grantedAtMs > 0)) return false;
  if (completedGrants.has(signature(intent))) return true;
  const owner = context(input);
  if (!owner || !validIntent(intent, owner)) return false;
  try {
    const persisted = runtime().getPersistedInstance(input.instanceID);
    if (!validIntent(persisted?.spawnState?.bloodFetchObjective, owner) ||
        signature(persisted.spawnState.bloodFetchObjective) !== signature(intent) ||
        !(persisted.spawnState.fetchObjectiveGrantedAtMs > 0) || !(persisted.objectiveSatisfiedAtMs > 0)) return false;
    completedGrants.add(signature(intent));
    return true;
  } catch { return false; }
}

function reconcile(input, options = {}) {
  const owner = context(input);
  if (!owner) return false;
  let instance = owner.instance;
  const intent = instance.spawnState?.bloodFetchObjective;
  if (!validIntent(intent, owner)) return false;
  if (isGranted(instance)) return true;
  let persisted;
  try {
    // Recommit an accepted intent whose previous flush failed before reading
    // it. No inventory effect may precede this durable acceptance boundary.
    runtime().mergeSpawnState(instance.instanceID, { bloodFetchObjective: intent }, { durable: true, force: true });
    persisted = runtime().getPersistedInstance(instance.instanceID);
  } catch { return false; }
  if (!validIntent(persisted?.spawnState?.bloodFetchObjective, owner)) return false;

  const custody = require("../inventory/itemCustody");
  const receipt = custody.getCommittedReceipt(intent.grantKey, { reconcileWriteRefusal: true });
  if (!receipt.success) return false;
  let grant;
  if (receipt.committed) grant = { success: true, durable: true, duplicate: true, data: receipt.resultData || {} };
  else {
    const hull = require("../inventory/itemStore").findItemById(intent.shipID);
    if (!hull || Number(hull.ownerID) !== intent.characterID || Number(hull.categoryID) !== 6) return false;
    grant = custody.transfer({ items: { typeID: intent.typeID, quantity: intent.quantity },
      to: custody.custodyRef.ownerLocation(intent.characterID, intent.shipID, 5),
      actor: intent.characterID, reason: custody.CUSTODY_REASON.MISSION_REWARD_GRANT,
      idempotencyKey: intent.grantKey });
  }
  if (grant?.success !== true || grant.durable !== true) return false;
  const nowMs = Math.max(1, Number(options.nowMs) || intent.acceptedAtMs);
  try {
    runtime().markInstanceObjectiveSatisfied(instance.instanceID, { nowMs, reason: "blood_captured_fetch_granted" });
    instance = runtime().mergeSpawnState(instance.instanceID, { fetchObjectiveGrantedAtMs: nowMs,
      bloodFetchObjective: { ...intent, grantedAtMs: nowMs } }, { nowMs, durable: true, force: true });
  } catch { return false; }
  completedGrants.add(signature(instance.spawnState.bloodFetchObjective));
  try {
    require("../agent/loadedMissionRuntime").getLoadedMissionRuntime()?.notifyMissionInventoryChanges?.(
      intent.characterID, grant.data?.changes || []);
  } catch { /* Inventory custody is already durable; presentation can refresh on the next read. */ }
  return Boolean(instance.objectiveSatisfiedAtMs);
}

function accept(input, shipID, options = {}) {
  const owner = context(input);
  if (!owner) return false;
  const intent = buildIntent(owner, shipID, options.nowMs);
  if (!intent) return false;
  try { runtime().mergeSpawnState(owner.instance.instanceID, { bloodFetchObjective: intent },
    { nowMs: intent.acceptedAtMs, durable: true, force: true }); }
  catch { return false; }
  return reconcile(owner.instance, options);
}

module.exports = { accept, reconcile, isGranted, prepareRetirement };
