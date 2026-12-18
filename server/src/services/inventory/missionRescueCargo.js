"use strict";

// Dropping rescue cargo hands it over: TQ moves it to the destination's NPC owner
// (a captured Onslaught run). The ordinary item owners do the move; this only says
// which container takes the handover. It reads the live site, never client input.
function getRescueDestination(session, containerItem) {
  const state = containerItem && containerItem.spaceState;
  if (!state || !["mission_rescue", "mission_delivery"].includes(state.dungeonSiteContentRole)) return null;
  const instance = require("../dungeon/dungeonRuntime").getInstance(state.dungeonSiteInstanceID);
  const template = instance && require("../dungeon/dungeonAuthority").getTemplateByID(instance.templateID);
  const hints = instance && instance.spawnState && instance.spawnState.populationHints || template?.populationHints || {};
  const scene = require("../../space/runtime").getSceneForSession(session);
  const entity = scene && scene.getEntityByID(containerItem.itemID);
  if (state.dungeonSiteContentRole === "mission_delivery") {
    const blood = hints.bloodStainedStars, delivery = blood?.delivery;
    return template?._contentPack?.id === "evejs.blood-stained-stars" && blood?.version === 1 &&
      require("../agent/bloodStainedStars").isMission(blood.missionID) && delivery &&
      entity && delivery.containerKey === entity.dungeonSiteContentKey &&
      Number(instance.ownership?.missionOwnerCharacterID || instance.ownership?.characterID) === Number(session?.characterID) &&
      Number(entity.ownerID) === 500021
      ? { item: containerItem, policy: delivery, instance } : null;
  }
  const policy = hints.rescueObjective;
  return policy && policy.kind === "container_transfer_then_combat" && entity &&
    policy.destinationObjectID === entity.dungeonSourceObjectID ? { item: containerItem, policy, instance } : null;
}

// Project-owned excess policy: accept only the outstanding rescue quantity.
// Eligibility/progression stay with the existing access and source-empty owners.
// Read the same destination rows/flags as processMissionRescueObjective; the
// current item index includes prior pending moves in this synchronous batch.
function limitRescueCargoQuantity(destination, item, requestedQuantity) {
  if (!destination || !item || item.typeID !== destination.policy.typeID) return requestedQuantity;
  if (Number(destination.instance?.spawnState?.rescueObjective?.deliveredAtMs) > 0) return 0;
  const { listContainerItems, ITEM_FLAGS } = require("./itemStore");
  const required = Math.max(0, Math.trunc(Number(destination.policy.quantity) || 0));
  const delivered = listContainerItems(null, destination.item.itemID)
    .filter(row => row.typeID === destination.policy.typeID &&
      (row.flagID === ITEM_FLAGS.CARGO_HOLD || row.flagID === 0 && row.ownerID === destination.item.ownerID))
    .reduce((sum, row) => sum + Math.max(0, Math.trunc(Number(row.quantity) || 0)), 0);
  const requested = requestedQuantity === null || requestedQuantity === undefined
    ? Number(item.singleton) === 1 ? 1 : Math.max(0, Math.trunc(Number(item.stacksize ?? item.quantity) || 0))
    : Math.max(0, Math.trunc(Number(requestedQuantity) || 0));
  return Math.min(requested, Math.max(0, required - delivered));
}

// A scene may observe a move in the item index before its durable fence
// succeeds. Only the inventory owner can confirm those NPC custody rows.
function getDurableDeliveryQuantity(ownerID, containerID, typeID) {
  const rows = require("./itemStore").listContainerItems(ownerID, containerID, 0, [typeID]);
  if (!rows.length) return { success: true, durable: true, quantity: 0 };
  const database = require("../../gameStore");
  const flushed = database.flushTableSync("items");
  if (flushed?.success !== true) return { success: false, durable: false, quantity: 0,
    errorMsg: flushed?.errorMsg || "MISSION_DELIVERY_NOT_DURABLE" };
  let quantity = 0;
  for (const row of rows) {
    const result = database.readPersisted("items", `/${row.itemID}`);
    const durable = result?.success && result.data;
    if (!durable || ["ownerID", "locationID", "flagID", "typeID"].some(key => Number(durable[key]) !== Number(row[key])) ||
        Number(durable.quantity) !== Number(row.quantity)) {
      return { success: false, durable: false, quantity: 0, errorMsg: "MISSION_DELIVERY_CUSTODY_AMBIGUOUS" };
    }
    quantity += Math.max(0, Math.trunc(Number(durable.quantity) || 0));
  }
  return { success: true, durable: true, quantity };
}

module.exports = { getRescueDestination, limitRescueCargoQuantity, getDurableDeliveryQuantity };
