"use strict";

const { defineDoctrine } = require("./doctrineAuthoring");
const PROFILE_ID = "lu_ship_fetch_capsule_v1";
let doctrine;
function getShipFetchDoctrines() {
  doctrine ||= defineDoctrine({ doctrineID: PROFILE_ID, role: "shuttle",
    equipmentBand: "civilian", hull: "Capsule", modules: [] });
  return [doctrine];
}
function getShipFetchGeneratedRows(table) {
  if (table === "npcBehaviorProfiles") return [{ behaviorProfileID: PROFILE_ID,
    name: "Pilot fetching a replacement", autoAggro: false, autoAggroTargetClasses: [],
    movementMode: "hold", returnToHomeWhenIdle: false, thinkIntervalMs: 2000 }];
  const [fit] = getShipFetchDoctrines();
  if (table === "npcProfiles") return [{ profileID: PROFILE_ID, name: "Capsule",
    entityType: "npc", shipTypeID: fit.shipTypeID, presentationTypeID: fit.shipTypeID,
    hardwareFamily: "governedDoctrine", behaviorProfileID: PROFILE_ID, loadoutID: PROFILE_ID,
    bounty: 0, bountyAuthored: true, shipNameTemplate: "Capsule" }];
  if (table === "npcLoadouts") return [{ loadoutID: PROFILE_ID, name: "Capsule",
    modules: [], charges: [], droneBay: [], defenseFlights: [],
    governance: { enabled: true, doctrineID: fit.doctrineID, role: fit.role,
      equipmentBand: fit.equipmentBand, strictFitValidation: true, pilotSkills: fit.pilotSkills } }];
  return [];
}
module.exports = { PROFILE_ID, getShipFetchDoctrines, getShipFetchGeneratedRows };
