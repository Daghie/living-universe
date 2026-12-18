"use strict";

const authority = require("./factionWarfareAuthority");
const policy = require("./fwHubPolicy");
const log = require("../../utils/logger");
const TYPE_BY_FACTION = Object.freeze({ 500001: 29302, 500002: 29304, 500003: 29286, 500004: 29303 });
const HUB_ID_BASE = 6_925_000_000_000;
const pendingSceneRefreshes = new Set();
const unannouncedHubs = new WeakSet();

function attach(scene, nowMs = Date.now()) {
  const system = authority.systemState(scene.systemID);
  if (!system) return null;
  const existing = scene.getEntityByID(HUB_ID_BASE + scene.systemID);
  if (existing?.fwHub === true) return existing;
  const worldData = require("../../space/worldData");
  const sun = worldData.getCelestialsForSystem(scene.systemID).find(row => row.groupID === 6);
  if (!sun?.position) return null;
  const typeID = TYPE_BY_FACTION[system.occupier];
  const metadata = require("../inventory/itemStore").getItemMetadata(typeID);
  const { getTypeAttributeValue, getTypeDogmaAttributes } = require("../fitting/liveFittingState");
  const hub = require("../../space/runtime/staticSceneEntity").buildStaticCelestialEntity({
    itemID: HUB_ID_BASE + scene.systemID, typeID, groupID: 925,
    categoryID: metadata?.categoryID || 2, itemName: metadata?.name || "Infrastructure Hub",
    radius: metadata?.radius || 1000,
    position: { ...sun.position, x: sun.position.x + (sun.radius || 0) + 1_000_000_000 },
  });
  Object.assign(hub, { fwHub: true, fwHubName: hub.itemName, systemID: scene.systemID, ownerID: system.occupier,
    warFactionID: system.occupier, signatureRadius: hub.radius,
    passiveDerivedState: { attributes: getTypeDogmaAttributes(typeID) },
    shieldCapacity: getTypeAttributeValue(typeID, "shieldCapacity"),
    armorHP: getTypeAttributeValue(typeID, "armorHP"),
    structureHP: getTypeAttributeValue(typeID, "hp", "structureHP"),
    shieldRechargeRate: getTypeAttributeValue(typeID, "shieldRechargeRate"),
  });
  hydrateHealth(hub, system, nowMs);
  return scene.addStaticEntity(hub) ? hub : null;
}

function hydrateHealth(hub, system, nowMs) {
  hub.fwHubLost = Boolean(system.transferAtMs);
  hub.itemName = hub.fwHubLost ? `${hub.fwHubName} (Lost)` : hub.fwHubName;
  const shield = system.hubShield ?? 1;
  const elapsedSeconds = Math.max(0, nowMs - (system.hubDamagedAtMs ?? nowMs)) / 1000;
  const { advancePassiveRechargeRatio } = require("../../space/runtime/passiveDerivedState");
  hub.conditionState = {
    shieldCharge: system.transferAtMs ? shield : advancePassiveRechargeRatio(shield, elapsedSeconds, hub.shieldRechargeRate / 1000),
    armorDamage: system.hubArmorDamage ?? 0,
    damage: system.hubHullDamage ?? 0,
  };
}

function prepareHit(scene, attacker, hub, characterID, nowMs) {
  if (!characterID || attacker?.isNPC || attacker?.kind === "npc" ||
      hub.systemID !== scene?.systemID || hub !== scene.getEntityByID(hub.itemID)) return null;
  const factionID = require("../corporation/fwCharacterEnlistmentMgrService").getPersistedEnlistmentFactionID(characterID);
  const state = authority.readState();
  const projected = authority.getSystem(hub.systemID, state);
  if (!policy.canDamageHub(projected, factionID) || hub.warFactionID !== projected.occupierID) return null;
  hydrateHealth(hub, authority.systemState(hub.systemID, state), nowMs);
  return { state, factionID, before: { ...hub.conditionState } };
}

function commitHit(hub, hit, damageResult, nowMs) {
  const committed = authority.checkpointHubDamage(hit.state, hub.systemID, hit.factionID, hub.conditionState, nowMs);
  if (!committed) throw new Error("FW hub condition was rejected");
  hydrateHealth(hub, committed, nowMs);
  damageResult.data.afterConditionState = { ...hub.conditionState };
  damageResult.data.destroyed = false;
  return committed.transferAtMs || null;
}

function publishLost(scene, hub, deadline, nowMs) {
  scene.clearAllTargetingForEntity(hub, { nowMs });
  scene.broadcastSlimItemChanges([hub]);
  require("./fwQueryPayloads").notifySystemLost(hub.systemID, deadline);
}

function refreshLoadedHub(systemID, nowMs = Date.now()) {
  const scene = require("../../space/runtime").scenes.get(systemID);
  if (!scene) return;
  const old = scene.getEntityByID(HUB_ID_BASE + systemID);
  const system = authority.systemState(systemID);
  if (!system || (old && old.fwHub !== true)) return;
  let hub = old;
  if (old?.warFactionID === system.occupier) {
    hydrateHealth(old, system, nowMs);
    if (!unannouncedHubs.has(old)) {
      require("../../space/runtime/shipHealthState").broadcastDamageStateChange(scene, old);
      return;
    }
  } else {
    if (old) scene.removeStaticEntity(old.itemID);
    hub = attach(scene, nowMs);
    if (!hub || hub.warFactionID !== system.occupier) throw new Error("Could not attach the current occupier's hub");
    unannouncedHubs.add(hub);
  }
  scene.broadcastAddBalls([hub]);
  unannouncedHubs.delete(hub);
}

function settleDue(nowMs) {
  const result = authority.settleHubTransfers(nowMs);
  const systemIDs = result.systemIDs || [];
  if (systemIDs.length) {
    for (const systemID of systemIDs) pendingSceneRefreshes.add(systemID);
    try {
      require("./fwQueryPayloads").publishTerritoryChanges(result.before, result.after);
    } catch (error) {
      log.warn(`[FW] Committed territory notification failed: ${error.message}`);
    }
  }
  for (const systemID of pendingSceneRefreshes) {
    try {
      if (require("../../space/runtime").scenes.has(systemID)) {
        refreshLoadedHub(systemID, nowMs);
        const sites = require("../dungeon/dungeonUniverseRuntime").ensureSystemUniversePersistentSites(systemID, {
          force: true, includeMining: false, nowMs,
        });
        if (!sites.success) throw new Error(sites.errorMsg || "Could not reconcile warzone sites");
      }
      pendingSceneRefreshes.delete(systemID);
    } catch (error) {
      log.warn(`[FW] Committed territory refresh for ${systemID} will retry: ${error.message}`);
    }
  }
  return systemIDs;
}

module.exports = { attach, prepareHit, commitHit, publishLost, refreshLoadedHub, settleDue };