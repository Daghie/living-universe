"use strict";

// Arrival is decided by the existing journey machine after its real station
// leg. Dock before custody changes, keep the travel owner, and depart from this
// station on its next leg. No position, cargo, route or station is invented here.
function createMiningStationDock(d) {
  return function arrive(runtime, flight, anchor) {
    const journey = flight.missionJourney;
    // A station grid can also host a reserved miner with no mining delivery.
    // The manifest survives custody/stock settlement, keeping that unload docked.
    if (flight.family !== "miner" || !flight.miningManifest || journey?.status !== "arrived" || journey.stage !== "holding" ||
        !(anchor?.kind === "station" || Number(anchor?.stationID) > 0) ||
        Number(anchor.itemID || anchor.stationID) !== Number(journey.destination?.anchorID) ||
        Number(flight.currentSystemID) !== Number(journey.destination?.systemID)) return false;
    if (flight.phase !== "docked" || flight.materialized) {
      d.capture(runtime, flight);
      d.cleanup(flight);
      flight.phase = "docked";
      flight.virtualTravel = null;
    }
    if (Number(journey.origin?.itemID) !== Number(anchor.itemID)) journey.origin = JSON.parse(JSON.stringify(anchor));
    return true;
  };
}

const canUnload = flight => flight?.phase === "docked" && !flight.materialized;
module.exports = { createMiningStationDock, canUnload };
