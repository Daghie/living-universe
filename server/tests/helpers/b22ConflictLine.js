"use strict";

// Shared b22 B1 harness: the real conflict runtime and the real mission-journey mover over a line of twelve
// systems (the livingConflictTravel.test.js harness, parameterised). Nothing is observed, so every leg runs
// on the mover's own clocks. `transitMs` is the per-jump transit, `legMs` the per-leg crossing estimate.

const path = require("path");

const conflict = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingConflictRuntime"));
const kernel = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingRoamingKernel"));
const recovery = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingFlightConflictRecovery"));
const assignments = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingFlightAssignments"));
const { createMissionTravel } = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingMissionTravel"));

const SYSTEMS = 12;
// Station s*100 in each system; the gate in s that leads to t is s*1000+t.
const anchor = (itemID, kind, extra = {}) => ({
  itemID, kind, radius: 0, position: { x: itemID * 1_000, y: 0, z: 0 }, ...extra,
});
const gatesOf = (systemID) => [systemID - 1, systemID + 1]
  .filter((target) => target >= 1 && target <= SYSTEMS)
  .map((target) => anchor(systemID * 1_000 + target, "stargate", { destinationSolarSystemID: target }));
const line = (source, target) => {
  const step = Math.sign(target - source);
  return Array.from({ length: Math.abs(target - source) + 1 }, (_, index) => source + (index * step));
};
const LINE_ROUTE = {
  routeID: "line",
  kind: "transit",
  systemIDs: line(1, SYSTEMS),
  endpointStationIDs: [100, SYSTEMS * 100],
  edges: line(1, SYSTEMS - 1).map((systemID) => ({
    sourceSystemID: systemID,
    destinationSystemID: systemID + 1,
    sourceGateID: systemID * 1_000 + systemID + 1,
    destinationGateID: (systemID + 1) * 1_000 + systemID,
  })),
};
const graph = new Map(line(1, SYSTEMS).map((systemID) => [
  systemID, [systemID - 1, systemID + 1].filter((next) => next >= 1 && next <= SYSTEMS),
]));

function world(rows, { transitMs = 5_000, legMs = 10_000, journeyTiming = true } = {}) {
  const state = { createdAtMs: 1_000, flights: {}, actors: {} };
  const escapes = [];   // calls of the mover's escape ladder, per phase of the held trip's encounter
  const marks = {};   // dirty marks per flight, for the perf/persistence rows
  for (const [flightID, family, systemID, extra] of rows) {
    state.actors[flightID] = { actorID: flightID, role: family };
    state.flights[flightID] = {
      flightID, family, actorIDs: [flightID], routeID: "line",
      homeCorporationID: family === "pirate" ? 1000134 : 1000035,
      currentSystemID: systemID, currentNodeIndex: systemID - 1, direction: 1,
      phase: "docked", nextTransitionAtMs: 0, ...(extra || {}),
    };
  }
  const travel = createMissionTravel({
    worldData: {
      getStaticSceneForSystem: (systemID) => [anchor(systemID * 100, "station"), ...gatesOf(systemID)],
      getStargatesForSystem: gatesOf,
      getStationsForSystem: (systemID) => [{ stationID: systemID * 100 }],
      getStationByID: (stationID) => (stationID % 100 === 0 ? { stationID } : null),
    },
    marketTopology: { getShortestPath: line },
    getState: () => state,
    getRoute: (routeID) => (routeID === "line" ? LINE_ROUTE : undefined),
    getGate: (source, target) => gatesOf(source)
      .find((gate) => gate.destinationSolarSystemID === target) || null,
    getSceneAnchor: () => null,
    getSpaceRuntime: () => ({ scenes: new Map() }),
    getFlightActors: (flight) => flight.actorIDs.map((actorID) => state.actors[actorID]),
    getLiveEntities: () => [],
    handleLoss: () => {},
    getEconomy: () => ({}),
    roamingKernel: kernel,
    mark: (flight) => { marks[flight.flightID] = (marks[flight.flightID] || 0) + 1; }, markRoaming: () => {}, sync: () => {}, schedule: () => {},
    cleanup: (flight) => { flight.materialized = false; },
    cleanupEntity: () => {}, canMaterialize: () => false, adopt: () => false,
    pinned: () => false, landed: () => true, nearTarget: () => false, approach: () => false,
    observed: () => false, warp: () => false, tickWarp: () => false,
    escape: (_runtime, flight, now) => { escapes.push({ flightID: flight.flightID, now,
      phase: state.encounters && state.encounters[flight.encounterID] && state.encounters[flight.encounterID].phase }); return false; },
    encounterActive: (flight) => Boolean(state.encounters && state.encounters[flight.encounterID] &&
      state.encounters[flight.encounterID].phase === "active"),
    transitMs: () => transitMs, estimate: () => legMs,
  });
  const recalled = [];
  const teleported = [];
  // What the runtime's finalizer does with each participant it has not released.
  const port = {
    cleanupPhysicalFlight: () => {}, getRoute: () => LINE_ROUTE, getState: () => state,
    getReplacementMs: () => 60_000, syncActorSystem: () => {}, markFlightDirty: () => {},
    returnMissionHome: (flightID, ownerID, atMs) => travel.journeys.returnHome(flightID, ownerID, atMs),
    authorities: { handlesOwnConflictLoss: () => false },
  };
  const adapters = {
    config: {
      livingConflictEnabled: true,
      livingUniverseOffGridActivityTimeMultiplier: 1,
      livingConflictEncounterDurationSeconds: 60,
    },
    isFlightEligible: () => true,
    isLossEligibleActor: () => false,
    gateGraph: graph,
    ...(journeyTiming ? { estimateJourneyTiming: (flight) => travel.journeys.timing(flight) } : {}),
    isLegacyAttacker: (flight) => flight.raider === true,
    isWingSupplied: () => true,
    huntingGroundKey: () => "g",
    permitsTarget: () => true,
    allowLegacyScheduling: false,
    moveFlightToSystem: (flight) => teleported.push(flight.flightID),
    dispatchWing: (flight, { encounterID, side, destination }, nowMs) => travel.journeys.assign(
      flight.flightID,
      { ownerID: encounterID, kind: side === "attacker" ? "conflict_attack" : "conflict_reinforcement", destination },
      nowMs,
    ),
    recallWing: (flight, encounterID, nowMs) => {
      recalled.push(flight.flightID);
      travel.journeys.returnHome(flight.flightID, encounterID, nowMs);
    },
    fightDestination: (fight) => travel.responseDestination(fight),
    finalizeEncounter: (encounter, _victims, nowMs) => {
      const released = new Set(encounter.releasedFlightIDs || []);
      for (const flightID of [...encounter.attackerFlightIDs, ...encounter.defenderFlightIDs]) {
        const flight = state.flights[flightID];
        if (flight && !released.has(flightID)) {
          if (assignments.releaseTrip(flight)) continue;   // what the runtime's restore wrapper does first
          recovery.restoreFlightAfterConflict(port, flight, encounter, false, nowMs);
        }
      }
      return {};
    },
  };
  conflict._testing.ensureState(state, 0, adapters.config);
  let clockMs = 0;
  return {
    state, travel, adapters, recalled, teleported, marks, escapes,
    get now() { return clockMs; },
    schedule(options = {}) {
      return conflict.scheduleEncounter(state, clockMs, adapters, { legacy: true, ...options });
    },
    // One second at a time: every flight on a journey ticks its mover, then the engine.
    advance(untilMs) {
      for (clockMs += 1_000; clockMs <= untilMs; clockMs += 1_000) {
        for (const flight of Object.values(state.flights)) {
          if (flight.missionJourney) travel.journeys.tick({ scenes: new Map() }, flight, clockMs);
        }
        conflict.tick(state, clockMs, adapters);
      }
      clockMs -= 1_000;
    },
    // Until the check holds, or the limit passes.
    advanceUntil(check, limitMs = 600_000) {
      while (!check() && clockMs < limitMs) this.advance(clockMs + 1_000);
      return check();
    },
  };
}

module.exports = { world, conflict, kernel, line, LINE_ROUTE, SYSTEMS };
