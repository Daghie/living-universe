"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const territory = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
const empire = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
// Synthetic geography and tracked traffic; no database.
function fixture(t, { lowsec = 3, factionID = 500003, kind = "security_response", uninstrumented = false } = {}) {
  const ids = Array.from({ length: 3 + lowsec }, (_, i) => i + 1);
  const graph = new Map(ids.map(id => [id, ids.filter(n => Math.abs(n - id) === 1)]));
  const authority = { graph, classify: id => id <= 3 ? "highsec" : "lowsec",
    corridorsFor: id => id > 3 ? [{ entries: [{ factionID: 500003 }] }] : [] };
  const rights = { permits: (faction, id) => faction === 500003 && id <= 3, area: () => new Map() };
  if (uninstrumented) {
    // Mock call-history allocation distorts the cost of thousands of cached
    // authority reads. The benchmark uses plain ports, restored after the row.
    const oldCorridors = corridors.forWorld, oldEmpire = empire.forWorld;
    corridors.forWorld = () => authority; empire.forWorld = () => rights;
    t.after(() => { corridors.forWorld = oldCorridors; empire.forWorld = oldEmpire; });
  } else {
    t.mock.method(corridors, "forWorld", () => authority);
    t.mock.method(empire, "forWorld", () => rights);
  }
  const world = { getStationByID: () => null, getSolarSystemByID: id => ({ solarSystemID: id, security: id <= 3 ? .7 : .3 }) };
  const flight = { flightID: "navy", family: "police", homeFactionID: 500003, homeCorporationID: 10,
    operationalBaseStationID: 100, currentSystemID: 1, actorIDs: ["navy"],
    missionJourney: { ownerID: "raid", kind, status: "outbound", systemIDs: ids,
      home: { systemID: 1 }, destination: { systemID: ids.at(-1) } } };
  const client = { flightID: "hauler", family: "hauler", homeFactionID: factionID,
    homeCorporationID: 20, missionJourney: { kind: "freight", ownerID: "delivery", status: "outbound" } };
  const state = { flights: { navy: flight, hauler: client }, actors: {},
    encounters: { raid: { encounterID: "raid", phase: "active", defenderFlightID: "hauler", targetSystemID: ids.at(-1) } },
    corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [
      { corporationID: 10, factionID: 500003, specialty: "security", bases: [
        { stationID: 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] },
      { corporationID: 20, factionID, specialty: "hauling", bases: [] } ] } };
  const route = (source = flight.currentSystemID, target = ids.at(-1)) => territory.pathFor(state, flight,
    source, target, world, () => ids, kind);
  return { ids, state, flight, client, world, route, authority };
}
test("R1 own tracked hauler: two highsec jumps plus three lowsec jumps has a response route", t => {
  const f = fixture(t);
  assert.deepEqual(f.route(), f.ids);
  assert.equal(territory.allowsMissionRoute(f.state, f.flight, f.ids, f.world), true);
});
test("R2 six lowsec jumps has no response route", t => {
  assert.equal(fixture(t, { lowsec: 6 }).route(), null);
});
test("R3 another faction's tracked traffic grants no response route", t => {
  assert.equal(fixture(t, { factionID: 500001 }).route(), null);
});
test("R9 patrol and help call gain no lowsec permission", t => {
  for (const kind of ["security_standby", "traffic_escort"]) {
    const f = fixture(t, { kind });
    assert.equal(f.route(), null);
    assert.equal(territory.allowsMissionRoute(f.state, f.flight, f.ids, f.world), false);
  }
});

test("R6 resolved response returns along its saved lowsec leg", t => {
  const f = fixture(t);
  f.flight.currentSystemID = 5;
  f.state.encounters.raid.phase = "resolved";
  assert.deepEqual(f.route(5, 1), [5, 4, 3, 2, 1]);
  f.flight.missionJourney.status = "returning";
  f.flight.missionJourney.systemIDs = [5, 4, 3, 2, 1];
  assert.equal(f.route(5, 6), null, "R6b return grants no outbound retask");
});
test("R8 saved response reconstructs permission after reload", t => {
  const f = fixture(t);
  const restored = JSON.parse(JSON.stringify(f.state));
  restored.flights.navy.currentSystemID = 4;
  assert.deepEqual(territory.pathFor(restored, restored.flights.navy, 4, 6, f.world, () => null), [4, 5, 6]);
});
test("R12 nullsec target never receives response permission", t => {
  const f = fixture(t);
  f.authority.classify = id => id === 6 ? "nullsec" : id <= 3 ? "highsec" : "lowsec";
  assert.equal(f.route(), null);
});

function responseFixture(t, options = {}) {
  const f = fixture(t, options);
  const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
  const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission");
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, kind: "station", position: { x: itemID, y: 0, z: 0 } });
  const gate = (a, b) => Math.abs(a - b) === 1 ? { ...anchor(a, a * 1000 + b), kind: "stargate" } : null;
  const destination = { systemID: f.ids.at(-1), anchorID: f.ids.at(-1) * 100 };
  const encounter = f.state.encounters.raid;
  Object.assign(encounter, { attackerFlightID: "raider", endsAtMs: 60000, distressBeaconActive: true });
  delete f.flight.missionJourney;
  Object.assign(f.flight, { phase: "docked", routeID: "home", direction: 1, currentNodeIndex: 0, force: 12 });
  f.state.flights.cover = { ...f.flight, flightID: "cover", actorIDs: ["cover"], force: 10 };
  f.state.flights.raider = { flightID: "raider", family: "pirate", actorIDs: ["raider"],
    homeCorporationID: 30, homeFactionID: 500019, currentSystemID: destination.systemID, materialized: true, force: 2 };
  for (const flight of Object.values(f.state.flights)) {
    flight.actorIDs ||= [flight.flightID];
    f.state.actors[flight.flightID] = { actorID: flight.flightID, corporationID: flight.homeCorporationID,
      factionID: flight.homeFactionID, role: flight.family, homeStationID: 100 };
  }
  const journeys = createMissionJourneys({
    getFlight: id => f.state.flights[id], getRoute: () => ({ systemIDs: [1, 2, 3], kind: "duty", stationID: 100 }),
    getSpaceRuntime: () => ({}), getPath: (a, b, wing, kind) => territory.pathFor(f.state, wing, a, b, f.world, () => null, kind),
    validatePath: (wing, ids, kind) => territory.allowsMissionRoute(f.state, wing, ids, f.world, kind),
    getGate: gate, getAnchor: anchor, getHomeAnchor: () => anchor(1), getOrigin: () => anchor(1),
    liveOrigin: () => null, sync() {}, mark() {}, schedule() {}, capture() {}, detachRoaming() {},
    cleanup(wing) { wing.materialized = false; }, pinned: () => false, observed: () => false,
    estimate: (_wing, origin, target) => 1000 + Math.abs(target.position.x - origin.position.x),
    transitMs: () => 2000, resume() {},
  });
  const candidateSizes = [], sections = new Map();
  const p = createProtection({ section(label, run) {
    const value = run();
    if (label === "livingProtection.candidates") candidateSizes.push(value.length);
    sections.set(label, (sections.get(label) || 0) + 1);
    return value;
  }, pinned: options.pinned, prepare: options.prepare, hullClass: options.hullClass, state: () => f.state, actors: wing => wing.actorIDs.map(id => f.state.actors[id]),
    getCorporationAffiliation: id => ({ factionID: id === 30 ? 500019 : 500003 }),
    available: () => true, mark() {}, power: wing => wing.force || 0,
    responseRoute: (wing, target) => permission.route(f.state, wing, wing.currentSystemID, target, f.world, "security_response"),
    system: id => ({ security: id <= 3 ? .7 : .3, factionID: 500003 }), journeys, destination: () => destination },
    { factionCorporations: [10], ...options.policy });
  return { ...f, journeys, p, candidateSizes, sections, encounter, destination, permission, anchor, gate,
    tick: now => territory.runFlight(f.state, f.flight, { routeID: "home", kind: "duty", systemID: 1 }, f.world, now,
      () => journeys.tick({}, f.flight, now), () => assert.fail("response held by territory")),
    dispatch: () => p.response(encounter, destination, 1000, { virtual: true }) };
}
test("R1 dispatch reserves own lowsec response and R4 leaves the last local wing at home", t => {
  const f = responseFixture(t);
  const guard = f.dispatch();
  assert.equal(guard?.flightID, "navy");
  assert.equal(guard.missionJourney.ownerID, "raid");
  assert.equal(f.state.flights.cover.missionJourney, undefined);
  assert.equal(f.p.response(f.encounter, f.destination, 1000, { virtual: true }), null);
});
test("R4 a sole local empire wing cannot leave home", t => {
  const f = responseFixture(t);
  delete f.state.flights.cover;
  assert.equal(f.dispatch(), null);
  assert.equal(f.flight.missionJourney, undefined);
});
test("R10 switch zero restores highsec-only admission", t => {
  const f = responseFixture(t);
  f.permission.configure(f.state, 0);
  assert.equal(f.dispatch(), null);
  assert.equal(f.flight.missionJourney, undefined);
});
test("R5 timed-out response gives up; R6 actual mover returns through lowsec after resolution", t => {
  const f = responseFixture(t);
  assert.ok(f.dispatch());
  f.flight.encounterID = "raid";
  f.encounter.response = { flightID: "navy", status: "enroute" };
  f.flight.currentSystemID = 5;
  Object.assign(f.flight.missionJourney, { cursor: 4, stage: "waiting", readyAtMs: 0 });
  const result = f.permission.recall(f.state, f.flight, f.world, 360001, f.journeys.returnHome);
  assert.equal(result?.gaveUp, true);
  assert.equal(f.flight.encounterID, null);
  assert.equal(f.flight.missionJourney.pending.returning, true);
  f.encounter.phase = "resolved";
  for (let now = 360001; now < 500000 && f.flight.missionJourney; now += 1000) f.tick(now);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
});
test("R11 leg-sum ETA matches the real mover within one tick", t => {
  const f = responseFixture(t);
  assert.ok(f.dispatch());
  const estimate = (_wing, origin, target) => 1000 + Math.abs(target.position.x - origin.position.x);
  const eta = f.permission.estimateTravelMs(f.flight, f.ids, f.destination, {
    origin: f.flight.missionJourney.origin, gate: f.gate, anchor: target => f.anchor(target.systemID, target.anchorID),
    estimate, transitMs: 2000,
  });
  let now = 1000;
  while (f.flight.missionJourney.status !== "arrived" && now < 200000) {
    f.tick(now);
    now = Math.max(now + 1, f.flight.nextTransitionAtMs);
  }
  assert.ok(Math.abs(f.flight.missionJourney.arrivedAtMs - 1000 - eta) <= 1000,
    `mover=${f.flight.missionJourney.arrivedAtMs - 1000} estimate=${eta}`);
});

test("R2b cached planner route over cap is refused despite an alternate legal route", t => {
  const f = fixture(t, { lowsec: 6 });
  // The direct 3->9 edge makes a one-lowsec alternative, while the reused
  // planner's cached road is deliberately the long route for this control.
  f.authority.graph.get(3).push(9); f.authority.graph.get(9).push(3);
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission"), "plan", () => [...f.ids]);
  assert.equal(f.route(), null);
});
test("R3 pirate, idle worker, escort and capsuleer trips grant no empire response permission", t => {
  const f = fixture(t);
  for (const change of [
    { homeFactionID: 500019 }, { family: "escort" }, { capsuleerRecoveryID: "player" },
    { missionJourney: null }, { missionJourney: { kind: "security_standby", ownerID: "other" } },
  ]) {
    const original = structuredClone(f.client);
    Object.assign(f.client, change);
    assert.equal(f.route(), null, JSON.stringify(change));
    for (const key of Object.keys(f.client)) delete f.client[key];
    Object.assign(f.client, original);
  }
});
test("R8 orphaned lowsec response is sent home without a live encounter", t => {
  const f = responseFixture(t);
  assert.ok(f.dispatch());
  f.flight.currentSystemID = 5;
  Object.assign(f.flight.missionJourney, { cursor: 4, stage: "waiting", readyAtMs: 0 });
  f.flight.encounterID = "raid";
  delete f.state.encounters.raid;
  assert.ok(f.permission.recall(f.state, f.flight, f.world, 10000, f.journeys.returnHome));
  assert.equal(f.flight.encounterID, null);
  for (let now = 10000; now < 200000 && f.flight.missionJourney; now += 1000) f.tick(now);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
});
test("R10 disabling outbound reach still lets an already dispatched wing return", t => {
  const f = fixture(t);
  f.flight.currentSystemID = 5;
  require("../src/space/npc/ambientTraffic/livingLowsecResponsePermission").configure(f.state, 0);
  assert.deepEqual(f.route(5, 1), [5, 4, 3, 2, 1]);
});

test("CPL S1 a patrol away from its home road can answer from own highsec", t => {
  const f = fixture(t);
  f.flight.currentSystemID = 2;
  assert.deepEqual(f.route(), [2, 3, 4, 5, 6]);
});

test("Perf 5000 pilots: lowsec ETA candidate cost and twenty-response dispatch budget", t => {
  const f = responseFixture(t, { uninstrumented: true });
  const { performance } = require("node:perf_hooks");
  const { world, conflict } = require("./helpers/b22ConflictLine");
  const base = world([]);
  Object.assign(base.state, f.state);
  for (let i = 0; i < 1249; i++) {
    const id = `roster-${String(i).padStart(4, "0")}`, police = i % 4 === 0;
    const flight = structuredClone(police ? f.flight : f.client);
    Object.assign(flight, { flightID: id, actorIDs: Array.from({ length: 4 }, (_, n) => `${id}-${n}`) });
    for (const actorID of flight.actorIDs) f.state.actors[actorID] = {
      ...(police ? f.state.actors.navy : f.state.actors.hauler), actorID, flightID: id,
    };
    f.state.flights[id] = flight;
  }
  assert.equal(Object.keys(f.state.actors).length, 5000);
  const records = Array.from({ length: 20 }, (_, i) => ({ ...f.encounter,
    encounterID: `cost-${i}`, startsAtMs: 1000 + i, endsAtMs: 600000,
    materialized: false, observed: false, participantSnapshots: {}, victimActorIDs: [] }));
  for (const e of records) f.state.encounters[e.encounterID] = e;
  delete f.state.encounters.raid;
  const admissionMs = [], cachedMs = [], responseMs = [], passMs = [], attempted = [], planEntries = [], passBreakdown = [];
  const expedition = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  const originalPlan = expedition.plan;
  let planCalls = 0;
  expedition.plan = (...args) => { planCalls++; return originalPlan(...args); };
  t.after(() => { expedition.plan = originalPlan; });
  let legs = 0;
  const adapters = { ...base.adapters, offGridResponseEnabled: () => true,
    dispatchResponse(encounter, now, options) {
      const estimates = new Map(); let late = false;
      const estimate = guard => {
        const start = performance.now(), cached = estimates.has(guard);
        if (!cached) {
          const ids = f.permission.route(f.state, guard, guard.currentSystemID, f.destination.systemID, f.world, "security_response");
          estimates.set(guard, f.permission.estimateTravelMs(guard, ids, f.destination, {
            origin: f.anchor(1), gate: f.gate, anchor: target => f.anchor(target.systemID, target.anchorID),
            estimate: (_wing, origin, target) => { legs++; return 1000 + Math.abs(target.position.x - origin.position.x); },
            transitMs: 2000,
          }));
        }
        (cached ? cachedMs : admissionMs).push(performance.now() - start);
        return estimates.get(guard);
      };
      const start = performance.now(), plansBefore = planCalls;
      const guard = f.p.response(encounter, f.destination, now, { ...options, admitCandidate(wing) {
        late = now + estimate(wing) > options.latestArrivalAtMs; return !late;
      } });
      responseMs.push(performance.now() - start);
      planEntries.push(planCalls - plansBefore);
      assert.ok(guard, late ? "late" : "no guard");
      return { success: true, flightID: guard.flightID, actorIDs: guard.actorIDs,
        sourceSystemID: guard.currentSystemID, arrivesAtMs: now + estimate(guard), trackedJourney: true };
    },
  };
  for (let now = 1000; records.some(e => !e.response) && now < 50000; now += 1000) {
    const before = responseMs.length, start = performance.now();
    conflict.tick(f.state, now, adapters);
    passMs.push(performance.now() - start);
    const measuredResponses = responseMs.slice(before).reduce((sum, ms) => sum + ms, 0);
    passBreakdown.push({ totalMs: passMs.at(-1), measuredResponseMs: measuredResponses,
      outsideMeasuredResponseMs: passMs.at(-1) - measuredResponses, attempts: responseMs.length - before });
    attempted.push(responseMs.length - before);
    assert.ok(attempted.at(-1) <= 8);
  }
  assert.equal(records.filter(e => e.response?.status === "enroute").length, 20);
  assert.equal(admissionMs.length, 20, "one exact ETA per selected wing");
  assert.equal(cachedMs.length, 20, "recording arrival reuses each admission estimate");
  assert.equal(legs, 120, "six route legs per candidate, not twelve without memo");
  assert.equal(Math.max(...planEntries), 1, "one shared road key per reservation in this workload");
  assert.equal(Math.max(...f.candidateSizes), 315, "report the largest eligible sort set before the ten-wing cut");
  const sorted = values => [...values].sort((a, b) => a - b);
  t.diagnostic(JSON.stringify({ pilots: 5000, flights: Object.keys(f.state.flights).length,
    legs, maxEligibleSortSize: Math.max(...f.candidateSizes), maxPlanMemoEntries: Math.max(...planEntries), candidateEstimates: admissionMs.length, cachedEstimates: cachedMs.length,
    candidateColdMaxMs: Math.max(...admissionMs), candidateCachedMaxMs: Math.max(...cachedMs),
    responseP50Ms: sorted(responseMs)[9], responseMaxMs: Math.max(...responseMs), responseMs,
    passes: passMs.length, attempted, passMaxMs: Math.max(...passMs), passBreakdown,
    note: "synthetic typed-empire line; real fits/anchor costs require booked world checks" }));
});

test("R11 a response assigned during a virtual transit includes its initial wait", t => {
  const f = responseFixture(t);
  f.flight.phase = "virtual_transit"; f.flight.nextTransitionAtMs = 11000;
  assert.ok(f.dispatch());
  const eta = f.permission.estimateTravelMs(f.flight, f.ids, f.destination, {
    origin: f.flight.missionJourney.origin, initialDelayMs: f.flight.missionJourney.readyAtMs - 1000,
    gate: f.gate, anchor: target => f.anchor(target.systemID, target.anchorID),
    estimate: (_wing, origin, target) => 1000 + Math.abs(target.position.x - origin.position.x), transitMs: 2000,
  });
  let now = 1000;
  while (f.flight.missionJourney.status !== "arrived" && now < 200000) {
    f.tick(now); now = Math.max(now + 1, f.flight.nextTransitionAtMs);
  }
  assert.ok(Math.abs(f.flight.missionJourney.arrivedAtMs - 1000 - eta) <= 1000);
});

test("CPL pending-home handoff cannot finish the outbound itinerary or authorize an orphan road", t => {
  const f = responseFixture(t);
  assert.ok(f.dispatch());
  const j = f.flight.missionJourney;
  f.flight.currentSystemID = 4;
  Object.assign(j, { cursor: 3, stage: "transit", dueAtMs: 11000 });
  f.encounter.phase = "resolved";
  assert.equal(territory.allowsMissionRoute(f.state, f.flight, j.systemIDs, f.world), false,
    "resolved outbound road needs a pending home handoff");
  j.pending = { destination: { systemID: 6, anchorID: 600 }, returning: true };
  assert.equal(territory.allowsMissionRoute(f.state, f.flight, j.systemIDs, f.world), false,
    "returning label cannot authorize a non-home destination");
  delete j.pending;
  assert.equal(f.journeys.returnHome(f.flight.flightID, j.ownerID, 10000).success, true);
  assert.equal(territory.allowsMissionRoute(f.state, f.flight, j.systemIDs, f.world), true);
  let furthest = f.flight.currentSystemID;
  for (let now = 10000; now < 200000 && f.flight.missionJourney; now += 1000) {
    f.tick(now); furthest = Math.max(furthest, f.flight.currentSystemID);
  }
  assert.ok(furthest <= 5, "at most the issued leg, never the remaining outbound itinerary");
  assert.equal(f.flight.lastMissionJourney.status, "returned");
  assert.equal(f.flight.currentSystemID, 1);
});

test("Perf bound: thirty eligible wings estimate only nearest ten; nearest wins", t => {
  const f = responseFixture(t);
  for (let i = 0; i < 30; i++) {
    const id = `wing-${String(i).padStart(2, "0")}`;
    const wing = structuredClone(f.flight);
    Object.assign(wing, { flightID: id, actorIDs: [id], currentSystemID: i === 29 ? 3 : 1 });
    f.state.flights[id] = wing;
    f.state.actors[id] = { ...f.state.actors.navy, actorID: id, flightID: id };
  }
  const actualEta = wing => f.permission.during(f.state, f.encounter, () => {
    const ids = f.permission.route(f.state, wing, wing.currentSystemID, f.destination.systemID, f.world, "security_response");
    return f.permission.estimateTravelMs(wing, ids, f.destination, {
      origin: f.anchor(wing.currentSystemID), gate: f.gate,
      anchor: target => f.anchor(target.systemID, target.anchorID),
      estimate: (_wing, origin, target) => 1000 + Math.abs(target.position.x - origin.position.x), transitMs: 2000,
    });
  });
  assert.ok(actualEta(f.state.flights["wing-29"]) < actualEta(f.flight), "nearest road is truly faster on the mover's clock");
  const estimated = [];
  const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true,
    admitCandidate(wing) { estimated.push(wing.flightID); return Number.isFinite(actualEta(wing)); } });
  assert.equal(guard.flightID, "wing-29", "nearest route beats far wings regardless of roster order");
  assert.deepEqual(estimated, ["wing-29"]);
});
test("Perf bound: at most ten exact ETA evaluations when no nearby wing is in time", t => {
  const f = responseFixture(t);
  for (let i = 0; i < 30; i++) {
    const id = `wing-${i}`;
    f.state.flights[id] = { ...f.flight, flightID: id, actorIDs: [id] };
    f.state.actors[id] = { ...f.state.actors.navy, actorID: id, flightID: id };
  }
  let estimates = 0;
  const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true,
    admitCandidate() { estimates++; return false; } });
  assert.equal(guard, null);
  assert.equal(estimates, 10);
  assert.ok(Object.values(f.state.flights).filter(wing => wing.family === "police").every(wing => !wing.missionJourney));
});

test("Perf cheap filters reject uncovered homes and invalid roads before exact ETA", t => {
  for (const lowsec of [3, 6]) {
    const f = responseFixture(t, { lowsec });
    if (lowsec === 3) delete f.state.flights.cover;
    let estimates = 0;
    assert.equal(f.p.response(f.encounter, f.destination, 1000, { virtual: true,
      admitCandidate() { estimates++; return true; } }), null);
    assert.equal(estimates, 0);
  }
});

// Perf ruling 13 Nov (R1-R3): work counts, not wall time.
function thirtyWings(t, options = {}) {
  const f = responseFixture(t, options);
  for (let i = 0; i < 30; i++) {
    const id = `wing-${String(i).padStart(2, "0")}`;
    f.state.flights[id] = { ...f.flight, flightID: id, actorIDs: [id] };
    f.state.actors[id] = { ...f.state.actors.navy, actorID: id, flightID: id };
  }
  return f;
}
test("Perf R1 lazy cap: home cover is checked for the nearest ten admitted wings only", t => {
  // Each home-cover check reads one ready home mate; ready() reads pinned() twice
  // (its own check and the assignment check), live, never memoized.
  const pinned = [];
  const f = thirtyWings(t, { pinned: wing => { pinned.push(wing.flightID); return false; } });
  assert.equal(f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => false }), null);
  // R5: readiness is read lazily for the 10 wings of the cut (not all 32), then their 10
  // cut cover checks and 10 loop checks. R1 alone (eager readiness): 2 * (32 + 10 + 10).
  assert.equal(pinned.length, 2 * (10 + 10 + 10));
});
test("Perf R2 home cover index: built once per response, never a full flight scan per check", t => {
  const f = thirtyWings(t);
  for (let i = 0; i < 2000; i++) f.state.flights[`other-${i}`] = { ...f.client, flightID: `other-${i}`,
    homeCorporationID: 40 + (i % 50), actorIDs: [] };
  assert.equal(f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => false }), null);
  assert.equal(f.sections.get("livingProtection.homeCoverIndex"), 1);
  f.sections.clear();
  assert.ok(f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true }));
  assert.equal(f.sections.get("livingProtection.homeCoverIndex"), 1);
});
test("Perf R3 ownTraffic reads the client side once per reservation", t => {
  const custody = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
  const f = thirtyWings(t);
  const ready = t.mock.method(custody, "encounterReady");
  const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true });
  assert.ok(guard?.missionJourney, "one wing claimed inside the same reservation");
  const clientCalls = ready.mock.calls.filter(call => call.arguments[0]?.flightID === "hauler");
  assert.equal(clientCalls.length, 1);
});
// Employed (specialist) police wings are prepared at their berth before they may leave.
function employed(t) {
  const rows = { 10: { corporationID: 10, factionID: 500003, specialty: "defence", families: ["police"] },
    20: { corporationID: 20, factionID: 500003, specialty: "hauling", families: ["hauler"] } };
  for (const file of ["../src/services/corporation/empireEmployers", "../src/space/npc/ambientTraffic/factionProductionOwners"]) {
    const module = require(file), original = module.getEmployer;
    t.mock.method(module, "getEmployer", id => rows[Number(id)] || original(id));
  }
}
test("Perf R4 one conflict pass prepares a failing wing once across twenty responses", t => {
  employed(t);
  const prepared = new Map();
  const ok = id => id < "wing-05";
  const f = thirtyWings(t, { prepare: wing => {
    prepared.set(wing.flightID, (prepared.get(wing.flightID) || 0) + 1); return ok(wing.flightID); } });
  const encounters = Array.from({ length: 20 }, (_, i) => ({ ...f.encounter, encounterID: `burst-${i}` }));
  for (const e of encounters) f.state.encounters[e.encounterID] = e;
  const answered = f.p.duringPass(() => encounters.map(e =>
    f.p.response(e, f.destination, 1000, { virtual: true, admitCandidate: () => false })));
  assert.deepEqual(answered, encounters.map(() => null));
  const failing = [...prepared].filter(([id]) => !ok(id)), passing = [...prepared].filter(([id]) => ok(id));
  assert.equal(failing.length, 25);
  assert.equal(passing.length, 7);
  // CPL rule: a rejection holds for the pass; a success is re-checked per response.
  assert.ok(failing.every(([, calls]) => calls === 1), JSON.stringify(failing));
  // R6: the first response stops after 16 fresh refusals (wing-05 .. wing-20), before cover,
  // the last wing in arrival order; later responses skip the pass's known refusals and reach it.
  assert.ok(passing.every(([id, calls]) => calls === (id === "cover" ? 19 : 20)), JSON.stringify(passing));
  // Outside a pass each response keeps its own memo, as before.
  prepared.clear();
  f.p.response(encounters[0], f.destination, 1000, { virtual: true, admitCandidate: () => false });
  f.p.response(encounters[1], f.destination, 1000, { virtual: true, admitCandidate: () => false });
  assert.ok([...prepared.values()].every(calls => calls === 2));
});
test("Perf R4-b a wing claimed, recalled and docked again is prepared afresh later in the pass", t => {
  employed(t);
  const prepared = [];
  const f = responseFixture(t, { prepare: wing => {
    prepared.push(wing.flightID); delete wing.journeyHullState; return wing.phase === "docked"; } });
  const second = { ...f.encounter, encounterID: "second" };
  f.state.encounters.second = second;
  const [first, again] = f.p.duringPass(() => {
    const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true });
    // Too late: recalled and back at its berth, carrying a travel snapshot.
    delete guard.missionJourney; guard.encounterID = null;
    Object.assign(guard, { phase: "docked", currentSystemID: 1, journeyHullState: { stale: true } });
    return [guard, f.p.response(second, f.destination, 1000, { virtual: true, admitCandidate: () => true })];
  });
  assert.equal(again?.flightID, first.flightID);
  assert.equal(prepared.filter(id => id === first.flightID).length, 2, "prepared again, not carried");
  assert.equal(first.journeyHullState, undefined, "the stale snapshot is not restored over the recovered fit");
});
test("Perf R4-c a wing freed earlier in the pass answers a later encounter", t => {
  const f = responseFixture(t);
  const second = { ...f.encounter, encounterID: "second" };
  f.state.encounters.second = second;
  f.flight.encounterID = "elsewhere";
  const [busy, freed] = f.p.duringPass(() => {
    const result = f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => false });
    f.flight.encounterID = null;
    return [result, f.p.response(second, f.destination, 1000, { virtual: true, admitCandidate: () => true })];
  });
  assert.equal(busy, null);
  assert.equal(freed?.flightID, "navy");
});
test("Perf R4 a shared pass memo never lends one raid's lowsec permission to another in the same system", t => {
  const f = responseFixture(t);
  // Same faction, same target system, but an idle hauler: no tracked trip, no lowsec mandate.
  f.state.flights.idle = { ...f.client, flightID: "idle", actorIDs: ["idle"] };
  delete f.state.flights.idle.missionJourney;
  f.state.actors.idle = { ...f.state.actors.hauler, actorID: "idle" };
  const idleRaid = { ...f.encounter, encounterID: "idle-raid", defenderFlightID: "idle" };
  f.state.encounters[idleRaid.encounterID] = idleRaid;
  const admitted = [];
  const [own, idle] = f.p.duringPass(() => [
    f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => false }),
    f.p.response(idleRaid, f.destination, 1000, { virtual: true,
      admitCandidate: wing => { admitted.push(wing.flightID); return true; } }),
  ]);
  assert.equal(own, null, "own raid evaluated (and declined) first in the pass");
  assert.equal(idle, null, "the idle hauler's raid gets no empire lowsec response");
  // Not merely refused at the claim: the idle raid never reaches lowsec admission.
  assert.deepEqual(admitted, []);
  assert.equal(f.flight.missionJourney, undefined);
  // Control: the same own-traffic raid alone in a pass is answered.
  assert.ok(f.p.duringPass(() => f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true })));
});
test("Perf R4-a reversed: a non-own raid first in the pass does not refuse the own-traffic raid", t => {
  const f = responseFixture(t);
  f.state.flights.idle = { ...f.client, flightID: "idle", actorIDs: ["idle"] };
  delete f.state.flights.idle.missionJourney;
  f.state.actors.idle = { ...f.state.actors.hauler, actorID: "idle" };
  const idleRaid = { ...f.encounter, encounterID: "idle-raid", defenderFlightID: "idle" };
  f.state.encounters[idleRaid.encounterID] = idleRaid;
  const [idle, own] = f.p.duringPass(() => [
    f.p.response(idleRaid, f.destination, 1000, { virtual: true, admitCandidate: () => true }),
    f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true }),
  ]);
  assert.equal(idle, null);
  assert.equal(own?.flightID, "navy", "own tracked traffic still gets its lowsec response");
});
test("Perf R5 supply preparation runs only up to the first ready wing in arrival order", t => {
  employed(t);
  const prepared = [];
  const refused = new Set(["navy", "wing-00", "wing-01", "wing-02", "wing-03", "wing-04"]);
  const f = thirtyWings(t, { prepare: wing => { prepared.push(wing.flightID); return !refused.has(wing.flightID); } });
  const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true });
  assert.equal(guard?.flightID, "wing-05", "the nearest ready wing, as with eager readiness");
  assert.deepEqual(prepared, [...refused, "wing-05"], "refusals ahead of the first ready wing + 1");
});
test("Perf R5 class order and the ten-wing cut choose the same wing as eager readiness", t => {
  const rest = { rank: 1, effective: 1 }, minimum = { rank: 2, effective: 1 }, preferred = { rank: 2, effective: 2 };
  for (const [classes, expected] of [
    [{ "wing-05": preferred, "wing-07": minimum }, "wing-05"],
    [{ "wing-07": minimum }, "wing-07"],
    [{ "wing-15": preferred }, "navy"], // outside the cut: strongest of the cut, by power then ID
  ]) {
    const f = thirtyWings(t, { hullClass: wing => classes[wing.flightID] || rest });
    f.p.report(f.client, { id: "raid", source: "witness", systemID: f.destination.systemID,
      anchorID: f.destination.anchorID, strength: 2, attackerClass: preferred }, 1000);
    const guard = f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true });
    assert.equal(guard?.flightID, expected, JSON.stringify(Object.keys(classes)));
  }
});

// #443 R6 (CPL ruling 13 Nov): a response stops asking readiness after 16 refusals; the
// wings it already found ready still go through class order. Arrival order here:
// navy, wing-00 .. wing-29, cover (cover has less power).
const wing = i => `wing-${String(i).padStart(2, "0")}`;
function heldWings(t, ready, options = {}) {
  employed(t);
  const prepared = [];
  const f = thirtyWings(t, { ...options, prepare: g => { prepared.push(g.flightID); return ready.has(g.flightID); } });
  const capped = [];
  const respond = () => f.p.response(f.encounter, f.destination, 1000, { virtual: true, admitCandidate: () => true,
    refusalCapped: () => capped.push(true) });
  return { f, prepared, capped, respond };
}
test("Perf R6 sixteen held wings ahead of a ready seventeenth: unavailable, named, sixteen readiness asks", t => {
  const { prepared, capped, respond } = heldWings(t, new Set([wing(15)]));
  assert.equal(respond(), null);
  assert.deepEqual(prepared, ["navy", ...Array.from({ length: 15 }, (_, i) => wing(i))]);
  assert.equal(capped.length, 1, "the cap hit is reported once, for the no-ready-wing-near reason");
});
test("Perf R6 all wings held: at most sixteen readiness asks per response", t => {
  const { prepared, capped, respond } = heldWings(t, new Set());
  assert.equal(respond(), null);
  assert.equal(prepared.length, 16);
  assert.equal(capped.length, 1);
});
test("Perf R6 a ready wing at #16 or nearer: the same wing as uncapped readiness", t => {
  const rest = { rank: 1, effective: 1 }, minimum = { rank: 2, effective: 1 }, preferred = { rank: 2, effective: 2 };
  for (const [ready, classes, expected] of [
    [[wing(14)], null, wing(14)], // #16, the last wing the cap still asks
    [["navy"], null, "navy"],
    [[wing(2)], {}, wing(2)], // found before the cap, chosen after it: rest class, power order
    [[wing(1), wing(4)], { [wing(1)]: rest, [wing(4)]: preferred }, wing(4)], // class 0 found before the cap
    [[wing(3), wing(12)], { [wing(3)]: minimum, [wing(12)]: rest }, wing(3)], // minimum ahead of rest
  ]) {
    const picks = [16, Infinity].map(cap => {
      const options = { policy: { readinessRefusalCap: cap } };
      if (classes) options.hullClass = g => classes[g.flightID] || rest;
      const { f, capped, respond } = heldWings(t, new Set(ready), options);
      if (classes) f.p.report(f.client, { id: "raid", source: "witness", systemID: f.destination.systemID,
        anchorID: f.destination.anchorID, strength: 2, attackerClass: preferred }, 1000);
      const guard = respond();
      assert.equal(capped.length, 0, "a chosen wing is no cap refusal");
      return guard?.flightID;
    });
    assert.deepEqual(picks, [expected, expected], JSON.stringify(ready));
  }
});
