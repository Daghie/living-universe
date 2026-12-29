"use strict";

// Living Universe's side of a native NPC death. space/npc/nativeNpcWreckService.js is stock's and
// calls this add-on at named places; for a stock NPC every call here does nothing.
//
//   completeManifest     an LU ship also drops half of its fitted modules, and its killmail gets its items
//   acceptIssuedDeath    a kill by an issued corp hull, or the loss of one, is booked once (corp receipts)
//   beginDeath           a pilot's death is resumed, prepared, confirmed and receipted (capsuleer recovery)
//   addNativeWreckItem, noteMissionLoot   a kill mission's objective item lies in the wreck and is reported when looted
//   commitCapsuleerDestruction   the same death finished after a restart

const { isLuShip } = require("./luShip");

// CCP's rule: each fitted module survives into the wreck or burns with the hull, on an even coin.
const FITTED_MODULE_DROP_CHANCE = 0.5;
const DESTRUCTION_EFFECT_EXPLOSION = 3;

const positiveInt = (value, fallback = 0) => {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
};

// The flag matters as much as the type: at its own slot flag the client's loss report draws the fit
// that died, at the hangar flag it is cargo.
function killmailItem(typeID, flagID, quantity, dropped, singleton) {
  const count = Math.max(1, positiveInt(quantity, 1));
  return { typeID: positiveInt(typeID, 0) || null, flag: positiveInt(flagID, 0), singleton: singleton === true ? 1 : 0,
    qtyDropped: dropped ? count : 0, qtyDestroyed: dropped ? 0 : count, contents: [] };
}

// A death that is no living pilot's: nothing to do at any step.
const NO_DEATH = Object.freeze({
  result: null,
  prepare: () => null,
  removal: () => ({}),
  retire: () => null,
});

function create(d) {
  const { nativeNpcStore, spaceRuntime, log } = d;

  function completeManifest({ wreckRecord, nativeEntityRecord, shipEntity, entityID, cargoDrops, manifestItems, rolledLootEntries }) {
    if (!isLuShip(shipEntity, nativeEntityRecord)) return { success: true, data: {} };
    const fittedModules = nativeNpcStore.buildNativeFittedItems(entityID);
    const fitted = [];
    for (const module of fittedModules) {
      const typeID = positiveInt(module && module.typeID, 0);
      if (!typeID) continue;
      const dropped = Math.random() < FITTED_MODULE_DROP_CHANCE;
      fitted.push(killmailItem(typeID, module.flagID, 1, dropped, true));
      if (!dropped) continue;
      const built = d.buildNativeWreckItemRecord(wreckRecord,
        d.resolveItemByTypeID(typeID) || { typeID, name: module.itemName },
        { quantity: 1, singleton: true, moduleState: module.moduleState, moduleID: module.itemID, sourceKind: "module" });
      if (!built.success || !built.data) {
        nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
        return built;
      }
      manifestItems.push(built.data);
    }
    const items = [...fitted,
      ...cargoDrops.map((row) => killmailItem(row.typeID, row.flagID, row.quantity, true, row.singleton === true)),
      ...rolledLootEntries.map((row) => killmailItem(row.typeID, d.ITEM_FLAGS.CARGO_HOLD, row.quantity, true, row.singleton === true))];
    // killmailTracker.resolveKillmailItems reads lootOutcome; it cannot see into a native wreck.
    return { success: true, data: { fittedModules, cargoDrops, lootOutcome: { items } } };
  }

  // One more item row in an existing wreck, built like its rolled loot. `fields` are extra row fields:
  // the mission add-on tags its objective item with `missionObjective`.
  function addNativeWreckItem(wreckID, typeID, quantity, fields = {}) {
    const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
    const itemType = d.resolveItemByTypeID(typeID);
    if (!wreckRecord || !itemType) {
      return { success: false, errorMsg: wreckRecord ? "ITEM_TYPE_NOT_FOUND" : "WRECK_NOT_FOUND" };
    }
    const built = d.buildNativeWreckItemRecord(wreckRecord, itemType, { quantity, sourceKind: "loot" });
    if (!built.success || !built.data) return built;
    const row = { ...built.data, ...fields };
    const written = nativeNpcStore.upsertNativeWreckItem(row, { transient: wreckRecord.transient === true });
    if (!written.success) return written;
    try {
      d.refreshNativeWreckRuntimeEntity(wreckRecord.systemID, wreckRecord.wreckID, { broadcast: true });
    } catch (error) {
      log.warn(`[NativeWreck] Wreck refresh after item add failed wreck=${wreckID}: ${error.message}`);
    }
    return { success: true, data: row };
  }

  // row: the wreck item as it was before the transfer took it.
  function noteMissionLoot(row, wreckItemID) {
    if (!row || !row.missionObjective) return;
    try {
      require("../../services/agent/agentMissionRuntime").noteMissionObjectiveLootedFromWreck(row.missionObjective, wreckItemID);
    } catch (error) {
      log.warn(`[NativeWreck] Mission objective loot note failed wreckItem=${wreckItemID}: ${error.message}`);
    }
  }

  // The site's own receipt already books this required actor's death.
  const ownsRetirement = (options) => Boolean(options.issuedVictory?.retainedActor);
  const isAuthoredVictory = (options) => Boolean(options.issuedVictory?.authored);

  // null = not a corp hull's business, stock goes on. `credit` tells the dungeon about the kill.
  function acceptIssuedDeath({ scene, shipEntity, nativeEntityRecord, entityID, hasMiningCargo, options, manifest,
    destroyedFighterCount, wreck, credit }) {
    const victory = options.issuedVictory;
    const { manifestItems: items, rolledLootEntries, lootOutcome } = manifest;
    const deaths = () => require("../../space/npc/nativeNpcDeathWrecks");
    const withKillmail = (accepted) => {
      if (accepted.success && accepted.data && lootOutcome) accepted.data.lootOutcome = lootOutcome;
      return accepted;
    };
    if (victory) {
      const source = options.attackerEntity || options.detachedIssuedSource;
      const hull = source?.issuedCombatHullItemID && require("../../services/inventory/itemStore").findItemById(source.issuedCombatHullItemID);
      const latest = hull?.issuedCombatAmmo;
      const older = latest?.unresolvedFlights?.[victory.token];
      const marker = latest?.token === victory.token ? latest
        : older ? { ...latest, token: victory.token, dispatch: older } : null;
      if (hasMiningCargo || nativeEntityRecord?.transient !== Boolean(victory.authored) ||
          nativeEntityRecord.createdAtMs !== victory.birth || marker?.token !== victory.token ||
          marker.opID !== victory.opID || marker.corporationID !== victory.corporationID ||
          marker.characterID !== victory.characterID || hull.itemID !== victory.hullItemID ||
          marker.dispatch?.scope?.targetID !== entityID || marker.dispatch.scope.nativeBirth !== victory.birth ||
          !options.detachedIssuedSource && scene.getEntityByID(source.itemID) !== source || scene.getEntityByID(entityID) !== shipEntity) {
        return { success: false, errorMsg: "ISSUED_WRECK_OWNER_MISMATCH" };
      }
      if (victory.authored) {
        const accepted = deaths().commitAuthored(scene, shipEntity, {
          wreck: { ...wreck, transient: false, issuedVictory: victory }, items, rolledLootEntries,
          destroyedFighterCount, scope: marker.dispatch.scope,
        });
        if (accepted.success && !accepted.pendingCleanup) credit();
        return withKillmail(accepted);
      }
      if (victory.retainedActor && (marker.dispatch.scope.retainedActor !== true ||
          victory.targetID !== entityID || victory.contentKey !== shipEntity.dungeonSiteContentKey ||
          victory.contentKey !== marker.dispatch.scope.siteContentKey ||
          !require("../../services/dungeon/corpCombatReceipts").ownsIssuedRetainedActor(scene, shipEntity))) {
        return { success: false, errorMsg: "ISSUED_RETAINED_ACTOR_MISMATCH" };
      }
      const accepted = deaths().commit(scene, shipEntity, nativeEntityRecord, {
        wreck: { ...wreck, issuedVictory: victory, transient: false }, items, rolledLootEntries, destroyedFighterCount,
      });
      if (accepted.success) credit();
      return withKillmail(accepted);
    }
    if (!hasMiningCargo && nativeEntityRecord?.transient === true && wreck.transient === true &&
        typeof shipEntity.captureIssuedOpCasualty === "function") {
      const accepted = deaths().commit(scene, shipEntity, nativeEntityRecord, {
        wreck, items, rolledLootEntries, destroyedFighterCount, captureLoss: shipEntity.captureIssuedOpCasualty,
      });
      if (accepted.success && accepted.data) credit();
      return withKillmail(accepted);
    }
    return null;
  }

  // Asked before anything is read or rolled: a death already decided is finished, never rolled again.
  function beginDeath(shipEntity, options) {
    if (!shipEntity.livingUniverseActorID) return NO_DEATH;
    const living = () => require("../../space/npc/ambientTraffic/livingUniverseRuntime");
    let intake = null;
    let intent = null;
    try {
      intake = require("../capsuleerRecovery/nativeOwners").get(shipEntity) || living().capsuleerOutcomes;
      if (intake?.safeReturnPending?.(shipEntity)) {
        return { ...NO_DEATH, result: { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_PENDING" } };
      }
      const earlier = intake?.resume?.(shipEntity);
      if (earlier) {
        return { ...NO_DEATH, result: require("../capsuleerRecovery/nativeReplay").replayNativeDestruction({
          store: nativeNpcStore, spawn: d.spawnNativeWreck,
          recordIce(entity, row, nowMs) {
            if (!entity.livingUniverseFlightID) return;
            living().missions.recordKnownSpaceIceDestruction(entity,
              { ...row.evidence, kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: row.sourceEntityID }, nowMs);
          },
        }, intake, earlier, shipEntity, options) };
      }
    } catch (error) {
      return { ...NO_DEATH, result: { success: false, errorMsg: `CAPSULEER_DESTRUCTION_PREPARE:${error.message}` } };
    }
    return {
      result: null,
      // The rolled wreck is written down with the pilot before the hull goes. A failure, else null.
      prepare({ wreckRecord, manifest, destroyedFighterCount, hasMiningCargo, nowMs }) {
        try {
          intent = intake.prepare(shipEntity, { wreckID: wreckRecord.wreckID, cargo: manifest.cargoDrops,
            fittedModules: manifest.fittedModules, killmailItems: manifest.lootOutcome.items, destroyedFighterCount,
            rolledLootEntries: manifest.rolledLootEntries.map(({ typeID, name, quantity }) => ({ typeID, name, quantity })),
            wreck: wreckRecord, wreckItems: nativeNpcStore.listNativeWreckItemsForWreck(wreckRecord.wreckID) }, nowMs);
          if (intent) {
            wreckRecord.capsuleerOutcomeID = intent.id;
            const linked = nativeNpcStore.upsertNativeWreck(wreckRecord, { transient: wreckRecord.transient });
            if (!linked.success) throw Error(linked.errorMsg || "CAPSULEER_WRECK_LINK_PENDING");
          }
          return null;
        } catch (error) {
          // A committed mining transfer is recovered from its record, not cascaded away.
          if (!hasMiningCargo) nativeNpcStore.removeNativeWreckCascade(wreckRecord.wreckID);
          return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_PREPARE:${error.message}` };
        }
      },
      removal: () => (intent ? { capsuleerRemoval: "combat", capsuleerOutcomeID: intent.id } : {}),
      // Only after the hull left the scene: confirm, receipt its ice, drop the stored hull.
      retire({ entityID, wreckRecord, manifest, nowMs }) {
        if (intent) {
          try { intake.confirm(intent.id, true, nowMs); }
          catch (error) {
            // The prepared intent owns replay. Do not expose its rolled loot before confirmation: a
            // later replay must not restore something already looted.
            return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_CONFIRM:${error.message}` };
          }
        }
        if (shipEntity.livingUniverseFlightID) {
          try {
            const receipt = living().missions.recordKnownSpaceIceDestruction(shipEntity, {
              kind: "destroyed-to-wreck", removalConfirmed: true, sourceEntityID: entityID,
              wreckID: wreckRecord.wreckID, cargo: manifest.cargoDrops, fittedModules: manifest.fittedModules,
            }, nowMs);
            if (receipt?.errorMsg === "ICE_DESTRUCTION_RECEIPT_PERSISTENCE_PENDING" ||
                receipt?.errorMsg === "ICE_DESTRUCTION_RECEIPT_CONFLICT") {
              log.warn(`[NativeNpcWreck] ${receipt.errorMsg} entity=${entityID}`);
            }
          } catch (error) {
            log.warn(`[NativeNpcWreck] living ice destruction receipt failed entity=${entityID}: ${error.message}`);
          }
        }
        return nativeNpcStore.removeNativeEntityCascade(entityID, this.removal());
      },
    };
  }

  const sceneOf = (row) => spaceRuntime.getSceneByDescriptor(d.buildNativeRecordSceneDescriptor(row.evidence.wreck));
  const inSpace = () => require("../../gameStore/tableRepository").createTableRepository("in-space", { strict: true });
  const commitCapsuleerDestruction = require("../capsuleerRecovery/nativeCommit").createNativeDestructionCommit({
    live: (row) => sceneOf(row)?.getEntityByID(row.sourceEntityID),
    stored: (row) => nativeNpcStore.getNativeEntity(row.sourceEntityID),
    remove(row) {
      const scene = sceneOf(row);
      if (!scene?.getEntityByID(row.sourceEntityID)) return true;
      return spaceRuntime.removeDynamicEntity(scene.sceneDescriptor || row.systemID, row.sourceEntityID,
        { allowSessionOwned: false, terminalDestructionEffectID: DESTRUCTION_EFFECT_EXPLOSION,
          capsuleerRemoval: "combat", capsuleerOutcomeID: row.id }).success === true;
    },
    wreck(row) {
      const prior = nativeNpcStore.getNativeWreck(row.evidence.wreckID);
      if (prior?.capsuleerOutcomeID && prior.capsuleerOutcomeID !== row.id) throw Error("CAPSULEER_WRECK_OWNER_COLLISION");
      const repository = inSpace();
      repository.setTransientPath("npcWrecks", `/wrecks/${row.evidence.wreckID}`, false);
      if (!nativeNpcStore.upsertNativeWreck({ ...row.evidence.wreck, transient: false, capsuleerOutcomeID: row.id }, { force: true }).success) return false;
      for (const item of row.evidence.wreckItems) {
        repository.setTransientPath("npcWreckItems", `/items/${item.wreckItemID}`, false);
        if (!nativeNpcStore.upsertNativeWreckItem({ ...item, transient: false }, { force: true }).success) return false;
      }
      return true;
    },
    dropHull: (row) => nativeNpcStore.removeNativeEntityCascade(row.sourceEntityID,
      { capsuleerRemoval: "combat", capsuleerOutcomeID: row.id }).success === true,
    flush: () => inSpace()
      .flushTablesSync(["npcEntities", "npcModules", "npcCargo", "npcRuntimeControllers", "npcWrecks", "npcWreckItems"]).success === true,
  });

  return { acceptIssuedDeath, addNativeWreckItem, beginDeath, commitCapsuleerDestruction, completeManifest,
    isAuthoredVictory, noteMissionLoot, ownsRetirement };
}

module.exports = { create };
