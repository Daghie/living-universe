"use strict";
require("./helpers/testEnv")();

// C32 (release 1.0.2): a pirate crew-recovery wing with no legal road home must not be refused every minute for ever,
// and a pirate hauler off its claim is offered the legal road. Real pathFor, journeys and group recovery on a small map.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const root = path.join(__dirname, "../src/space/npc/ambientTraffic");
const { createMissionJourneys } = require(path.join(root, "livingMissionJourney"));
const { createLivingCapsuleerGroups } = require(path.join(root, "livingCapsuleerGroups"));
const territorial = require(path.join(root, "livingTerritorialPopulation"));
const { createLivingCapsuleerRecovery } = require(path.join(root, "livingCapsuleerRecovery"));
const { createMissionTravel } = require(path.join(root, "livingMissionTravel"));
const { createMissionHullState } = require(path.join(root, "livingMissionHullState"));
const { createShipFetchTravel } = require("../src/_secondary/shipFetchTravel");
const pirateSpace = require(path.join(root, "livingPirateSpace"));

const GURISTAS = 500010, AMARR = 500003, HOUR = 3_600_000;
// Map: 1 null | 2 low (home) | 3 HIGH | 4 low | 5 null | 6 low pocket, reached only through 3.
// 2-3-4 is the short road, 2-5-4 the legal one. A station in every system (id = system * 100).
function makeWorld() {
  const systems = [[1, -0.5], [2, 0.3], [3, 0.7], [4, 0.3], [5, -0.4], [6, 0.2]].map(([solarSystemID, security]) =>
    ({ solarSystemID, solarSystemName: `S${solarSystemID}`, regionID: 10000001, security }));
  const links = [[1, 2], [2, 3], [3, 4], [2, 5], [5, 4], [3, 6]];
  return { systems, links, getSolarSystems: () => systems,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(Number(id))).map(e => ({ destinationSolarSystemID: e.find(n => n !== Number(id)) })),
    getStationsForSystem: id => [{ stationID: id * 100, solarSystemID: id }],
    getStationByID: id => id % 100 === 0 && id <= 600 ? { stationID: id, solarSystemID: id / 100 } : null,
    getStations: () => [],
    getStaticSceneForSystem: id => [{ itemID: id * 100, stationID: id * 100, kind: "station", position: { x: id, y: 0, z: 0 }, radius: 1 }] };
}
const shortest = world => (source, target) => {
  const parent = new Map([[source, null]]), queue = [source];
  for (let at = 0; at < queue.length && !parent.has(target); at++) {
    for (const gate of world.getStargatesForSystem(queue[at])) {
      const next = gate.destinationSolarSystemID;
      if (!parent.has(next)) { parent.set(next, queue[at]); queue.push(next); }
    }
  }
  const out = []; for (let id = target; id != null; id = parent.get(id)) out.push(id);
  return parent.has(target) ? out.reverse() : null;
};
const HULLS = { p1: { damage: 0.4, cargo: [{ typeID: 34, quantity: 5 }] }, p2: { damage: 0, cargo: [] } };

// A pirate (or empire) wing whose key pilot has just died in `at`; home is station 200.
function fixture({ at = 6, faction = GURISTAS, journey = true } = {}) {
  const world = makeWorld(), records = {}, seen = { finish: 0, notes: [], visited: new Set(), roads: [] };
  const env = { watched: 0, pinned: false, refuseHome: false, refuseSystem: 0, returnPending: false, failSave: false };
  const pilots = ["pirate", "escort", "escort"].map((role, i) => ({ actorID: `p${i}`, role, flightID: "f", stockDrawn: true }));
  const flight = { flightID: "f", actorIDs: pilots.map(p => p.actorID), family: "pirate", homeFactionID: faction, riskBand: "lowsec",
    routeID: "r", currentSystemID: at, currentNodeIndex: 0, direction: 1, homeSystemID: 2, homeStationID: 200,
    phase: "virtual_transit", materialized: false, entityIDs: [], nextTransitionAtMs: 0 };
  const state = { createdAtMs: 1, flights: { f: flight }, actors: {}, corporateTerritories: {} };
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, stationID: itemID, systemID, kind: "station", position: { x: systemID, y: 0, z: 0 } });
  const plain = shortest(world);
  const cleanup = f => { f.materialized = false; f.entityIDs = []; };
  const journeys = createMissionJourneys({
    getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [2, 5, 4, 6, 3] }), getSpaceRuntime: () => ({}),
    getPath: (s, t, f, kind) => env.refuseHome && t === 2 || env.refuseSystem === t ? null
      : territorial.pathFor(state, f, s, t, world, () => s === t ? [s] : plain(s, t), kind),
    getGate: (s, t) => world.links.some(e => e.includes(s) && e.includes(t)) ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    getAnchor: (s, id) => Number(id) === s * 100 ? anchor(s) : null,
    getHomeAnchor: () => anchor(2), getOrigin: f => anchor(f.currentSystemID), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, capture() {}, resume() {}, recordLosses() {},
    estimate: () => 100, transitMs: () => 50, cleanup, departure() {},
    observed: (_runtime, systemID) => systemID === env.watched, spawn: () => false, pinned: () => env.pinned, landed: () => true,
    nearTarget: () => false, approach: () => false, warp: () => false, tickWarp: () => false,
    returnPending: () => env.returnPending,
    pirateGuard: (f, systems) => pirateSpace.refusesPath(f, systems, world), pirateFlight: pirateSpace.isPirateFlight,
    pirateRoute: (a, b) => pirateSpace.piratePath(world, a, b), pirateNote: kind => seen.notes.push(kind),
  });
  const boot = () => createLivingCapsuleerGroups({ state: () => state, journeys, runtime: () => ({}), world,
    storage: { list: () => structuredClone(records), put: (_c, id, row) => {
      if (env.failSave && row.phase === "complete") { env.failSave = false; throw Error("SAVE_LOST"); }
      records[id] = structuredClone(row); return structuredClone(row);
    } },
    actors: () => pilots, crew: () => pilots.filter(p => !p.capsuleerRecovery), freightOrigin: () => 200, mark() {}, sync() {}, checkpoint: () => true, cleanup,
    route: () => ({ systemIDs: [2, 5, 4, 6, 3] }), cancelTask: () => true, finishTask: () => { seen.finish++; return true; } });
  if (journey) flight.missionJourney = { ownerID: "hunt:1", kind: "pirate_hunt", status: "arrived", stage: "holding", revision: 1,
    casualties: [], bookedCasualties: [], hulls: structuredClone(HULLS), systemIDs: [at], cursor: 0,
    destination: { systemID: at, anchorID: at * 100 }, origin: anchor(at),
    home: { systemID: 2, anchorID: 200, nodeIndex: 0, direction: 1, phase: "docked" } };
  else flight.journeyHullState = structuredClone(HULLS);
  const fx = { flight, state, journeys, records, seen, env, pilots, now: 0, groups: boot() };
  pilots[0].capsuleerRecovery = { phase: "home" };
  assert.ok(fx.groups.casualty(flight, { lossID: "death" }, 0), "premise: the wing lacks its key role");
  fx.row = () => fx.groups.get(flight);
  fx.reboot = () => { fx.groups = boot(); };
  fx.run = (ms, until = () => false) => {
    for (const end = fx.now + ms; fx.now < end && !until(); ) {
      fx.now += 10_000; fx.groups.tick(fx.now);
      seen.visited.add(flight.currentSystemID);
      if (flight.missionJourney) seen.roads.push(flight.missionJourney.systemIDs.join("-"));
    }
  };
  fx.hulls = () => flight.missionJourney?.hulls || flight.journeyHullState;
  return fx;
}
const done = fx => () => fx.row().phase === "complete";
function assertHome(fx) {
  assert.deepEqual([fx.row().phase, fx.row().outcome], ["complete", "cancelled"], `blocker=${fx.row().blocker}`);
  assert.deepEqual([fx.flight.currentSystemID, fx.flight.phase, fx.flight.missionJourney], [2, "docked", null]);
  assert.equal(fx.flight.capsuleerGroupRecovery, undefined, "the hold is gone");
  assert.equal(fx.seen.finish, 1, "one arrival");
  assert.equal(fx.pilots.length, 3, "crew");
  assert.deepEqual(fx.flight.journeyHullState, HULLS, "hulls and cargo");
}

for (const [label, at] of [["low-sec pocket", 6], ["high-sec system", 3]]) {
  test(`a) a held pirate wing in a ${label} with no legal road home ends at home and can work again`, () => {
    const fx = fixture({ at });
    fx.run(3 * HOUR, done(fx));
    assertHome(fx);
    assert.ok(fx.seen.notes.includes("exit-home"));
    const next = fx.journeys.assign("f", { ownerID: "hunt:2", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, fx.now);
    assert.deepEqual([next.success, next.errorMsg], [true, undefined], "the next job is accepted");
  });
}

test("a2) a wing that never got a journey keeps its hull state and cargo on the way home", () => {
  const fx = fixture({ at: 3, journey: false });
  fx.run(3 * HOUR, done(fx));
  assertHome(fx);
});

test("b) watched or fighting: the wing stays; when that ends it goes home", () => {
  const fx = fixture();
  fx.run(HOUR, () => fx.row().phase === "waiting");
  assert.equal(fx.row().phase, "waiting");
  Object.assign(fx.flight, { materialized: true, entityIDs: [11, 12] });
  fx.env.watched = 6;
  fx.run(2 * HOUR, done(fx));
  assert.deepEqual([fx.row().phase, fx.row().blocker], ["returning", "JOURNEY_ROUTE_UNAVAILABLE"]);
  assert.deepEqual([fx.flight.currentSystemID, fx.flight.materialized, fx.flight.entityIDs, fx.seen.finish], [6, true, [11, 12], 0],
    "nobody vanishes while a player looks");
  fx.env.watched = 0; fx.env.pinned = true;
  fx.run(HOUR / 4, done(fx));
  assert.equal(fx.row().phase, "returning", "a hull held in a fight stays");
  fx.env.pinned = false;
  fx.run(HOUR / 4, done(fx));
  assertHome(fx);
});

test("b2) a fight encounter or a gate transit still under way is not cut short", () => {
  const fx = fixture();
  fx.run(HOUR, () => fx.row().phase === "waiting");
  fx.flight.missionJourney.kind = "freight";   // custody holds work trips through a fight
  fx.flight.encounterID = "conflict:1";
  fx.run(2 * HOUR, done(fx));
  assert.equal(fx.row().phase, "returning");
  delete fx.flight.encounterID;
  Object.assign(fx.flight.missionJourney, { stage: "transit", dueAtMs: fx.now + HOUR / 2 });
  fx.run(HOUR / 4, done(fx));
  assert.equal(fx.row().phase, "returning");
  fx.run(HOUR, done(fx));
  assertHome(fx);
});

test("c) an empire wing with the same refusal is left as before: refused and asked again", () => {
  const fx = fixture({ faction: AMARR });
  fx.env.refuseHome = true;
  fx.run(3 * HOUR, done(fx));
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.flight.currentSystemID, fx.seen.finish],
    ["returning", "JOURNEY_ROUTE_UNAVAILABLE", 6, 0]);
  const wake = fx.row().nextWakeAtMs;
  fx.run(120_000);
  assert.ok(fx.row().nextWakeAtMs > wake, "still retried");
});

test("d) a pirate wing with a legal road flies it around high-sec, no data move", () => {
  const fx = fixture({ at: 4 });
  fx.run(3 * HOUR, done(fx));
  assert.equal(fx.row().phase, "complete");
  assert.equal(fx.flight.currentSystemID, 2);
  assert.ok(fx.seen.roads.includes("4-5-2"), `roads=${[...new Set(fx.seen.roads)]}`);
  assert.ok(fx.seen.visited.has(5) && !fx.seen.visited.has(3));
  assert.deepEqual(fx.seen.notes, []);
});

test("e) a refusal while a legal road exists, or another error, is not turned into an arrival", () => {
  const road = fixture({ at: 4 });
  road.run(HOUR, () => road.row().phase === "waiting");
  road.env.refuseHome = true;
  road.run(2 * HOUR, done(road));
  assert.deepEqual([road.row().phase, road.row().blocker, road.seen.finish], ["returning", "JOURNEY_ROUTE_UNAVAILABLE", 0]);
  const busy = fixture();
  busy.run(HOUR, () => busy.row().phase === "waiting");
  busy.flight.journeyHullState = busy.flight.missionJourney.hulls;
  busy.flight.missionJourney = null;
  busy.env.pinned = true;
  busy.run(2 * HOUR, done(busy));
  assert.deepEqual([busy.row().phase, busy.row().blocker, busy.seen.finish], ["returning", "FLIGHT_RESERVED", 0]);
});

test("f) a saved stuck row gets home after loading, once", () => {
  const fx = fixture();
  fx.run(HOUR, () => fx.row().phase === "waiting");
  Object.assign(fx.flight, { materialized: true, entityIDs: [11] });
  fx.env.watched = 6;                     // holds the refusal, which is the row the old code saved
  fx.run(2 * HOUR, done(fx));
  assert.deepEqual([fx.row().phase, fx.row().blocker], ["returning", "JOURNEY_ROUTE_UNAVAILABLE"]);
  fx.env.watched = 0; Object.assign(fx.flight, { materialized: false, entityIDs: [] });
  fx.reboot();
  fx.run(HOUR / 4, done(fx));
  assertHome(fx);
});

test("f2) a restart between the arrival and its saved row: the receipt keeps it to one arrival", () => {
  const fx = fixture();
  fx.env.failSave = true;
  fx.run(3 * HOUR, () => fx.seen.finish > 0);
  assert.equal(fx.records[Object.keys(fx.records)[0]].phase, "returning", "premise: the completion was lost");
  fx.reboot();
  fx.run(HOUR / 4, done(fx));
  assert.deepEqual([fx.row().phase, fx.seen.finish, fx.flight.currentSystemID], ["complete", 1, 2]);
  assert.deepEqual(fx.hulls(), HULLS);
  assert.equal(fx.flight.missionJourney, null, "no ownerless crew_recovery journey is left");
  const next = fx.journeys.assign("f", { ownerID: "hunt:2", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, fx.now);
  assert.deepEqual([next.success, next.errorMsg], [true, undefined], "the wing is free for work");
});

test("g) a pirate hauler off its claim is offered the legal road; no legal road and the empire stay as before", () => {
  const world = makeWorld(), plain = shortest(world), corporationID = 1000162;
  const state = { actors: { h: { role: "hauler" } }, flights: {}, corporateTerritories: { corporations: [{ corporationID, factionID: GURISTAS,
    pirateTerritory: { claimedSystemIDs: [2] }, bases: [{ stationID: 200, systemID: 2, operatingSystemIDs: [2, 5, 4] }] }] } };
  const hauler = { flightID: "h", family: "hauler", actorIDs: ["h"], homeFactionID: GURISTAS, homeCorporationID: corporationID,
    operationalBaseStationID: 200, currentSystemID: 2 };
  const road = (flight, a, b) => territorial.pathFor(state, flight, a, b, world, () => plain(a, b), "crew_recovery");
  assert.deepEqual(road(hauler, 2, 4), [2, 5, 4]);
  assert.equal(road(hauler, 2, 6), null, "no legal road: refused");
  assert.equal(road(hauler, 6, 2), null);
  assert.deepEqual(road({ ...hauler, homeFactionID: AMARR }, 2, 4), [2, 3, 4], "not a pirate: the same road as before");
});

test("a wing with a safe return pending is not moved by data", () => {
  const fx = fixture();
  fx.run(HOUR, () => fx.row().phase === "waiting");
  fx.env.returnPending = true;
  fx.run(2 * HOUR, done(fx));
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.flight.currentSystemID, fx.seen.finish],
    ["returning", "JOURNEY_ROUTE_UNAVAILABLE", 6, 0]);
  fx.env.returnPending = false;
  fx.run(HOUR / 4, done(fx));
  assertHome(fx);
});

test("f3) a second recovery of the same wing is not arrived on the first one's receipt", () => {
  const fx = fixture();
  fx.run(3 * HOUR, done(fx));
  assertHome(fx);
  // Back to work in the pocket, the key pilot dies again, and this time a player is looking.
  Object.assign(fx.flight, { currentSystemID: 6, phase: "virtual_transit" });
  assert.ok(fx.groups.casualty(fx.flight, { lossID: "death-2" }, fx.now), "premise: a second recovery");
  fx.run(HOUR, () => fx.row().phase === "waiting");
  assert.equal(fx.row().phase, "waiting");
  Object.assign(fx.flight, { materialized: true, entityIDs: [11] });
  fx.env.watched = 6;
  fx.run(2 * HOUR, done(fx));
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.flight.currentSystemID, fx.flight.materialized, fx.seen.finish],
    ["returning", "JOURNEY_ROUTE_UNAVAILABLE", 6, true, 1], "the first arrival's receipt does not count");
  fx.env.watched = 0;
  Object.assign(fx.flight, { materialized: false, entityIDs: [] });
  fx.run(HOUR / 4, done(fx));
  assert.deepEqual([fx.row().phase, fx.flight.currentSystemID, fx.seen.finish], ["complete", 2, 2]);
});

// ---- destroyed ships stay destroyed

const oldHull = typeID => ({ profileID: "old-hull", typeID: 597, condition: { conditionState: { damage: 0.9 } }, modules: [],
  cargo: [{ typeID, quantity: 500 }] });

// The stored hull state on the grid: every pilot gets a new ship of `typeID`; what lands on it is counted.
function comeIntoView(fx, typeID) {
  const cargo = [], actors = fx.pilots;
  const hulls = createMissionHullState({ getFlightActors: () => actors, getLiveEntities: () => [], mark() {},
    store: { listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [], removeNativeCargo() {},
      allocateCargoID: () => ({ success: true, data: 1 }),
      upsertNativeCargo: row => { cargo.push([row.typeID, row.quantity]); return { success: true }; } } });
  const result = { data: { spawned: actors.map((_a, i) => ({ entity: { itemID: i + 1, typeID } })) } };
  const appears = hulls.restoreGroup(fx.flight, result);
  return { appears, error: result.errorMsg || null, cargo, damaged: result.data.spawned.filter(s => s.entity.conditionState).length };
}

for (const [label, faction] of [["empire", AMARR], ["pirate", GURISTAS]]) {
  test(`an ${label} wing that lost all its ships without a journey keeps no destroyed ship's damage or cargo`, () => {
    const fx = fixture({ at: 2, faction, journey: false });
    for (const pilot of fx.pilots) pilot.capsuleerRecovery = { phase: "home" };
    fx.flight.journeyHullState = { p0: oldHull(34), p1: oldHull(35), p2: oldHull(36) };
    fx.run(3 * HOUR, done(fx));
    assert.deepEqual([fx.row().phase, fx.flight.currentSystemID, fx.seen.finish], ["complete", 2, 1]);
    assert.equal(fx.flight.journeyHullState, undefined);
    for (const pilot of fx.pilots) delete pilot.capsuleerRecovery;
    for (const typeID of [597, 600]) {
      assert.deepEqual(comeIntoView(fx, typeID), { appears: true, error: null, cargo: [], damaged: 0 }, `new ship type ${typeID}`);
    }
  });
}

test("survivors without a journey keep their ships' state, the dead pilot's is dropped", () => {
  const fx = fixture({ at: 3, journey: false });
  fx.flight.journeyHullState = { p0: oldHull(34), p1: oldHull(35), p2: oldHull(36) };
  fx.run(3 * HOUR, done(fx));
  assert.equal(fx.row().phase, "complete");
  assert.deepEqual(fx.flight.journeyHullState, { p1: oldHull(35), p2: oldHull(36) });
});

// ---- saved fallback rows from 1.0.1

// A row as 1.0.1 left it: the wing has lost its key pilot and carries the refuge 1.0.1 chose.
function savedRefuge(options, systemID) {
  const fx = fixture(options);
  const [id] = Object.keys(fx.records);
  fx.records[id].station = { stationID: systemID * 100, systemID };
  fx.reboot();
  return fx;
}

test("an old save in high-sec whose refuge has no legal road goes on home", () => {
  const fx = savedRefuge({ at: 3 }, 5);
  fx.run(3 * HOUR, done(fx));
  assertHome(fx);
});

test("an old save in a pocket whose refuge has no legal road takes a refuge in the pocket, then goes home", () => {
  const fx = savedRefuge({ at: 6 }, 5);
  fx.run(HOUR, () => fx.row().phase === "waiting");
  assert.deepEqual([fx.row().phase, fx.row().station?.stationID, fx.flight.currentSystemID], ["waiting", 600, 6]);
  fx.run(3 * HOUR, done(fx));
  assertHome(fx);
});

test("a saved refuge is kept for an empire wing, with a legal road, and on another error", () => {
  const kept = (fx, blocker) => {
    fx.run(2 * HOUR);
    assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().station?.stationID], ["fallback", blocker, 500]);
  };
  const empire = savedRefuge({ faction: AMARR }, 5);
  empire.env.refuseSystem = 5;
  kept(empire, "JOURNEY_ROUTE_UNAVAILABLE");
  const road = savedRefuge({ at: 4 }, 5);
  road.env.refuseSystem = 5;
  kept(road, "JOURNEY_ROUTE_UNAVAILABLE");
  const busy = savedRefuge({ journey: false }, 5);
  busy.env.pinned = true;
  kept(busy, "FLIGHT_RESERVED");
});

// ---- one recovering pilot

// Gate and station ports shared by the single-pilot and ship-fetch rows.
function travelPorts(world, env, state) {
  const anchor = (systemID, itemID) => ({ itemID, systemID, position: { x: systemID, y: 0, z: 0 } });
  const runtime = { scenes: new Map() };
  return { worldData: world, nativeNpcStore: {}, nativeNpcService: {}, getSpaceRuntime: () => runtime,
    marketTopology: { getShortestPath: shortest(world) }, getSceneAnchor: () => null, getLiveEntities: () => [],
    getGate: (s, t) => world.links.some(e => e.includes(s) && e.includes(t)) ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    estimate: () => 60_000, transitMs: () => 18_000, observed: (_r, systemID) => systemID === env.watched,
    pinned: () => env.pinned, landed: () => true, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    roamingKernel: {}, getState: () => state, markRoaming() {}, getFlightSortieActors: () => [] };
}
// 1.0.1 planned the plain shortest road and had no pirate rule.
const oldRules = world => ({ getJourneyPath: (s, t) => s === t ? [s] : shortest(world)(s, t),
  pirateGuard: () => false, pirateFlight: () => false });

// A pilot lost from a wing, flying from home (200) to the wing.
function pilotFixture({ faction = GURISTAS, wingAt = 4 } = {}) {
  const world = makeWorld(), env = { watched: 0, pinned: false, crashAt: null, crashed: false };
  const state = { createdAtMs: 2, corporateTerritories: {}, actors: { p: { actorID: "p", flightID: "w", role: "escort",
    corporationID: 1000162, factionID: faction, pilot: { characterID: 1 }, homeStationID: 200, homeSystemID: 2, currentSystemID: 2,
    shipTypeID: 50, primaryShipTypeID: 50, stockReservationID: "fit", stockDrawn: true, stockGeneration: 0, losses: 0,
    replacementCount: 0, liveEntityID: 7 } },
  flights: { w: { flightID: "w", routeID: "r", actorIDs: ["p"], family: "pirate", currentSystemID: wingAt, homeSystemID: 2,
    homeStationID: 200, currentNodeIndex: 0, phase: "virtual_transit" } } };
  const records = {};
  const fx = { state, records, env, now: 0, trail: [] };
  fx.boot = (rules = {}) => {
    const ports = { ...travelPorts(world, env, state), ...rules };
    fx.recovery = createLivingCapsuleerRecovery({ log: { warn() {}, info() {} }, world, state: () => state,
      storage: { list: c => structuredClone(records[c] || {}), put: (c, id, row) => {
        if (env.crashAt && env.crashAt(row)) env.crashed = true;
        if (env.crashed) throw Error("SAVE_LOST");
        (records[c] ||= {})[id] = structuredClone(row); return structuredClone(row);
      } },
      live: () => [], storedHull: () => null, runtime: ports.getSpaceRuntime, preparationMs: () => 300_000, stockEnabled: () => true,
      markActor() {}, markFlight() {}, presenceDirty() {}, workplace: () => 200,
      rendezvous: f => ({ itemID: f.currentSystemID * 100, position: { x: 1, y: 0, z: 0 } }),
      ledger: () => ({ deployments: { lose: () => ({ success: true }),
        getIssue: () => ({ actorID: "p", stationID: state.actors.p.homeStationID, status: "issued" }) } }),
      board: p => { p.stockDrawn = true; p.stockReservationID = "new"; return { success: true, issueToken: "new", shipTypeID: 50 }; },
      telemetry() {}, clearLostCargo() {}, checkpoint: () => true, cleanup: ports.cleanup, transferHull: () => true,
      holdWork: () => true, releaseWork: () => true, travelPorts: ports });
  };
  fx.row = () => fx.recovery.forOwner("p");
  fx.saved = () => Object.values(records.pilots)[0];
  fx.run = (ms, until = () => false) => {
    for (const end = fx.now + ms; fx.now < end && !until(); ) {
      fx.now += 10_000; fx.recovery.tick(fx.now, { limit: 64, budgetMs: 1e9 });
      const at = fx.row()?.currentSystemID;
      if (at && at !== fx.trail.at(-1)) fx.trail.push(at);   // the systems he was in, in order
    }
  };
  fx.lose = () => fx.recovery.lose(state.actors.p, "physical", { lossID: "death", nowMs: 0, entityID: 7 });
  fx.complete = () => fx.row()?.phase === "complete";
  return fx;
}
// The update: 1.0.1 left the pilot in high-sec (3) on the way to its wing in 4; then 1.0.2 loads the save.
function oldPilot({ faction, wingNow, rules, hull } = {}) {
  const fx = pilotFixture({ faction });
  fx.boot(oldRules(makeWorld()));
  fx.lose();
  fx.run(HOUR, () => fx.row()?.currentSystemID === 3);
  assert.equal(fx.row().currentSystemID, 3, "premise: the old save stands in high-sec");
  fx.state.flights.w.currentSystemID = wingNow;
  if (hull) fx.saved().mover.missionJourney.hulls = { p: structuredClone(hull) };
  fx.trail.length = 0;
  fx.boot(rules);
  return fx;
}
function assertRejoined(fx, systemID) {
  assert.deepEqual([fx.row()?.phase, fx.row()?.blocker, fx.row()?.currentSystemID], ["complete", null, systemID]);
  assert.deepEqual([fx.state.actors.p.capsuleerDetached, fx.state.actors.p.currentSystemID, fx.state.actors.p.capsuleerRecovery],
    [undefined, systemID, undefined]);
}
// The data move is saved: the pilot is at home, still on its way to its wing.
const movedHome = fx => () => fx.row()?.currentSystemID === 2;
function assertWaitingAtHome(fx) {
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().currentSystemID, fx.row().currentStationID],
    ["travelling", "JOURNEY_ROUTE_UNAVAILABLE", 2, 200]);
  assert.equal(fx.state.actors.p.capsuleerDetached, undefined);
}

for (const [label, wingNow] of [["moved", 5], ["gone home", 2]]) {
  test(`a pirate pilot in high-sec at the update whose wing has ${label} goes home and joins it`, () => {
    const fx = oldPilot({ wingNow });
    fx.run(3 * HOUR, fx.complete);
    assertRejoined(fx, wingNow);
    assert.deepEqual(fx.trail, wingNow === 2 ? [3, 2] : [3, 2, wingNow]);
  });
  test(`its new ship's stored state survives that rejoin, wing ${label}`, () => {
    const fx = oldPilot({ wingNow, hull: oldHull(34) });
    fx.run(3 * HOUR, fx.complete);
    assertRejoined(fx, wingNow);
    assert.deepEqual(fx.state.flights.w.journeyHullState, { p: oldHull(34) });
  });
}

test("a pirate gang that roams on after the pilot's data move is caught up with", () => {
  const fx = oldPilot({ wingNow: 5 });
  fx.run(HOUR, movedHome(fx));
  fx.state.flights.w.currentSystemID = 4;
  fx.run(20_000);
  fx.state.flights.w.currentSystemID = 1;
  fx.run(3 * HOUR, fx.complete);
  assertRejoined(fx, 1);
});

test("with no legal road to the gang the pilot waits at home, over a restart, and follows when there is one", () => {
  const fx = oldPilot({ wingNow: 6 });
  fx.run(2 * HOUR, fx.complete);
  assertWaitingAtHome(fx);
  fx.boot();
  fx.run(HOUR, fx.complete);
  assertWaitingAtHome(fx);
  fx.state.flights.w.currentSystemID = 5;
  fx.run(HOUR, fx.complete);
  assertRejoined(fx, 5);
  assert.deepEqual(fx.trail, [3, 2, 5]);
});

test("a watched pilot stays in high-sec, also over a restart, and goes home when unwatched", () => {
  const fx = oldPilot({ wingNow: 5 });
  Object.assign(fx.saved().mover, { materialized: true, entityIDs: [11] });
  fx.boot();
  fx.env.watched = 3;
  fx.run(HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().currentSystemID],
    ["travelling", "JOURNEY_ROUTE_UNAVAILABLE", 3]);
  assert.equal(fx.saved().mover.materialized, true);
  fx.boot();
  fx.env.watched = 0;
  fx.run(HOUR, fx.complete);
  assertRejoined(fx, 5);
});

test("a restart between the pilot's data move and its saved row ends the same way", () => {
  const fx = oldPilot({ wingNow: 5 });
  fx.env.crashAt = row => row.currentSystemID === 2;
  fx.run(HOUR, () => fx.env.crashed);
  assert.deepEqual([fx.saved().phase, fx.saved().currentSystemID], ["travelling", 3], "premise: the move was not saved");
  Object.assign(fx.env, { crashAt: null, crashed: false });
  fx.boot();
  fx.run(HOUR, fx.complete);
  assertRejoined(fx, 5);
});

test("a pilot whose home itself is closed to pirates is not moved onto it again and again", () => {
  const fx = pilotFixture({ wingAt: 5 });
  Object.assign(fx.state.actors.p, { homeStationID: 300, homeSystemID: 3, currentSystemID: 3 });
  fx.boot();
  fx.lose();
  fx.run(2 * HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().currentSystemID],
    ["travelling", "JOURNEY_ROUTE_UNAVAILABLE", 3]);
});

test("an empire pilot with the same refusal is left as before", () => {
  const fx = oldPilot({ faction: AMARR, wingNow: 5, rules: { getJourneyPath: () => null } });
  fx.run(2 * HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().currentSystemID],
    ["travelling", "JOURNEY_ROUTE_UNAVAILABLE", 3]);
});

test("another refusal of a pirate pilot in high-sec is not a data move", () => {
  const fx = oldPilot({ wingNow: 5 });
  fx.saved().mover.missionJourney.ownerID = "someone-else";
  fx.boot();
  fx.run(2 * HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().currentSystemID], ["travelling", "JOURNEY_NOT_OWNED", 3]);
});

test("a pirate pilot with a road home waits for its wing in high-sec, no data move", () => {
  const fx = pilotFixture({ wingAt: 3 });
  fx.boot();
  fx.lose();
  fx.run(HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().blocker, fx.row().continuation.homeFallback],
    ["travelling", "JOURNEY_ROUTE_UNAVAILABLE", undefined]);
  fx.state.flights.w.currentSystemID = 5;
  fx.run(HOUR, fx.complete);
  assert.deepEqual([fx.row().phase, fx.row().currentSystemID, fx.state.actors.p.capsuleerDetached], ["complete", 5, undefined]);
});

test("a pilot's death drops its destroyed ship's stored state on a wing without a journey", () => {
  const fx = pilotFixture();
  fx.boot();
  fx.state.flights.w.journeyHullState = { p: oldHull(34), other: oldHull(35) };
  fx.lose();
  fx.run(120_000);
  assert.deepEqual(fx.state.flights.w.journeyHullState, { other: oldHull(35) });
});

// ---- ship fetch

// A fetch trip 1.0.1 saved: 200 (system 2) to 400 (system 4) over high-sec (3), unless `systemIDs` says otherwise.
function fetchFixture({ faction = GURISTAS, phase = "returning", systemIDs = [2, 3, 4] } = {}) {
  const world = makeWorld(), env = { watched: 0, pinned: false, permits: true };
  const trip = { token: "t1", phase, originStationID: 200, sourceStationID: 400, systemIDs, nativeTravel: true, dispatchedAtMs: 0 };
  const actor = { actorID: "a", flightID: "w", corporationID: 1000162, factionID: faction, pilot: { characterID: 1 },
    currentSystemID: phase === "returning" ? 4 : 2, fetch: trip };
  const state = { createdAtMs: 1, flights: { w: { flightID: "w" } }, actors: { a: actor } };
  const travel = createShipFetchTravel({ createTravel: createMissionTravel, ports: travelPorts(world, env, state), world, state: () => state,
    mark() {}, checkpoint: () => true, pending: () => false, canRoute: () => env.permits,
    capsule: () => ({ profileID: "capsule", shipTypeID: 670 }), DeadlineQueue: class { schedule() {} popDue() {} } });
  const fx = { actor, trip, env, visited: new Set(), now: 0 };
  fx.run = ms => {
    for (const end = fx.now + ms; fx.now < end; ) {
      fx.now += 10_000;
      const arrived = travel.advance(actor, trip, fx.now);
      fx.visited.add(actor.currentSystemID);
      if (arrived) return true;
    }
    return false;
  };
  return fx;
}

for (const [phase, end] of [["returning", 2], ["outbound", 4]]) {
  test(`a pirate ship fetch saved through high-sec ends its ${phase} leg`, () => {
    const fx = fetchFixture({ phase });
    assert.equal(fx.run(HOUR), true, `blocker=${fx.trip.blocker}`);
    assert.deepEqual([fx.actor.currentSystemID, fx.trip.blocker, fx.visited.has(3)], [end, undefined, false]);
  });
}

for (const [phase, end] of [["returning", 2], ["outbound", 4]]) {
  test(`a ${phase} leg done by data is still done when its owner asks again after a refused boarding`, () => {
    const fx = fetchFixture({ phase });
    assert.equal(fx.run(HOUR), true, "premise: the leg is done by data");
    assert.equal(fx.run(HOUR), true, `blocker=${fx.trip.blocker}`);
    assert.deepEqual([fx.actor.currentSystemID, fx.trip.blocker, fx.visited.has(3)], [end, undefined, false]);
  });
}

test("a watched ship fetch stays until nobody looks", () => {
  const fx = fetchFixture();
  fx.env.pinned = true;
  fx.run(60_000);                               // the mover exists, not ordered yet
  Object.assign(fx.trip.mover, { materialized: true, entityIDs: [11] });
  fx.env.pinned = false; fx.env.watched = 4;
  assert.equal(fx.run(HOUR), false);
  assert.deepEqual([fx.trip.blocker, fx.actor.currentSystemID], ["JOURNEY_ROUTE_UNAVAILABLE", 4]);
});

test("a legal fetch road is flown, the empire keeps its road, and another refusal is not a data move", () => {
  const legal = fetchFixture({ systemIDs: [2, 5, 4] });
  assert.equal(legal.run(HOUR), true);
  assert.deepEqual([legal.actor.currentSystemID, legal.visited.has(5)], [2, true]);
  const empire = fetchFixture({ faction: AMARR });
  assert.equal(empire.run(HOUR), true);
  assert.deepEqual([empire.actor.currentSystemID, empire.visited.has(3)], [2, true]);
  const refused = fetchFixture({ systemIDs: [2, 5, 4] });
  refused.env.permits = false;
  assert.equal(refused.run(HOUR), false);
  assert.deepEqual([refused.trip.blocker, refused.actor.currentSystemID], ["JOURNEY_ROUTE_UNAVAILABLE", 4]);
  const busy = fetchFixture();
  busy.env.pinned = true;
  assert.equal(busy.run(HOUR), false);
  assert.deepEqual([busy.trip.blocker, busy.actor.currentSystemID], ["FLIGHT_RESERVED", 4]);
});
