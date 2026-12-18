"use strict";

const { listControllersForScene } = require("../../space/npc/npcRegistry");
const { canEntitiesInteractLocally } = require("../../space/destiny/identity/interactionScope");
const { isCapsuleTypeID } = require("../inventory/itemStore");

const GROUP_POLICE_DRONE = 182;
const GROUP_CONCORD_DRONE = 301;
// CONCORD SWAT uses the faction police group in the client type table.
const CONCORD_SWAT_TYPE_IDS = new Set([10035, 10036, 11126]);

function getShipChangePursuitError(scene, ship, operation) {
  if (!scene || !ship) return null;

  let factionPolicePursuit = false;
  for (const controller of listControllersForScene(scene)) {
    if (controller.controllerPaused) continue;

    const order = controller.manualOrder;
    const targetID = order
      ? order.type === "attack" && order.allowWeapons !== false && order.targetID
      : controller.currentTargetID;
    if (Number(targetID) !== Number(ship.itemID)) continue;
    if (order?.allowPodKill === false && isCapsuleTypeID(ship.typeID)) continue;

    const officer = scene.getEntityByID(controller.entityID);
    if (!officer?.nativeNpc || !canEntitiesInteractLocally(officer, ship)) continue;

    const groupID = Number(officer.groupID);
    if (groupID === GROUP_CONCORD_DRONE || CONCORD_SWAT_TYPE_IDS.has(Number(officer.typeID))) {
      return { success: false, errorMsg: "CONCORD_PURSUIT_ACTIVE" };
    }
    if (groupID === GROUP_POLICE_DRONE) factionPolicePursuit = true;
  }

  return operation === "board" && factionPolicePursuit
    ? { success: false, errorMsg: "FACTION_POLICE_PURSUIT_ACTIVE" }
    : null;
}

module.exports = { getShipChangePursuitError };
