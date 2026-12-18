"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "../../../services/corporation/empireEmployers"));
function arrivalStation(catalog, flight, stationID, access = null) {
  // Pirate allocation has no empireTerritoryRevision. The legacy system hub
  // fallback can therefore replace a real pirate berth with another owner's
  // station. Preserve the physical address; custody grants no station rights.
  if (require("./factionProductionOwners").getEmployer(flight.homeCorporationID)?.pirate) {
    const station = catalog.getStation(stationID);
    return Number(station?.systemID) === Number(flight.currentSystemID) ? station : null;
  }
  if (!flight.empireTerritoryRevision) return catalog.getStationForSystem(flight.currentSystemID) || catalog.getStation(stationID);
  const employer = employers.getEmployer(flight.homeCorporationID);
  const station = catalog.getStation(stationID);
  if (employer?.specialty !== "mining" || Number(station?.systemID) !== Number(flight.currentSystemID)) return null;
  access ||= require(path.join(__dirname, "livingCorporationStock")).getDefaultCorporationStockLedger().factionAccess;
  return access.authorize(employer, Number(stationID)) ? station : null;
}
module.exports = { arrivalStation };
