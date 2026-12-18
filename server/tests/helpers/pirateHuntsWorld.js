"use strict";
const { createPirateHunts } = require("../../src/space/npc/ambientTraffic/livingPirateHunts");

// Every seam this module reaches is injected, so the fast lane covers it without reference data,
// a scene, a game store or the dungeon site service.
function pirateHuntsWorld({ systemID = 1 } = {}) {
  const prey = { actorID: "prey-pilot", shipTypeID: 1, corporationID: 40, liveEntityID: 0 };
  const hunter = { actorID: "hunter-pilot", shipTypeID: 2, corporationID: 10, pilot: {} };
  const report = { source: "sighting", certainty: "confirmed", observerFlightID: "scout",
    observedAtMs: 1, expiresAtMs: 600000, targetID: 99, targetActorID: "prey-pilot",
    targetFlightID: "prey", systemID, typeID: 1,
    location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } };
  const state = {
    metrics: {},
    actors: { "prey-pilot": prey, "hunter-pilot": hunter },
    flights: {
      scout: { flightID: "scout", family: "pirate", currentSystemID: systemID,
        actorIDs: ["hunter-pilot"], entityIDs: [], huntReport: { ...report } },
      prey: { flightID: "prey", family: "hauler", currentSystemID: systemID,
        actorIDs: ["prey-pilot"], entityIDs: [] },
    },
  };
  const orders = new Map();
  const anchors = [{ itemID: 500, kind: "stargate", position: { x: 0, y: 0, z: 0 },
    destinationSolarSystemID: 2 }];
  const seams = {
    getCorporationAffiliation: id => ({ factionID: id === 10 ? 500012 : 500001 }),
    runtime: {
      journeys: {
        pathTo: (from, to) => (from === to ? [from] : [from, to]),
        assign(id, spec) {
          const f = state.flights[id];
          if (f.missionJourney) return { success: false };
          f.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, status: "outbound",
            home: { systemID: f.currentSystemID }, destination: spec.destination, casualties: [] };
          return { success: true };
        },
        divert: () => ({ success: true }),
        returnHome(id) { state.flights[id].missionJourney.pending = { returning: true }; return { success: true }; },
      },
      machines: {
        getCorporationStockLedger: () => ({ deployments: { getIssue: () => null } }),
        isFlightAssignmentSupplied: () => true,
        isFlightPinnedByCombat: () => false,
        followFlightHuntGate: () => true,
      },
      persistence: { markFlightDirty() {} },
      plan: { getRouteDefinition: () => null },
      pass: { open: () => ({ livingState: state }) },
    },
    world: {
      getStaticSceneForSystem: () => anchors,
      getStargatesForSystem: () => anchors,
      getStationByID: () => null,
    },
    policy: { isHuntingGround: id => Number(id) > 0 },
    hunterIntel: { canSee: () => false, fresh: () => [], clear() {} },
    registry: { getControllerByEntityID: () => null },
    equipment: { points: () => [], isPoint: () => false },
    orders: { enable() {}, reset() {}, set: (f, order) => orders.set(f.flightID, order),
      get: () => null },
    deployments: { permitsHunt: () => true },
    sites: { listLowsecMiningSites: () => [] },
    npcEquipment: { resolveNpcHostileModuleDefinition: () => null },
    transition: { promote() {} },
    log: { info() {}, warn() {} },
  };
  const space = { scenes: new Map() };
  return { state, prey, report, orders, seams, space,
    hunts: createPirateHunts(seams),
    tick(hunts, nowMs) { hunts.tick({ runtime: space, nowMs, pass: new Map([["livingState", state]]) }); } };
}

module.exports = { pirateHuntsWorld };
