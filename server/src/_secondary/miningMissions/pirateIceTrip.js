"use strict";

// The native ice expedition is the pirate trip's exclusive owner. It never
// borrows an ordinary mission claim or a duty relocation from the ore machine.
function isPirateIceRequest(flight, request) {
  return Boolean(flight?.pirateMining && Number(flight.homeFactionID) > 500005 &&
    Number(request?.factionID) === Number(flight.homeFactionID) &&
    String(request?.resourceFamily || "ice") === "ice" && !flight.missionID && !flight.dutyRelocation);
}
function ownsPirateIceTrip(flight, operation) {
  return Boolean(operation?.pirate === true && operation.resourceFamily === "ice" &&
    isPirateIceRequest(flight, operation));
}
module.exports = { isPirateIceRequest, ownsPirateIceTrip };
