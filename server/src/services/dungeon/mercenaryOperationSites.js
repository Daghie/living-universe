"use strict";

const { buildDict, extractDictEntries, unwrapMarshalValue } = require("../_shared/serviceHelpers");
const {
  listMercenaryDenActivitiesForCharacter,
  publishMercenaryOperationCompletion,
  settleCompletedMercenaryOperation,
} = require("../sovereignty/mercenaryDenState");
const log = require("../../utils/logger");
const { pilotLanePosition } = require("./operationSiteRuntime");

const INSTANCE_CLASS = "evedungeons.common.instance_identifier.DungeonInstanceIdentifier";
const OPERATION_KEY_PREFIX = "mercenary-den:";
const SITE_OFFSET_METERS = 149597870700;
const settlingInstances = new Set();

function nativeState(value, className) {
  if (value?.type !== "objectex2" || !Array.isArray(value.header) || value.header.length !== 2) {
    return null;
  }
  const [constructor, state] = value.header;
  if (!Array.isArray(constructor) || constructor.length !== 1 ||
      constructor[0]?.type !== "token" || unwrapMarshalValue(constructor[0]) !== className) {
    return null;
  }
  return Object.fromEntries(extractDictEntries(state).map(([key, entry]) => [unwrapMarshalValue(key), entry]));
}

function activityIDFromTarget(target) {
  const identifier = nativeState(target, INSTANCE_CLASS);
  if (unwrapMarshalValue(identifier?._mode) !== "_MODE_EXTERNAL_ACTIVITY") {
    return null;
  }
  const value = unwrapMarshalValue(nativeState(identifier._value, "uuid.UUID")?.int);
  if (typeof value !== "bigint" && !Number.isSafeInteger(value)) {
    return null;
  }
  const integer = BigInt(value);
  if (integer < 0n || integer >= (1n << 128n)) {
    return null;
  }
  const hex = integer.toString(16).padStart(32, "0");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function isMercenaryOperationSite(instance) {
  return typeof instance?.metadata?.operationKey === "string" &&
    instance.metadata.operationKey.startsWith(OPERATION_KEY_PREFIX);
}

function trackingIdentifier(instance) {
  if (!isMercenaryOperationSite(instance)) {
    return null;
  }
  const hex = instance.metadata.operationKey.slice(OPERATION_KEY_PREFIX.length).replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/.test(hex)) {
    return null;
  }
  const object = (className, entries) => ({
    type: "objectex2",
    header: [[{ type: "token", value: className }], buildDict(entries)],
    list: [],
    dict: [],
  });
  return object(INSTANCE_CLASS, [
    ["_value", object("uuid.UUID", [["int", BigInt(`0x${hex}`)]])],
    ["_mode", "_MODE_EXTERNAL_ACTIVITY"],
  ]);
}

function resolveWarpTarget(session, target, characterID, solarSystemID) {
  const activityID = activityIDFromTarget(target);
  if (!activityID || !characterID || !solarSystemID) {
    return null;
  }
  const nowMs = Date.now();
  const activity = listMercenaryDenActivitiesForCharacter(characterID).find((entry) => entry.activityID === activityID);
  if (!activity?.started || !(activity.expiryMs > nowMs) || activity.solarSystemID !== solarSystemID) {
    return null;
  }

  const site = require("./dungeonUniverseSiteService").spawnTemplateForSession(session, activity.template.dungeonID, {
    operationKey: OPERATION_KEY_PREFIX + activityID,
    expiresAtMs: activity.expiryMs,
    position: pilotLanePosition(session, SITE_OFFSET_METERS),
    markCurrentDungeonRoom: false,
    nowMs,
  });
  if (!site.success) {
    log.warn(`[MercenaryOperationSites] Dungeon ${activity.template.dungeonID} unavailable for activity ${activityID}: ${site.errorMsg}`);
    return null;
  }
  return { entityID: site.data.siteID, instanceID: site.data.instance.instanceID };
}

function settleClearedOperation(scene, instance, completedAtMs) {
  if (!isMercenaryOperationSite(instance) || instance.lifecycleState !== "active" ||
      settlingInstances.has(instance.instanceID)) return;
  settlingInstances.add(instance.instanceID);
  void finishClearedOperation(scene, instance, completedAtMs).catch(error => {
    log.warn(`[MercenaryOperationSites] Completion deferred for ${instance.instanceID}: ${error.message}`);
  }).finally(() => settlingInstances.delete(instance.instanceID));
}

async function finishClearedOperation(scene, instance, completedAtMs) {
  const receipt = await settleCompletedMercenaryOperation({
    activityID: instance.metadata.operationKey.slice(OPERATION_KEY_PREFIX.length),
    instanceID: instance.instanceID,
    ownerCharacterID: instance.ownership?.characterID,
    solarSystemID: instance.solarSystemID,
    dungeonID: instance.sourceDungeonID,
    completedAtMs,
  });
  if (!receipt) return;
  const dungeonRuntime = require("./dungeonRuntime");
  const current = dungeonRuntime.getInstanceReadOnly(instance.instanceID);
  if (current?.lifecycleState === "active") {
    const updated = dungeonRuntime.setLifecycleState(instance.instanceID, "completed", {
      nowMs: Date.now(),
      completedAtMs: receipt.completedAtMs,
      expiresAtMs: Date.now(),
      lifecycleReason: "mercenary_operation_cleared",
    });
    require("./dungeonTrackingRuntime").notifyDungeonCompletedForScene(scene, updated, { nowMs: receipt.completedAtMs });
  }
  publishMercenaryOperationCompletion(receipt);
}

module.exports = { isMercenaryOperationSite, resolveWarpTarget, settleClearedOperation, trackingIdentifier };
