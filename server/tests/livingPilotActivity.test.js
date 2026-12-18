"use strict";
require("./helpers/testEnv")();

// The Pilots tab's activity view: what a pilot is doing, what a freight pilot is
// hauling, and the work it costs to know at the shipped 5,000 pilots.
//
// Fixtures are built the way the runtime writes them: a freight job is the shape
// livingEconomyRuntime creates (kind, status, both stations, routeSpec with its
// endpoint stations, priorityDemandKinds), a flight carries the fields the
// route walk reads, and the evidence index is the real #244 one built over them
// -- so the classifier is judged against the same records the census is.

const test = require("node:test");
const assert = require("node:assert/strict");

const activity = require("../src/space/npc/ambientTraffic/livingPilotActivity");
const contracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const inspector = require("../src/space/npc/ambientTraffic/livingUniverseInspector");

const SYSTEMS = [30_000_001, 30_000_002, 30_000_003, 30_000_004, 30_000_005];
const SOURCE = 60_000_001;
const DEST = 60_000_009;

function route(overrides = {}) {
  return {
    routeID: "living_dynamic_60000001_60000009",
    systemIDs: SYSTEMS,
    endpointStationIDs: [SOURCE, DEST],
    riskBand: "highsec",
    dynamic: true,
    ...overrides,
  };
}

function job(overrides = {}) {
  return {
    jobID: "LEJ-000001",
    kind: "station_freight",
    status: "in_transit",
    routeID: route().routeID,
    assignedFlightID: "flight-1",
    sourceStationID: SOURCE,
    destinationStationID: DEST,
    typeID: 1230,
    typeName: "Veldspar",
    quantity: 40_500,
    cargoVolume: 4_050,
    estimatedValue: 405_000,
    jumps: 4,
    estimatedTravelMinutes: 20,
    routeSpec: route(),
    sourceReservationStatus: "applied",
    priorityDemandKinds: ["production_input"],
    procurementOrderID: null,
    createdAtMs: 1_000_000,
    reservedAtMs: 1_000_000,
    ...overrides,
  };
}

function actor(id, role, flightID, overrides = {}) {
  return { actorID: id, role, flightID, homeStationID: SOURCE, ...overrides };
}

function flight(id, actorIDs, overrides = {}) {
  return {
    flightID: id,
    family: "hauler",
    phase: "virtual_transit",
    materialized: false,
    currentSystemID: SYSTEMS[2],
    routeID: route().routeID,
    freightJobID: null,
    actorIDs,
    ...overrides,
  };
}

function world({ jobs = [], trades = [], flights = [], actors = [] } = {}) {
  const livingState = {
    actors: Object.fromEntries(actors.map((row) => [row.actorID, row])),
    flights: Object.fromEntries(flights.map((row) => [row.flightID, row])),
  };
  const economyState = {
    jobs: Object.fromEntries(jobs.map((row) => [row.jobID, row])),
    stationTrades: Object.fromEntries(trades.map((row) => [row.tradeID, row])),
  };
  return { livingState, economyState, evidence: contracts.buildEvidenceIndex({ livingState, economyState }) };
}

function indexFor(scenario, extra = {}) {
  return activity.createPilotActivityIndex({ evidence: scenario.evidence, ...extra });
}

function single(role, flightOverrides, jobOverrides, actorOverrides = {}) {
  const pilot = actor("actor-1", role, "flight-1", actorOverrides);
  const wing = flight("flight-1", ["actor-1"], {
    freightJobID: jobOverrides === null ? null : "LEJ-000001", ...flightOverrides,
  });
  const scenario = world({
    jobs: jobOverrides === null ? [] : [job(jobOverrides)],
    flights: [wing], actors: [pilot],
  });
  return { pilot, wing, index: indexFor(scenario), scenario };
}

// ---- an active hauler on a multi-leg route ----

test("a hauler mid-route is hauling, and the job says what, from where, to where and on which leg", () => {
  const { pilot, wing, index } = single("hauler", { currentSystemID: SYSTEMS[2] }, {});
  const row = index.activityOf(pilot, wing);
  assert.equal(row.key, "hauling");
  assert.equal(row.label, "Hauling");
  assert.equal(row.blocker, null);
  assert.equal(row.workID, "LEJ-000001");

  const work = index.workFor(pilot, wing);
  assert.equal(work.kind, "job");
  assert.equal(work.jobID, "LEJ-000001");
  assert.deepEqual(
    { typeID: work.assignmentCargo.typeID, name: work.assignmentCargo.typeName, quantity: work.assignmentCargo.quantity, aboard: work.assignmentCargo.aboard },
    { typeID: 1230, name: "Veldspar", quantity: 40_500, aboard: true },
  );
  assert.equal(work.cargo.quantity, null, "flight evidence alone does not prove an actor's cargo share");
  assert.equal(work.cargo.custodyKnown, false);
  // The final stop is the job's destination, not the next waypoint.
  assert.equal(work.from.stationID, SOURCE);
  assert.equal(work.to.stationID, DEST);
  assert.equal(work.legToStationID, DEST);
  assert.equal(work.route.jumps, 4);
  assert.equal(work.route.currentIndex, 2);
  assert.equal(work.route.currentSystemID, SYSTEMS[2]);
  assert.equal(work.route.nextSystemID, SYSTEMS[3]);
  assert.equal(work.route.source, "job.routeSpec");
  assert.equal(work.purpose.kind, "production_input");
  assert.equal(work.purpose.label, "Production input");
  assert.equal(work.etaSource, "planned_travel_minutes");
  assert.equal(work.etaAtMs, 1_000_000 + 20 * 60_000);
  assert.deepEqual(work.gaps, []);
});

test("the job's own status decides loading, hauling and delivering", () => {
  const cases = [
    ["reserving", "docked", 0, "loading", "reserving_cargo"],
    // Cargo reserved but the flight has not left the source dock.
    ["in_transit", "docked", 0, "loading", "awaiting_departure"],
    ["in_transit", "virtual_transit", 1, "hauling", "carrying"],
    ["delivery_pending", "docked", 4, "delivering", "arrived_settling"],
  ];
  for (const [status, phase, at, key, stage] of cases) {
    const { pilot, wing, index } = single(
      "hauler", { phase, currentSystemID: SYSTEMS[at] },
      { status, sourceReservationStatus: status === "reserving" ? "pending" : "applied" },
    );
    const row = index.activityOf(pilot, wing);
    assert.equal(row.key, key, `${status}/${phase}`);
    assert.equal(index.workFor(pilot, wing).stage, stage, `${status}/${phase}`);
  }
});

test("a job that is staged is not reported as blocked while its reservation lands", () => {
  const { pilot, wing, index } = single("hauler", { phase: "docked", currentSystemID: SYSTEMS[0] },
    { status: "reserving", sourceReservationStatus: "pending" });
  // #244 calls this FREIGHT_SOURCE_CUSTODY_PENDING; the job status already says loading.
  assert.equal(index.activityOf(pilot, wing).key, "loading");
  assert.equal(index.activityOf(pilot, wing).blocker, "FREIGHT_SOURCE_CUSTODY_PENDING");
});

// ---- market collection: the job re-points itself at each leg ----

test("a market collection is judged by its trade, not by the leg its job currently names", () => {
  const home = 60_000_100;
  const market = 60_000_200;
  const trade = {
    tradeID: "trade-1", status: "awaiting_collection", stationID: market, destinationStationID: home,
    collection: { jobID: "coll-1", returning: false, ready: false },
  };
  const outbound = route({ routeID: "out", endpointStationIDs: [home, market] });
  const back = route({ routeID: "back", endpointStationIDs: [market, home] });
  const collection = job({
    jobID: "coll-1", kind: "station_collection", stationCollection: true, stationTradeID: "trade-1",
    status: "in_transit", sourceStationID: home, destinationStationID: market,
    collectionHomeStationID: home, routeID: "out", routeSpec: outbound, returnRouteSpec: back,
    sourceReservationStatus: "not-required", priorityDemandKinds: [],
  });
  const make = (returning) => {
    const wing = flight("flight-1", ["actor-1"], { freightJobID: "coll-1", currentSystemID: SYSTEMS[1] });
    const t = { ...trade, status: "awaiting_collection", collection: { ...trade.collection, returning, ready: returning } };
    const j = returning
      ? { ...collection, sourceStationID: market, destinationStationID: home, routeID: "back", routeSpec: back }
      : collection;
    const scenario = world({ jobs: [j], trades: [t], flights: [wing], actors: [actor("actor-1", "hauler", "flight-1")] });
    return { wing, index: indexFor(scenario), pilot: scenario.livingState.actors["actor-1"] };
  };

  const out = make(false);
  assert.equal(out.index.activityOf(out.pilot, out.wing).key, "to_pickup");
  const outWork = out.index.workFor(out.pilot, out.wing);
  assert.equal(outWork.from.stationID, market, "pickup is where the goods are bought");
  assert.equal(outWork.to.stationID, home, "the final stop is home even on the outbound leg");
  assert.equal(outWork.legToStationID, market);
  assert.equal(outWork.assignmentCargo.aboard, false);
  assert.equal(outWork.purpose.kind, "market_collection");
  assert.equal(outWork.requestID, "trade-1");

  const back_ = make(true);
  assert.equal(back_.index.activityOf(back_.pilot, back_.wing).key, "hauling");
  const backWork = back_.index.workFor(back_.pilot, back_.wing);
  assert.equal(backWork.from.stationID, market);
  assert.equal(backWork.to.stationID, home);
  assert.equal(backWork.assignmentCargo.aboard, true);
});

// ---- travelling to a pickup ----

test("a hauler flying empty to a pickup is travelling to pickup, and the hint is labelled a hint", () => {
  const { pilot, wing, index } = single("hauler", {
    phase: "virtual_transit", currentSystemID: SYSTEMS[1],
    freightReposition: {
      status: "enroute", fromStationID: DEST, targetStationID: SOURCE, hintedTypeID: 1224,
      hintedDestinationStationID: 60_000_055, routeID: "reposition", jumps: 3,
      priorityDemandKinds: ["outpost_supply"],
    },
  }, null);
  assert.equal(index.activityOf(pilot, wing).key, "to_pickup");
  const work = index.workFor(pilot, wing);
  assert.equal(work.kind, "reposition");
  assert.equal(work.from.stationID, SOURCE);
  assert.equal(work.to.stationID, 60_000_055);
  assert.equal(work.cargo.quantity, 0);
  assert.equal(work.cargo.aboard, false);
  assert.equal(work.jobID, null);
  assert.ok(work.gaps.some((gap) => /quantity is decided at the pickup dock/.test(gap)));
  assert.ok(work.gaps.some((gap) => /hint/.test(gap)));
});

// ---- idle, blocked, unknown ----

// ecd66155 and docs/LU-MONITOR.md define unassigned, eligible transport as
// idle_ready in both the census and the Pilots tab; idle is only a phase read.
test("docked transport with no job is ready for work, and that is not a blocker", () => {
  for (const role of ["hauler", "courier", "market_operator"]) {
    const { pilot, wing, index } = single(role, { phase: "docked", currentSystemID: SYSTEMS[0] }, null,
      { stockDrawn: true });
    const row = index.activityOf(pilot, wing);
    assert.equal(row.key, "idle_ready", role);
    assert.equal(row.label, "Ready for work");
    assert.equal(row.contractStatus, "idle_ready");
    assert.equal(row.blocker, null);
    assert.equal(index.workFor(pilot, wing), null, "nothing assigned, nothing to describe");
  }
});

test("transport with a missing assigned job or stranded manifest keeps its contract blocker", () => {
  for (const role of ["hauler", "courier", "market_operator"]) {
    for (const assignment of [
      { freightJobID: "missing-job" },
      { freightManifest: { jobID: "missing-job", quantity: 500 } },
    ]) {
      const { pilot, wing, index, scenario } = single(role,
        { phase: "docked", ...assignment }, null, { stockDrawn: true });
      const contract = contracts.evaluateActor({ actor: pilot, flight: wing,
        legallyBased: true, evidenceIndex: scenario.evidence });
      const row = index.activityOf(pilot, wing);
      assert.equal(contract.status, "blocked");
      assert.equal(row.key, "blocked", role);
      assert.equal(row.blocker, contract.blocker);
      assert.ok(row.blocker);
      assert.equal(index.workFor(pilot, wing), null, "no job record to invent");
    }
  }
});

test("a hauler whose corporation has no hull for it is blocked, with the reason", () => {
  const { pilot, wing, index } = single("hauler", { phase: "docked", currentSystemID: SYSTEMS[0] }, null,
    { awaitingStockShipTypeID: 648, stockDrawn: false });
  const row = index.activityOf(pilot, wing);
  assert.equal(row.key, "blocked");
  assert.equal(row.blocker, "AWAITING_CORPORATION_HULL_STOCK");
  assert.equal(row.contractStatus, "blocked");
});

test("a job on a grounded hauler is blocked rather than hauling", () => {
  const { pilot, wing, index } = single("hauler", { phase: "docked", currentSystemID: SYSTEMS[0] }, {},
    { awaitingStockShipTypeID: 648, stockDrawn: false });
  assert.equal(index.activityOf(pilot, wing).key, "blocked");
  assert.equal(index.workFor(pilot, wing).jobID, "LEJ-000001", "the job it is blocked on is still shown");
});

test("a reader with no evidence reports unknown, never idle", () => {
  const pilot = actor("actor-1", "hauler", "flight-1");
  const wing = flight("flight-1", ["actor-1"], { phase: "docked" });
  const index = activity.createPilotActivityIndex({ evidence: null });
  const row = index.activityOf(pilot, wing);
  assert.equal(row.key, "unknown");
  assert.equal(row.blocker, contracts.UNKNOWN_REASON);
  assert.equal(index.hasEvidence, false);
  assert.equal(index.activityOf(pilot, null).key, "unknown", "no flight record is unknown too");
});

// ---- missing data is labelled, not filled in ----

test("a job with no route on record says so and still names its stations", () => {
  const { pilot, wing, index } = single("hauler", { dynamicRouteSpec: null, currentSystemID: SYSTEMS[1] },
    { routeSpec: null, routeID: "legacy" });
  // The evaluator refuses a job with no custody route; the classifier reports it blocked...
  assert.equal(index.activityOf(pilot, wing).key, "blocked");
  const work = index.workFor(pilot, wing);
  // ...and the card keeps what the job does record, and lists what it lacks.
  assert.equal(work.from.stationID, SOURCE);
  assert.equal(work.to.stationID, DEST);
  assert.equal(work.route, null);
  assert.ok(work.gaps.includes("no route recorded on this job or flight"));
});

test("a job with no destination does not get one invented from its route", () => {
  const work = activity.describeFreightAssignment(
    flight("flight-1", ["actor-1"], { dynamicRouteSpec: route() }),
    { freightJob: job({ destinationStationID: 0, routeSpec: route() }) },
  );
  assert.equal(work.to.stationID, null);
  assert.ok(work.gaps.includes("final destination not recorded on this job"));
  // The route's own last endpoint is right there and is deliberately not used.
  assert.equal(work.route.systemIDs[work.route.systemIDs.length - 1], SYSTEMS[4]);
});

test("a flight that has left its recorded route has no leg, not a wrong one", () => {
  const { pilot, wing, index } = single("hauler", { currentSystemID: 30_999_999 }, {});
  const work = index.workFor(pilot, wing);
  assert.equal(work.route.currentIndex, -1);
  assert.equal(work.route.nextSystemID, null);
});

// ---- a convoy's escorts fly the job; they do not hold it ----

test("escorts on a flight with a freight job show the job, and say they are not the hold", () => {
  const escort = actor("actor-1", "escort", "flight-1");
  const wing = flight("flight-1", ["actor-1"], { family: "convoy", freightJobID: "LEJ-000001" });
  const scenario = world({ jobs: [job()], flights: [wing], actors: [escort] });
  const index = indexFor(scenario);
  assert.equal(index.activityOf(escort, wing).key, "hauling");
  const work = index.workFor(escort, wing);
  assert.equal(work.jobID, "LEJ-000001");
  assert.ok(work.gaps.includes("this pilot is not a freight hull; the job belongs to its flight"));
  assert.equal(work.assignmentCargo.quantity, 40500);
  assert.equal(work.cargo.quantity, 0);
  assert.equal(work.cargo.aboard, false);
});

test("the same flight assignment shows each real carrier's share and an escort's empty hold", () => {
  const pilots = [actor("h1", "hauler", "flight-1"), actor("h2", "hauler", "flight-1"), actor("e1", "escort", "flight-1")];
  const wing = flight("flight-1", pilots.map(p => p.actorID), { freightJobID: "LEJ-000001" });
  // 6,000 m3 needs two 4,500 m3 holds under the runtime's 90% loading rule.
  const shipment = job({ quantity: 60000, cargoVolume: 6000, cargoCapacityM3: 4500,
    estimatedValue: 600000, cargoActorIDs: ["h1", "h2"] });
  const scenario = world({ jobs: [shipment], actors: pilots, flights: [wing] });
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  state.jobs[shipment.jobID] = shipment; runtime._testing.setRuntimeStateForTest(state);
  const index = indexFor(scenario, { getActorCargo: runtime.getActorCargo });
  const work = pilots.map(p => index.workFor(p, wing));
  assert.deepEqual(work.map(w => w.assignmentCargo.quantity), [60000, 60000, 60000]);
  assert.deepEqual(work.map(w => w.cargo.quantity), [30000, 30000, 0]);
  assert.equal(work.reduce((sum, w) => sum + w.cargo.quantity, 0), 60000);
  assert.deepEqual(work.map(w => w.cargo.aboard), [true, true, false]);
  assert.deepEqual(work.map(w => w.cargo.volumeM3), [3000, 3000, 0]);
  shipment.quantity = 100; shipment.cargoVolume = 10;
  const lightIndex = indexFor(scenario, { getActorCargo: runtime.getActorCargo });
  const lightWork = pilots.map(p => lightIndex.workFor(p, wing));
  assert.deepEqual(lightWork.map(w => w.assignmentCargo.quantity), [100, 100, 100]);
  assert.deepEqual(lightWork.map(w => w.cargo.quantity), [100, 0, 0],
    "a shipment fitting one hold does not appear aboard the other hauler");
  assert.deepEqual(lightWork.map(w => w.cargo.aboard), [true, false, false]);
});

test("a non-freight pilot with no freight assignment is judged on its own work", () => {
  const police = actor("actor-1", "police", "flight-1");
  const patrol = flight("flight-1", ["actor-1"], { family: "police", phase: "docked" });
  const index = indexFor(world({ flights: [patrol], actors: [police] }));
  const row = index.activityOf(police, patrol);
  assert.notEqual(row.key, "hauling");
  assert.equal(index.workFor(police, patrol), null);
  assert.equal(row.legalBaseAudited, false);
});

test("a miner is classified from its flight alone, and the row says so", () => {
  const miner = actor("actor-1", "miner", "flight-1");
  const docked = flight("flight-1", ["actor-1"], { family: "miner", phase: "docked" });
  const working = flight("flight-2", ["actor-2"], { family: "miner", phase: "duty" });
  const index = indexFor(world({ flights: [docked, working], actors: [miner] }));
  const idle = index.activityOf(miner, docked);
  assert.equal(idle.key, "idle");
  assert.equal(idle.source, "flight");
  const busy = index.activityOf({ ...miner, actorID: "actor-2", flightID: "flight-2" }, working);
  assert.equal(busy.key, "working");
  assert.equal(busy.source, "flight");
});

// ---- the legal-base audit runs for freight roles only, once per flight ----

test("the legal-base audit is asked once per freight flight and never for other roles", () => {
  const asked = [];
  const actors = [
    actor("h-1", "hauler", "f-1"), actor("h-2", "hauler", "f-1"), actor("h-3", "hauler", "f-1"),
    actor("p-1", "police", "f-2"),
  ];
  const flights = [
    flight("f-1", ["h-1", "h-2", "h-3"], { phase: "docked" }),
    flight("f-2", ["p-1"], { family: "police", phase: "docked" }),
  ];
  const scenario = world({ flights, actors });
  const evidence = {
    ...scenario.evidence,
    authorizeActorBase: (pilot) => { asked.push(pilot.actorID); return pilot.actorID !== "h-1" ? true : true; },
  };
  const index = activity.createPilotActivityIndex({ evidence });
  for (const row of actors) index.activityOf(row, scenario.livingState.flights[row.flightID]);
  assert.equal(asked.length, 1, "three pilots on one flight are one audit");
  assert.equal(index.stats.legalityChecks, 1);
  assert.equal(index.stats.legalityMemoHits, 2);
  assert.ok(!asked.includes("p-1"), "police are not audited here");
});

test("a failed legal-base audit blocks a freight pilot with the census's own reason", () => {
  const pilot = actor("actor-1", "hauler", "flight-1");
  const wing = flight("flight-1", ["actor-1"], { freightJobID: "LEJ-000001" });
  const scenario = world({ jobs: [job()], flights: [wing], actors: [pilot] });
  const evidence = { ...scenario.evidence, authorizeActorBase: () => false };
  const index = activity.createPilotActivityIndex({ evidence });
  const row = index.activityOf(pilot, wing);
  assert.equal(row.key, "blocked");
  assert.equal(row.blocker, "NO_LEGAL_OPERATING_BASE");
  assert.equal(row.legalBaseAudited, true);
});

// ---- the sort and filter over the whole matched set ----

function population(count, { flightsOf = 3 } = {}) {
  // 40% haulers with a job (across every status), 30% idle docked haulers, the rest miners.
  const actors = [];
  const flights = [];
  const jobs = [];
  let flightNumber = 0;
  for (let at = 0; at < count; at += flightsOf) {
    flightNumber += 1;
    const flightID = `flight-${flightNumber}`;
    const ids = [];
    for (let member = 0; member < flightsOf && at + member < count; member += 1) {
      const id = `actor-${String(at + member).padStart(5, "0")}`;
      ids.push(id);
    }
    const bucket = flightNumber % 10;
    const role = bucket >= 7 ? "miner" : "hauler";
    const hasJob = role === "hauler" && bucket < 4;
    const statuses = ["in_transit", "reserving", "delivery_pending", "in_transit"];
    for (const id of ids) actors.push(actor(id, role, flightID));
    const jobID = `LEJ-${String(flightNumber).padStart(6, "0")}`;
    if (hasJob) {
      jobs.push(job({
        jobID, assignedFlightID: flightID, status: statuses[bucket],
        sourceReservationStatus: statuses[bucket] === "reserving" ? "pending" : "applied",
      }));
    }
    flights.push(flight(flightID, ids, {
      family: role === "miner" ? "miner" : "hauler",
      phase: role === "hauler" && !hasJob ? "docked" : "virtual_transit",
      freightJobID: hasJob ? jobID : null,
      currentSystemID: SYSTEMS[flightNumber % SYSTEMS.length],
    }));
  }
  // Delivered history the evidence pass must walk once and ignore.
  for (let old = 0; old < count; old += 1) {
    jobs.push(job({ jobID: `OLD-${old}`, status: "delivered", assignedFlightID: `flight-${(old % flightNumber) + 1}` }));
  }
  return world({ jobs, flights, actors });
}

const DEPS = { dockedPhase: "docked" };
const ids = (result) => result.pilots.map((entry) => entry.actor.actorID);

test("sorting by activity orders the whole matched set, ties keep the default order, and it is repeatable", () => {
  const scenario = population(300);
  const index = indexFor(scenario);
  const ask = (options) => inspector.listPilots(scenario.livingState, DEPS, {
    limit: 1000, activityOf: index.activityOf, ...options,
  });
  const ascending = ask({ sort: "activity" });
  const ranks = ascending.pilots.map((entry) => entry.activity.rank);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.deepEqual(ascending.activitySort, { by: "activity", dir: "asc" });

  const descending = ask({ sort: "activity", sortDir: "desc" });
  const downRanks = descending.pilots.map((entry) => entry.activity.rank);
  assert.deepEqual(downRanks, [...downRanks].sort((a, b) => b - a));
  assert.deepEqual(descending.activitySort, { by: "activity", dir: "desc" });

  // Within one activity the default order holds: real ships, in space, docked, then actor id.
  const hauling = ascending.pilots.filter((entry) => entry.activity.key === "hauling");
  assert.deepEqual(ids({ pilots: hauling }), ids({ pilots: hauling }).slice().sort());

  // Repeatable: the same request is the same order.
  assert.deepEqual(ids(ask({ sort: "activity" })), ids(ascending));
  // No sort requested, no sort applied.
  assert.equal(ask({}).activitySort, null);
});

test("pages continue one activity sort instead of re-sorting each page", () => {
  const scenario = population(300);
  const index = indexFor(scenario);
  const full = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 1000, activityOf: index.activityOf, sort: "activity",
  });
  const stitched = [];
  for (let offset = 0; offset < full.matched; offset += 40) {
    stitched.push(...ids(inspector.listPilots(scenario.livingState, DEPS, {
      limit: 40, offset, activityOf: index.activityOf, sort: "activity",
    })));
  }
  assert.deepEqual(stitched, ids(full));
  assert.equal(new Set(stitched).size, full.matched, "no pilot repeats or drops across a page boundary");
});

test("the activity filter and its facet work over the set the other filters left", () => {
  const scenario = population(300);
  const index = indexFor(scenario);
  const all = inspector.listPilots(scenario.livingState, DEPS, { limit: 1000, activityOf: index.activityOf });
  assert.ok(all.facets.activities.includes("hauling"));
  // Facet keys arrive in rank order, which is the dropdown's order.
  const facetRanks = all.facets.activities.map((key) => activity.ACTIVITY[key].rank);
  assert.deepEqual(facetRanks, [...facetRanks].sort((a, b) => a - b));

  const haulers = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 1000, activityOf: index.activityOf, role: "hauler", activity: "loading",
  });
  assert.ok(haulers.matched > 0);
  assert.ok(haulers.pilots.every((entry) => entry.activity.key === "loading" && entry.actor.role === "hauler"));
  // Choosing one activity does not shrink its own dropdown: the facet is taken before it.
  assert.ok(haulers.facets.activities.length > 1);
  // A miner-only role never offers a freight activity.
  const miners = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 1000, activityOf: index.activityOf, role: "miner",
  });
  assert.ok(!miners.facets.activities.includes("hauling"));
});

test("a runtime asked to sort with no classifier does not claim to have sorted", () => {
  const scenario = population(30);
  const result = inspector.listPilots(scenario.livingState, DEPS, { limit: 100, sort: "activity" });
  assert.equal(result.activitySort, null);
  assert.equal(result.facets.activities, undefined);
});

test("a classifier that throws costs the row its activity and nothing else", () => {
  const scenario = population(30);
  const result = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 100, sort: "activity", activityOf: () => { throw new Error("evidence gone"); },
  });
  assert.equal(result.matched, 30);
  assert.ok(result.pilots.every((entry) => entry.activity === null));
});

// ---- work at the shipped 5,000 pilots ----

test("classifying 5,000 pilots is one pass per snapshot, however many pages and re-sorts follow", () => {
  const PILOTS = 5_000;
  const scenario = population(PILOTS);
  const jobCount = Object.keys(scenario.economyState.jobs).length;
  const flightCount = Object.keys(scenario.livingState.flights).length;
  assert.equal(Object.keys(scenario.livingState.actors).length, PILOTS);

  // The evidence index is the one pass over the economy, built once for the snapshot.
  assert.equal(scenario.evidence.work.builds, 1);
  assert.equal(scenario.evidence.work.jobsVisited, jobCount);

  let audits = 0;
  const audited = {
    ...scenario.evidence,
    authorizeActorBase: () => { audits += 1; return true; },
  };
  const index = activity.createPilotActivityIndex({ evidence: audited });

  // A first request sorts and facets the whole population.
  const first = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 100, activityOf: index.activityOf, sort: "activity",
  });
  assert.equal(first.matched, PILOTS);
  assert.equal(first.scanned, PILOTS);
  assert.equal(index.stats.classified, PILOTS, "each pilot classified exactly once");
  assert.equal(index.stats.memoHits, 0);
  assert.ok(index.stats.contractEvaluations <= PILOTS);
  const haulerFlights = Object.values(scenario.livingState.flights)
    .filter((row) => row.family === "hauler").length;
  assert.ok(audits <= haulerFlights, `${audits} audits for ${haulerFlights} freight flights`);
  assert.ok(audits < PILOTS / 2, "one audit per flight, not per pilot");

  // Then an operator pages, reverses and filters. None of it reads the world again.
  const classifiedAfterFirst = index.stats.classified;
  const auditsAfterFirst = audits;
  let pages = 0;
  for (let offset = 0; offset < 1_000; offset += 100) {
    inspector.listPilots(scenario.livingState, DEPS, {
      limit: 100, offset, activityOf: index.activityOf, sort: "activity", sortDir: "desc",
    });
    pages += 1;
  }
  inspector.listPilots(scenario.livingState, DEPS, {
    limit: 100, activityOf: index.activityOf, activity: "hauling",
  });
  inspector.listPilots(scenario.livingState, DEPS, {
    limit: 100, activityOf: index.activityOf, role: "hauler", sort: "activity",
  });
  assert.equal(pages, 10);
  assert.equal(index.stats.classified, classifiedAfterFirst, "pages and re-sorts classify nothing new");
  assert.equal(audits, auditsAfterFirst, "and audit nothing new");
  assert.ok(index.stats.memoHits >= PILOTS * 10);

  // The full assignment is described for a page's rows only, never the population.
  const page = inspector.listPilots(scenario.livingState, DEPS, {
    limit: 100, activityOf: index.activityOf, sort: "activity",
  });
  for (const entry of page.pilots) index.workFor(entry.actor, entry.flight);
  assert.ok(index.stats.workDescriptions <= 100);
  assert.ok(flightCount > 0);
});

test("the activity vocabulary is ranked without gaps or duplicates", () => {
  const ranks = activity.ACTIVITY_KEYS.map((key) => activity.ACTIVITY[key].rank);
  assert.equal(new Set(ranks).size, ranks.length);
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b));
  assert.equal(activity.ACTIVITY_KEYS[0], "hauling");
  assert.equal(activity.ACTIVITY_KEYS[activity.ACTIVITY_KEYS.length - 1], "unknown");
});
