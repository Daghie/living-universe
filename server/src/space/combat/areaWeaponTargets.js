"use strict";

const path = require("path");
const { toInt } = require("../../common/numbers");
const {
  isCargoContainerInventoryItem,
} = require(path.join(__dirname, "../../services/inventory/itemStore"));
const {
  isMissionCargoContainerState,
} = require(path.join(__dirname, "../../services/inventory/materializedMissionCargoContainer"));

const GROUP_WRECK = 186;
// Spawn and Mission Container: site and mission cans.
const SITE_CAN_GROUP_IDS = new Set([306, 952]);
const INCURSION_STRUCTURE_ROLES = new Set(["incursion_mtac_factory", "incursion_control"]);

// Retail smartbombs leave wrecks alone, NPC and player wrecks alike. The
// server spares cans by the same rule, among the Balls of kind "container":
// - cargo, secure, audit-log and freight containers (jetcans among them);
// - a salvaged wreck's leftover container, which keeps its wreck group;
// - site and mission cans: spawn and mission containers (loot, hacking,
//   objective and delivery cans, and GM debris cans);
// - fetch and rescue objectives, which keep their native hull's group.
// The Incursion structures that sit in the Spawn Container group are hit,
// as are scatter containers and everything else with health, drones and
// deployables included.
function isSparedByAreaWeapons(entity) {
  if (entity.kind === "wreck") return true;
  if (entity.kind !== "container") return false;
  const groupID = toInt(entity.groupID, 0);
  const role = entity.dungeonSiteContentRole;
  if (isCargoContainerInventoryItem(entity) || groupID === GROUP_WRECK) return true;
  if (INCURSION_STRUCTURE_ROLES.has(role)) return false;
  return SITE_CAN_GROUP_IDS.has(groupID) || isMissionCargoContainerState(entity);
}

module.exports = { isSparedByAreaWeapons };
