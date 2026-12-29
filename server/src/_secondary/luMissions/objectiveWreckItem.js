"use strict";

// b23 M-1: the objective item of an LU "recover" combat mission drops in the last wreck of its site and
// the pilot loots it. Stock kill missions do the same while luStockMissionItemInWreckEnabled is on (as
// LU 1.0.2); off = stock: the item goes straight into the cargo hold.
// An item that already lies in a wreck is looked after in both positions (regrantIfWreckGone / noteLooted
// read the saved fields, which missionRuntimeState keeps).

const path = require("path");

const log = () => require(path.join(__dirname, "../../utils/logger"));
const npcStore = () => require(path.join(__dirname, "../../space/npc/nativeNpcStore"));

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

/** missionRuntimeState keeps only named cargo fields; these are ours, kept only when set. */
function savedFields(cargo) {
  return Object.fromEntries(
    ["placedInWreckID", "placedWreckItemID", "placedAtMs", "lootedAtMs", "regrantedAtMs"]
      .map((key) => [key, toPositiveInt(cargo[key])])
      .filter(([, value]) => value > 0));
}

/** LU missions always; stock missions by the switch (read at each site completion). */
function goesIntoWreck(missionRecord) {
  return require(path.join(__dirname, "../../services/agent/missionAuthority")).isLuExternalMissionID(missionRecord.contentID) ||
    require("../../config").luStockMissionItemInWreckEnabled !== false;
}

/**
 * Puts the item in the newest wreck of the mission's dungeon instance that the pilot owns (mission
 * wrecks are owner-only loot), as a wreck row tagged with the mission, so a stale evaluation adopts the
 * row instead of adding a second item. The search for that row comes before the switch: after a crash
 * between the two saves (wreck row, mission) the item may lie in the wreck of a mission that is not marked
 * granted yet, and with the switch turned off stock would grant a second one into the cargo hold.
 * Called only while the item is still ungranted at site completion: one wreck scan per mission.
 * False = no such wreck (or a stock mission with the switch off): stock's cargo grant runs.
 */
function place(characterID, missionRecord, itemSpec, requiredQuantity) {
  const ownerID = toPositiveInt(characterID);
  const instanceID = toPositiveInt(missionRecord && missionRecord.dungeonInstanceID);
  const typeID = toPositiveInt(itemSpec && itemSpec.typeID);
  if (!ownerID || !instanceID || !typeID) return false;
  const store = npcStore();
  const tag = {
    characterID: ownerID,
    agentID: toPositiveInt(missionRecord.agentID),
    missionSequence: toPositiveInt(missionRecord.missionSequence),
  };
  const wrecks = store.listNativeWrecks().filter((wreck) => (
    toPositiveInt(wreck && wreck.dungeonSiteInstanceID) === instanceID &&
    toPositiveInt(wreck && wreck.ownerID) === ownerID
  ));
  if (wrecks.length <= 0) return false;
  const isThisMission = (row) => Boolean(row && row.missionObjective &&
    Object.keys(tag).every((key) => toPositiveInt(row.missionObjective[key]) === tag[key]));
  let placed = null;
  for (const wreck of wrecks) {
    placed = store.listNativeWreckItemsForWreck(wreck.wreckID).find(isThisMission) || null;
    if (placed) break;
  }
  if (!placed) {
    if (!goesIntoWreck(missionRecord)) return false;
    const newest = wrecks.reduce((best, wreck) => {
      const age = Number(wreck.createdAtMs || 0) - Number(best.createdAtMs || 0);
      return age > 0 || (age === 0 && Number(wreck.wreckID) > Number(best.wreckID)) ? wreck : best;
    });
    const result = require(path.join(__dirname, "../../space/npc/nativeNpcWreckService"))
      .addNativeWreckItem(newest.wreckID, typeID, requiredQuantity, { missionObjective: tag });
    if (!result || result.success !== true || !result.data) {
      log().warn(`[Missions] Objective item ${typeID} not placed in wreck ${newest.wreckID} ` +
        `(${result && result.errorMsg}); granting to cargo instead`);
      return false;
    }
    placed = result.data;
  }
  itemSpec.granted = true;
  itemSpec.placedInWreckID = toPositiveInt(placed.wreckID);
  itemSpec.placedWreckItemID = toPositiveInt(placed.wreckItemID);
  itemSpec.placedAtMs = Date.now();
  return true;
}

/**
 * Once placed, the item is the pilot's to loot. Looted (seen here, or reported by noteLooted) means it
 * is theirs: no re-grant if they lose it, as in EVE. A wreck that is gone while the item was never looted
 * (expired or salvaged) re-grants it once to the cargo hold. Two keyed reads per sync until looted; a
 * mission without a placed item returns at the first line. True = re-granted.
 */
function regrantIfWreckGone(characterID, itemSpec, progress, requiredQuantity) {
  const wreckID = toPositiveInt(itemSpec && itemSpec.placedInWreckID);
  if (!wreckID || toPositiveInt(itemSpec.lootedAtMs) || toPositiveInt(itemSpec.regrantedAtMs)) return false;
  if (progress && progress.totalQuantity >= requiredQuantity) {
    itemSpec.lootedAtMs = Date.now();
    return false;
  }
  const store = npcStore();
  if (store.getNativeWreck(wreckID)) {
    const row = store.getNativeWreckItem(itemSpec.placedWreckItemID);
    if (!row || toPositiveInt(row.wreckID) !== wreckID || Math.trunc(Number(row.quantity) || 0) < requiredQuantity) {
      itemSpec.lootedAtMs = Date.now();
    }
    return false;
  }
  const { getActiveShipItem, grantItemsToOwnerLocation, ITEM_FLAGS } =
    require(path.join(__dirname, "../../services/inventory/itemStore"));
  const activeShip = getActiveShipItem(characterID);
  const activeShipID = toPositiveInt(activeShip && activeShip.itemID);
  if (!activeShipID) return false;
  const granted = grantItemsToOwnerLocation(characterID, activeShipID, ITEM_FLAGS.CARGO_HOLD,
    [{ itemType: itemSpec.typeID, quantity: requiredQuantity }]);
  if (!granted || granted.success !== true) return false;
  itemSpec.regrantedAtMs = Date.now();
  log().info(`[Missions] re-granted: wreck gone; objective item ${itemSpec.typeID} x${requiredQuantity} ` +
    `to character ${characterID} cargo (wreck ${wreckID})`);
  require(path.join(__dirname, "../../services/agent/agentMissionRuntime"))
    .notifyMissionInventoryChanges(characterID, (granted.data && granted.data.changes) || []);
  return true;
}

/**
 * Called by the native wreck loot path when a tagged objective row leaves the wreck: records the loot on
 * the mission even when no mission sync runs before the item is lost.
 */
function noteLooted(tag, wreckItemID) {
  const characterID = toPositiveInt(tag && tag.characterID);
  const agentID = toPositiveInt(tag && tag.agentID);
  const lootedRowID = toPositiveInt(wreckItemID);
  if (!characterID || !agentID || !lootedRowID) return false;
  const state = require(path.join(__dirname, "../../services/agent/missionRuntimeState"));
  const isOpen = (mission) => {
    const cargo = mission && mission.cargo;
    return Boolean(cargo) &&
      toPositiveInt(mission.missionSequence) === toPositiveInt(tag.missionSequence) &&
      !toPositiveInt(cargo.lootedAtMs) &&
      (!toPositiveInt(cargo.placedWreckItemID) || toPositiveInt(cargo.placedWreckItemID) === lootedRowID);
  };
  if (!isOpen(state.getMissionRecordSnapshot(characterID, agentID))) return false; // nothing to save
  let noted = false;
  const saved = state.mutateCharacterState(characterID, (characterState) => {
    const mission = characterState.missionsByAgentID[String(agentID)];
    if (!isOpen(mission)) return null;
    mission.cargo.granted = true;
    mission.cargo.lootedAtMs = Date.now();
    noted = true;
    return null;
  });
  return noted && Boolean(saved && saved.success);
}

module.exports = { noteLooted, place, regrantIfWreckGone, savedFields };
