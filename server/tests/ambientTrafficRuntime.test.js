"use strict";

// Ambient traffic: the convoy that runs Jita to Tama whether or not anybody is
// there to watch it.
//
// The route is a line of systems with a station at each end. A convoy walks it
// one node at a time, and at every node it asks the same question: is there a
// loaded scene with a player in it? If there is, it materializes as real hulls
// that undock, align, warp and jump. If there is not, it advances *virtually* --
// no entities, just a phase and a clock -- which is how one route can be
// simulated across a hundred systems for the price of a timer.
//
// The virtual half is what runs almost all of the time, and until now the only
// thing exercising it was a 40-minute verify suite. `runPass` reaches it only
// after `initializeRoutes` has resolved a route out of the static universe,
// which would put the whole thing behind the world lane; `advanceVirtualPhase`
// takes its definition as an argument, so the fast lane drives it with a
// hand-made one and a `runtime` of null -- which is exactly what "no scene is
// loaded" looks like to this code.
//
// Route definitions built from real static data are checked in the world lane
// at the bottom of the file.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const worldSkip = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const trafficState = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/ambientTrafficState",
));
const runtime = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/ambientTrafficRuntime",
));

const { PHASE, _testing } = runtime;
const T0 = 1_700_000_000_000;

// Three systems in a line, a station at each end. The shape `runPass` builds
// out of the static universe, with the parts these cases do not read left out.
const JITA = 30_000_142;
const PERIMETER = 30_000_144;
const TAMA = 30_002_813;
const ORIGIN_STATION = 60_003_760;
const DESTINATION_STATION = 60_015_068;

function definition() {
  return {
    routeID: "test_route",
    signature: "test-signature",
    systemIDs: [JITA, PERIMETER, TAMA],
    systems: [
      { solarSystemID: JITA, solarSystemName: "Jita" },
      { solarSystemID: PERIMETER, solarSystemName: "Perimeter" },
      { solarSystemID: TAMA, solarSystemName: "Tama" },
    ],
    edges: [
      { sourceSystemID: JITA, destinationSystemID: PERIMETER, sourceGateID: 1_001, destinationGateID: 1_002 },
      { sourceSystemID: PERIMETER, destinationSystemID: TAMA, sourceGateID: 1_003, destinationGateID: 1_004 },
    ],
    endpointStationIDs: [ORIGIN_STATION, DESTINATION_STATION],
    originStation: { itemID: ORIGIN_STATION, solarSystemID: JITA },
    destinationStation: { itemID: DESTINATION_STATION, solarSystemID: TAMA },
    spawnGroupID: 1,
  };
}

function route(overrides = {}) {
  return { ..._testing.buildInitialRouteRecord(definition(), 0, T0), ...overrides };
}

function withConfig(overrides, body) {
  const previous = new Map();
  for (const key of Object.keys(overrides)) {
    previous.set(key, Object.prototype.hasOwnProperty.call(config, key)
      ? config[key]
      : undefined);
    config[key] = overrides[key];
  }
  try {
    return body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
  }
}

// Nothing loaded anywhere: every scene lookup misses, which is the state the
// virtual half exists for.
const NO_SCENES = null;

test("a system list is parsed forgivingly and de-duplicated", () => {
  assert.deepEqual(_testing.parseSystemIDs("30000142,30000144"), [JITA, PERIMETER]);
  assert.deepEqual(_testing.parseSystemIDs(" 30000142 ; 30000144\t30002813 "), [JITA, PERIMETER, TAMA]);
  assert.deepEqual(_testing.parseSystemIDs("30000142,30000142"), [JITA]);
  assert.deepEqual(_testing.parseSystemIDs("30000142,nonsense,-5,0"), [JITA]);
  assert.deepEqual(_testing.parseSystemIDs(""), []);
  assert.deepEqual(_testing.parseSystemIDs(null), []);
});

test("a route needs two systems before the static universe is even consulted", () => {
  // The one route-definition failure that does not need a world to reproduce,
  // and the one an operator hits first.
  withConfig({ ambientTrafficRouteSystemIDs: "30000142" }, () => {
    const result = _testing.resolveConfiguredRouteDefinition();
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "AMBIENT_TRAFFIC_ROUTE_REQUIRES_TWO_SYSTEMS");
  });
});

test("a new route starts docked at the first system, outbound", () => {
  const fresh = _testing.buildInitialRouteRecord(definition(), 0, T0);
  assert.equal(fresh.routeID, "test_route");
  assert.equal(fresh.phase, PHASE.DOCKED);
  assert.equal(fresh.currentNodeIndex, 0);
  assert.equal(fresh.currentSystemID, JITA);
  assert.equal(fresh.direction, 1);
  assert.equal(fresh.materialized, false);
  assert.deepEqual(fresh.entityIDs, []);
});

test("extra convoys are named apart and staggered, so they do not fly as one", () => {
  const second = _testing.buildInitialRouteRecord(definition(), 1, T0);
  const third = _testing.buildInitialRouteRecord(definition(), 2, T0);
  assert.equal(second.routeID, "test_route_2");
  assert.equal(third.routeID, "test_route_3");
  assert.equal(third.nextTransitionAtMs - second.nextTransitionAtMs, 20_000);
});

test("the gate a convoy leaves by depends on which way it is going", () => {
  const outbound = route({ currentNodeIndex: 0, direction: 1 });
  assert.equal(_testing.getOutgoingGateID(definition(), outbound), 1_001);
  assert.equal(_testing.getIncomingGateID(definition(), outbound), 0, "nothing behind it at the start");

  const middle = route({ currentNodeIndex: 1, direction: 1 });
  assert.equal(_testing.getOutgoingGateID(definition(), middle), 1_003);
  assert.equal(_testing.getIncomingGateID(definition(), middle), 1_002);

  // Same node, coming home: it arrived through the far gate and leaves by the
  // near one. Getting this backwards puts a convoy through the gate it just
  // came out of.
  const returning = route({ currentNodeIndex: 1, direction: -1 });
  assert.equal(_testing.getOutgoingGateID(definition(), returning), 1_002);
  assert.equal(_testing.getIncomingGateID(definition(), returning), 1_003);
});

test("only the two ends of the route have a station", () => {
  assert.equal(_testing.getEndpointStationID(definition(), 0), ORIGIN_STATION);
  assert.equal(_testing.getEndpointStationID(definition(), 2), DESTINATION_STATION);
  assert.equal(_testing.getEndpointStationID(definition(), 1), 0);
});

test("with nobody watching, a docked convoy leaves virtually", () => {
  const virtualRoute = route();
  withConfig({ ambientTrafficVirtualTransitSeconds: 15 }, () => {
    _testing.advanceVirtualPhase(NO_SCENES, definition(), virtualRoute, T0);
  });
  assert.equal(virtualRoute.phase, PHASE.VIRTUAL_TRANSIT);
  assert.equal(virtualRoute.currentSystemID, PERIMETER);
  assert.equal(virtualRoute.currentNodeIndex, 1);
  assert.equal(virtualRoute.nextTransitionAtMs, T0 + 15_000);
  assert.equal(virtualRoute.metrics.virtualHops, 1);
  assert.equal(virtualRoute.materialized, false, "no hulls were spawned for an empty system");
});

test("an intermediate system is dwelt in, not passed straight through", () => {
  const virtualRoute = route({ phase: PHASE.VIRTUAL_TRANSIT, currentNodeIndex: 1, currentSystemID: PERIMETER });
  withConfig({ ambientTrafficVirtualSystemDwellSeconds: 20 }, () => {
    _testing.advanceVirtualPhase(NO_SCENES, definition(), virtualRoute, T0);
  });
  assert.equal(virtualRoute.phase, PHASE.VIRTUAL_SYSTEM_DWELL);
  assert.equal(virtualRoute.currentSystemID, PERIMETER, "the dwell happens where it arrived");
  assert.equal(virtualRoute.nextTransitionAtMs, T0 + 20_000);
});

test("arriving at the far end turns the convoy around and docks it", () => {
  const arriving = route({ phase: PHASE.VIRTUAL_TRANSIT, currentNodeIndex: 2, currentSystemID: TAMA });
  withConfig({ ambientTrafficDockedDwellSeconds: 180 }, () => {
    _testing.advanceVirtualPhase(NO_SCENES, definition(), arriving, T0);
  });
  assert.equal(arriving.phase, PHASE.DOCKED);
  assert.equal(arriving.direction, -1);
  assert.equal(arriving.metrics.completedOneWayTrips, 1);
  assert.equal(arriving.nextTransitionAtMs, T0 + 180_000);
});

test("a whole round trip walks the route and comes back", () => {
  // The property that matters is that this terminates where it started facing
  // the way it started, however many nodes the operator configured.
  const trip = route();
  const def = definition();
  const visited = [];
  let now = T0;
  for (let step = 0; step < 20; step += 1) {
    _testing.advanceVirtualPhase(NO_SCENES, def, trip, now);
    visited.push(trip.currentSystemID);
    now = trip.nextTransitionAtMs;
    if (trip.currentNodeIndex === 0 && trip.direction === 1 && step > 0) break;
  }
  assert.deepEqual(
    [...new Set(visited)],
    [PERIMETER, TAMA, JITA],
    "every system on the line was flown through",
  );
  assert.equal(trip.currentNodeIndex, 0);
  assert.equal(trip.direction, 1);
  assert.equal(trip.metrics.completedOneWayTrips, 2, "out and back");
});

test("a convoy told to step off the end of the route reverses instead", () => {
  // Nothing should ask for this, and if something does, walking off the array
  // would leave the convoy in a system with no ID.
  const offEnd = route({ phase: PHASE.VIRTUAL_SYSTEM_DWELL, currentNodeIndex: 2, currentSystemID: TAMA, direction: 1 });
  _testing.advanceToVirtualTransit(definition(), offEnd, T0, "test");
  assert.equal(offEnd.phase, PHASE.DOCKED);
  assert.equal(offEnd.direction, -1);
  assert.equal(offEnd.currentSystemID, TAMA);
});

test("a materialized convoy whose system emptied continues virtually from where it was", () => {
  // The player warped off or logged out. The hulls go, the journey does not:
  // dematerializing mid-flight advances to the next node rather than dropping
  // the convoy or leaving it stuck in a phase nothing will tick.
  const flying = route({
    phase: PHASE.WARPING_TO_GATE,
    currentNodeIndex: 0,
    currentSystemID: JITA,
    materialized: true,
  });
  _testing.dematerializeForEmptyScene(definition(), flying, T0);
  assert.equal(flying.phase, PHASE.VIRTUAL_TRANSIT);
  assert.equal(flying.currentNodeIndex, 1);
  assert.equal(flying.materialized, false);
});

test("emptying out on final approach counts as an arrival, not a lost trip", () => {
  const landing = route({
    phase: PHASE.STATION_ARRIVAL_DWELL,
    currentNodeIndex: 2,
    currentSystemID: TAMA,
    materialized: true,
  });
  _testing.dematerializeForEmptyScene(definition(), landing, T0);
  assert.equal(landing.phase, PHASE.DOCKED);
  assert.equal(landing.direction, -1);
  assert.equal(landing.metrics.completedOneWayTrips, 1);
});

test("a phase with no dematerialization rule falls back to a dwell", () => {
  const odd = route({ phase: PHASE.VIRTUAL_SYSTEM_DWELL, currentNodeIndex: 1, currentSystemID: PERIMETER });
  withConfig({ ambientTrafficVirtualSystemDwellSeconds: 20 }, () => {
    _testing.dematerializeForEmptyScene(definition(), odd, T0);
  });
  assert.equal(odd.phase, PHASE.VIRTUAL_SYSTEM_DWELL);
  assert.equal(odd.nextTransitionAtMs, T0 + 20_000);
});

test("every virtual step is persisted, so a restart resumes the journey", () => {
  const persisted = route({ routeID: "persistence_probe" });
  _testing.advanceVirtualPhase(NO_SCENES, definition(), persisted, T0);
  const stored = trafficState.getRoute("persistence_probe");
  assert.ok(stored, "the route reached the store");
  assert.equal(stored.phase, PHASE.VIRTUAL_TRANSIT);
  assert.equal(stored.currentSystemID, PERIMETER);
  assert.equal(stored.lastTransitionReason, "virtual-station-departure");
});

test("a duration read is clamped to a second, whatever the config says", () => {
  // Every one of these is `Math.max(1000, seconds * 1000)`: a zero would make
  // the phase advance on every tick, which is a convoy teleporting.
  const zeroed = route();
  withConfig({ ambientTrafficVirtualTransitSeconds: 0 }, () => {
    _testing.advanceVirtualPhase(NO_SCENES, definition(), zeroed, T0);
  });
  assert.equal(zeroed.nextTransitionAtMs, T0 + 1_000);

  const negative = route({ phase: PHASE.VIRTUAL_TRANSIT, currentNodeIndex: 2, currentSystemID: TAMA });
  withConfig({ ambientTrafficDockedDwellSeconds: -60 }, () => {
    _testing.advanceVirtualPhase(NO_SCENES, definition(), negative, T0);
  });
  assert.equal(negative.nextTransitionAtMs, T0 + 1_000);
});

test("an undock is not finished before its minimum, however far the hull got", () => {
  // Both halves have to hold or a hauler warps out of the undock tube before
  // the client has drawn it leaving.
  const undocking = route({
    phase: PHASE.STATION_DEPARTURE,
    leadEntityID: 5_001,
    entityIDs: [5_001],
    poweredUndock: {
      startedAtMs: T0,
      origin: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      minimumDurationMs: 15_000,
      maximumDurationMs: 45_000,
      clearanceMeters: 5_000,
    },
  });
  const scene = {
    systemID: JITA,
    sessions: new Map([[1, {}]]),
    getEntityByID: () => ({ itemID: 5_001, position: { x: 50_000, y: 0, z: 0 } }),
  };
  const fakeRuntime = { scenes: new Map([[JITA, scene]]) };

  assert.equal(
    _testing.hasPoweredUndockCleared(fakeRuntime, undocking, T0 + 5_000), false,
    "well clear, but not for long enough",
  );
  assert.equal(_testing.hasPoweredUndockCleared(fakeRuntime, undocking, T0 + 16_000), true);
});

test("an undock that never gets clear of the station times out", () => {
  const stuck = route({
    phase: PHASE.STATION_DEPARTURE,
    leadEntityID: 5_001,
    entityIDs: [5_001],
    poweredUndock: {
      startedAtMs: T0,
      origin: { x: 0, y: 0, z: 0 },
      direction: { x: 1, y: 0, z: 0 },
      minimumDurationMs: 15_000,
      maximumDurationMs: 45_000,
      clearanceMeters: 5_000,
    },
  });
  const scene = {
    systemID: JITA,
    sessions: new Map([[1, {}]]),
    // Pinned against the station: the hull never reaches its clearance.
    getEntityByID: () => ({ itemID: 5_001, position: { x: 100, y: 0, z: 0 } }),
  };
  const fakeRuntime = { scenes: new Map([[JITA, scene]]) };

  assert.equal(_testing.hasPoweredUndockCleared(fakeRuntime, stuck, T0 + 20_000), false);
  assert.equal(_testing.hasPoweredUndockTimedOut(stuck, T0 + 20_000), false);
  assert.equal(_testing.hasPoweredUndockTimedOut(stuck, T0 + 45_000), true);
  // A route that never started an undock cannot time one out.
  assert.equal(_testing.hasPoweredUndockTimedOut(route(), T0 + 10 * 45_000), false);
});

test("an undock with no lead hull left is treated as cleared, not as stuck", () => {
  // Otherwise a convoy whose lead was destroyed on the undock would sit in
  // STATION_DEPARTURE until the timeout instead of being handled as a loss.
  const orphaned = route({
    leadEntityID: 5_001,
    entityIDs: [5_001],
    poweredUndock: { startedAtMs: T0, origin: { x: 0, y: 0, z: 0 }, minimumDurationMs: 15_000 },
  });
  assert.equal(_testing.hasPoweredUndockCleared(NO_SCENES, orphaned, T0), true);
});

test("undock spawn states line the convoy up behind the station's own locator", () => {
  const spawnStates = _testing.buildStationDepartureSpawnStates(
    {
      getStationUndockSpawnState: () => ({
        position: { x: 1_000, y: 0, z: 0 },
        direction: { x: 1, y: 0, z: 0 },
      }),
    },
    { itemID: ORIGIN_STATION },
    "test_route",
  );
  assert.equal(spawnStates.length, 3, "a lead and two escorts");
  for (const state of spawnStates) {
    assert.equal(state.mode, "STOP");
    assert.equal(state.speedFraction, 0);
    assert.deepEqual(state.velocity, { x: 0, y: 0, z: 0 });
  }
  // Distinct slots: three hulls spawned on one point is a collision, not a
  // formation.
  const distinct = new Set(spawnStates.map((state) => JSON.stringify(state.position)));
  assert.equal(distinct.size, 3);
});

test("a runtime that cannot place an undock produces no spawn states at all", () => {
  // Better to spawn nothing than to spawn a convoy inside the station model.
  assert.deepEqual(_testing.buildStationDepartureSpawnStates(null, { itemID: 1 }, "r"), []);
  assert.deepEqual(_testing.buildStationDepartureSpawnStates({}, { itemID: 1 }, "r"), []);
  assert.deepEqual(
    _testing.buildStationDepartureSpawnStates(
      { getStationUndockSpawnState: () => null },
      { itemID: 1 },
      "r",
    ),
    [],
  );
});

test("the configured route resolves against the real universe", { skip: worldSkip }, () => {
  // The default route is Jita to Tama, and it is a route only if every pair of
  // systems on it is actually gate-adjacent -- which is the one thing about
  // this definition that no hand-made fixture can tell us.
  const result = _testing.resolveConfiguredRouteDefinition();
  assert.equal(result.success, true, result.errorMsg);
  assert.ok(result.data.systemIDs.length >= 2);
  assert.equal(result.data.edges.length, result.data.systemIDs.length - 1);
  for (const edge of result.data.edges) {
    assert.ok(edge.sourceGateID > 0 && edge.destinationGateID > 0);
  }
  assert.equal(result.data.originStation.solarSystemID, result.data.systemIDs[0]);
  assert.equal(
    result.data.destinationStation.solarSystemID,
    result.data.systemIDs[result.data.systemIDs.length - 1],
  );
});

test("a route through systems that do not touch is refused", { skip: worldSkip }, () => {
  withConfig({ ambientTrafficRouteSystemIDs: `${JITA},${TAMA}` }, () => {
    const result = _testing.resolveConfiguredRouteDefinition();
    assert.equal(result.success, false);
    assert.match(String(result.errorMsg), /^AMBIENT_TRAFFIC_ROUTE_NOT_ADJACENT/);
  });
});
