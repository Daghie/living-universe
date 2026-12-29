"use strict";

// LANE A2 (item 87 P1) - the route a corp mover flies.
//
// The mission-journey engine plans a flight from its `routeID`:
// livingMissionJourney.assign() reads d.getRoute(flight.routeID), needs the
// member's current system on that route and takes the journey's home anchor
// from it (getHomeAnchor -> endpointStationIDs). A corp member has no stock
// route book, so each mover gets a synthetic route: the plain shortest gate
// path from its home station to the window's duty system. The route is kept
// only while the flight uses it (the last one per member), and the journey
// saves its own home anchor at assign time; a pruned route only means the
// next assign falls back to the virtual window, never a wrong flight.
//
// The destination anchor is resolved by the travel engine itself
// (getAnchor(systemID, anchorID)): a belt ID from the static scene, a
// station ID from the world. This file never invents an anchor.
//
// SEAM: getRoute(routeID) is what createCorpFlights accepts as deps.getRoute
// (interface v4, A1 60fabfb5) and what the wiring seam passes through; the
// mover also carries the route object itself (mover.corpRoute, v3) so the
// persisted row resolves its anchors on the first tick after a restart.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createCorpRouteBook(deps = {}) {
  const getShortestPath = deps.getShortestPath;
  if (typeof getShortestPath !== "function") throw new TypeError("createCorpRouteBook requires getShortestPath");
  const gateBetween = typeof deps.gateBetween === "function" ? deps.gateBetween : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const byID = new Map();          // routeID -> route
  const byCharacter = new Map();   // characterID -> routeID (the latest)
  let serial = 0;

  function systemsBetween(fromSystemID, toSystemID, given = null) {
    const from = toPositiveInt(fromSystemID, 0);
    const to = toPositiveInt(toSystemID, 0);
    if (!from || !to) return null;
    if (from === to) return [from];
    let path = null;
    try {
      path = given || getShortestPath(from, to);
    } catch (_error) {
      path = null;
    }
    if (!Array.isArray(path) || path.length === 0) return null;
    const systems = path.map((id) => toPositiveInt(id, 0));
    if (systems.some((id) => !id) || systems[0] !== from || systems[systems.length - 1] !== to) return null;
    return systems;
  }

  // { characterID, homeSystemID, homeStationID, dutySystemID, dutyStationID?, systemIDs? } -> route | null.
  // systemIDs: the way already worked out for this trip (C97, a haul); without it the plain gate path.
  function routeFor(request = {}) {
    const characterID = toPositiveInt(request.characterID, 0);
    const systems = systemsBetween(request.homeSystemID, request.dutySystemID, request.systemIDs);
    if (!characterID || !systems) return null;
    const previous = byCharacter.get(characterID);
    if (previous) byID.delete(previous);
    const edges = [];
    if (gateBetween) {
      for (let index = 1; index < systems.length; index += 1) {
        let gate = null;
        try {
          gate = gateBetween(systems[index - 1], systems[index]);
        } catch (_error) {
          gate = null;
        }
        edges.push({ sourceGateID: toPositiveInt(gate && gate.sourceGateID, 0),
          destinationGateID: toPositiveInt(gate && gate.destinationGateID, 0) });
      }
    }
    serial += 1;
    const routeID = `corp_route:${characterID}:${serial}`;
    const route = {
      routeID,
      kind: "corp",
      characterID,
      // getHomeAnchor for a plain route reads endpointStationIDs; both ends are
      // the member's home station, so a re-assign at either end returns home.
      stationID: toPositiveInt(request.homeStationID, 0),
      systemIDs: systems,
      endpointStationIDs: [toPositiveInt(request.homeStationID, 0), toPositiveInt(request.dutyStationID, 0) || null],
      edges,
      direction: 1,
      createdAtMs: now(),
    };
    byID.set(routeID, route);
    byCharacter.set(characterID, routeID);
    return route;
  }

  function getRoute(routeID) {
    return byID.get(String(routeID || "")) || null;
  }

  function forget(characterID) {
    const routeID = byCharacter.get(toPositiveInt(characterID, 0));
    if (!routeID) return;
    byCharacter.delete(toPositiveInt(characterID, 0));
    byID.delete(routeID);
  }

  return Object.freeze({ forget, getRoute, routeFor, size: () => byID.size });
}

module.exports = { createCorpRouteBook };
