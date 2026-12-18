"use strict";

// A member's own hull, lost on an op, leaves a wreck that belongs to the
// member and the member's player corp, as a capsuleer's lost ship does.
//
// eve.js flies an op hull as a native NPC, so it builds the wreck with its
// NPC kill rule (space/runtime/combatDestruction.js resolveNpcWreckOwnerContext
// and nativeNpcWreckService buildNativeNpcWreckRecord): the corp is the corp
// of the attacker with a character who did the most damage, else the corp of
// whoever fired the killing blow, else the hull's own. A rat has no
// character, so a hull a Guristas rat kills gets corp 1000127, and the corp
// can't tractor, loot or salvage its own member's wreck
// (TARGET_LOOT_RIGHTS_REQUIRED). The owner already falls back to the hull's
// pilot (the member).
//
// claim() puts the wreck back on the member and the corp, through eve.js's
// own wreck store, and republishes the wreck's slim item so clients see the
// new loot rights. It runs from the op's loss check, a poll after the death.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// store: { getNativeWreck, upsertNativeWreck } (space/npc/nativeNpcStore),
//   flushWrecks (gameStore.flushTableSync("npcWrecks"))
// service: { transferNativeWreckOwnership, refreshNativeWreckRuntimeEntity }
//   (space/npc/nativeNpcWreckService)
function createMemberWrecks(deps = {}) {
  const { store, service } = deps;
  for (const [name, value] of Object.entries({ store, service })) {
    if (!value) throw new TypeError(`createMemberWrecks requires ${name}`);
  }
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const log = deps.log || null;

  // Runs inside the op loss checks, after the loss is booked: it never
  // throws, and every refusal is logged since the check does not come back.
  function claim(request = {}) {
    try {
      return tryClaim(request);
    } catch (error) {
      return refuse(request, errorText(error) || "MEMBER_WRECK_CLAIM_FAILED");
    }
  }

  function refuse({ wreckID, characterID, corporationID } = {}, errorMsg) {
    if (log) log.warn(`[PlayerCorpOps] wreck ${wreckID} of ${characterID} not claimed for corp ${corporationID}: ${errorMsg}`);
    return { success: false, errorMsg };
  }

  function tryClaim(request) {
    const { wreckID, characterID, corporationID, scene = null } = request;
    const id = toPositiveInt(wreckID, 0);
    const memberID = toPositiveInt(characterID, 0);
    const corpID = toPositiveInt(corporationID, 0);
    if (!id || !memberID || !corpID) return refuse(request, "MEMBER_WRECK_INVALID");
    const wreck = store.getNativeWreck(id);
    if (!wreck) return refuse(request, "WRECK_NOT_FOUND");
    const corporation = getCorporationRecord(corpID) || {};
    const allianceID = toPositiveInt(corporation.allianceID, 0);
    // As corporationState's public info: a corp's war faction, else its faction.
    const warFactionID = toPositiveInt(corporation.warFactionID, toPositiveInt(corporation.factionID, 0));
    if (toPositiveInt(wreck.ownerID, 0) === memberID &&
        toPositiveInt(wreck.corporationID, 0) === corpID &&
        toPositiveInt(wreck.lootRightCorpID, 0) === corpID) {
      return { success: true, changed: false };
    }
    // eve.js reads a "scene" key, even an undefined one, as the scene to use.
    const where = scene ? { scene } : {};
    let result;
    if (toPositiveInt(wreck.ownerID, 0) !== memberID) {
      // Another owner (a member's friendly fire did the most damage): eve.js's
      // owner transfer moves the wreck and its contents together.
      result = service.transferNativeWreckOwnership(id, {
        ownerID: memberID, corporationID: corpID, allianceID, warFactionID, securityStatus: 0,
      }, { ...where, actorID: memberID, operationID: `dc-member-wreck:${id}:${memberID}` });
    } else {
      // Same owner, wrong corp: eve.js's transfer stops at "same owner", so
      // the wreck row gets the fields setNativeWreckOwner writes, and a
      // durable row is flushed as it does.
      const transient = wreck.transient === true;
      result = store.upsertNativeWreck({
        ...wreck,
        securityStatus: 0,
        corporationID: corpID,
        allianceID,
        warFactionID,
        lootRightCorpID: corpID,
        lootRightFleetID: null,
        lootRightsSnapshotVersion: Math.max(1, toPositiveInt(wreck.lootRightsSnapshotVersion, 0) + 1),
      }, { transient });
      if (result && result.success && !transient) {
        const flushed = store.flushWrecks();
        if (!(flushed && flushed.success)) return refuse(request, `flush failed: ${(flushed && flushed.errorMsg) || "MEMBER_WRECK_FLUSH_FAILED"}`);
      }
      if (result && result.success) {
        // eve.js checks loot rights (tractor, loot) on the live ball, so the
        // claim only counts once the ball carries the new corp.
        const published = service.refreshNativeWreckRuntimeEntity(wreck.systemID, id, { ...where, broadcast: true });
        if (!(published && published.success)) {
          return refuse(request, `publish failed: ${(published && published.errorMsg) || "MEMBER_WRECK_PUBLISH_FAILED"}`);
        }
      }
    }
    if (!(result && result.success)) return refuse(request, (result && result.errorMsg) || "MEMBER_WRECK_CLAIM_FAILED");
    return { success: true, changed: true };
  }

  return { claim };
}

function errorText(error) {
  return (error && error.message) || (error === undefined ? "" : String(error));
}

// A destroyed ship leaves a wreck whose launcherID is the ship. Hull loss
// checks read a hull gone with no such wreck as removed, not killed.
function wreckOf(scene, entityID) {
  const id = toPositiveInt(entityID, 0);
  if (!id || !scene || !(scene.dynamicEntities instanceof Map)) return null;
  for (const entity of scene.dynamicEntities.values()) {
    if (entity && entity.kind === "wreck" && toPositiveInt(entity.launcherID, 0) === id) return entity;
  }
  return null;
}

// The op loss checks' guarded claim of a lost hull's wreck for its member and
// corp, shared by combat and mining ops. A claim that throws (only an
// injected one can) is logged, never thrown into the loss check.
function claimMemberWreck({ memberWrecks, op, wreck, characterID, scene, log }) {
  if (!memberWrecks) return;
  try {
    memberWrecks.claim({ wreckID: wreck.itemID, characterID, corporationID: op.corporationID, scene });
  } catch (error) {
    if (log) log.warn(`[PlayerCorpOps] ${op.opID} wreck ${wreck.itemID} of ${characterID} not claimed: ${errorText(error) || "MEMBER_WRECK_CLAIM_FAILED"}`);
  }
}

module.exports = { createMemberWrecks, claimMemberWreck, wreckOf };
