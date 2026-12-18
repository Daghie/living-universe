"use strict";

// Player structures S1 ("a structure is a place"): one lookup for where a
// corp can be. A place is an NPC station (eve.js's worldData.getStationByID)
// or a player structure (worldData.getStructureByID, absent in older eve.js:
// then only stations are places, as before). Callers read stationName and
// solarSystemID off either; a structure's ID goes where a station ID went.

const STATE_UNANCHORED = 1;
const STATE_ANCHORING = 2;
const STATE_ONLINING_VULNERABLE = 102;
const STATE_ANCHOR_VULNERABLE = 115;
const STATE_DEPLOY_VULNERABLE = 116;
// A structure in one of these is not set up (or not yet up) as a place. A
// reinforced structure still counts as usable here (S3: an unsafe base, not an
// unusable place; a destroyed or unanchored one is not usable).
const UNUSABLE_STATES = Object.freeze([
  STATE_UNANCHORED,
  STATE_ANCHORING,
  STATE_ONLINING_VULNERABLE,
  STATE_ANCHOR_VULNERABLE,
  STATE_DEPLOY_VULNERABLE,
]);

// Player structures S3: under attack (reinforced, or vulnerable after a
// reinforcement). The structure is still a place for goods, but not a safe base.
const REINFORCED_STATES = Object.freeze([111, 112, 113, 114]);

const SERVICE = Object.freeze({ docking: 1, fitting: 2, offices: 3, reprocessing: 4, market: 5 });
// Industry services (player structures S2): manufacturing modules 21-24,
// laboratory modules 30-34. A structure offers the role when any is online.
const MANUFACTURING_SERVICES = Object.freeze([21, 22, 23, 24]);
const LABORATORY_SERVICES = Object.freeze([30, 31, 32, 33, 34]);
const SERVICE_ONLINE = 1;
// Industry activities as eve.js's facility payload lists them: 1 manufacturing;
// 3 and 4 research (TE, ME), 5 copying, 8 invention are the research role.
const ROLE_ACTIVITIES = Object.freeze({ manufacturing: Object.freeze([1]), research: Object.freeze([3, 4, 5, 8]) });

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

function servicesOf(record) {
  const states = (record && record.serviceStates) || {};
  const online = (serviceID) => Number(states[String(serviceID)] ?? states[serviceID]) === SERVICE_ONLINE;
  const out = {};
  for (const [name, serviceID] of Object.entries(SERVICE)) out[name] = online(serviceID);
  out.manufacturing = MANUFACTURING_SERVICES.some(online);
  out.laboratory = LABORATORY_SERVICES.some(online);
  return out;
}

function createPlaces({ worldData } = {}) {
  // Read off worldData at each call, as the callers did before: a method set
  // or replaced after this lookup was made is still used.
  const has = (name) => Boolean(worldData && typeof worldData[name] === "function");

  // -> the place, or null. A station keeps every field eve.js's record has.
  function placeByID(id) {
    const wanted = toPositiveInt(id);
    if (!wanted) return null;
    const station = has("getStationByID") ? worldData.getStationByID(wanted) : null;
    if (station) {
      return {
        ...station,
        stationID: toPositiveInt(station.stationID) || wanted,
        stationName: station.stationName || station.itemName || station.name || null,
        solarSystemID: station.solarSystemID,
        regionID: station.regionID,
        isStructure: false,
      };
    }
    let structure = null;
    if (has("getStructureByID")) {
      try {
        structure = worldData.getStructureByID(wanted) || null;
      } catch (_) {
        structure = null;
      }
    }
    if (!structure) return null;
    return {
      stationID: toPositiveInt(structure.structureID) || wanted,
      stationName: structure.name || structure.structureName || structure.itemName || null,
      solarSystemID: structure.solarSystemID,
      constellationID: structure.constellationID,
      regionID: structure.regionID,
      isStructure: true,
      typeID: structure.typeID,
      ownerCorpID: structure.ownerCorpID,
      state: Number(structure.state) || 0,
      destroyed: Boolean(structure.destroyedAt),
      unanchoring: Boolean(structure.unanchoring),
      reinforced: REINFORCED_STATES.includes(Number(structure.state)),
      services: servicesOf(structure),
    };
  }

  return Object.freeze({ placeByID, usable });
}

// A station, or a structure that is standing, set up and has docking and
// offices online. Null (no such place) is not usable.
function usable(place) {
  if (!place) return false;
  if (!place.isStructure) return true;
  if (place.destroyed || place.unanchoring) return false;
  if (UNUSABLE_STATES.includes(Number(place.state))) return false;
  const services = place.services || {};
  return Boolean(services.docking && services.offices);
}

// Player structures S3: "destroyed", "unanchored" (unanchoring, or state
// UNANCHORED) or null for a structure still standing; null for a station.
function structureLoss(place) {
  if (!place || !place.isStructure) return null;
  if (place.destroyed) return "destroyed";
  if (place.unanchoring || Number(place.state) === STATE_UNANCHORED) return "unanchored";
  return null;
}

// Player structures S3: a standing structure under attack (111-114).
function isReinforced(place) {
  return Boolean(place && place.isStructure && !structureLoss(place) && place.reinforced === true);
}

// Player structures S2: whether a place can do a role's work. A station always
// can (research and invention keep the per-activity facility check at the
// callers). A structure needs the role's service online: manufacturing any of
// 21-24, research any of 30-34, refining REPROCESSING (4); trade never. Where
// the caller has eve.js's own facility payload (getFacilityPayloadByID(id,
// null)), its `activities` decide manufacturing and research; with none, the
// structure's serviceStates do. Refining always reads the service (the
// facility payload does not list reprocessing). Roles that need no service
// (mining, combat) are true.
function offersRole(place, role, facility = null) {
  if (!place) return false;
  if (!place.isStructure) return true;
  if (role === "trade") return false;
  const services = place.services || {};
  if (role === "refining") return Boolean(services.reprocessing);
  const wanted = ROLE_ACTIVITIES[role];
  if (!wanted) return true;
  const activities = facility && typeof facility === "object" ? facility.activities : null;
  if (activities && typeof activities === "object") {
    return wanted.some((activityID) => Boolean(activities[activityID] || activities[String(activityID)]));
  }
  return Boolean(role === "manufacturing" ? services.manufacturing : services.laboratory);
}

module.exports = { createPlaces, usable, offersRole, structureLoss, isReinforced, REINFORCED_STATES, UNUSABLE_STATES, SERVICE };
