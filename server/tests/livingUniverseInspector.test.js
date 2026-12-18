"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inspector = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingUniverseInspector",
));

// The Living Universe's route read model, driven from a state literal.
//
// livingUniverseRuntime.js is 8,800 lines and merely requiring its neighbours
// opens a store. These projections take their state as an argument, so the
// numbers the operator panel draws its route cards from can be asserted here in
// milliseconds. Nothing here reaches space/runtime.js, worldData or the game
// store, so it runs in the five-second lane with no preamble.
//
// Systems and stations stay as IDs on purpose: naming them means the SDE, which
// this layer has no dependency on.

const NOW = 1_770_000_000_000;
const DOCKED = "docked";

function route(overrides = {}) {
  return {
    routeID: "r-1",
    kind: "network",
    routeClass: "freight",
    riskBand: "high",
    systemIDs: [30000142, 30000144, 30000148],
    endpointStationIDs: [60003760, 60003761],
    edges: [
      { sourceSystemID: 30000142, destinationSystemID: 30000144 },
      { sourceSystemID: 30000144, destinationSystemID: 30000148 },
    ],
    ...overrides,
  };
}

function routeIndex(...routes) {
  return new Map(routes.map((entry) => [entry.routeID, entry]));
}

function flight(overrides = {}) {
  return { routeID: "r-1", direction: 1, actorIDs: ["a", "b"], ...overrides };
}

// ---- endpoints -------------------------------------------------------------

test("a network route names a station at each end and nothing in the middle", () => {
  const r = route();
  assert.equal(inspector.getEndpointStationID(r, 0), 60003760);
  assert.equal(inspector.getEndpointStationID(r, 2), 60003761);
  assert.equal(inspector.getEndpointStationID(r, 1), 0);
});

test("a duty route sits on one station wherever you ask about it", () => {
  const r = route({ kind: "duty", stationID: 60003999 });
  assert.equal(inspector.getEndpointStationID(r, 0), 60003999);
  assert.equal(inspector.getEndpointStationID(r, 1), 60003999);
});

// ---- one flight's destination ---------------------------------------------

test("a flight heading forward is bound for the last system on its route", () => {
  const destination = inspector.resolveFlightDestination(flight(), routeIndex(route()));
  assert.equal(destination.systemID, 30000148);
  assert.equal(destination.stationID, 60003761);
  assert.deepEqual(destination.systemIDs, [30000142, 30000144, 30000148]);
});

test("a flight heading backward is bound for the first, and its systems reverse", () => {
  const destination = inspector.resolveFlightDestination(
    flight({ direction: -1 }),
    routeIndex(route()),
  );
  assert.equal(destination.systemID, 30000142);
  assert.equal(destination.stationID, 60003760);
  assert.deepEqual(destination.systemIDs, [30000148, 30000144, 30000142]);
});

test("a flight already sitting on its endpoint has arrived rather than being inbound", () => {
  const index = routeIndex(route());
  assert.equal(
    inspector.resolveFlightDestination(flight({ currentSystemID: 30000148 }), index).arrived,
    true,
  );
  assert.equal(
    inspector.resolveFlightDestination(flight({ currentSystemID: 30000142 }), index).arrived,
    false,
  );
});

test("a flight on no route this index describes has no destination at all", () => {
  const index = routeIndex(route());
  assert.equal(inspector.resolveFlightDestination(flight({ routeID: "roamer" }), index), null);
  assert.equal(inspector.resolveFlightDestination(null, index), null);
  assert.equal(inspector.resolveFlightDestination(flight(), null), null);
  // A route with no systems is a definition that cannot be flown.
  assert.equal(
    inspector.resolveFlightDestination(flight(), routeIndex(route({ systemIDs: [] }))),
    null,
  );
});

// ---- the network -----------------------------------------------------------

test("the topology survives a world that has not spawned yet", () => {
  const result = inspector.summarizeRoutes({}, routeIndex(route()), NOW, DOCKED);
  assert.equal(result.topology.routes, 1);
  assert.equal(result.topology.networkRoutes, 1);
  assert.equal(result.topology.systems, 3);
  assert.equal(result.topology.stations, 2);
  assert.equal(result.flightsOnRoutes, 0);
  // The routes exist; reporting them as zero would read as a broken network
  // rather than an unbuilt one.
  assert.equal(result.traffic.length, 1);
  assert.equal(result.traffic[0].pilots, 0);
});

test("a two-way leg flown both ways is one piece of network, not two", () => {
  const there = route({ routeID: "there" });
  const back = route({
    routeID: "back",
    edges: [
      { sourceSystemID: 30000144, destinationSystemID: 30000142 },
      { sourceSystemID: 30000148, destinationSystemID: 30000144 },
    ],
  });
  const result = inspector.summarizeRoutes({}, routeIndex(there, back), NOW, DOCKED);
  assert.equal(result.topology.gateLegs, 2);
  assert.equal(result.topology.routes, 2);
});

test("duty and network routes are counted apart, and a duty station is a station", () => {
  const duty = route({
    routeID: "d-1", kind: "duty", stationID: 60003999,
    endpointStationIDs: [], edges: [], systemIDs: [30000142],
  });
  const result = inspector.summarizeRoutes({}, routeIndex(route(), duty), NOW, DOCKED);
  assert.equal(result.topology.dutyRoutes, 1);
  assert.equal(result.topology.networkRoutes, 1);
  assert.equal(result.topology.stations, 3);
});

test("a duty route with no class of its own falls back to its resource family", () => {
  const duty = route({
    routeID: "d-1", kind: "duty", routeClass: null, resourceFamily: "ore",
    stationID: 60003999, endpointStationIDs: [], edges: [], systemIDs: [30000142],
  });
  const result = inspector.summarizeRoutes({}, routeIndex(duty), NOW, DOCKED);
  assert.equal(result.traffic[0].routeClass, "ore");
});

test("routes are banded by risk, and a route with no band is not dropped", () => {
  const result = inspector.summarizeRoutes(
    {},
    routeIndex(route(), route({ routeID: "r-2", riskBand: null })),
    NOW,
    DOCKED,
  );
  assert.deepEqual(result.topology.byRiskBand, { high: 1, unknown: 1 });
});

// ---- who is flying it ------------------------------------------------------

test("pilots are counted per route, and busiest routes come first", () => {
  const state = {
    flights: {
      f1: flight({ routeID: "quiet", actorIDs: ["a"] }),
      f2: flight({ routeID: "busy", actorIDs: ["b", "c", "d"] }),
      f3: flight({ routeID: "busy", actorIDs: ["e"] }),
    },
  };
  const index = routeIndex(route({ routeID: "quiet" }), route({ routeID: "busy" }));
  const result = inspector.summarizeRoutes(state, index, NOW, DOCKED);
  assert.equal(result.traffic[0].routeID, "busy");
  assert.equal(result.traffic[0].flights, 2);
  assert.equal(result.traffic[0].pilots, 4);
  assert.equal(result.traffic[1].pilots, 1);
  assert.equal(result.flightsOnRoutes, 3);
  assert.equal(result.pilotsOnRoutes, 5);
});

test("a roamer is counted as unrouted rather than folded into a route it is not on", () => {
  const state = {
    flights: {
      onRoute: flight(),
      roamer: flight({ routeID: "roaming-group-7", actorIDs: ["x", "y", "z"] }),
      nothing: flight({ routeID: "", actorIDs: ["q"] }),
    },
  };
  const result = inspector.summarizeRoutes(state, routeIndex(route()), NOW, DOCKED);
  assert.equal(result.flightsOnRoutes, 1);
  assert.equal(result.pilotsOnRoutes, 2);
  assert.deepEqual(result.unrouted, { flights: 2, pilots: 4 });
});

test("materialized and docked pilots are counted in pilots, not flights", () => {
  const state = {
    flights: {
      real: flight({ materialized: true, actorIDs: ["a", "b", "c"] }),
      parked: flight({ phase: DOCKED, actorIDs: ["d", "e"] }),
    },
  };
  const result = inspector.summarizeRoutes(state, routeIndex(route()), NOW, DOCKED);
  assert.equal(result.traffic[0].materialized, 3);
  assert.equal(result.traffic[0].docked, 2);
});

test("the docked phase is the one the caller names, not a string this file owns", () => {
  const state = { flights: { parked: flight({ phase: "berthed", actorIDs: ["a"] }) } };
  const index = routeIndex(route());
  assert.equal(inspector.summarizeRoutes(state, index, NOW, "berthed").traffic[0].docked, 1);
  assert.equal(inspector.summarizeRoutes(state, index, NOW, DOCKED).traffic[0].docked, 0);
});

// ---- where they are heading ------------------------------------------------

test("a hauler two jumps out is counted in its destination's inbound column", () => {
  const state = {
    flights: {
      inbound: flight({ currentSystemID: 30000142, actorIDs: ["a", "b"] }),
      landed: flight({ currentSystemID: 30000148, actorIDs: ["c"] }),
    },
  };
  const result = inspector.summarizeRoutes(state, routeIndex(route()), NOW, DOCKED);
  assert.equal(result.destinations.length, 1);
  const [destination] = result.destinations;
  assert.equal(destination.systemID, 30000148);
  assert.equal(destination.flights, 2);
  assert.equal(destination.pilots, 3);
  // Only the one sitting on the endpoint has arrived; the hub is not
  // permanently inbound.
  assert.equal(destination.arrived, 1);
});

test("destinations are ranked by pilots, ties broken by system so the order is stable", () => {
  const state = {
    flights: {
      a: flight({ routeID: "r-1", actorIDs: ["1"] }),
      b: flight({ routeID: "r-2", actorIDs: ["2"] }),
    },
  };
  const index = routeIndex(
    route({ routeID: "r-1", systemIDs: [30000142, 30000900] }),
    route({ routeID: "r-2", systemIDs: [30000142, 30000500] }),
  );
  const result = inspector.summarizeRoutes(state, index, NOW, DOCKED);
  assert.deepEqual(result.destinations.map((row) => row.systemID), [30000500, 30000900]);
});

// ---- the projection contract ----------------------------------------------

test("the stamp is the instant it was asked for", () => {
  assert.equal(
    inspector.summarizeRoutes({}, routeIndex(route()), NOW, DOCKED).generatedAtMs,
    NOW,
  );
});

test("an absent route index is an empty network rather than a throw", () => {
  const result = inspector.summarizeRoutes({ flights: { f: flight() } }, null, NOW, DOCKED);
  assert.equal(result.topology.routes, 0);
  assert.deepEqual(result.unrouted, { flights: 1, pilots: 2 });
});

test("the projection is a pure read -- state and routes come back unchanged", () => {
  const state = { flights: { f: flight({ currentSystemID: 30000144 }) } };
  const routes = routeIndex(route());
  const stateBefore = JSON.stringify(state);
  const routesBefore = JSON.stringify([...routes]);
  inspector.summarizeRoutes(state, routes, NOW, DOCKED);
  assert.equal(JSON.stringify(state), stateBefore);
  assert.equal(JSON.stringify([...routes]), routesBefore);
});

test("the same world at the same instant projects the same thing twice", () => {
  const state = {
    flights: { a: flight(), b: flight({ routeID: "roamer", actorIDs: ["z"] }) },
  };
  const routes = routeIndex(route());
  assert.deepEqual(
    inspector.summarizeRoutes(state, routes, NOW, DOCKED),
    inspector.summarizeRoutes(state, routes, NOW, DOCKED),
  );
});

// ---- the status read -------------------------------------------------------
//
// Everything below used to be `livingUniverseRuntime.getStatus`, which opened
// the state store as a side effect of being asked and so could not be called
// here at all. These cases are the reason it moved: the payload the LU Monitor
// universe tab draws, and the two lines a slash command prints, asserted from a
// state literal with no database, no world and no runtime.

function actor(overrides = {}) {
  return {
    actorID: "p-1",
    role: "hauler",
    factionName: "Caldari State",
    corporationName: "Deep Core Mining",
    homeStationID: 60003760,
    currentSystemID: 30000142,
    flightID: "f-1",
    ...overrides,
  };
}

function assignmentOf(candidate) {
  if (!candidate) return "idle";
  if (candidate.encounterID) return "combat";
  if (candidate.freightJobID) return "freight";
  return "idle";
}

function capabilitiesOf(role) {
  return role === "hauler" ? ["haul", "dock"] : ["shoot"];
}

function presenceDeps(overrides = {}) {
  return {
    routesByID: routeIndex(route()),
    dockedPhase: DOCKED,
    resolveFlightAssignment: assignmentOf,
    buildCapabilities: capabilitiesOf,
    ...overrides,
  };
}

// ---- one actor's presence --------------------------------------------------

test("an actor with no flight is offline, and not in Local", () => {
  const presence = inspector.resolveActorPresence(
    { flights: {} },
    actor({ flightID: "" }),
    presenceDeps(),
  );
  assert.equal(presence.state, "offline");
  assert.equal(presence.assignment, "unassigned");
  assert.equal(presence.localVisible, false);
  assert.equal(presence.stationID, null);
  // With no flight to ask, the actor's own last known system stands.
  assert.equal(presence.solarSystemID, 30000142);
});

test("a stopped world with no state at all makes every actor offline", () => {
  // The case that could not be written before: `getStatus` on an uninitialized
  // runtime reached for the store, so "what does a world with no state report"
  // was a question only a database could answer.
  const presence = inspector.resolveActorPresence(null, actor(), presenceDeps());
  assert.equal(presence.state, "offline");
  assert.equal(presence.localVisible, false);
});

test("a docked pilot is available, and in Local like a docked player", () => {
  const state = {
    flights: { "f-1": flight({ phase: DOCKED, currentNodeIndex: 0, materialized: false }) },
  };
  const presence = inspector.resolveActorPresence(state, actor(), presenceDeps());
  assert.equal(presence.state, "docked_offline");
  assert.equal(presence.assignment, "available");
  // A real person in a real station. Owner order 28 Oct 2026: docked pilots
  // stay in Local (and are the station's guests); this asserted false before.
  assert.equal(presence.localVisible, true);
  assert.equal(presence.stationID, 60003760);
});

test("a docked flight that has materialized anyway is in space, not docked", () => {
  // Materialization wins over the phase: there is a hull on a grid, and a
  // player looking at it would be shown a pilot the panel called unavailable.
  const state = {
    flights: { "f-1": flight({ phase: DOCKED, materialized: true, currentNodeIndex: 0 }) },
  };
  const presence = inspector.resolveActorPresence(state, actor(), presenceDeps());
  assert.equal(presence.state, "in_space_materialized");
  assert.equal(presence.localVisible, true);
  assert.equal(presence.stationID, null);
});

test("a flight in space is virtual or materialized, and visible either way", () => {
  const deps = presenceDeps();
  const virtual = inspector.resolveActorPresence(
    { flights: { "f-1": flight({ phase: "travelling", materialized: false }) } },
    actor(),
    deps,
  );
  const real = inspector.resolveActorPresence(
    { flights: { "f-1": flight({ phase: "travelling", materialized: true }) } },
    actor(),
    deps,
  );
  assert.equal(virtual.state, "in_space_virtual");
  assert.equal(real.state, "in_space_materialized");
  assert.equal(virtual.localVisible, true);
  assert.equal(real.localVisible, true);
});

test("a flying pilot's assignment comes from the injected resolver", () => {
  const state = {
    flights: { "f-1": flight({ phase: "travelling", freightJobID: "job-9" }) },
  };
  assert.equal(
    inspector.resolveActorPresence(state, actor(), presenceDeps()).assignment,
    "freight",
  );
});

test("a docked pilot falls back from route endpoint to flight home to actor home", () => {
  // Three sources, in that order, and the order is why the fallback exists: a
  // duty flight parked off its own route still has to report the station its
  // pilot is standing in.
  const offRoute = { routesByID: routeIndex(route({ routeID: "elsewhere" })) };
  const docked = (overrides) => inspector.resolveActorPresence(
    { flights: { "f-1": flight({ phase: DOCKED, currentNodeIndex: 0, ...overrides }) } },
    actor({ homeStationID: 60009999 }),
    presenceDeps(offRoute),
  ).stationID;
  assert.equal(docked({ homeStationID: 60005555 }), 60005555);
  assert.equal(docked({}), 60009999);
  // The route index does win when it knows the flight.
  assert.equal(
    inspector.resolveActorPresence(
      {
        flights: {
          "f-1": flight({ phase: DOCKED, currentNodeIndex: 0, homeStationID: 60005555 }),
        },
      },
      actor(),
      presenceDeps(),
    ).stationID,
    60003760,
  );
});

test("presence refuses to guess an assignment when the resolver is missing", () => {
  // A silent fallback here would report every pilot in the cluster as idle,
  // which reads as a quiet world rather than as a broken call.
  assert.throws(
    () => inspector.resolveActorPresence(
      { flights: { "f-1": flight({ phase: "travelling" }) } },
      actor(),
      { routesByID: routeIndex(route()), dockedPhase: DOCKED },
    ),
    /resolveFlightAssignment must be a function/,
  );
});

// ---- hulls on a grid -------------------------------------------------------

test("materialized ships are counted in hulls, not in pilots", () => {
  // A flight of four pilots that has put two hulls in space has spent two ships
  // of the shared NPC budget this figure is compared against.
  const physical = inspector.countMaterialized({
    flights: {
      "f-1": flight({
        materialized: true,
        currentSystemID: 30000142,
        actorIDs: ["a", "b", "c", "d"],
        entityIDs: [901, 902],
      }),
    },
  });
  assert.equal(physical.global, 2);
  assert.equal(physical.perSystem.get(30000142), 2);
});

test("unmaterialized flights add nothing, and two flights in one system sum", () => {
  const physical = inspector.countMaterialized({
    flights: {
      a: flight({ materialized: true, currentSystemID: 30000142, entityIDs: [1, 2] }),
      b: flight({ materialized: true, currentSystemID: 30000142, entityIDs: [3] }),
      c: flight({ materialized: true, currentSystemID: 30000148, entityIDs: [4] }),
      d: flight({ materialized: false, currentSystemID: 30000142, entityIDs: [5, 6, 7] }),
    },
  });
  assert.equal(physical.global, 4);
  assert.equal(physical.perSystem.get(30000142), 3);
  assert.equal(physical.perSystem.get(30000148), 1);
});

test("a world with no state has no ships in space", () => {
  assert.deepEqual(inspector.countMaterialized(null), { global: 0, perSystem: new Map() });
});

// ---- who the population is -------------------------------------------------

test("the population histograms count every actor once, in one pass", () => {
  const summary = inspector.summarizeActors({
    flights: { "f-1": flight({ phase: "travelling", materialized: true }) },
    actors: {
      "p-1": actor(),
      "p-2": actor({ actorID: "p-2", role: "miner", currentSystemID: 30000144 }),
      "p-3": actor({
        actorID: "p-3",
        role: "hauler",
        factionName: "Gallente Federation",
        corporationName: "Roden Shipyards",
        homeStationID: 60003761,
      }),
    },
  }, presenceDeps());
  assert.equal(summary.actorCount, 3);
  assert.deepEqual(summary.roles, { hauler: 2, miner: 1 });
  assert.deepEqual(summary.factions, { "Caldari State": 2, "Gallente Federation": 1 });
  assert.deepEqual(summary.corporations, { "Deep Core Mining": 2, "Roden Shipyards": 1 });
  assert.deepEqual(summary.homeStations, { 60003760: 2, 60003761: 1 });
  assert.deepEqual(summary.systems, { 30000142: 2, 30000144: 1 });
});

test("an actor missing every descriptive field is bucketed as unknown, not dropped", () => {
  const summary = inspector.summarizeActors(
    { flights: {}, actors: { "p-1": { actorID: "p-1" } } },
    presenceDeps(),
  );
  assert.equal(summary.actorCount, 1);
  assert.deepEqual(summary.roles, { unknown: 1 });
  assert.deepEqual(summary.factions, { unknown: 1 });
  assert.deepEqual(summary.corporations, { unknown: 1 });
  assert.deepEqual(summary.homeStations, { unknown: 1 });
  assert.deepEqual(summary.systems, { unknown: 1 });
});

test("the workforce prefers stored capabilities and derives them only when absent", () => {
  // Actors persisted before capabilities were stored have none. Deriving from
  // the role is what stops a world upgraded from such a save reporting a
  // workforce of zero for every capability while its pilots work normally.
  const summary = inspector.summarizeActors({
    flights: {},
    actors: {
      "p-1": actor({ capabilities: ["refine"] }),
      "p-2": actor({ actorID: "p-2" }),
    },
  }, presenceDeps());
  assert.deepEqual(summary.capableWorkforce, { refine: 1, haul: 1, dock: 1 });
});

test("the available pool is the docked pilots, and Local is the two in-space states", () => {
  // The one pair of figures a reader is most likely to derive from the
  // histogram by hand and get backwards: the pilots who are available are
  // precisely the ones who are not visible.
  const summary = inspector.summarizeActors({
    flights: {
      docked: flight({ phase: DOCKED, currentNodeIndex: 0 }),
      real: flight({ phase: "travelling", materialized: true }),
      ghost: flight({ phase: "travelling", materialized: false }),
    },
    actors: {
      "p-1": actor({ flightID: "docked" }),
      "p-2": actor({ actorID: "p-2", flightID: "docked" }),
      "p-3": actor({ actorID: "p-3", flightID: "real" }),
      "p-4": actor({ actorID: "p-4", flightID: "ghost" }),
      "p-5": actor({ actorID: "p-5", flightID: "nowhere" }),
    },
  }, presenceDeps());
  assert.deepEqual(summary.pilotPresence, {
    docked_offline: 2,
    in_space_materialized: 1,
    in_space_virtual: 1,
    offline: 1,
  });
  assert.equal(summary.availablePilots, 2);
  assert.equal(summary.localPilotCount, 2);
});

test("a pilot with a hull on a grid is never in the available pool, docked or not", () => {
  // Materialization wins over the phase, and this is the consequence that
  // matters: a docked flight that has materialized has a real ship on a real
  // grid, so offering its pilot as available would hand out somebody who is
  // already flying -- and a player could be looking at them.
  const summary = inspector.summarizeActors({
    flights: {
      parked: flight({ phase: DOCKED, currentNodeIndex: 0, materialized: false }),
      launched: flight({ phase: DOCKED, currentNodeIndex: 0, materialized: true }),
    },
    actors: {
      "p-1": actor({ flightID: "parked" }),
      "p-2": actor({ actorID: "p-2", flightID: "launched" }),
    },
  }, presenceDeps());
  assert.equal(summary.availablePilots, 1);
  assert.equal(summary.localPilotCount, 1);
  assert.deepEqual(summary.pilotPresence, { docked_offline: 1, in_space_materialized: 1 });
});

test("a materialized docked flight is counted in the status as a ship in space", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: {
      flights: {
        "f-1": flight({
          phase: DOCKED,
          currentNodeIndex: 0,
          materialized: true,
          currentSystemID: 30000148,
          entityIDs: [7],
          actorIDs: ["p-1"],
        }),
      },
      actors: { "p-1": actor({ flightID: "f-1" }) },
    },
  }), NOW);
  assert.equal(status.materializedShips, 1);
  assert.deepEqual(status.materializedSystems, { 30000148: 1 });
  assert.equal(status.availablePilots, 0);
  assert.equal(status.localPilotCount, 1);
});

test("a world with no actors reports zeros rather than throwing", () => {
  const summary = inspector.summarizeActors(null, presenceDeps());
  assert.equal(summary.actorCount, 0);
  assert.equal(summary.availablePilots, 0);
  assert.equal(summary.localPilotCount, 0);
  assert.deepEqual(summary.roles, {});
});

// ---- what the flights are doing --------------------------------------------

function flightDeps(overrides = {}) {
  return {
    shouldHoldReplacementFlight: (candidate) => candidate && candidate.awaitingHull === true,
    ...overrides,
  };
}

test("the flight tallies count phases and campaigns in one pass", () => {
  const summary = inspector.summarizeFlights({
    flights: {
      a: flight({ phase: DOCKED, campaignID: "c-1", actorIDs: ["a", "b"] }),
      b: flight({ phase: "travelling", campaignID: "c-1", actorIDs: ["c"] }),
      c: flight({ phase: "travelling" }),
      d: flight({}),
    },
  }, NOW, flightDeps());
  assert.equal(summary.flightCount, 4);
  assert.deepEqual(summary.phases, { docked: 1, travelling: 2, unknown: 1 });
  assert.deepEqual(summary.campaignCounts.get("c-1"), { flights: 2, actors: 3 });
});

test("flights grounded for want of a replacement are counted by the injected predicate", () => {
  const summary = inspector.summarizeFlights({
    flights: {
      a: flight({ awaitingHull: true }),
      b: flight({ awaitingHull: true }),
      c: flight({}),
    },
  }, NOW, flightDeps());
  assert.equal(summary.replacementHoldFlights, 2);
});

test("the read refuses to guess whether a flight is grounded", () => {
  // False here would report a fleet stuck without ammunition as flying
  // normally, which is the opposite of the answer somebody is asking for.
  assert.throws(
    () => inspector.summarizeFlights({ flights: { a: flight() } }, NOW, {}),
    /shouldHoldReplacementFlight must be a function/,
  );
});

test("an empty world has no next transition at all, rather than one due now", () => {
  const summary = inspector.summarizeFlights({ flights: {} }, NOW, flightDeps());
  assert.equal(summary.nextTransitionAtMs, Number.POSITIVE_INFINITY);
  assert.equal(summary.nextTransitionInSeconds, 0);
  assert.equal(summary.flightCount, 0);
});

test("the next transition is the soonest one, and an overdue flight reads as zero", () => {
  const summary = inspector.summarizeFlights({
    flights: {
      soon: flight({ nextTransitionAtMs: NOW + 9_000 }),
      later: flight({ nextTransitionAtMs: NOW + 60_000 }),
    },
  }, NOW, flightDeps());
  assert.equal(summary.nextTransitionInSeconds, 9);
  const overdue = inspector.summarizeFlights({
    flights: { late: flight({ nextTransitionAtMs: NOW - 30_000 }) },
  }, NOW, flightDeps());
  assert.equal(overdue.nextTransitionInSeconds, 0);
});

// ---- campaigns -------------------------------------------------------------

const CAMPAIGNS = [
  { campaignID: "c-1", name: "Border Push", theater: "Black Rise", intensity: "high" },
  { campaignID: "c-2", name: "Quiet Front", theater: "Placid", intensity: "low" },
];

test("a declared campaign nobody is flying reports zeros instead of vanishing", () => {
  // A campaign that disappears when it goes quiet reads as one that was never
  // declared, and why it is quiet is usually the question being asked.
  const rows = inspector.summarizeCampaigns(
    CAMPAIGNS,
    new Map([["c-1", { flights: 3, actors: 11 }]]),
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    campaignID: "c-1",
    name: "Border Push",
    theater: "Black Rise",
    intensity: "high",
    flightCount: 3,
    actorCount: 11,
  });
  assert.equal(rows[1].campaignID, "c-2");
  assert.equal(rows[1].flightCount, 0);
  assert.equal(rows[1].actorCount, 0);
});

test("counts for a campaign the catalog does not declare are not invented into the list", () => {
  const rows = inspector.summarizeCampaigns(
    CAMPAIGNS,
    new Map([["c-retired", { flights: 5, actors: 5 }]]),
  );
  assert.deepEqual(rows.map((row) => row.campaignID), ["c-1", "c-2"]);
  assert.deepEqual(rows.map((row) => row.flightCount), [0, 0]);
});

// ---- roaming ---------------------------------------------------------------

function roamingDeps(overrides = {}) {
  return {
    enabled: true,
    groupLimit: 12,
    campLimit: 4,
    workBudgetMs: 6,
    getRoamingStatus: () => ({ groups: 2, activeCamps: 1, nextDeadlineInMs: 4_000 }),
    ...overrides,
  };
}

test("a world that has not built its roaming state reports disabled, whatever the config says", () => {
  // Load-bearing asymmetry: showing the configured limits beside zero groups
  // would read as a system that is on and idle rather than one that has not
  // started, and those call for different actions.
  const roaming = inspector.summarizeRoamingConflict({ flights: {} }, NOW, roamingDeps());
  assert.equal(roaming.enabled, false);
  assert.equal(roaming.groups, 0);
  assert.equal(roaming.activeCamps, 0);
  assert.equal(roaming.nextDeadlineInMs, 0);
  assert.equal(roaming.pendingContacts, 0);
  assert.equal("groupLimit" in roaming, false);
  assert.equal("campLimit" in roaming, false);
  // The budget is still reported, because it is a configured number rather than
  // an observation of a system that is not running.
  assert.equal(roaming.workBudgetMs, 6);
});

test("a world with roaming state reports the kernel's figures beside the limits", () => {
  const roaming = inspector.summarizeRoamingConflict({
    roamingConflict: { groups: {} },
    pendingRoamingContacts: ["x", "y", "z"],
  }, NOW, roamingDeps());
  assert.equal(roaming.enabled, true);
  assert.equal(roaming.groups, 2);
  assert.equal(roaming.activeCamps, 1);
  assert.equal(roaming.nextDeadlineInMs, 4_000);
  assert.equal(roaming.groupLimit, 12);
  assert.equal(roaming.campLimit, 4);
  assert.equal(roaming.pendingContacts, 3);
});

test("roaming state with the feature switched off says so, without hiding its groups", () => {
  const roaming = inspector.summarizeRoamingConflict(
    { roamingConflict: { groups: {} } },
    NOW,
    roamingDeps({ enabled: false }),
  );
  assert.equal(roaming.enabled, false);
  assert.equal(roaming.groups, 2);
});

// ---- everyone in one encounter ---------------------------------------------

test("a responder who is also a defender is one ship, not two", () => {
  assert.deepEqual(
    inspector.getConflictActorIDs({
      attackerActorIDs: ["a-1", "a-2"],
      defenderActorIDs: ["d-1"],
      response: { actorIDs: ["d-1", "r-1"] },
    }),
    ["a-1", "a-2", "d-1", "r-1"],
  );
});

test("an encounter with no sides at all has nobody in it", () => {
  assert.deepEqual(inspector.getConflictActorIDs(null), []);
  assert.deepEqual(inspector.getConflictActorIDs({}), []);
  // An empty ID is not a pilot.
  assert.deepEqual(inspector.getConflictActorIDs({ attackerActorIDs: ["", "a-1"] }), ["a-1"]);
});

test("falsy IDs (numeric 0, \"\", null, undefined) are dropped from an ID list, real ones are kept as strings (#79)", () => {
  // The filter used to run after `map(String)`, so numeric 0 became the truthy string "0" (and null/undefined became
  // "null"/"undefined") and was counted as an actor, inflating the ship count of the /xeve conflict line by one.
  assert.deepEqual(inspector.getConflictActorIDs({ attackerActorIDs: [0, "a-1", "", null] }), ["a-1"]);
  assert.deepEqual(inspector.getConflictActorIDs({ attackerActorIDs: [7, "a-1"], defenderActorIDs: [undefined, 7, "d-1"],
    response: { actorIDs: [0, "r-1"] } }), ["7", "a-1", "d-1", "r-1"], "a real numeric id is kept, once, as a string");
  assert.deepEqual(inspector.getConflictActorIDs(null), []);
});

// ---- the whole status ------------------------------------------------------

const PHYSICAL_BUDGET = { reservedShips: 12, limits: { global: 200 } };
const SCHEDULER = {
  queueSize: 7,
  metrics: {
    lastPassDurationMs: 1.5,
    averagePassDurationMs: 2.25,
    roamingRecentP95DispatchMs: 3.5,
  },
};
const ECONOMY = { activeJobs: 4, metrics: { jobsDelivered: 9, unitsDelivered: 1_234_567 } };
const PERSISTENCE = { writes: 3, pending: { actorRows: 1 }, store: null };
const HOSTILITY = { enabled: true, windowMinutes: 30, standingFloor: -5 };
const KILL_CREDIT = { creditedKills: 2 };

const ENCOUNTER = {
  encounterID: "e-1",
  phase: "active",
  targetSystemID: 30000144,
  kind: "ambush",
  battleClass: "skirmish",
  plannedShipCount: 6,
  endsAtMs: NOW + 45_000,
  observed: true,
  distressBeaconActive: true,
  response: { providerName: "CONCORD", status: "en_route" },
};

function conflictStatus(overrides = {}) {
  return {
    enabled: true,
    active: 1,
    activeEncounters: [{ ...ENCOUNTER }],
    pendingEvidence: 2,
    nextEncounterInSeconds: 90,
    metrics: {
      encountersResolved: 5,
      encountersObserved: 3,
      encountersResolvedOffGrid: 1,
      distressSignalsActivated: 4,
      responsesDispatched: 4,
      responsesArrived: 3,
      responsesUnavailable: 1,
      wreckEvidenceMaterialized: 7,
    },
    ...overrides,
  };
}

function statusDeps(overrides = {}) {
  return {
    state: null,
    enabled: true,
    populationTarget: 500,
    physicalBudget: PHYSICAL_BUDGET,
    replacementCoverage: { actorsWithGaps: 0, ageMs: 1_000 },
    campaigns: CAMPAIGNS,
    hostility: HOSTILITY,
    killCredit: KILL_CREDIT,
    offGridAcceleration: { travelTimeMultiplier: 3, activityTimeMultiplier: 2 },
    scheduler: SCHEDULER,
    persistenceIntervalMs: 30_000,
    persistence: PERSISTENCE,
    economy: ECONOMY,
    // Fresh on each call, as `livingConflictRuntime.getStatus` is: the read
    // layers the roaming block onto what this returns.
    getConflictStatus: () => conflictStatus(),
    roaming: roamingDeps(),
    ...presenceDeps(),
    ...flightDeps(),
    ...overrides,
  };
}

function populatedState() {
  return {
    metrics: {
      completedTrips: 140,
      physicalGateJumps: 22,
      shipLosses: 3,
      materializations: 51,
    },
    roamingConflict: { groups: {} },
    pendingRoamingContacts: ["x"],
    flights: {
      "f-1": flight({
        phase: "travelling",
        materialized: true,
        currentSystemID: 30000142,
        entityIDs: [901, 902],
        actorIDs: ["p-1", "p-2"],
        campaignID: "c-1",
        nextTransitionAtMs: NOW + 12_000,
      }),
      "f-2": flight({
        phase: DOCKED,
        currentNodeIndex: 0,
        materialized: false,
        actorIDs: ["p-3"],
        awaitingHull: true,
        nextTransitionAtMs: NOW + 90_000,
      }),
    },
    actors: {
      "p-1": actor({ flightID: "f-1" }),
      "p-2": actor({ actorID: "p-2", role: "escort", flightID: "f-1" }),
      "p-3": actor({ actorID: "p-3", flightID: "f-2" }),
    },
  };
}

test("the whole living-universe status comes off a state literal, with no database", () => {
  // The item's thesis as one case. Every figure below used to require an open
  // state store to observe, because asking for the status opened one.
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  assert.equal(status.enabled, true);
  assert.equal(status.populationTarget, 500);
  assert.equal(status.actorCount, 3);
  assert.equal(status.flightCount, 2);
  assert.equal(status.materializedShips, 2);
  assert.deepEqual(status.materializedSystems, { 30000142: 2 });
  assert.deepEqual(status.roles, { hauler: 2, escort: 1 });
  assert.deepEqual(status.phases, { travelling: 1, docked: 1 });
  assert.deepEqual(status.pilotPresence, { in_space_materialized: 2, docked_offline: 1 });
  assert.equal(status.localPilotCount, 2);
  assert.equal(status.availablePilots, 1);
  assert.deepEqual(status.replacementHolds, { activeFlights: 1 });
  assert.equal(status.nextTransitionInSeconds, 12);
  assert.deepEqual(status.metrics, populatedState().metrics);
  assert.equal(status.campaigns.find((row) => row.campaignID === "c-1").actorCount, 2);
  assert.deepEqual(status.populationCensus.readModel.tableReads, { actors: 1, flights: 1 });
  assert.deepEqual(status.populationCensus.work.sourceTableReads, { actors: 1, flights: 1 });
});

test("a stopped world reports zeros and an empty metrics bag, not an error", () => {
  // The whole reason the store-open left this function: `state: null` is a
  // legitimate answer, and it used to be unreachable without a database.
  const status = inspector.getUniverseStatus(statusDeps({ state: null }), NOW);
  assert.equal(status.actorCount, 0);
  assert.equal(status.flightCount, 0);
  assert.equal(status.materializedShips, 0);
  assert.deepEqual(status.materializedSystems, {});
  assert.deepEqual(status.metrics, {});
  assert.deepEqual(status.roles, {});
  assert.equal(status.nextTransitionInSeconds, 0);
  assert.equal(status.conflict.roaming.enabled, false);
});

test("the values the runtime computes for itself are passed through untouched", () => {
  // These describe the runtime's own scheduler, budget and caches rather than
  // the world, so the read must not reinterpret them -- a reader working off
  // persisted rows passes what it has and the panel draws the rest.
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  assert.equal(status.physicalBudget, PHYSICAL_BUDGET);
  assert.equal(status.scheduler, SCHEDULER);
  assert.equal(status.persistence, PERSISTENCE);
  assert.equal(status.economy, ECONOMY);
  assert.equal(status.hostility, HOSTILITY);
  assert.equal(status.killCredit, KILL_CREDIT);
  assert.equal(status.persistenceIntervalMs, 30_000);
  assert.deepEqual(status.replacementCoverage, { actorsWithGaps: 0, ageMs: 1_000 });
  assert.deepEqual(status.offGridAcceleration, {
    travelTimeMultiplier: 3,
    activityTimeMultiplier: 2,
  });
});

test("the roaming block is layered onto the conflict status rather than sitting beside it", () => {
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  assert.equal(status.conflict.active, 1);
  assert.equal(status.conflict.metrics.encountersResolved, 5);
  assert.equal(status.conflict.roaming.groups, 2);
  assert.equal(status.conflict.roaming.pendingContacts, 1);
});

test("`enabled` is the flag it was handed, and nothing else", () => {
  assert.equal(inspector.getUniverseStatus(statusDeps({ enabled: false }), NOW).enabled, false);
  // Anything short of true is off, so a missing config cannot read as on.
  assert.equal(
    inspector.getUniverseStatus(statusDeps({ enabled: undefined }), NOW).enabled,
    false,
  );
});

test("the status read leaves the state it was given alone", () => {
  const state = populatedState();
  const before = JSON.stringify(state);
  inspector.getUniverseStatus(statusDeps({ state }), NOW);
  assert.equal(JSON.stringify(state), before);
});

test("the same world at the same instant reports the same status twice", () => {
  const state = populatedState();
  assert.deepEqual(
    inspector.getUniverseStatus(statusDeps({ state }), NOW),
    inspector.getUniverseStatus(statusDeps({ state }), NOW),
  );
});

// ---- the two lines a slash command prints ----------------------------------

const SYSTEM_NAMES = { 30000142: "Jita", 30000144: "Perimeter", 30000148: "Urlen" };

function describeSolarSystem(systemID) {
  const name = SYSTEM_NAMES[systemID];
  return name === undefined ? null : name;
}

test("the status line describes the world in sentences a player can read", () => {
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  const line = inspector.formatUniverseStatus(status, { describeSolarSystem });
  assert.match(line, /^Living universe is enabled: 3\/500 persistent actors in 2 flights\./);
  assert.match(line, /Roles: hauler 2, escort 1\./);
  assert.match(line, /Origins: 1 home stations; affiliations Caldari State 3\./);
  assert.match(line, /physical now: 2 ships \(Jita 2\); shared NPC budget 12\/200\./);
  assert.match(line, /Deadline scheduler 7 queued flights, last pass 1\.50 ms, average 2\.25 ms\./);
  assert.match(line, /Trips 140, physical jumps 22, losses 3, materializations 51\./);
  assert.match(line, /Economy jobs 4, delivered 9, freight units moved 1,234,567\./);
});

test("a system the world does not know prints as its ID rather than as nothing", () => {
  // The `describeHullGroup` contract: absent rather than wrong.
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  assert.match(
    inspector.formatUniverseStatus(status, { describeSolarSystem: () => null }),
    /2 ships \(30000142 2\)/,
  );
  // And with no lookup injected at all, which is how a reader with no SDE runs.
  assert.match(inspector.formatUniverseStatus(status, {}), /2 ships \(30000142 2\)/);
});

test("a world with nobody in it still prints a line, and says so", () => {
  const status = inspector.getUniverseStatus(statusDeps({ state: null }), NOW);
  const line = inspector.formatUniverseStatus(status, { describeSolarSystem });
  assert.match(line, /^Living universe is enabled: 0\/500 persistent actors in 0 flights\./);
  assert.match(line, /Roles: none\./);
  assert.match(line, /affiliations none\./);
  // No systems means no parenthetical at all rather than an empty one.
  assert.match(line, /0 ships; shared NPC budget 12\/200\./);
});

test("the conflict line describes an active encounter, its clock and its responder", () => {
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  const line = inspector.formatConflictStatus(status, NOW, { describeSolarSystem });
  assert.match(
    line,
    /^Living conflict is enabled: 1 active encounter\(s\), 5 resolved, 3 witnessed, 1 resolved off-grid\./,
  );
  assert.match(
    line,
    /e-1 active in Perimeter, skirmish 6-ship ambush, ends in 45s, witnessed, distress signal warpable, CONCORD en_route/,
  );
  assert.match(line, /recent scheduler p95 3\.50 ms against a 6 ms budget/);
  assert.match(line, /Roaming operations 2, temporary camps 1, next operation deadline in about 4s/);
  assert.match(line, /7 delayed wreck\(s\) materialized; 2 evidence site\(s\)/);
});

test("an encounter with no planned ship count falls back to the pilots actually in it", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({
      activeEncounters: [{
        ...ENCOUNTER,
        plannedShipCount: 0,
        attackerActorIDs: ["a-1", "a-2"],
        defenderActorIDs: ["d-1"],
        response: { actorIDs: ["d-1"], providerName: "CONCORD", status: "arrived" },
      }],
    }),
  }), NOW);
  // Three distinct pilots, not four: the responder is also the defender.
  assert.match(
    inspector.formatConflictStatus(status, NOW, { describeSolarSystem }),
    /skirmish 3-ship ambush/,
  );
});

test("nothing happening and nothing able to happen are different last sentences", () => {
  // Three forms, and an operator asking "why is it quiet" needs to know which.
  const quiet = statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({ activeEncounters: [], active: 0 }),
  });
  assert.match(
    inspector.formatConflictStatus(inspector.getUniverseStatus(quiet, NOW), NOW, {}),
    /No route contact is active at this instant\.$/,
  );
  const off = statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({ activeEncounters: [], active: 0 }),
    roaming: roamingDeps({ enabled: false }),
  });
  assert.match(
    inspector.formatConflictStatus(inspector.getUniverseStatus(off, NOW), NOW, {}),
    /Next encounter scheduling window in about 90s\.$/,
  );
});

test("the fights read hands back the same facts the chat line prints", () => {
  const status = inspector.getUniverseStatus(statusDeps({ state: populatedState() }), NOW);
  const [fight] = inspector.listConflicts(status, NOW);

  assert.equal(fight.encounterID, "e-1");
  // `systemID`, not `targetSystemID`: from outside the scheduler this is simply
  // the system the fight is in, and a map has no use for the word "target".
  assert.equal(fight.systemID, 30000144);
  assert.equal(fight.phase, "active");
  assert.equal(fight.kind, "ambush");
  assert.equal(fight.battleClass, "skirmish");
  assert.equal(fight.shipCount, 6);
  assert.equal(fight.observed, true);
  assert.equal(fight.endsInSeconds, 45);

  // The point of the shared read: the sentence is built from these records, so
  // the two cannot report different ship counts or different clocks.
  const line = inspector.formatConflictStatus(status, NOW, { describeSolarSystem });
  assert.match(line, new RegExp(`${fight.shipCount}-ship ${fight.kind}`));
  assert.match(line, new RegExp(`ends in ${fight.endsInSeconds}s`));
});

test("the fights read counts the pilots when no ship count was planned", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({
      activeEncounters: [{
        ...ENCOUNTER,
        plannedShipCount: 0,
        attackerActorIDs: ["a-1", "a-2"],
        defenderActorIDs: ["d-1"],
        response: { actorIDs: ["d-1"], providerName: "CONCORD", status: "arrived" },
      }],
    }),
  }), NOW);
  // Three distinct pilots, not four -- the responder is also the defender, and
  // the map's bucket would be a band too high if it double-counted them.
  assert.equal(inspector.listConflicts(status, NOW)[0].shipCount, 3);
});

test("a fight whose deadline has passed reads as zero seconds left, not negative", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({
      activeEncounters: [{ ...ENCOUNTER, endsAtMs: NOW - 20_000 }],
    }),
  }), NOW);
  assert.equal(inspector.listConflicts(status, NOW)[0].endsInSeconds, 0);
});

test("a quiet cluster has no fights rather than a fight with nothing in it", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({ activeEncounters: [], active: 0 }),
  }), NOW);
  assert.deepEqual(inspector.listConflicts(status, NOW), []);
});

test("an encounter already past its end reads as zero seconds, never as negative", () => {
  const status = inspector.getUniverseStatus(statusDeps({
    state: populatedState(),
    getConflictStatus: () => conflictStatus({
      activeEncounters: [{ ...ENCOUNTER, endsAtMs: NOW - 20_000 }],
    }),
  }), NOW);
  assert.match(
    inspector.formatConflictStatus(status, NOW, { describeSolarSystem }),
    /ends in 0s/,
  );
});

// ---- the pilots themselves -------------------------------------------------
//
// The other half of the read model, and the one the Pilots tab is drawn from.
// It used to live in livingUniverseRuntime.js reading the process's own
// population, so the only way to assert its payload shape was to install a
// state through `_testing` into the singleton -- which meant requiring 8,800
// lines whose neighbours open a store, and meant no two cases could describe
// two different populations at once.
//
// The four things it cannot resolve itself arrive in `deps`. Stubbed here, so
// the hull-name search below is a fast-lane case rather than a world-lane skip:
// the real `movementAttributesFor` is worldData's, and the table behind it is
// only linked in the world lane.

const JITA = 30_000_142;
const PEROLD = 30_002_659;

// 648 Badger, 17478 Covetor, 621 Thorax -- the same three the LU-Monitor's
// `describeType` stands in for, with the hull's own name as worldData returns it.
const HULLS = {
  648: { typeName: "Badger" },
  17_478: { typeName: "Covetor" },
  621: { typeName: "Thorax" },
};
const HULL_GROUPS = { 648: "Industrial", 17_478: "Mining Barge", 621: "Cruiser" };
const describeHullGroup = (typeID) => HULL_GROUPS[typeID] || null;

const PROFILE_SHIP_TYPE_IDS = { test_hauler: 648, test_miner: 17_478 };

// The runtime's four: worldData's catalogue row, `getActorShipTypeID` with its
// NPC-profile fallback, `getActorShipDisplayName`, and `PHASE.DOCKED`.
const DEPS = {
  movementAttributesFor: (typeID) => HULLS[typeID] || null,
  shipTypeIDOf: (actor) => (actor && actor.shipTypeID) ||
    PROFILE_SHIP_TYPE_IDS[actor && actor.profileID] || 0,
  shipDisplayNameOf: (actor) => `${(actor && actor.corporationName) || "Independent"} ` +
    (String((actor && actor.role) || "") === "miner" ? "Mining Vessel" : "Freight Vessel"),
  dockedPhase: DOCKED,
};

function pilotActor(actorID, overrides = {}) {
  return {
    actorID,
    role: "hauler",
    profileID: "test_hauler",
    shipTypeID: 648,
    currentSystemID: JITA,
    corporationName: "Sarum Constructions",
    flightID: "flight-1",
    pilot: { characterID: 98_000_001, characterName: `Pilot ${actorID}` },
    ...overrides,
  };
}

function pilotFlight(flightID, actorIDs, overrides = {}) {
  return {
    flightID,
    family: "hauler",
    phase: "virtual_transit",
    materialized: false,
    actorIDs,
    currentSystemID: JITA,
    homeCorporationName: "Sarum Constructions",
    homeFactionName: "Amarr Empire",
    ...overrides,
  };
}

function population(actors, flights) {
  const state = {
    schemaVersion: 1, actors: {}, flights: {}, encounters: {}, createdAtMs: 1, metrics: {},
  };
  for (const entry of actors) state.actors[entry.actorID] = entry;
  for (const entry of flights) state.flights[entry.flightID] = entry;
  return state;
}

const list = (state, options = {}) => inspector.listPilots(state, DEPS, options);
const ids = (result) => result.pilots.map((entry) => entry.actor.actorID);

function mixedPopulation() {
  return population([
    pilotActor("a-hauler", { role: "hauler", shipTypeID: 648 }),
    pilotActor("a-miner", { role: "miner", shipTypeID: 17_478, flightID: "flight-miner" }),
    pilotActor("a-police", { role: "police", shipTypeID: 621, flightID: "flight-police" }),
  ], [
    pilotFlight("flight-1", ["a-hauler"]),
    pilotFlight("flight-miner", ["a-miner"], { homeCorporationName: "Deep Core Mining" }),
    pilotFlight("flight-police", ["a-police"], { materialized: true, phase: "duty_live" }),
  ]);
}

// ---- one pilot, one flight -------------------------------------------------

test("a pilot and its flight are found by id, and an unknown id is null", () => {
  const one = pilotActor("a-1");
  const state = population([one], [pilotFlight("flight-1", ["a-1"])]);

  assert.equal(inspector.getActorByID(state, "a-1"), one);
  assert.equal(inspector.getFlightByID(state, "flight-1").flightID, "flight-1");
  assert.equal(inspector.getFlightForActor(state, one).flightID, "flight-1");

  // An id from an older generation of the population, which a resize rebuilt.
  // Null, not a throw: the panel prints "no pilot with that id".
  assert.equal(inspector.getActorByID(state, "a-gone"), null);
  assert.equal(inspector.getFlightByID(state, "flight-gone"), null);
  assert.equal(inspector.getActorByID(state, ""), null);
  assert.equal(inspector.getActorByID(state, null), null);
});

test("an actor whose flight was reconciled away still reads", () => {
  // A population resize can leave an actor pointing at a flight that no longer
  // exists for the moment it takes to settle. That is not an error, and it must
  // not be one here either.
  const orphan = pilotActor("a-1", { flightID: "flight-gone" });
  const state = population([orphan], []);
  assert.equal(inspector.getActorByID(state, "a-1"), orphan);
  assert.equal(inspector.getFlightForActor(state, orphan), null);
  assert.equal(inspector.getFlightForActor(state, null), null);
});

test("nothing is found before the population exists", () => {
  // A world that has not spawned yet, which is what the panel polls against for
  // the first few seconds of a server's life.
  for (const empty of [null, undefined, {}]) {
    assert.equal(inspector.getActorByID(empty, "a-1"), null);
    assert.equal(inspector.getFlightByID(empty, "flight-1"), null);
    assert.deepEqual(list(empty).pilots, []);
    assert.equal(list(empty).matched, 0);
  }
});

// ---- the list --------------------------------------------------------------

test("the list is capped, and says how many it matched before capping", () => {
  const actors = [];
  for (let index = 0; index < 40; index += 1) actors.push(pilotActor(`a-${index}`));
  const state = population(actors,
    [pilotFlight("flight-1", actors.map((entry) => entry.actorID))]);

  const result = list(state, { limit: 10 });
  assert.equal(result.pilots.length, 10);
  assert.equal(result.matched, 40, "the page says 'showing 10 of 40', not just '10'");
  assert.equal(result.scanned, 40);
});

test("the search finds a hull by its own name, not only by its role label", () => {
  // The two names for one ship. A hauler's overview label is "<corp> Freight
  // Vessel" -- `shipDisplaySuffix` in roleTaxonomy, never the hull -- and the
  // hull itself is a Badger. Somebody types either, so both have to match, and
  // the hull one has to be looked up because the actor row carries only a
  // `shipTypeID`.
  const state = population([pilotActor("a-1", { shipTypeID: 648, role: "hauler" })],
    [pilotFlight("flight-1", ["a-1"])]);

  assert.equal(list(state, { text: "freight vessel" }).pilots.length, 1,
    "the overview label has always matched");

  const byHull = list(state, { text: "badger" }).pilots;
  assert.equal(byHull.length, 1,
    "the hull name is not on the actor and has to be looked up");
  assert.equal(byHull[0].actor.actorID, "a-1");
});

test("a hull the actor does not carry itself is still named, via its profile", () => {
  // `shipTypeIDOf` is the runtime's `getActorShipTypeID`, and it is not a field
  // read: an actor minted without its own `shipTypeID` falls back to the NPC
  // profile named on it. Passing the raw field instead would make this pilot
  // unsearchable by hull and give it no hull group -- silently, for exactly the
  // pilots a fresh spawn produces.
  const state = population(
    [pilotActor("a-1", { shipTypeID: 0, profileID: "test_miner", role: "miner" })],
    [pilotFlight("flight-1", ["a-1"])],
  );

  assert.equal(list(state, { text: "covetor" }).pilots.length, 1);
  assert.deepEqual(list(state, { describeHullGroup }).facets.hullGroups, ["Mining Barge"]);
});

test("the search matches pilot name, hull and corporation alike", () => {
  const state = population([
    pilotActor("a-1", { pilot: { characterID: 1, characterName: "Aidonis Kaminen" } }),
    pilotActor("a-2", {
      pilot: { characterID: 2, characterName: "Tervo Aivonen" },
      flightID: "flight-2",
    }),
  ], [
    pilotFlight("flight-1", ["a-1"]),
    pilotFlight("flight-2", ["a-2"], { homeCorporationName: "Deep Core Mining" }),
  ]);

  assert.deepEqual(ids(list(state, { text: "aidonis" })), ["a-1"]);
  assert.deepEqual(ids(list(state, { text: "deep core" })), ["a-2"]);
  // Case-insensitive, and a miss is an empty list rather than everything.
  assert.equal(list(state, { text: "AIDONIS" }).pilots.length, 1);
  assert.deepEqual(list(state, { text: "nobody at all" }).pilots, []);
});

test("a system filter uses the flight's position, not the actor's stale copy", () => {
  // The flight moves first and the actor's own `currentSystemID` follows on the
  // next transition, so a filter reading the actor alone puts a pilot in the
  // system it left.
  const state = population([
    pilotActor("a-1", { currentSystemID: PEROLD }),
    pilotActor("a-2", { flightID: "flight-2" }),
  ], [
    pilotFlight("flight-1", ["a-1"], { currentSystemID: JITA }),
    pilotFlight("flight-2", ["a-2"], { currentSystemID: PEROLD }),
  ]);

  assert.deepEqual(ids(list(state, { systemID: JITA })), ["a-1"]);
  assert.deepEqual(ids(list(state, { systemID: PEROLD })), ["a-2"]);
});

test("materialized pilots sort first, then in space, then docked", () => {
  const state = population([
    pilotActor("a-docked", { flightID: "flight-docked" }),
    pilotActor("a-virtual", { flightID: "flight-virtual" }),
    pilotActor("a-live", { flightID: "flight-live" }),
  ], [
    pilotFlight("flight-docked", ["a-docked"], { phase: DOCKED }),
    pilotFlight("flight-virtual", ["a-virtual"]),
    pilotFlight("flight-live", ["a-live"], { materialized: true, phase: "duty_live" }),
  ]);

  assert.deepEqual(ids(list(state)), ["a-live", "a-virtual", "a-docked"]);
});

test("the docked rank is the phase the caller named, not a string spelled here", () => {
  // `dockedPhase` is the runtime's `PHASE.DOCKED`, passed in for the same reason
  // `summarizeRoutes` takes it. A second copy of the string spelled in this file
  // would sort docked pilots above in-space ones the day the runtime renamed it,
  // and nothing would say so.
  const state = population([
    pilotActor("a-docked", { flightID: "flight-docked" }),
    pilotActor("a-virtual", { flightID: "flight-virtual" }),
  ], [
    pilotFlight("flight-docked", ["a-docked"], { phase: "parked" }),
    pilotFlight("flight-virtual", ["a-virtual"]),
  ]);

  // Told the truth, the parked one sorts last.
  assert.deepEqual(
    ids(inspector.listPilots(state, { ...DEPS, dockedPhase: "parked" })),
    ["a-virtual", "a-docked"],
  );
  // Told the wrong phase, both rank as in-space and the tie breaks on id.
  assert.deepEqual(ids(list(state)), ["a-docked", "a-virtual"]);
});

// ---- the picker's own filters ----------------------------------------------
//
// These exist so that the *cap* falls on the filtered set. A page that filtered
// the eighty rows it was handed would report "no miners in the cluster" on any
// search whose first eighty pilots happened to be haulers, which is a wrong
// answer rather than a narrow one.

test("role, corporation, hull group and presence each narrow the list", () => {
  const state = mixedPopulation();
  const narrowed = (options) => ids(list(state, { describeHullGroup, ...options }));

  assert.deepEqual(narrowed({ role: "miner" }), ["a-miner"]);
  assert.deepEqual(narrowed({ corporation: "Deep Core Mining" }), ["a-miner"]);
  assert.deepEqual(narrowed({ hullGroup: "Cruiser" }), ["a-police"]);
  // "Real" is materialized and nothing else: it is the line the fitting view
  // draws between a fit read off a ship and a fit read off a doctrine.
  assert.deepEqual(narrowed({ presence: "real" }), ["a-police"]);
  assert.deepEqual(narrowed({ presence: "virtual" }).sort(), ["a-hauler", "a-miner"]);

  // They compose, and `matched` counts the filtered set rather than the scanned
  // one -- otherwise the page's "showing 1 of 3" would be a lie.
  const combined = list(state, { describeHullGroup, role: "miner", presence: "real" });
  assert.deepEqual(combined.pilots, []);
  assert.equal(combined.matched, 0);
  assert.equal(combined.scanned, 3);
});

test("the hull filter is simply absent when the caller cannot name a group", () => {
  // No resolver, so no group is known for any pilot. Filtering on one then
  // matches nobody, and the facet offers nothing -- which is the honest pair.
  // Every other filter still works.
  const state = mixedPopulation();
  assert.deepEqual(list(state, { hullGroup: "Cruiser" }).pilots, []);
  assert.deepEqual(list(state).facets.hullGroups, []);
  assert.equal(list(state, { role: "miner" }).pilots.length, 1);
});

test("a hull group is resolved once per type, not once per pilot", () => {
  // Five thousand actors share a couple of hundred hulls, and the resolver
  // behind this reads the SDE. Two haulers on the same hull must cost one look.
  const state = population([
    pilotActor("a-1"),
    pilotActor("a-2", { flightID: "flight-2" }),
    pilotActor("a-3", { shipTypeID: 621, flightID: "flight-3" }),
  ], [
    pilotFlight("flight-1", ["a-1"]),
    pilotFlight("flight-2", ["a-2"]),
    pilotFlight("flight-3", ["a-3"]),
  ]);

  const asked = [];
  list(state, {
    describeHullGroup: (typeID) => { asked.push(typeID); return describeHullGroup(typeID); },
  });
  assert.deepEqual(asked.sort((left, right) => left - right), [621, 648]);
});

test("a resolver that throws costs that hull its group, not the list", () => {
  const result = list(mixedPopulation(), {
    describeHullGroup: (typeID) => {
      if (typeID === 621) throw new Error("no such type");
      return describeHullGroup(typeID);
    },
  });
  assert.equal(result.pilots.length, 3);
  assert.deepEqual(result.facets.hullGroups, ["Industrial", "Mining Barge"]);
});

test("the dropdowns are built from what the search matched, not from what the filters left", () => {
  // The trap this pins: computing the facets after the filters would leave the
  // chosen corporation as the only one on offer, and there would be no way back
  // to any other without clearing the search too.
  const state = mixedPopulation();
  const filtered = list(state, { describeHullGroup, role: "miner" });
  assert.deepEqual(ids(filtered), ["a-miner"]);
  assert.deepEqual(filtered.facets.roles, ["hauler", "miner", "police"]);
  assert.deepEqual(filtered.facets.corporations, ["Deep Core Mining", "Sarum Constructions"]);
  assert.deepEqual(filtered.facets.hullGroups, ["Cruiser", "Industrial", "Mining Barge"]);

  // A search does narrow them, because a dropdown offering a corporation the
  // search has already excluded is an option that returns nothing.
  assert.deepEqual(list(state, { describeHullGroup, text: "deep core" }).facets.roles,
    ["miner"]);
});

// ---- paging ----------------------------------------------------------------

test("a page continues the one before it rather than re-sorting", () => {
  const actors = [];
  const flights = [];
  for (let index = 1; index <= 5; index += 1) {
    actors.push(pilotActor(`a-${index}`, { flightID: `flight-${index}` }));
    flights.push(pilotFlight(`flight-${index}`, [`a-${index}`]));
  }
  const state = population(actors, flights);

  const first = list(state, { limit: 2 });
  const second = list(state, { limit: 2, offset: 2 });
  const third = list(state, { limit: 2, offset: 4 });

  assert.equal(first.pilots.length, 2);
  assert.equal(second.pilots.length, 2);
  assert.equal(third.pilots.length, 1, "the last page is short, not padded");
  assert.equal(first.matched, 5, "matched counts the whole set, not the page");
  assert.equal(second.offset, 2, "the caller is told which page it actually got");

  // The three pages together are the whole population, each pilot once. A slice
  // taken after a re-sort would repeat some and lose others, which is the bug
  // this pins.
  const seen = ids(first).concat(ids(second), ids(third));
  assert.equal(new Set(seen).size, 5);
});

test("a page past the last one is empty, and still reports the total", () => {
  const state = population([pilotActor("a-1")], [pilotFlight("flight-1", ["a-1"])]);
  const page = list(state, { limit: 10, offset: 500 });
  assert.equal(page.pilots.length, 0);
  assert.equal(page.matched, 1,
    "an overrun is a pager that went too far, not a search that matched nothing");
});

test("the cap is clamped, not trusted", () => {
  // This feeds a picker and the request arrives off a query string. A limit of
  // zero or a negative one falls back to the default rather than returning an
  // empty page, and a caller asking for a million gets a thousand.
  const actors = [];
  for (let index = 0; index < 120; index += 1) actors.push(pilotActor(`a-${index}`));
  const state = population(actors,
    [pilotFlight("flight-1", actors.map((entry) => entry.actorID))]);

  assert.equal(list(state, { limit: 0 }).pilots.length, 100);
  assert.equal(list(state, { limit: -5 }).pilots.length, 100);
  assert.equal(list(state, { limit: "40" }).pilots.length, 40);
  assert.equal(list(state, { limit: 1_000_000 }).pilots.length, 120);
  assert.equal(list(state, { offset: -3 }).offset, 0);
});

test("a missing dependency costs the search a field rather than throwing", () => {
  // Every one of the three lookups is optional in the same way
  // `describeHullGroup` already is: an operator tool with no SDE resolver still
  // gets a list. A panel poll must not 500 because one lookup was not wired.
  const state = mixedPopulation();
  // The hauler and the police pilot both fly for Sarum; the miner does not.
  assert.equal(inspector.listPilots(state, {}, { text: "sarum" }).matched, 2,
    "the corporation on the flight still matches");
  assert.equal(inspector.listPilots(state, {}, { text: "badger" }).matched, 0,
    "with no hull lookup the hull name is simply not searchable");
  assert.equal(inspector.listPilots(state, {}).matched, 3);
});

test("the search finds a pilot by the actor id, and by its flight id", () => {
  // The ID is what an operator arrives holding: the Pilots table prints it under
  // every name, Recent Deliveries prints it, and TickStall names the flight. It
  // was not in the haystack, so pasting one back in matched nothing at all.
  const state = mixedPopulation();

  const byActor = inspector.listPilots(state, {}, { text: "a-miner" });
  assert.equal(byActor.matched, 1, "an exact actor id returns exactly that pilot");
  assert.deepEqual(ids(byActor), ["a-miner"]);

  const byFlight = inspector.listPilots(state, {}, { text: "flight-police" });
  assert.equal(byFlight.matched, 1, "the flight id finds the pilots flying it");
  assert.deepEqual(ids(byFlight), ["a-police"]);

  // Still a substring match, so an id that names nothing still matches nothing.
  assert.equal(inspector.listPilots(state, {}, { text: "a-gone" }).matched, 0);
});

test("the same population projects the same list twice", () => {
  const state = mixedPopulation();
  assert.deepEqual(list(state, { describeHullGroup }), list(state, { describeHullGroup }));
});

// ---- the loss log ----------------------------------------------------------
//
// What the runtime knew at the moment a hull died, kept. The counters it
// already had answer "how many"; this answers "which, where, to what", and it
// is bounded the way the build log is so the meta row it persists in cannot
// grow with the cluster.

function loss(overrides = {}) {
  return {
    actorID: "a-1",
    pilotName: "Ranno Vekkander",
    pilotCharacterID: 98_000_001,
    role: "hauler",
    shipTypeID: 648,
    shipName: "Badger",
    corporationID: 1_000_127,
    corporationName: "Guristas Production",
    factionID: 500010,
    factionName: "Guristas Pirates",
    homeStationID: 60003760,
    systemID: 30000142,
    cause: "conflict",
    encounterID: "enc-1",
    encounterKind: "regional_campaign_engagement",
    campaignName: "Guristas raid",
    opponentName: "Caldari Navy",
    killerCharacterID: 0,
    ...overrides,
  };
}

test("a loss is written with everything the moment knew, newest first", () => {
  const state = { shipLossLog: [] };
  inspector.recordShipLoss(state, loss(), NOW - 1_000);
  const row = inspector.recordShipLoss(state, loss({
    actorID: "a-2", cause: "physical", encounterID: null, campaignName: null,
    opponentName: null, killerCharacterID: 90_000_001, pilotName: null,
  }), NOW);
  assert.equal(state.shipLossLog.length, 2);
  assert.equal(state.shipLossLog[0], row, "the newest is first");
  assert.equal(row.lostAtMs, NOW);
  assert.equal(row.cause, "physical");
  assert.equal(row.encounterID, null);
  assert.equal(row.pilotName, null, "a pilot with no name is null, not the string 'undefined'");
  assert.equal(row.killerCharacterID, 90_000_001);
  const older = state.shipLossLog[1];
  assert.equal(older.shipName, "Badger");
  assert.equal(older.systemID, 30000142);
  assert.equal(older.factionID, 500010);
  assert.equal(older.campaignName, "Guristas raid");
  assert.equal(older.opponentName, "Caldari Navy");
});

test("a state with no log yet grows one, and a state that is not a state is left alone", () => {
  const state = {};
  assert.ok(inspector.recordShipLoss(state, loss(), NOW));
  assert.equal(state.shipLossLog.length, 1);
  assert.equal(inspector.recordShipLoss(null, loss(), NOW), null);
});

test("the log is bounded by count and by age, like the build log", () => {
  const state = { shipLossLog: [] };
  for (let index = 0; index < 5; index += 1) {
    inspector.recordShipLoss(state, loss({ actorID: `a-${index}` }), NOW + index, { limit: 3 });
  }
  assert.deepEqual(state.shipLossLog.map((row) => row.actorID), ["a-4", "a-3", "a-2"],
    "the oldest fall off the end");
  const aged = { shipLossLog: [] };
  inspector.recordShipLoss(aged, loss({ actorID: "old" }), NOW - 40 * 86_400_000);
  inspector.recordShipLoss(aged, loss({ actorID: "new" }), NOW);
  assert.deepEqual(aged.shipLossLog.map((row) => row.actorID), ["new"],
    "an entry past the retention window is dropped on the next write");
  assert.equal(inspector.SHIP_LOSS_LOG_LIMIT, 500);
  assert.equal(inspector.SHIP_LOSS_LOG_RETENTION_MS, 30 * 86_400_000);
});

test("the read narrows by corporation and window, and totals the whole match before the cut", () => {
  const state = { shipLossLog: [] };
  inspector.recordShipLoss(state, loss({ actorID: "ours-old" }), NOW - 2 * 86_400_000);
  inspector.recordShipLoss(state, loss({ actorID: "theirs", corporationID: 1_000_045 }), NOW - 3_600_000);
  inspector.recordShipLoss(state, loss({ actorID: "ours-1", killerCharacterID: 90_000_001 }), NOW - 1_800_000);
  inspector.recordShipLoss(state, loss({ actorID: "ours-2" }), NOW - 60_000);

  const ours = inspector.listShipLosses(state, { corporationID: 1_000_127 }, NOW);
  assert.deepEqual(ours.losses.map((row) => row.actorID), ["ours-2", "ours-1", "ours-old"]);
  assert.equal(ours.total, 3);
  assert.equal(ours.lastDay, 2, "the one from two days ago is not today's");
  assert.equal(ours.playerCredited, 1);
  assert.equal(ours.limit, 500);

  const page = inspector.listShipLosses(state, { corporationID: 1_000_127, limit: 1 }, NOW);
  assert.equal(page.losses.length, 1);
  assert.equal(page.total, 3, "the total is the match, not the page");

  const today = inspector.listShipLosses(state, { sinceMs: NOW - 86_400_000 }, NOW);
  assert.equal(today.total, 3, "every corporation, last 24 hours");

  assert.deepEqual(inspector.listShipLosses({}, {}, NOW).losses, [], "no log is no losses");
  // The rows come back as copies: a caller decorating them with names must not
  // write into the state.
  ours.losses[0].systemName = "Jita";
  assert.equal(state.shipLossLog[0].systemName, undefined);
});
