"use strict";

// Living Universe add-on on stock droneDogma: a native NPC that controls drones
// (a mining pilot's hull) has no inventory row, stored fit or character. Its
// hull, fitted items and skills are read off the live entity instead.
const { toInt } = require("../../common/numbers");

// null for every other controller, so stock's own reads stay in force.
function npcDroneController(controllerEntity, shipID, ownerID) {
  if (!controllerEntity || controllerEntity.nativeNpc !== true) {
    return null;
  }
  const fittedItems = Array.isArray(controllerEntity.fittedItems)
    ? controllerEntity.fittedItems
    : null;
  return {
    // Added to stock's cache key: an NPC's modules are not item rows, so no
    // location version moves when they change.
    fitKey: "#" + (fittedItems || [])
      .map((item) => `${toInt(item && item.itemID, 0)}:${toInt(item && item.flagID, 0)}:${toInt(item && item.typeID, 0)}`)
      .join("|"),
    shipItem: {
      itemID: shipID,
      typeID: toInt(controllerEntity.typeID, 0),
      groupID: toInt(controllerEntity.groupID, 0),
      categoryID: toInt(controllerEntity.categoryID, 6),
      itemName: String(controllerEntity.itemName || "NPC drone controller"),
      ownerID,
    },
    fittedItems,
    skillMap: controllerEntity.skillMap instanceof Map ? controllerEntity.skillMap : null,
  };
}

module.exports = { npcDroneController };
