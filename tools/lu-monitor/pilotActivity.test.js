"use strict";
/**
 * The Pilots tab's activity projection, as the Monitor serves it.
 *
 *   node --experimental-vm-modules --test tools/lu-monitor/pilotActivity.test.js
 *
 * What is under test is the join this file owns: the runtime's ranked activity
 * and freight assignment (livingPilotActivity, tested on its own in
 * server/tests) turned into named rows, sorted and filtered before paging, from
 * a cache that lives for the status window and dies with the universe cache. The
 * inspector and the #244 evidence index are the real ones, over hand-built
 * records shaped like the runtime's; only the SDE names are stubs.
 */

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

// The service touches a handshake file on exit; keep it out of the real tree.
process.env.EVEJS_LU_MONITOR_BRIDGE_HANDSHAKE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "lumonitor-activity-")), "bridge.json");

const AMBIENT = path.join(__dirname, "..", "..", "server", "src", "space", "npc", "ambientTraffic");
const inspector = require(path.join(AMBIENT, "livingUniverseInspector"));
const contracts = require(path.join(AMBIENT, "livingRoleWorkContracts"));
const service = require(path.join(__dirname, "..", "..", "server", "src", "_secondary", "luMonitor", "server")).__testing;
const { collectUniversePilots, invalidateUniverseCache } = service;

const SYSTEMS = [30_000_001, 30_000_002, 30_000_003, 30_000_004, 30_000_005];
const SYSTEM_NAMES = ["Halaima", "Perimeter", "Sivala", "Otosela", "Saatuban"];
const SOURCE = 60_000_001;
const DEST = 60_000_009;
const STATIONS = {
  [SOURCE]: { stationName: "Halaima VI - Caldari Navy Assembly Plant", solarSystemID: SYSTEMS[0] },
  [DEST]: { stationName: "Saatuban IV - Ishukone Corporation Factory", solarSystemID: SYSTEMS[4] },
};

const route = () => ({
  routeID: "living_dynamic_60000001_60000009", systemIDs: SYSTEMS,
  endpointStationIDs: [SOURCE, DEST], riskBand: "highsec", dynamic: true,
});

function freightJob(overrides = {}) {
  return {
    jobID: "LEJ-000001", kind: "station_freight", status: "in_transit", routeID: route().routeID,
    assignedFlightID: "flight-1", sourceStationID: SOURCE, destinationStationID: DEST,
    typeID: 1230, typeName: "Veldspar", quantity: 40_500, cargoVolume: 4_050,
    estimatedValue: 405_000, jumps: 4, estimatedTravelMinutes: 20, routeSpec: route(),
    sourceReservationStatus: "applied", priorityDemandKinds: ["production_input"],
    createdAtMs: 1_000_000, reservedAtMs: 1_000_000, ...overrides,
  };
}

const actorRow = (id, role, flightID, overrides = {}) => ({
  actorID: id, role, flightID, shipTypeID: 648, homeStationID: SOURCE, doctrineID: "d",
  pilot: { characterID: 2_120_000_000 + Number(id.replace(/\D/g, "")), characterName: `Pilot ${id}` },
  ...overrides,
});

const flightRow = (id, actorIDs, overrides = {}) => ({
  flightID: id, family: "hauler", phase: "virtual_transit", materialized: false,
  currentSystemID: SYSTEMS[2], routeID: route().routeID, freightJobID: null, actorIDs,
  homeCorporationName: "Caldari Industrial Company", homeFactionName: "Caldari State",
  ...overrides,
});

function buildSeams({ actors, flights, jobs = [], evidence = "real", inspectOverrides = {} }) {
  const state = {
    actors: Object.fromEntries(actors.map((row) => [row.actorID, row])),
    flights: Object.fromEntries(flights.map((row) => [row.flightID, row])),
  };
  const economyState = { jobs: Object.fromEntries(jobs.map((row) => [row.jobID, row])) };
  const calls = { evidence: 0, station: 0, system: 0, type: 0 };
  const presenceOf = (actor) => {
    const flight = state.flights[actor.flightID];
    const docked = flight && flight.phase === "docked";
    return {
      state: docked ? "docked_offline" : "in_space_virtual",
      assignment: docked ? "available" : "freight", solarSystemID: flight.currentSystemID,
    };
  };
  const seams = {
    calls, state,
    worldData: {
      getSolarSystemByID: (id) => {
        calls.system += 1;
        const at = SYSTEMS.indexOf(Number(id));
        return at < 0 ? null : { solarSystemName: SYSTEM_NAMES[at], security: 0.9 };
      },
      getStationByID: (id) => { calls.station += 1; return STATIONS[Number(id)] || null; },
    },
    itemTypes: {
      resolveItemByTypeID: (id) => {
        calls.type += 1;
        return Number(id) === 1230 ? { name: "Veldspar", groupName: "Veldspar" }
          : Number(id) === 648 ? { name: "Badger", groupName: "Hauler" } : null;
      },
    },
    fittedShipProfile: { buildFittedItems: () => [], resolveActorFittedProfile: () => null },
    npcData: {}, fitting: {},
    livingEconomy: { getActorCargo: () => [] },
    livingUniverse: {
      inspect: {
        getActorByID: (id) => state.actors[id] || null,
        resolveActorPresence: presenceOf,
        getActorShipDisplayName: () => "Freight Vessel",
        resolveFlightDestination: () => null,
        getRoleWorkEvidence: () => {
          calls.evidence += 1;
          return evidence === "real"
            ? contracts.buildEvidenceIndex({ livingState: state, economyState }) : null;
        },
        listPilots: (options) => inspector.listPilots(state, { dockedPhase: "docked" }, options),
        ...inspectOverrides,
      },
    },
  };
  return seams;
}

// A small world with every state the column has to tell apart. Actor ids sort
// in the opposite order to activity rank, so a sort that did nothing would show.
function scenario() {
  const wing = (id, phase, at, jobOverrides = null, flightOverrides = {}, actorOverrides = {}) => ({
    actor: actorRow(`actor-${id}`, "hauler", `flight-${id}`, actorOverrides),
    flight: flightRow(`flight-${id}`, [`actor-${id}`], {
      phase, currentSystemID: SYSTEMS[at], freightJobID: jobOverrides ? `LEJ-${id}` : null,
      ...flightOverrides,
    }),
    job: jobOverrides
      ? freightJob({ jobID: `LEJ-${id}`, assignedFlightID: `flight-${id}`, ...jobOverrides }) : null,
  });
  const wings = [
    wing("a", "docked", 0),
    wing("b", "docked", 0, null, {}, { awaitingStockShipTypeID: 648, stockDrawn: false }),
    wing("c", "docked", 0, { status: "reserving", sourceReservationStatus: "pending" }),
    wing("d", "virtual_transit", 2, {}),
    wing("e", "docked", 4, { status: "delivery_pending" }),
  ];
  return {
    actors: wings.map((row) => row.actor),
    flights: wings.map((row) => row.flight),
    jobs: wings.filter((row) => row.job).map((row) => row.job),
  };
}

const order = (answer) => answer.pilots.map((pilot) => pilot.actorID);
const keys = (answer) => answer.pilots.map((pilot) => pilot.activity.key);

test("sorting by activity puts the pilots that are hauling above the ones that are not", () => {
  invalidateUniverseCache();
  const seams = buildSeams(scenario());
  const answer = collectUniversePilots(seams, { role: "hauler", sort: "activity" });
  assert.deepStrictEqual(keys(answer), ["hauling", "delivering", "loading", "idle_ready", "blocked"]);
  assert.deepStrictEqual(answer.activityView.applied, { by: "activity", dir: "asc" });
  assert.deepStrictEqual(answer.activityView.requested, { by: "activity", dir: "asc" });
  assert.strictEqual(answer.activityView.available, true);
  assert.strictEqual(answer.activityView.evidence, true);

  const reversed = collectUniversePilots(seams, { role: "hauler", sort: "activity", dir: "desc" });
  assert.deepStrictEqual(keys(reversed), [...keys(answer)].reverse());
  assert.deepStrictEqual(reversed.activityView.applied, { by: "activity", dir: "desc" });

  // The default order is untouched when no sort is asked for.
  const plain = collectUniversePilots(seams, { role: "hauler" });
  assert.strictEqual(plain.activityView.applied, null);
  assert.strictEqual(plain.activityView.requested, null);
  assert.deepStrictEqual(order(plain),
    ["actor-d", "actor-a", "actor-b", "actor-c", "actor-e"],
    "in space first, then docked, each by id, as before");
});

test("an active hauler's row names its cargo, pickup, final destination and leg", () => {
  invalidateUniverseCache();
  const answer = collectUniversePilots(buildSeams(scenario()), { role: "hauler", sort: "activity" });
  const row = answer.pilots[0];
  assert.strictEqual(row.actorID, "actor-d");
  assert.strictEqual(row.activity.key, "hauling");
  const work = row.work;
  assert.strictEqual(work.jobID, "LEJ-d");
  assert.strictEqual(work.cargo.typeName, "Veldspar");
  // docs/LU-MONITOR.md: flight assignment and individual custody are distinct.
  assert.strictEqual(work.assignmentCargo.quantity, 40_500);
  assert.strictEqual(work.cargo.quantity, 0);
  assert.strictEqual(work.cargo.aboard, false);
  assert.strictEqual(work.from.stationName, "Halaima VI - Caldari Navy Assembly Plant");
  assert.strictEqual(work.from.systemName, "Halaima");
  // The final destination is the job's, three jumps past the next waypoint.
  assert.strictEqual(work.to.stationName, "Saatuban IV - Ishukone Corporation Factory");
  assert.strictEqual(work.to.systemName, "Saatuban");
  assert.strictEqual(work.route.currentSystem.systemName, "Sivala");
  assert.strictEqual(work.route.nextSystem.systemName, "Otosela");
  assert.deepStrictEqual(work.route.systems.map((system) => system.systemName), SYSTEM_NAMES);
  assert.strictEqual(work.route.currentIndex, 2);
  assert.strictEqual(work.route.jumps, 4);
  assert.strictEqual(work.purpose.label, "Production input");
  assert.deepStrictEqual(work.gaps, []);
});

test("a blocked pilot carries the reason, and an eligible unassigned pilot is ready for work", () => {
  invalidateUniverseCache();
  const answer = collectUniversePilots(buildSeams(scenario()), { role: "hauler", sort: "activity" });
  const blocked = answer.pilots.find((row) => row.activity.key === "blocked");
  assert.strictEqual(blocked.activity.blocker, "AWAITING_CORPORATION_HULL_STOCK");
  assert.strictEqual(blocked.work, null);
  // ecd66155's idle_ready contract is the Pilots label too (docs/LU-MONITOR.md).
  const ready = answer.pilots.find((row) => row.activity.key === "idle_ready");
  assert.strictEqual(ready.activity.label, "Ready for work");
  assert.strictEqual(ready.activity.contractStatus, "idle_ready");
  assert.strictEqual(ready.activity.blocker, null);
  assert.strictEqual(ready.work, null, "an unassigned pilot has no assignment, not an empty one");

  const filtered = collectUniversePilots(buildSeams(scenario()), { role: "hauler", activity: "idle_ready" });
  assert.strictEqual(filtered.matched, 1);
  assert.deepStrictEqual(order(filtered), ["actor-a"]);
});

test("Monitor pilot cards preserve the assignment total and each actor's distinct custody", () => {
  invalidateUniverseCache();
  const crew = [actorRow("actor-1", "hauler", "flight-1"), actorRow("actor-2", "hauler", "flight-1"),
    actorRow("actor-3", "escort", "flight-1")];
  const wing = flightRow("flight-1", crew.map(a => a.actorID), { freightJobID: "LEJ-000001" });
  const seams = buildSeams({ actors: crew, flights: [wing], jobs: [freightJob()] });
  seams.livingEconomy.getActorCargo = actor => actor.actorID === "actor-1"
    ? [{ typeID: 1230, quantity: 40500 }] : [];
  const answer = collectUniversePilots(seams, {});
  assert.deepStrictEqual(answer.pilots.map(p => p.work.assignmentCargo.quantity), [40500, 40500, 40500]);
  assert.deepStrictEqual(answer.pilots.map(p => p.work.cargo.quantity), [40500, 0, 0]);
  assert.deepStrictEqual(answer.pilots.map(p => p.work.cargo.aboard), [true, false, false]);
});

test("the activity filter narrows the set before it is paged", () => {
  invalidateUniverseCache();
  const seams = buildSeams(scenario());
  const answer = collectUniversePilots(seams, { role: "hauler", activity: "loading" });
  assert.strictEqual(answer.matched, 1);
  assert.deepStrictEqual(order(answer), ["actor-c"]);
  assert.strictEqual(answer.pilots[0].work.stage, "reserving_cargo");
  // The dropdown still offers everything the role could be doing.
  assert.deepStrictEqual(answer.facets.activities,
    ["hauling", "delivering", "loading", "idle_ready", "blocked"]);
});

test("pages continue the activity sort and none is repeated or dropped", () => {
  invalidateUniverseCache();
  const seams = buildSeams(scenario());
  const seen = [];
  for (let page = 0; page < 3; page += 1) {
    const answer = collectUniversePilots(seams, {
      role: "hauler", sort: "activity", limit: 2, page,
    });
    assert.strictEqual(answer.matched, 5);
    assert.strictEqual(answer.pages, 3);
    seen.push(...keys(answer));
  }
  assert.deepStrictEqual(seen, ["hauling", "delivering", "loading", "idle_ready", "blocked"]);
});

test("missing data is labelled on the row and never filled in", () => {
  invalidateUniverseCache();
  const world = scenario();
  // The final stop is gone from one job, and the route from the other.
  world.jobs.find((row) => row.jobID === "LEJ-d").destinationStationID = 0;
  const seams = buildSeams(world);
  // A job the work contract cannot accept is blocked -- and its card still shows
  // what the job does record, with the missing final stop listed and not guessed.
  const rows = collectUniversePilots(seams, { role: "hauler", activity: "blocked" }).pilots;
  const row = rows.find((candidate) => candidate.actorID === "actor-d");
  assert.strictEqual(row.activity.blocker, "NO_FINITE_CARGO_CUSTODY");
  assert.strictEqual(row.work.to, null);
  assert.ok(row.work.gaps.includes("final destination not recorded on this job"));
  assert.strictEqual(row.work.from.stationName, "Halaima VI - Caldari Navy Assembly Plant");
});

test("a runtime with no evidence reports unknown and says so", () => {
  invalidateUniverseCache();
  const seams = buildSeams({ ...scenario(), evidence: "none" });
  const answer = collectUniversePilots(seams, { role: "hauler", sort: "activity" });
  assert.strictEqual(answer.activityView.available, true);
  assert.strictEqual(answer.activityView.evidence, false);
  assert.ok(answer.pilots.every((row) => row.activity.key === "unknown"));
  assert.ok(answer.pilots.every((row) => row.work === null));
});

test("a runtime too old to classify serves the list as before and reports no sort applied", () => {
  invalidateUniverseCache();
  const seams = buildSeams(scenario());
  delete seams.livingUniverse.inspect.getRoleWorkEvidence;
  const answer = collectUniversePilots(seams, { role: "hauler", sort: "activity" });
  assert.strictEqual(answer.activityView.available, false);
  assert.strictEqual(answer.activityView.applied, null);
  assert.ok(answer.pilots.every((row) => row.activity === null && row.work === null));
  assert.strictEqual(answer.matched, 5);

  // And an inspector that has the evidence but ignores the sort is not believed.
  const stubborn = buildSeams({
    ...scenario(),
    inspectOverrides: {
      listPilots: (options) => {
        const { sort, activityOf, ...rest } = options;
        return inspector.listPilots(scenarioState(), { dockedPhase: "docked" }, rest);
      },
    },
  });
  function scenarioState() { return stubborn.state; }
  invalidateUniverseCache();
  const ignored = collectUniversePilots(stubborn, { role: "hauler", sort: "activity" });
  assert.strictEqual(ignored.activityView.applied, null);
  assert.ok(ignored.activityView.requested);
});

test("the index is one evidence build per window and dies with the universe cache", () => {
  invalidateUniverseCache();
  const seams = buildSeams(scenario());
  const at = 5_000_000;
  collectUniversePilots(seams, { role: "hauler", sort: "activity" }, at);
  collectUniversePilots(seams, { role: "hauler", sort: "activity", dir: "desc" }, at + 1_000);
  collectUniversePilots(seams, { role: "hauler", activity: "hauling", limit: 1, page: 0 }, at + 4_000);
  assert.strictEqual(seams.calls.evidence, 1, "re-sorts and filters inside the window read the world once");

  const stale = collectUniversePilots(seams, { role: "hauler" }, at + 4_500);
  assert.strictEqual(stale.activityView.ageMs, 4_500, "the payload says how old its classification is");
  assert.strictEqual(stale.activityView.cacheMs, 5_000);

  // The panel polls every 5 s (POLL_MS), so a steady poll lands a few ms past 5 s and
  // has to reuse the index rather than rebuild it on every request.
  collectUniversePilots(seams, { role: "hauler" }, at + 5_000);
  collectUniversePilots(seams, { role: "hauler" }, at + 5_040);
  assert.strictEqual(seams.calls.evidence, 1, "a 5 s poll, with its jitter, reuses the index");

  collectUniversePilots(seams, { role: "hauler" }, at + 7_000);
  assert.strictEqual(seams.calls.evidence, 2, "a new window rebuilds it");

  // A settings write or a population resize clears the same cache, and the index with it.
  invalidateUniverseCache();
  collectUniversePilots(seams, { role: "hauler" }, at + 7_100);
  assert.strictEqual(seams.calls.evidence, 3);

  // Two worlds never read each other's index.
  const other = buildSeams(scenario());
  collectUniversePilots(other, { role: "hauler" }, at + 5_100);
  assert.strictEqual(other.calls.evidence, 1);
});

test("naming is the page's cost, not the population's: 5,000 pilots, one page", () => {
  invalidateUniverseCache();
  const PILOTS = 5_000;
  const actors = [];
  const flights = [];
  const jobs = [];
  for (let at = 0; at < PILOTS; at += 3) {
    const number = at / 3 + 1;
    const flightID = `flight-${number}`;
    const ids = [0, 1, 2].filter((offset) => at + offset < PILOTS)
      .map((offset) => `actor-${String(at + offset).padStart(5, "0")}`);
    const role = number % 10 >= 7 ? "miner" : "hauler";
    const job = role === "hauler" && number % 10 < 4;
    for (const id of ids) actors.push(actorRow(id, role, flightID));
    if (job) jobs.push(freightJob({ jobID: `LEJ-${number}`, assignedFlightID: flightID }));
    flights.push(flightRow(flightID, ids, {
      family: role === "miner" ? "miner" : "hauler",
      phase: job ? "virtual_transit" : "docked",
      freightJobID: job ? `LEJ-${number}` : null,
      currentSystemID: SYSTEMS[number % SYSTEMS.length],
    }));
  }
  for (let old = 0; old < PILOTS; old += 1) {
    jobs.push(freightJob({ jobID: `OLD-${old}`, status: "delivered", assignedFlightID: "flight-1" }));
  }
  const seams = buildSeams({ actors, flights, jobs });
  const answer = collectUniversePilots(seams, { sort: "activity", limit: 100 }, 9_000_000);
  assert.strictEqual(answer.matched, PILOTS);
  assert.strictEqual(answer.pilots.length, 100);
  assert.strictEqual(seams.calls.evidence, 1, "one evidence build for 5,000 pilots");

  // Every row on the page is hauling and every row names its stations from two
  // distinct stations and five distinct systems: the lookups are memoised per
  // page, so they are bounded by what is on the page and not by its length.
  assert.ok(answer.pilots.every((row) => row.activity.key === "hauling"));
  const withWork = answer.pilots.filter((row) => row.work);
  assert.strictEqual(withWork.length, 100);
  assert.ok(seams.calls.station <= 2, `${seams.calls.station} station reads`);
  // One hull-group read per row (the row's own) plus one per distinct cargo type.
  assert.ok(seams.calls.type <= 100 + 2, `${seams.calls.type} type reads`);

  // A second request in the window classifies nothing and reads no evidence.
  const evidenceBefore = seams.calls.evidence;
  collectUniversePilots(seams, { sort: "activity", dir: "desc", limit: 100, page: 7 }, 9_001_000);
  assert.strictEqual(seams.calls.evidence, evidenceBefore);
});
