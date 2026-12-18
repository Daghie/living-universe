"use strict";

// Physical owners retain their existing delivery contract. Empire Mining
// Companies own no stations: their exception uses the same current faction
// base authority as materialStations, never a second destination list.
function createMiningDestinationAccess({ employer, access }) {
  return {
    allows(station, corporationID) {
      if (!station || !(Number(corporationID) > 0)) return false;
      if (Number(station.corporationID) === Number(corporationID)) return true;
      const company = employer(Number(corporationID));
      if (!company || company.pirate || company.specialty !== "mining" ||
          Number(station.factionID) !== Number(company.factionID)) return false;
      // One existing station authorization, with no world listing or retained
      // answer. Revoking the base/hosting is visible at the next claim/arrival.
      return access().authorize(company, Number(station.stationID));
    },
  };
}

module.exports = { createMiningDestinationAccess };
