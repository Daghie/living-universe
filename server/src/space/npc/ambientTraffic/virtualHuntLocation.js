"use strict";

// A virtual crossing only has an observable location during its timed gate
// dwell. Do not interpolate warp coordinates or expose the next destination.
function virtualHuntLocation(flight, now, d) {
  if (flight.materialized || flight.encounterID) return null;
  const j = flight.missionJourney;
  let anchorID = 0;
  if (j) {
    if (j.stage !== "holding" || j.status !== "arrived") return null;
    anchorID = j.destination.anchorID;
  } else if (flight.roamingPhase === "camping") anchorID = flight.roamingGateID;
  else {
    const route = d.route(flight.routeID);
    if (!route) return null;
    if (flight.phase === "duty") anchorID = route.dutyAnchorID;
    else if (flight.phase === "virtual_transit") {
      const travel = flight.virtualTravel;
      if (!travel || now < travel.startedAtMs + Number(travel.gateTransitMs || 0) || now >= travel.arrivesAtMs) return null;
      const edge = route.edges?.[flight.direction > 0 ? flight.currentNodeIndex - 1 : flight.currentNodeIndex];
      anchorID = flight.direction > 0 ? edge?.destinationGateID : edge?.sourceGateID;
    } else return null;
  }
  const anchor = anchorID && d.anchor(flight.currentSystemID, anchorID);
  return anchor?.position ? { anchorID: Number(anchorID), position: anchor.position } : null;
}

module.exports = { virtualHuntLocation };
