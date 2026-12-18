"use strict";

// How a member's hull in space looks to the client. The real client paints a
// ship whose owner is an NPC as an NPC: no corp-mate flag, however the corp
// and alliance read. So a member hull is owned by the member (ownerID = the
// member's characterID), carries the player corp and its alliance, and no NPC
// bounty. entity.characterID stays 0 on purpose: bounty buckets, crimewatch,
// POS sentries and drone assignment all read it. The pilot's name reaches the
// client through npcPilotCharacterID (space/destiny/index.js).

// Operator kinds of the on-grid member hulls: ops (explore, salvage, PI, combat
// squads, idle squads), hauls and combat in view.
const MEMBER_HULL_OPERATOR_KINDS = Object.freeze(["player_corp_op", "player_corp_idle", "player_corp_haul", "player_corp_combat_view"]);

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// Spawn options for npcService.spawnNpcBatchInSystem. allianceID is the
// corp's alliance read now by the caller.
function memberHullIdentity({ characterID, corporationID, allianceID } = {}) {
  return {
    ownerIDOverride: toPositiveInt(characterID, 0),
    corporationIDOverride: toPositiveInt(corporationID, 0),
    allianceIDOverride: toPositiveInt(allianceID, 0),
    warFactionIDOverride: 0,
    bountyOverride: 0,
  };
}

// Compares each member corp's alliance with the last one seen and, when it
// changed, updates that corp's member hulls in space (live entity and stored
// native record) and tells clients on grid. The first look checks every corp
// once. Never throws.
//
// deps: listCorporationIDs() -> [corporationID], getCorporationRecord(id),
//   listScenes() -> [scene] (each with dynamicEntities: Map and
//   broadcastSlimItemChanges(entities)), nativeNpcStore (getNativeEntity,
//   upsertNativeEntity), operatorKinds, log, setRepeating(fn, ms) -> handle,
//   clearRepeating(handle), intervalMs
function createHullAffiliationWatch(deps = {}) {
  const operatorKinds = new Set(deps.operatorKinds || MEMBER_HULL_OPERATOR_KINDS);
  const log = deps.log || null;
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const timer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.memberHullPresentation", fn), ms);
    if (typeof timer.unref === "function") timer.unref();
    return timer;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const intervalMs = Math.max(1000, Number(deps.intervalMs) || 60 * 1000);
  const seen = new Map(); // corporationID -> allianceID last applied
  let handle = null;

  function refreshScene(scene, targets) {
    if (!scene || !(scene.dynamicEntities instanceof Map)) return 0;
    const changed = [];
    for (const entity of scene.dynamicEntities.values()) {
      if (!entity || entity.nativeNpc !== true || !operatorKinds.has(entity.operatorKind)) continue;
      if (toPositiveInt(entity.npcPilotCharacterID, 0) === 0) continue;
      const allianceID = targets.get(toPositiveInt(entity.corporationID, 0));
      if (allianceID === undefined || toPositiveInt(entity.allianceID, 0) === allianceID) continue;
      entity.allianceID = allianceID;
      changed.push(entity);
      const store = deps.nativeNpcStore;
      if (!store) continue;
      try {
        const record = store.getNativeEntity(entity.itemID);
        if (record) {
          const written = store.upsertNativeEntity({ ...record, allianceID }, { transient: entity.transient === true || record.transient === true });
          if (written && written.success === false && log && typeof log.warn === "function") log.warn(`[HullAffiliation] record of ${entity.itemID} not updated: ${written.errorMsg}`);
        }
      } catch (error) {
        if (log && typeof log.warn === "function") log.warn(`[HullAffiliation] record of ${entity.itemID} not updated: ${error.message}`);
      }
    }
    if (changed.length > 0 && typeof scene.broadcastSlimItemChanges === "function") scene.broadcastSlimItemChanges(changed);
    return changed.length;
  }

  // -> number of hulls updated.
  function poll() {
    try {
      const targets = new Map(); // corporationID -> new allianceID
      const firstLook = seen.size === 0;
      const current = new Map();
      for (const corporationID of deps.listCorporationIDs() || []) {
        const id = toPositiveInt(corporationID, 0);
        if (!id) continue;
        const record = deps.getCorporationRecord(id) || {};
        const allianceID = toPositiveInt(record.allianceID, 0);
        current.set(id, allianceID);
        if (firstLook || seen.has(id) && seen.get(id) !== allianceID) targets.set(id, allianceID);
      }
      let updated = 0;
      if (targets.size > 0) {
        for (const scene of deps.listScenes() || []) {
          try {
            updated += refreshScene(scene, targets);
          } catch (error) {
            if (log && typeof log.warn === "function") log.warn(`[HullAffiliation] scene refresh failed: ${error.message}`);
          }
        }
      }
      for (const [id, allianceID] of current) seen.set(id, allianceID);
      return updated;
    } catch (error) {
      if (log && typeof log.warn === "function") log.warn(`[HullAffiliation] check failed: ${error.message}`);
      return 0;
    }
  }

  return {
    poll,
    start() {
      if (handle) return;
      handle = setRepeating(poll, intervalMs);
      poll();
    },
    stop() {
      if (handle) clearRepeating(handle);
      handle = null;
    },
  };
}

module.exports = { MEMBER_HULL_OPERATOR_KINDS, createHullAffiliationWatch, memberHullIdentity };
