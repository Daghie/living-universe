"use strict";

const { TRIGLAVIAN_FACTION_ID, isPochvenSystem } = require("./pochvenPolicy");
const { resolveItemByTypeID } = require("../services/inventory/itemTypeRegistry");

const POCHVEN_NPC_DOCKING_MINIMUM_STANDING = -0.05;
const TITAN_GROUP_ID = 30;
const SUPERCARRIER_GROUP_ID = 659;

function getNpcStationDockingRefusal(characterID, station, ship) {
  if (!station) return null;

  const groupID = Number(ship?.groupID) || resolveItemByTypeID(ship?.typeID)?.groupID;
  if (groupID === TITAN_GROUP_ID || groupID === SUPERCARRIER_GROUP_ID) {
    return {
      success: false,
      errorMsg: "DockingRequestDenied",
      data: { reason: "Supercarriers and titans cannot dock at NPC stations." },
    };
  }

  if (!isPochvenSystem(station.solarSystemID)) {
    return null;
  }

  const { getCharacterEffectiveStanding } = require("../services/character/standingRuntime");
  const { standing } = getCharacterEffectiveStanding(characterID, TRIGLAVIAN_FACTION_ID);
  const roundedStanding = Number(standing.toFixed(2));
  if (roundedStanding >= POCHVEN_NPC_DOCKING_MINIMUM_STANDING) {
    return null;
  }

  return {
    success: false,
    errorMsg: "StandingsRestrictionGeneric",
    data: {
      from_id: TRIGLAVIAN_FACTION_ID,
      to_id: characterID,
      current_standing: roundedStanding,
      required_standing: POCHVEN_NPC_DOCKING_MINIMUM_STANDING,
    },
  };
}

module.exports = { getNpcStationDockingRefusal };
