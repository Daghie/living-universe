"use strict";

// Captured public agent homebases are scenery, separate from the pilot's
// private mission instances. Their type's agentID dogma attribute supplies the
// supported client's Start Conversation menu (menusvc.OfferStartConversation).
function getStaticEntitiesForSystem(solarSystemID) {
  const agents = require("./agentAuthority");
  const commanderID = require("./bloodStainedStarsCommanders").commanderIDForSystem(solarSystemID);
  if (commanderID) {
    const commander = agents.getAgentByID(commanderID);
    const homebase = commander?.agentInSpace;
    return validPosition(homebase?.position)
      ? [buildAgentShip(commander, homebase, homebase.position, solarSystemID, homebase)]
      : [];
  }
  const dungeons = require("../dungeon/dungeonAuthority");
  const template = dungeons.getTemplateByID("evejs-blood-stained-stars:tevis-homebase");
  const contract = template?.populationHints?.bloodStainedStars;
  if (template?._contentPack?.id !== "evejs.blood-stained-stars" ||
      contract?.role !== "agent-homebase" || contract.version !== 1) return [];
  const agent = agents.getAgentByID(contract.agentID);
  const inSpace = agents.getAgentInSpaceByID(contract.agentID);
  if (!agent || !inSpace || Number(inSpace.solarSystemID) !== Number(solarSystemID) ||
      !validPosition(contract.agentPosition) || !validPosition(contract.origin)) return [];
  const ship = buildAgentShip(agent, inSpace, contract.agentPosition, solarSystemID, contract);
  const props = require("../dungeon/dungeonUniverseSiteService")
    .agentHomebasePorts.describe(template, contract.origin);
  for (const entity of props) {
    entity.itemID = allocateID();
    entity.inSpaceAgentHomebase = true;
    entity.agentHomebaseOwnerID = agent.agentID;
    entity.transient = true;
    entity.persistSpaceState = false;
    // These public objects do not participate in mission-site cleanup.
    for (const key of Object.keys(entity)) if (key.startsWith("dungeon")) delete entity[key];
  }
  return [ship, ...props];
}

function buildAgentShip(agent, inSpace, position, solarSystemID, contract) {
  const { buildRuntimeShipEntity } = require("../../space/runtime/shipEntity");
  const metadata = require("../inventory/itemStore").getItemMetadata(inSpace.typeID);
  const ship = buildRuntimeShipEntity({
    itemID: allocateID(), typeID: inSpace.typeID,
    groupID: metadata.groupID, categoryID: metadata.categoryID,
    itemName: agent.ownerName || agent.name || metadata.name,
    ownerID: agent.agentID, corporationID: agent.corporationID,
    characterID: 0, nativeNpc: true, npcEntityType: "agent",
    position, transient: true,
    // This persistent conversation actor has no combat or bounty owner.
    passiveResourceState: { shieldCapacity: 0, armorHP: 0, structureHP: 0 },
  }, Number(solarSystemID));
  ship.agentID = agent.agentID;
  ship.dunObjectID = contract.agentObjectID || null;
  ship.dunObjectNameID = contract.agentNameID || null;
  ship.inSpaceAgentHomebase = true;
  return ship;
}

function validPosition(position) {
  return position && ["x", "y", "z"].every(axis =>
    position[axis] !== null && position[axis] !== undefined && Number.isFinite(Number(position[axis])));
}

function allocateID() {
  const result = require("../../space/npc/nativeNpcStore").allocateEntityID({ transient: true });
  if (!result.success) throw new Error(result.errorMsg);
  return result.data;
}

module.exports = { getStaticEntitiesForSystem };
