"use strict";

// Owner selections, issue #257, 3 October 2026. This is an additive operating
// permission, never an HQ replacement, population seed or inventory grant.
const policy = require("./pirateIndustryStations.json");
const employers = require("./factionProductionOwners");

function rejection(row, factionID, world) {
  if (![row.stationID, row.systemID, row.corporationID, factionID].every(id => Number.isSafeInteger(id) && id > 0)) {
    return "INVALID_STATION_SELECTION_ID";
  }
  const employer = employers.getEmployer(row.corporationID);
  if (!employer?.pirate || employer.factionID !== factionID) return "OWNER_NOT_A_FACTION_EMPLOYER";
  const station = world.getStationByID(row.stationID);
  if (!station || Number(station.stationID) !== row.stationID) return "CONVERTED_STATION_MISSING";
  if (Number(station.corporationID || station.ownerID) !== row.corporationID) return "STATION_NOT_OWNED_BY_SELECTED_EMPLOYER";
  const system = world.getSolarSystemByID(row.systemID);
  if (Number(station.solarSystemID) !== row.systemID || Number(system?.solarSystemID) !== row.systemID) {
    return "CONVERTED_SYSTEM_MISMATCH";
  }
  return null;
}

function createPirateIndustryStations({ world, selections = policy, warn = message => require("../../../utils/logger").warn(message) }) {
  const byStation = new Map(), denied = [], warnings = new Set();
  function report(row, factionID, reason) {
    const key = `${factionID}:${row.stationID}:${reason}`;
    if (!warnings.has(key)) {
      warnings.add(key);
      warn(`[PirateIndustryStations] Rejected faction ${factionID}, station ${row.stationID}, employer ${row.corporationID}: ${reason}`);
    }
  }
  for (const faction of selections.factions || []) {
    for (const [field, flag] of [["extraFactories", "pirateFacility"], ["reserveDocks", "pirateReserveDock"]]) {
      for (const row of faction[field] || []) {
        const reason = rejection(row, faction.factionID, world);
        const previous = byStation.get(row.stationID);
        if (reason || (previous && (previous.corporationID !== row.corporationID || previous.factionID !== faction.factionID))) {
          const failure = reason || "CONFLICTING_STATION_SELECTION";
          denied.push({ ...row, factionID: faction.factionID, reason: failure });
          report(row, faction.factionID, failure);
          continue;
        }
        byStation.set(row.stationID, { ...previous, ...row, factionID: faction.factionID, [flag]: true,
          selectedPirateIndustryStation: true, stationSelectionRevision: selections.revision });
      }
    }
  }
  return {
    // Load validates seven addresses, never enumerates the map. Ordinary reads
    // recheck only their physical address so ownership transfers fail closed.
    at(stationID) {
      const row = byStation.get(Number(stationID));
      if (!row) return null;
      const reason = rejection(row, row.factionID, world);
      if (reason) { report(row, row.factionID, reason); return null; }
      const station = world.getStationByID(row.stationID), system = world.getSolarSystemByID(row.systemID);
      return { ...row, stationName: station.stationName, systemName: system.solarSystemName,
        kind: row.pirateFacility ? "factory" : "reserve", ownerCorporationID: row.corporationID,
        permission: "owned", reason: row.pirateFacility ? "SELECTED_EXTRA_FACTORY" : "SELECTED_RESERVE_DOCK" };
    },
    list() { return [...byStation.keys()].map(id => this.at(id)).filter(Boolean); },
    denied,
  };
}

module.exports = { createPirateIndustryStations, policy };
