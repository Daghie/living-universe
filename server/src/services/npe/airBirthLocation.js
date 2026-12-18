"use strict";

const characters = require("../character/characterState");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");

// The AIR pilot's birth station: the graphs' birth_station_id / birth_system_id, and whether
// the pilot is docked there with their active ship.
function blackboard(characterID, state) {
  const record = characters.getCharacterRecord(characterID);
  const stationID = Number(record?.birthStationID || record?.schoolStationID || state?.encounter?.entry.stationID || record?.homeStationID || 0);
  const station = require("../_shared/stationStaticData").getStationRecord(null, stationID);
  return { birth_station_id: stationID, birth_system_id: Number(station?.solarSystemID || state?.encounter?.entry.systemID || 0) };
}
function atStation(session, state) {
  const characterID = resolveSessionCharacterID(session);
  const record = characters.getCharacterRecord(characterID), ship = characters.getActiveShipRecord(characterID);
  const stationID = blackboard(characterID, state).birth_station_id;
  // The client graphs 678 (retrieval) and 732 (back from mining) require docking at
  // air_station_id; master 716 asks for that station through the public birth_station_id.
  return Boolean(stationID && record && ship?.ownerID === characterID && !session._space
    && Number(session.stationid || session.stationID) === stationID
    && Number(record.stationID) === stationID && Number(ship.locationID) === stationID);
}

module.exports = { blackboard, atStation };
