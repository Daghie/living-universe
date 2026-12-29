"use strict";

// 87 lane A P1 composition seam: builds the corp flight runtime (createCorpFlights)
// from the corp member store and the LU runtime's OWN travel ports, and owns its
// scheduler. Switch: playerCorpFlightsEnabled (schema default ON; setting
// `playerCorporations.flights` in config.js). With the switch off, nothing here is
// constructed.
//
// Everything native (scene anchors, gate geometry, warp math, hull spawn/cleanup)
// comes from the LU runtime's port factory (createExternalTravelPorts(owner)), so a
// corp flight flies on the same engine; the CORP ports (corpPorts/corpHulls) spread
// over it and override identity, the LU dirty sets and loss accounting
// (BC1/BC3/BC4/BC6). Every dependency is injectable, so the factory is unit-testable
// without the world.
//
// The owner object below is what createExternalTravelPorts asks for:
//   getState() -> corpFlightRuntime.getState() (BC6: the ETA reads the member's
//     own hull, not the 120 m/s / 20 s / 3 AU fallback);
//   getJourneyPath(source, target, flight, kind) -> a haul flies the corp's way (C97,
//     d.haulWay: playerCorpHaulRoutes journeyWay), everything else the plain topology
//     (a corp route needs no faction permissions; the engine's checkedPath still
//     proves each gate both ways);
//   validateJourneyPath() -> true, with the gate proof in checkedPath;
//   mark/schedule/sync are no-ops here and again in corpPorts (C1: no LU dirty set,
//     no LU deadline queue, no LU ledger).

// The named modApi boundary (modApi.test): the engine domains are read inside
// the factory, never required by path from here.
const modApi = require("../../modApi");

// BC6 fitted ship fields from the member's active hull. The modules/skills of the
// physical fitting are not read here (they live in the item store); the hull type
// alone already gives the right align/warp instead of the fallback hull.
function memberFittedShip(member) {
  const hullID = member && member.activeHullID;
  const hull = hullID ? (member.hangar || []).find(entry => entry.hullID === hullID) || null : null;
  if (!hull) return null;
  return { shipTypeID: Number(hull.typeID) || 0, modules: [], skills: null };
}

function createCorpFlightRuntime(d) {
  if (!d || !d.store) throw new TypeError("createCorpFlightRuntime requires store");
  if (typeof d.externalPorts !== "function") throw new TypeError("createCorpFlightRuntime requires externalPorts(owner)");
  const store = d.store;
  const now = typeof d.now === "function" ? d.now : () => Date.now();
  const fittedShipOf = typeof d.fittedShipOf === "function" ? d.fittedShipOf : memberFittedShip;
  let flights = null;
  const owner = {
    getState: () => (flights ? flights.getState() : { actors: {} }),
    getJourneyPath: (source, target, flight, kind) => (typeof d.haulWay === "function" && d.haulWay(source, target, flight, kind)) ||
      pathOf(source, target) || [],
    validateJourneyPath: () => true,
    mark() {},
    schedule() {},
    sync() {},
  };
  // The corp hull port set wraps cleanup/cleanupEntity/getStoredHull and needs the
  // RUNTIME's native owners: take them from the same external port object the
  // travel gets (an injected d.cleanup wins for tests).
  const ownerPorts = d.externalPorts(owner);
  // Plain topology by default: the LU port object owns the real market topology.
  const pathOf = typeof d.pathOf === "function" ? d.pathOf
    : ownerPorts.marketTopology && typeof ownerPorts.marketTopology.getShortestPath === "function"
      ? (source, target) => ownerPorts.marketTopology.getShortestPath(source, target) || []
      : (source, target) => [source, target];
  flights = modApi.corpFlights.createCorpFlights({
    createTravel: typeof d.createTravel === "function" ? d.createTravel : modApi.livingMissionTravel.createMissionTravel,
    ownerPorts,
    getMember: id => store.getMember(id),
    // v4: routeID -> corp route (A2 plugs playerCorpFlightRoutes.getRoute here).
    getRoute: d.getRoute,
    readRow: id => store.getSimulation(id),
    // F6: corpFlights.saveFlight re-reads + merges before this whole-row write.
    saveRow: row => store.saveSimulation(row),
    identity: {
      actorOf: member => modApi.corpHulls.corpActorShape(member, fittedShipOf(member)),
      fittedShipOf,
      profileOf: d.profileOf,
      hullOwnerOf: d.hullOwnerOf,
      hullNameOf: d.hullNameOf,
    },
    onHullLost: d.onHullLost,
    onTicked: d.onTicked,
    onPassEnd: d.onPassEnd,
    passBudgetMs: d.passBudgetMs,
    perfNow: d.perfNow,
    getStoredHull: d.getStoredHull || ownerPorts.getStoredHull,
    cleanup: d.cleanup || ownerPorts.cleanup,
    cleanupEntity: d.cleanupEntity || ownerPorts.cleanupEntity,
    profile: d.profileOf,
    runtime: d.runtime || ownerPorts.getSpaceRuntime,
    now,
    log: d.log,
    schedulerFloorMs: d.schedulerFloorMs,
    limitPerSystem: d.limitPerSystem,
    heldOnGrid: d.heldOnGrid,
  });
  return {
    flights,
    status: () => flights.status(),
    start() { flights.start(); return true; },
    stop() { flights.stop(); },
  };
}

module.exports = { createCorpFlightRuntime, memberFittedShip };
