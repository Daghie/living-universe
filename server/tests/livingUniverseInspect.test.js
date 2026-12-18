"use strict";

// The read-only half of the population, at the runtime: one pilot, one flight,
// a filtered list of pilots, and the route network.
//
// This group exists because a pilot's fit cannot be read from the game store.
// The store carries `shipTypeID` and `profileID`; the fit those name is
// resolved inside this process by `fittedShipProfile`, so LU-Monitor's
// fitting view has to ask the runtime rather than the database. Every function
// here is a lookup, and the two things worth pinning are that it looks up the
// right thing and that it changes nothing while doing so.
//
// WHAT THIS FILE COVERS AND WHAT IT DOES NOT
//
// The projections themselves -- the list, the three by-id lookups, the route
// tallies -- take their state as an argument and live in
// livingUniverseInspector.js. They are asserted there, from a state literal,
// with no store within reach and no 8,800-line require. Duplicating those cases
// here would buy only a slower copy of them.
//
// What is left is the seam: the runtime's wrappers, and whether they hand each
// projection the right things off this instance. For `listPilots` that is four
// dependencies, three of them one-argument functions, so a wrapper wired wrong
// returns a list that is wrong in silence rather than an error. The route cases
// stay for the same reason: the wrapper's second argument is the runtime's own
// route index, built out of the SDE.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// One case needs a hull's own name, and `movementAttributes` -- the table
// `worldData` builds that from -- is a world-lane table. Everything else here
// runs on synthetic state and needs no world at all, so the lane gates that one
// case rather than the file. Linked before the runtime is required, because
// requiring it is what loads worldData.
const world = require("./helpers/referenceData").linkWorldData();
const skipWithoutWorld = world.available ? false : world.reason;

const repoRoot = path.join(__dirname, "..", "..");
const livingUniverseRuntime = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));

// One instance for the whole file rather than the process singleton. The route definitions and
// the state below are still installed through `_testing`, but into a runtime nothing outside this
// file holds, so the `setRouteDefinitionsForTest([])` in each `finally` is tidiness rather than
// the thing standing between this file and the next one.
const universe = livingUniverseRuntime.createLivingUniverseRuntime();

const {
  getActorByID, getFlightByID, getFlightForActor, listPilots, resolveFlightDestination,
} = universe.inspect;
const { setRuntimeStateForTest, setRouteDefinitionsForTest } = universe._testing;

const JITA = 30_000_142;
const PEROLD = 30_002_659;

function buildActor(actorID, overrides = {}) {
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

function buildFlight(flightID, actorIDs, overrides = {}) {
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

function buildState(actors, flights) {
  const state = {
    schemaVersion: 1,
    actors: {},
    flights: {},
    encounters: {},
    // Every collection the store requires as an object (livingUniverseState.js COLLECTION_SPECS, the
    // non-nullable ones), so a save this state reaches lands instead of failing COLLECTION_INVALID.
    retirements: {},
    offgridKills: {},
    createdAtMs: 1,
    metrics: {},
  };
  for (const actor of actors) state.actors[actor.actorID] = actor;
  for (const flight of flights) state.flights[flight.flightID] = flight;
  return state;
}

function install(actors, flights) {
  const state = buildState(actors, flights);
  setRuntimeStateForTest(state, 1);
  return state;
}

// ---- the wiring ----
//
// The list itself, and the three by-id lookups, are pure projections over a
// population and live in livingUniverseInspector.js -- asserted there from a
// state literal, in milliseconds, with no store anywhere near them. What this
// file is for is the seam: the runtime's wrappers, and whether they hand the
// projection the right things off this instance.
//
// That is a real failure mode rather than a formality. `listPilots` needs four
// things it cannot reach itself, three of them one-argument functions, and a
// wrapper that passed the wrong one would produce a list that is wrong in
// silence -- a pilot unsearchable by hull, or docked pilots sorted above live
// ones. None of the cases below would survive swapping two of the four.

test("a pilot and its flight are found by id off this instance's population", () => {
  const actor = buildActor("a-1");
  install([actor], [buildFlight("flight-1", ["a-1"])]);

  assert.equal(getActorByID("a-1"), actor, "the wrapper reads this runtime's own state");
  assert.equal(getFlightByID("flight-1").flightID, "flight-1");
  assert.equal(getFlightForActor(actor).flightID, "flight-1");

  // An id from an older generation of the population, which a resize rebuilt.
  // Null, not a throw: the panel prints "no pilot with that id".
  assert.equal(getActorByID("a-gone"), null);
  assert.equal(getFlightByID("flight-gone"), null);
});

test("nothing is found before the population exists", () => {
  setRuntimeStateForTest(null, 1);
  assert.equal(getActorByID("a-1"), null);
  assert.equal(getFlightByID("flight-1"), null);
  assert.deepEqual(listPilots({}).pilots, []);
});

test("the list is drawn from this instance's population and reports its own totals", () => {
  const actors = [];
  for (let index = 0; index < 40; index += 1) actors.push(buildActor(`a-${index}`));
  install(actors, [buildFlight("flight-1", actors.map((actor) => actor.actorID))]);

  const result = listPilots({ limit: 10 });
  assert.equal(result.pilots.length, 10);
  assert.equal(result.matched, 40, "the page says 'showing 10 of 40', not just '10'");
  assert.equal(result.scanned, 40);
});

test("the role label the client's overview shows is searchable", () => {
  // `shipDisplayNameOf` is the runtime's `getActorShipDisplayName`, which is
  // corporation plus the role's display suffix out of roleTaxonomy -- "Sarum
  // Constructions Freight Vessel". Not a field on the actor, and the one of the
  // four the inspector could not have guessed at.
  install([buildActor("a-1", { role: "hauler", corporationName: "Sarum Constructions" })],
    [buildFlight("flight-1", ["a-1"])]);

  assert.deepEqual(
    listPilots({ text: "freight vessel" }).pilots.map((entry) => entry.actor.actorID),
    ["a-1"],
  );
  assert.equal(listPilots({ text: "sarum constructions freight" }).pilots.length, 1,
    "corporation and suffix arrive as one string, in that order");
});

test("the search finds a hull by its own name, not only by its role label",
  { skip: skipWithoutWorld }, () => {
    // `movementAttributesFor` is worldData's catalogue row, and its `typeName` is
    // the hull's own name. 648 is the Badger. This is the one dependency the read
    // model could not shed, and the only case in this file that needs the world:
    // `movementAttributes` is a world-lane table.
    install([buildActor("a-1", { shipTypeID: 648, role: "hauler" })],
      [buildFlight("flight-1", ["a-1"])]);

    const byHull = listPilots({ text: "badger" }).pilots;
    assert.equal(byHull.length, 1,
      "the hull name is not on the actor and has to be looked up through worldData");
    assert.equal(byHull[0].actor.actorID, "a-1");
  });

test("an actor with no ship type of its own is resolved through its NPC profile", () => {
  // `shipTypeIDOf` is the runtime's `getActorShipTypeID`, and its fallback is the
  // reason the wrapper cannot pass the raw `shipTypeID` field: an actor minted
  // without one takes its hull from the profile named on it, which is a store the
  // inspector has no reach into. Wired wrong, exactly the pilots a fresh spawn
  // produces would have no hull group and no hull name -- with nothing said.
  //
  // Built as its own instance with `npcData` stood in for, rather than installed
  // into the singleton: the real profile lookup builds the doctrine catalog,
  // which resolves published item names out of the SDE and so is world-lane
  // work. The fallback under test is one `||`, and this keeps it in the fast
  // lane. 648 is the Badger.
  const runtime = livingUniverseRuntime.createLivingUniverseRuntime({
    npcData: {
      getNpcProfile: (profileID) =>
        (profileID === "stub_hauler" ? { profileID, shipTypeID: 648 } : null),
    },
  });
  runtime._testing.setRuntimeStateForTest(
    buildState([buildActor("a-1", { shipTypeID: 0, profileID: "stub_hauler" })],
      [buildFlight("flight-1", ["a-1"])]),
    1,
  );

  const asked = [];
  const result = runtime.inspect.listPilots({
    describeHullGroup: (typeID) => { asked.push(typeID); return "Industrial"; },
  });
  assert.deepEqual(asked, [648],
    "the group was resolved for the profile's hull, not for the actor's absent one");
  assert.deepEqual(result.facets.hullGroups, ["Industrial"]);
});

test("docked pilots sort last, on the runtime's own phase name", () => {
  // `dockedPhase` is `PHASE.DOCKED`. A wrapper that spelled the string itself
  // would rank docked pilots as in-space the day the runtime renamed the phase,
  // and the picker would bury the live ships it exists to surface.
  install([
    buildActor("a-docked", { flightID: "flight-docked" }),
    buildActor("a-virtual", { flightID: "flight-virtual" }),
    buildActor("a-live", { flightID: "flight-live" }),
  ], [
    buildFlight("flight-docked", ["a-docked"],
      { phase: livingUniverseRuntime.PHASE.DOCKED }),
    buildFlight("flight-virtual", ["a-virtual"]),
    buildFlight("flight-live", ["a-live"], { materialized: true, phase: "duty_live" }),
  ]);

  assert.deepEqual(
    listPilots({}).pilots.map((entry) => entry.actor.actorID),
    ["a-live", "a-virtual", "a-docked"],
  );
});

test("the query reaches the projection unaltered", () => {
  // The wrapper takes the query and passes it through. Every filter, the cap, the
  // page and the caller's own resolver are the inspector's to apply; a wrapper
  // that dropped one would narrow nothing and cap at the default.
  install([
    buildActor("a-hauler", { role: "hauler" }),
    buildActor("a-miner", { role: "miner", flightID: "flight-miner" }),
  ], [
    buildFlight("flight-1", ["a-hauler"]),
    buildFlight("flight-miner", ["a-miner"], { homeCorporationName: "Deep Core Mining" }),
  ]);

  assert.deepEqual(
    listPilots({ role: "miner" }).pilots.map((entry) => entry.actor.actorID), ["a-miner"],
  );
  assert.deepEqual(
    listPilots({ corporation: "Deep Core Mining" }).pilots
      .map((entry) => entry.actor.actorID), ["a-miner"],
  );
  assert.equal(listPilots({ limit: 1 }).pilots.length, 1);
  assert.equal(listPilots({ limit: 1, offset: 1 }).offset, 1);
  assert.deepEqual(listPilots({}).facets.roles, ["hauler", "miner"]);
});

// ---- where a flight is going ----

test("a flight's destination is the end of its route it is heading for", () => {
  setRouteDefinitionsForTest([{
    routeID: "route-1",
    kind: "network",
    systemIDs: [JITA, PEROLD],
    endpointStationIDs: [60_003_760, 60_004_588],
  }]);
  try {
    const outbound = buildFlight("flight-1", ["a-1"], { routeID: "route-1", direction: 1 });
    assert.equal(resolveFlightDestination(outbound).systemID, PEROLD);
    assert.equal(resolveFlightDestination(outbound).arrived, false);

    // The turn is what makes this worth reading off `direction` rather than off
    // a stored field: a flight that reaches an end flips and comes back, and
    // the destination has to flip with it rather than going stale.
    const inbound = buildFlight("flight-1", ["a-1"], { routeID: "route-1", direction: -1 });
    assert.equal(resolveFlightDestination(inbound).systemID, JITA);
    assert.equal(resolveFlightDestination(inbound).arrived, true,
      "a flight sitting on its own endpoint has arrived, and the card must not " +
      "claim it is on its way to where it already is");

    // A roamer, or a flight between assignments. Null rather than the system it
    // happens to be in, which would read as a destination it never had.
    assert.equal(resolveFlightDestination(buildFlight("flight-2", [])), null);
    assert.equal(resolveFlightDestination(null), null);
  } finally {
    setRouteDefinitionsForTest([]);
  }
});

// ---- paging ----

test("a page continues the one before it rather than re-sorting", () => {
  const actors = [];
  const flights = [];
  for (let index = 1; index <= 5; index += 1) {
    actors.push(buildActor(`a-${index}`, { flightID: `flight-${index}` }));
    flights.push(buildFlight(`flight-${index}`, [`a-${index}`]));
  }
  install(actors, flights);

  const first = listPilots({ limit: 2 });
  const second = listPilots({ limit: 2, offset: 2 });
  const third = listPilots({ limit: 2, offset: 4 });

  assert.equal(first.pilots.length, 2);
  assert.equal(second.pilots.length, 2);
  assert.equal(third.pilots.length, 1, "the last page is short, not padded");
  assert.equal(first.matched, 5, "matched counts the whole set, not the page");
  assert.equal(second.offset, 2, "the caller is told which page it actually got");

  // The three pages together are the whole population, each pilot once. A slice
  // taken after a re-sort would repeat some and lose others, which is the bug
  // this pins.
  const seen = [...first.pilots, ...second.pilots, ...third.pilots]
    .map((entry) => entry.actor.actorID);
  assert.equal(new Set(seen).size, 5);
});

test("a page past the last one is empty, and still reports the total", () => {
  install([buildActor("a-1")], [buildFlight("flight-1", ["a-1"])]);
  const page = listPilots({ limit: 10, offset: 500 });
  assert.equal(page.pilots.length, 0);
  assert.equal(page.matched, 1,
    "an overrun is a pager that went too far, not a search that matched nothing");
});

// ---- the route network ----

const ROUTES = [
  {
    routeID: "jita_perimeter",
    kind: "network",
    routeClass: "trunk",
    riskBand: "highsec",
    systemIDs: [JITA, PEROLD],
    endpointStationIDs: [60_003_760, 60_004_588],
    edges: [{ sourceSystemID: JITA, destinationSystemID: PEROLD }],
  },
  {
    routeID: "perimeter_jita",
    kind: "network",
    routeClass: "bulk",
    riskBand: "lowsec",
    systemIDs: [PEROLD, JITA],
    endpointStationIDs: [60_004_588, 60_003_760],
    // The same pair of systems, flown the other way.
    edges: [{ sourceSystemID: PEROLD, destinationSystemID: JITA }],
  },
  {
    routeID: "mining_jita",
    kind: "duty",
    resourceFamily: "ore",
    riskBand: "highsec",
    systemIDs: [JITA],
    stationID: 60_003_760,
  },
];

test("the topology counts what exists, and counts a two-way leg once", () => {
  install([], []);
  // After `install`, which rebuilds the route index from the SDE this lane does
  // not have.
  setRouteDefinitionsForTest(ROUTES);
  try {
    const { topology } = universe.inspect.summarizeRoutes(1);
    assert.equal(topology.routes, 3);
    assert.equal(topology.networkRoutes, 2);
    assert.equal(topology.dutyRoutes, 1);
    assert.equal(topology.systems, 2);
    assert.equal(topology.gateLegs, 1,
      "Jita to Perimeter and Perimeter to Jita are one piece of network, and " +
      "counting the direction rather than the pair doubles every trunk route");
    assert.deepStrictEqual(topology.byRiskBand, { highsec: 2, lowsec: 1 });
  } finally {
    setRouteDefinitionsForTest([]);
  }
});

test("the topology survives an empty population", () => {
  install([], []);
  setRouteDefinitionsForTest(ROUTES);
  try {
    const summary = universe.inspect.summarizeRoutes(1);
    // A world that has not spawned yet still has its roads. Reporting zero
    // routes would read as a broken network rather than an unbuilt population.
    assert.equal(summary.topology.routes, 3);
    assert.equal(summary.pilotsOnRoutes, 0);
    assert.deepStrictEqual(summary.unrouted, { flights: 0, pilots: 0 });
  } finally {
    setRouteDefinitionsForTest([]);
  }
});

test("traffic is tallied per route, and a roamer counts as off the network", () => {
  install(
    [
      buildActor("a-1", { flightID: "flight-1" }),
      buildActor("a-2", { flightID: "flight-1" }),
      buildActor("a-3", { flightID: "flight-2" }),
      buildActor("a-4", { flightID: "flight-3" }),
    ],
    [
      buildFlight("flight-1", ["a-1", "a-2"], {
        routeID: "jita_perimeter", direction: 1, materialized: true,
      }),
      buildFlight("flight-2", ["a-3"], {
        routeID: "jita_perimeter", direction: -1, phase: "docked",
      }),
      // No route: a roamer, or a flight between assignments.
      buildFlight("flight-3", ["a-4"], { routeID: "" }),
    ],
  );
  setRouteDefinitionsForTest(ROUTES);
  try {
    const summary = universe.inspect.summarizeRoutes(1);
    const busiest = summary.traffic[0];

    assert.equal(busiest.routeID, "jita_perimeter");
    assert.equal(busiest.flights, 2);
    assert.equal(busiest.pilots, 3);
    assert.equal(busiest.materialized, 2, "only a materialized hull is a real ship");
    assert.equal(busiest.docked, 1);
    assert.equal(busiest.jumps, 1);
    assert.equal(summary.pilotsOnRoutes, 3);
    assert.deepStrictEqual(summary.unrouted, { flights: 1, pilots: 1 },
      "a roamer is flying, it is just not flying anything the network describes");

    // A route nobody is on is still a row, because "nothing is using the Tama
    // run" is an answer and a missing row is not.
    assert.equal(summary.traffic.length, 3);
    assert.equal(summary.traffic[summary.traffic.length - 1].pilots, 0);
  } finally {
    setRouteDefinitionsForTest([]);
  }
});

test("destinations count where a flight is heading, not where it is sitting", () => {
  install(
    [buildActor("a-1", { flightID: "flight-1" }), buildActor("a-2", { flightID: "flight-2" })],
    [
      // Outbound: heading for Perold, currently in Jita.
      buildFlight("flight-1", ["a-1"], { routeID: "jita_perimeter", direction: 1 }),
      // Inbound and already home, so it counts towards Jita as arrived rather
      // than as somebody still on the way.
      buildFlight("flight-2", ["a-2"], { routeID: "jita_perimeter", direction: -1 }),
    ],
  );
  setRouteDefinitionsForTest(ROUTES);
  try {
    const summary = universe.inspect.summarizeRoutes(1);
    const byID = new Map(summary.destinations.map((entry) => [entry.systemID, entry]));

    assert.equal(byID.get(PEROLD).pilots, 1);
    assert.equal(byID.get(PEROLD).arrived, 0);
    assert.equal(byID.get(JITA).pilots, 1);
    assert.equal(byID.get(JITA).arrived, 1,
      "a hub full of flights that have got there is not a hub with inbound traffic");
  } finally {
    setRouteDefinitionsForTest([]);
  }
});

test("looking changes nothing", () => {
  const actor = buildActor("a-1");
  const flight = buildFlight("flight-1", ["a-1"]);
  install([actor], [flight]);
  const actorBefore = JSON.stringify(actor);
  const flightBefore = JSON.stringify(flight);

  listPilots({ text: "pilot", limit: 5 });
  getActorByID("a-1");
  getFlightForActor(actor);

  assert.equal(JSON.stringify(actor), actorBefore);
  assert.equal(JSON.stringify(flight), flightBefore);
});

// ---- the status wrapper ----

// `getStatus` itself is now `livingUniverseInspector.getUniverseStatus`, driven
// from state literals in livingUniverseInspector.test.js. What is left in the
// runtime is the binding: the store-open, the memoizing coverage cache, and the
// handing of this module's own state to the read.
//
// That binding is one line, and it is exactly the line a state literal cannot
// reach. It is asserted here, where the runtime is already required. Handing the
// read the wrong state -- or no state -- produces a status full of zeros that
// looks entirely healthy, which is why it is worth cases of its own.
//
// These four are world-lane, and not because of anything the status read does:
// the wrapper asks the economy runtime for its own status and for a replacement
// coverage audit, and both resolve doctrine item names out of the SDE. That was
// true before this moved and is why `getStatus` has never been callable in the
// five-second lane. The arithmetic it used to contain now is, in
// livingUniverseInspector.test.js.

test("the status the runtime reports is a read of the state the runtime holds", { skip: skipWithoutWorld }, () => {
  install(
    [buildActor("a-1"), buildActor("a-2", { role: "miner" })],
    [buildFlight("flight-1", ["a-1", "a-2"])],
  );
  const status = universe.getStatus(1_000);
  assert.equal(status.actorCount, 2);
  assert.equal(status.flightCount, 1);
  assert.deepEqual(status.roles, { hauler: 1, miner: 1 });
  assert.deepEqual(status.systems, { [JITA]: 2 });
  // Both pilots are in space and virtual, so both are visible in Local and
  // neither is in the available pool.
  assert.equal(status.localPilotCount, 2);
  assert.equal(status.availablePilots, 0);
});

test("the runtime hands a Pilots-tab reader the work evidence for the population it holds", { skip: skipWithoutWorld }, () => {
  // LU Monitor classifies pilots by what they are doing from the same #244
  // evidence index the status census reads. It has no other way to reach the
  // runtime's state, so the seam has to hand back an index over *this*
  // population -- and a runtime with no population has no evidence to hand back,
  // which the reader reports as unknown rather than as idle.
  install(
    [buildActor("a-1"), buildActor("a-2", { role: "miner" })],
    [buildFlight("flight-1", ["a-1", "a-2"])],
  );
  const evidence = universe.inspect.getRoleWorkEvidence();
  assert.ok(evidence && evidence.byFlightID instanceof Map, "an evidence index over the held state");
  assert.equal(evidence.work.builds, 1);
  assert.equal(typeof evidence.authorizeActorBase, "function", "with the legal-base audit the census uses");

  const activity = require(path.join(
    repoRoot, "server/src/space/npc/ambientTraffic/livingPilotActivity"));
  const index = activity.createPilotActivityIndex({ evidence });
  const state = universe.inspect.listFlights();
  assert.equal(state.length, 1);
  const flight = getFlightByID("flight-1");
  const hauler = getActorByID("a-1");
  // No job is assigned, so the hauler is judged on the contract and not on a job.
  assert.ok(["idle", "blocked", "unknown"].includes(index.activityOf(hauler, flight).key));
  assert.equal(index.workFor(hauler, flight), null);
  // The miner is read from its flight, and says so.
  assert.equal(index.activityOf(getActorByID("a-2"), flight).source, "flight");

  setRuntimeStateForTest(null, 1);
  assert.equal(universe.inspect.getRoleWorkEvidence(), null, "no population, no evidence");
});

test("a cleared population still answers, rather than throwing", { skip: skipWithoutWorld }, () => {
  // Asking a runtime with no population for its status is the case that used to
  // throw a TypeError, out of `livingConflictRuntime.getStatus`, which read a
  // per-campaign metrics map that its own empty-state fallback does not build.
  // Both the chat command and LU Monitor call this, so a fresh server crashed on
  // being asked how it was doing. Fixed 2026-09-02, with the guard's own cases
  // in livingConflictRuntime.test.js.
  //
  // The counts are deliberately not asserted: clearing the population makes the
  // next `getStatus` open the state store, and what that store holds is a
  // property of the tree this runs in rather than of the read.
  install([buildActor("a-1")], [buildFlight("flight-1", ["a-1"])]);
  assert.equal(universe.getStatus(1_000).actorCount, 1);
  setRuntimeStateForTest(null, 1);
  const status = universe.getStatus(1_000);
  assert.equal(typeof status.actorCount, "number");
  assert.equal(typeof status.conflict.active, "number");
  assert.ok(Array.isArray(status.conflict.campaigns), "the campaign list survives an empty world");
});

test("the runtime still fills in the figures that are not reads of the world", { skip: skipWithoutWorld }, () => {
  // The scheduler queues, the shared budget and the persistence counters
  // describe the runtime rather than the world it simulates, so the read is
  // handed their results rather than computing them. If the wrapper stopped
  // computing them the panel would draw a status with holes in it.
  install([buildActor("a-1")], [buildFlight("flight-1", ["a-1"])]);
  const status = universe.getStatus(1_000);
  assert.equal(typeof status.scheduler.queueSize, "number");
  assert.equal(typeof status.physicalBudget.limits.global, "number");
  assert.equal(typeof status.persistenceIntervalMs, "number");
  assert.equal(typeof status.persistence.pending.actorRows, "number");
  assert.equal(typeof status.replacementCoverage.ageMs, "number");
  assert.equal(typeof status.conflict.active, "number");
  assert.equal(typeof status.economy, "object");
  // The roaming block is layered onto the conflict status by the read.
  assert.equal(typeof status.conflict.roaming.enabled, "boolean");
});

test("the chat line the runtime prints describes the world it is holding", { skip: skipWithoutWorld }, () => {
  install(
    [buildActor("a-1"), buildActor("a-2")],
    [buildFlight("flight-1", ["a-1", "a-2"])],
  );
  const line = universe.formatStatus(1_000);
  assert.match(
    line,
    /^Living universe is (enabled|disabled): 2\/\d+ persistent actors in 1 flights\./,
  );
  assert.match(line, /Roles: hauler 2\./);
});

// ---- the loss log, at the runtime ----
//
// The log itself is asserted in livingUniverseInspector.test.js from a state
// literal. What is left is the seam: that a destruction the runtime records
// writes the row, from the hull that was lost rather than the one the ledger
// handed out next, and that the inspect wrapper reads it back off this
// instance.

// World lane: recording a destruction also issues the replacement hull, and
// that reaches the doctrine catalog, which is reference data.
test("recording a destruction writes the loss log from the hull that died", { skip: skipWithoutWorld }, () => {
  const actor = buildActor("actor-lost", {
    role: "hauler", shipTypeID: 648, corporationID: 1_000_127,
    corporationName: "Sarum Constructions", factionID: 500003, factionName: "Amarr Empire",
    homeStationID: 60_003_760, currentSystemID: PEROLD,
  });
  const state = install([actor], [buildFlight("flight-1", ["actor-lost"])]);

  universe.machines.recordShipDestruction(actor, "physical", {
    nowMs: 1_700_000_000_000,
    systemID: JITA,
    encounterID: "flight-loss:flight-1:1700000000000",
    killerCharacterID: 90_000_001,
  });

  assert.equal(state.shipLossLog.length, 1);
  const [row] = state.shipLossLog;
  assert.equal(row.actorID, "actor-lost");
  assert.equal(row.pilotName, "Pilot actor-lost", "the name is captured, because the actor will forget it");
  assert.equal(row.shipTypeID, 648, "the hull that died, not whatever the pilot flies next");
  assert.equal(row.corporationID, 1_000_127);
  assert.equal(row.factionID, 500003);
  assert.equal(row.systemID, JITA, "the context's system beats the actor's home");
  assert.equal(row.cause, "physical");
  assert.equal(row.killerCharacterID, 90_000_001);
  assert.equal(row.lostAtMs, 1_700_000_000_000);

  const read = universe.inspect.listShipLosses(
    { corporationID: 1_000_127 }, 1_700_000_000_000,
  );
  assert.equal(read.total, 1);
  assert.equal(read.lastDay, 1);
  assert.equal(read.playerCredited, 1);
  assert.equal(read.losses[0].shipTypeID, 648);
  assert.equal(universe.inspect.listShipLosses({ corporationID: 1 }).total, 0,
    "another corporation sees none of it");
});
