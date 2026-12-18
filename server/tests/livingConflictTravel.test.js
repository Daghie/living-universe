"use strict";

// The legacy lane's wings fly to their fight. The engine here is the real conflict runtime
// and the mover is the real mission-journey mover, built by createMissionTravel over a
// line of twelve systems, so the roam it parks and restores is the production code too.
// Nothing is observed, so every leg runs on the mover's clocks, as it does off-grid.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const conflict = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingConflictRuntime"));
const kernel = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingRoamingKernel"));
const recovery = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingFlightConflictRecovery"));
const { createMissionTravel } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingMissionTravel"));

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

function world(rows) {
  const state = { createdAtMs: 1_000, flights: {}, actors: {} };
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
    mark: () => {}, markRoaming: () => {}, sync: () => {}, schedule: () => {},
    cleanup: (flight) => { flight.materialized = false; },
    cleanupEntity: () => {}, canMaterialize: () => false, adopt: () => false,
    pinned: () => false, landed: () => true, nearTarget: () => false, approach: () => false,
    observed: () => false, warp: () => false, tickWarp: () => false,
    transitMs: () => 5_000, estimate: () => 10_000,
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
          recovery.restoreFlightAfterConflict(port, flight, encounter, false, nowMs);
        }
      }
      return {};
    },
  };
  conflict._testing.ensureState(state, 0, adapters.config);
  let clockMs = 0;
  return {
    state, travel, adapters, recalled, teleported,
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

const RAIDER = { raider: true };

test("attacker wings fly a real route to the fight, which starts when they arrive", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3]]);
  const encounter = w.schedule();
  const { raider, miner } = w.state.flights;
  assert.equal(encounter.wingsTravel, true);
  assert.equal(raider.missionJourney.ownerID, encounter.encounterID);
  assert.equal(raider.missionJourney.kind, "conflict_attack");
  assert.deepEqual(raider.missionJourney.systemIDs, [1, 2, 3], "a gate route to the target");
  assert.equal(encounter.targetAnchorID, raider.missionJourney.destination.anchorID,
    "the wing flies to the anchor the fight will spawn at");
  assert.equal(miner.missionJourney, undefined, "the threatened defender stays at its work");

  const seen = new Set();
  w.advanceUntil(() => {
    seen.add(raider.currentSystemID);
    return encounter.phase !== "staging";
  });
  assert.ok(w.now > encounter.startsAtMs,
    "the estimate passed with the wing still on its way, and the fight waited for it");
  assert.equal(encounter.phase, "active");
  assert.deepEqual([...seen].sort(), [1, 2, 3], "it passed through every system on the way");
  assert.equal(raider.currentSystemID, 3);
  assert.equal(raider.missionJourney.status, "arrived");
  assert.deepEqual(w.teleported, [], "no wing is moved into the target system");
});

test("a picked roaming raider's roam pauses for the fight and resumes after it", () => {
  const w = world([
    ["raider", "pirate", 2, { ...RAIDER, phase: "virtual_transit", roamingGroupID: "roaming_raider" }],
    ["miner", "miner", 5],
  ]);
  const roaming = kernel.ensureState(kernel.createState({ seed: "travel", createdAtMs: 0 }), 0);
  kernel.upsertTaskGroup(roaming, { groupID: "roaming_raider", factionKey: "pirate", systemIDs: LINE_ROUTE.systemIDs }, 0);
  w.state.roamingConflict = roaming;
  const { raider } = w.state.flights;
  raider.roamingPhase = roaming.groups.roaming_raider.phase;

  const encounter = w.schedule();
  assert.equal(roaming.groups.roaming_raider, undefined, "the roam is parked, not running");
  assert.equal(raider.roamingGroupID, undefined);
  assert.equal(raider.missionJourney.roaming.groupID, "roaming_raider", "the journey keeps it");

  assert.ok(w.advanceUntil(() => encounter.phase === "active"));
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"), "the fight runs out its window");
  assert.equal(raider.encounterID, null);
  assert.equal(raider.missionJourney.pending.returning, true, "it heads back where it was picked");
  assert.ok(w.advanceUntil(() => !raider.missionJourney, w.now + 600_000));
  assert.equal(raider.currentSystemID, 2);
  assert.equal(raider.roamingGroupID, "roaming_raider", "the roam resumes where it left off");
  assert.equal(roaming.groups.roaming_raider.currentSystemID, 2);
});

test("a roam that cannot resume where the raider ends up is dropped, and the raider stays home", () => {
  const w = world([
    ["raider", "pirate", 2, { ...RAIDER, phase: "virtual_transit", roamingGroupID: "roaming_raider" }],
    ["miner", "miner", 5],
  ]);
  const roaming = kernel.ensureState(kernel.createState({ seed: "travel", createdAtMs: 0 }), 0);
  // A roam over systems the raider's route home does not end in.
  kernel.upsertTaskGroup(roaming, { groupID: "roaming_raider", factionKey: "pirate", systemIDs: [8, 9, 10] }, 0);
  w.state.roamingConflict = roaming;
  const { raider } = w.state.flights;
  const encounter = w.schedule();
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"));
  assert.ok(w.advanceUntil(() => !raider.missionJourney, w.now + 600_000));
  assert.equal(raider.currentSystemID, 2, "home is where it was picked");
  assert.equal(raider.roamingGroupID, undefined);
  assert.equal(roaming.groups.roaming_raider, undefined, "the next reconcile issues a new roam");
});

test("a fight whose attacker is lost on the way is called off, and the wing is not restored", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 4]]);
  const encounter = w.schedule();
  const { raider, miner } = w.state.flights;
  w.advance(12_000);
  assert.equal(raider.currentSystemID, 2, "it is on its way");
  raider.missionJourney.casualties.push("raider");
  w.advance(w.now + 1_000);
  assert.equal(encounter.phase, "resolved");
  assert.equal(encounter.calledOffReason, "attacker-lost");
  assert.equal(raider.phase, "docked", "the mover sent the pilots home for new hulls");
  assert.equal(raider.currentSystemID, 1);
  assert.ok(encounter.releasedFlightIDs.includes("raider"));
  assert.equal(miner.encounterID, null, "the defender is let go");
});

test("a fight whose attacker turns for home is called off as diverted", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 4]]);
  const encounter = w.schedule();
  w.advance(12_000);
  w.travel.journeys.returnHome("raider", encounter.encounterID, w.now);
  w.advance(w.now + 1_000);
  assert.equal(encounter.calledOffReason, "attacker-diverted");
  assert.equal(w.state.flights.raider.encounterID, null);
});

test("a fight whose attackers never arrive is called off at its deadline", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 4]]);
  const encounter = w.schedule();
  const { raider } = w.state.flights;
  assert.ok(encounter.arrivalDeadlineMs >= encounter.startsAtMs + 120_000);
  w.advance(12_000);
  // Held on the way -- tackled, say -- so its next leg never begins.
  raider.missionJourney.stage = "transit";
  raider.missionJourney.dueAtMs = Number.MAX_SAFE_INTEGER;
  w.advance(encounter.arrivalDeadlineMs - 1_000);
  assert.equal(encounter.phase, "staging");
  w.advance(encounter.arrivalDeadlineMs);
  assert.equal(encounter.calledOffReason, "attacker-late");
  assert.equal(raider.missionJourney.pending.returning, true, "it is sent home");
});

test("a defender that left before the attackers arrived calls the fight off, and they go home", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3]]);
  const encounter = w.schedule();
  const { raider, miner } = w.state.flights;
  miner.currentSystemID = 6;
  assert.ok(w.advanceUntil(() => encounter.phase !== "staging"));
  assert.equal(encounter.calledOffReason, "defender-left");
  assert.equal(miner.currentSystemID, 6, "nothing moves the defender back");
  assert.equal(raider.missionJourney.status, "arrived");
  assert.equal(raider.missionJourney.pending.returning, true, "the attackers turn for home");
});

test("reinforcements fly in too, and one still on its way when the attackers arrive is sent home", () => {
  const w = world([
    ["raider", "pirate", 3, RAIDER],
    ["miner", "miner", 4],
    ["near-police", "police", 5],
    ["far-police", "police", 12],
  ]);
  const encounter = w.schedule({
    attackerFlightIDs: ["raider"], defenderFlightIDs: ["miner", "near-police", "far-police"],
  });
  const flights = w.state.flights;
  assert.deepEqual([...encounter.defenderFlightIDs].sort(), ["far-police", "miner", "near-police"]);
  assert.equal(flights["near-police"].missionJourney.kind, "conflict_reinforcement");
  assert.equal(flights["far-police"].missionJourney.kind, "conflict_reinforcement");

  assert.ok(w.advanceUntil(() => encounter.phase !== "staging"));
  assert.equal(encounter.phase, "active");
  assert.deepEqual([...encounter.defenderFlightIDs].sort(), ["miner", "near-police"]);
  assert.deepEqual(encounter.defenderActorIDs.sort(), ["miner", "near-police"]);
  assert.deepEqual(w.recalled, ["far-police"]);
  assert.equal(flights["far-police"].encounterID, null);
  assert.equal(flights["far-police"].missionJourney.pending.returning, true);
  assert.equal(flights["near-police"].currentSystemID, 4, "the near one made it");
});

test("hulls a wing lost on the way are not in the fight", () => {
  const w = world([["raider", "pirate", 1, { ...RAIDER, actorIDs: ["raider", "raider-2"] }], ["miner", "miner", 3]]);
  w.state.actors["raider-2"] = { actorID: "raider-2", role: "pirate" };
  const encounter = w.schedule();
  assert.deepEqual(encounter.attackerActorIDs, ["raider", "raider-2"]);
  w.advance(12_000);
  w.state.flights.raider.missionJourney.casualties.push("raider-2");
  assert.ok(w.advanceUntil(() => encounter.phase !== "staging"));
  assert.equal(encounter.phase, "active", "the rest of the wing still fights");
  assert.deepEqual(encounter.attackerActorIDs, ["raider"]);
});

test("a wing the mover will not take is left out, and with no attacker there is no fight", () => {
  const w = world([
    ["raider", "pirate", 1, { ...RAIDER, routeID: "nowhere" }],
    ["raider-2", "pirate", 2, RAIDER],
    ["miner", "miner", 3],
  ]);
  const encounter = w.schedule({ wingFlightCount: 2 });
  assert.deepEqual(encounter.attackerFlightIDs, ["raider-2"]);
  assert.equal(encounter.attackerFlightID, "raider-2");
  assert.equal(w.state.flights.raider.encounterID, undefined);

  const alone = world([["raider", "pirate", 1, { ...RAIDER, routeID: "nowhere" }], ["miner", "miner", 3]]);
  const before = alone.state.nextEncounterNumber;
  assert.equal(alone.schedule(), null);
  assert.equal(alone.state.nextEncounterNumber, before, "a failed attempt uses no encounter number");
  assert.equal(alone.state.flights.miner.encounterID, undefined);
});
