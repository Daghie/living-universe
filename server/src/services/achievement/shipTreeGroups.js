"use strict";

// The ship tree group of a ship type: the client's "ship_class" value (shipgroup.get_ship_class_id).
// Data is built by scripts/DataSync/generate-ship-tree-groups.js from the SDE.
const data = require("./data/shipTreeGroups.json");

function getShipTreeGroupID(typeID, inventoryGroupID = 0) {
  const explicit = data.typeToGroup[String(Number(typeID) || 0)];
  if (explicit) return explicit;
  return data.groupFallback[String(Number(inventoryGroupID) || 0)] || 0;
}

module.exports = { getShipTreeGroupID };
