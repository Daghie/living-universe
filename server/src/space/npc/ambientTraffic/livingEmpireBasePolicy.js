"use strict";
const path = require("path");
const territory = require(path.join(__dirname, "livingEmpireTerritory"));
let affiliations;

// The whole territory rule for a station, and the only one its callers need: the
// system is highsec, the audit gives it to this faction, and the station itself
// flies that faction's flag. It is deliberately stricter than
// `authority.permits`, which answers the same question about a system alone — so
// a caller holding a station asks this and nothing else. Pairing the two reads as
// two independent rules when only one of them can ever refuse.
function stationPermitted(factionID, station, world) {
  if (!station || !(Number(factionID) > 0)) return false;
  const system = world.getSolarSystemByID(station.solarSystemID);
  if (!territory.highsec(system) || territory.owner(system) !== Number(factionID)) return false;
  const stationFactionID = world.getStationFactionID
    ? world.getStationFactionID(station)
    : (affiliations ||= require("./livingUniverseAffiliations")).getStationFactionID(station);
  return Number(stationFactionID) === Number(factionID);
}

function supports(base, corporation, specialty) {
  return base.kind === "headquarters" ||
    Boolean(specialty && (base.specialty || corporation.specialty) === specialty);
}

module.exports = { stationPermitted, supports };
