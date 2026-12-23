"use strict";
// C32 Part 1 (owner 21 Dec 2026): no pirate-FACTION pilot enters empire high-sec through a journey or an encounter.
// Rows are red on LU 1.0.1 (the module/authority methods do not exist there, and the old journey flies the high-sec road).
// Mutants each row kills are named in the row title (M:).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const root = path.join(__dirname, "../src/space/npc/ambientTraffic");
const corridors = require(path.join(root, "livingLowsecCorridors"));
const { createMissionTravel } = require(path.join(root, "livingMissionTravel"));
const { createMissionJourneys } = require(path.join(root, "livingMissionJourney"));
const territorial = require(path.join(root, "livingTerritorialPopulation"));
const conflict = require(path.join(root, "livingConflictRuntime"));
const deployments = require(path.join(root, "livingLowsecDeployments"));
const { patrolScouts } = require("../src/_secondary/pirateScouts");
// On the base commit this module does not exist; the rows then fail on their own asserts, not on one load error.
let pirateSpace;
try { pirateSpace = require(path.join(root, "livingPirateSpace")); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
  pirateSpace = new Proxy({}, { get: (_t, name) => name === "PIRATE_FACTIONS" ? new Set() : () => { throw new Error(`base: livingPirateSpace.${String(name)} missing`); } });
}

const GURISTAS = 500010, AMARR = 500003;
// Map: 1 null home | 2 low A | 3 HIGH | 4 low B | 5 null N | 6 low pocket (only via 3) | 7 low far (via 5)
//      A(2)-H(3)-B(4) is the short road, A(2)-N(5)-B(4) the legal one; 6 hangs off the high-sec system only.
function makeWorld() {
  const mk = (id, security, regionID = 10000001) => ({ solarSystemID: id, solarSystemName: `S${id}`, regionID, security });
  const systems = [mk(1, -0.5), mk(2, 0.3), mk(3, 0.7), mk(4, 0.3), mk(5, -0.4), mk(6, 0.2), mk(7, 0.25), mk(8, 0.3, 10000070)];
  const links = [[1, 2], [2, 3], [3, 4], [2, 5], [5, 4], [3, 6], [5, 7], [4, 8]];
  return { systems, links, getSolarSystems: () => systems,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })),
    getStations: () => [], getStationByID: () => null,
    getStaticSceneForSystem: id => [{ itemID: id * 100, stationID: id * 100, kind: "station", position: { x: id, y: 0, z: 0 }, radius: 1 }] };
}
const shortest = world => (source, target) => {   // plain BFS, the old flightless road
  const parent = new Map([[source, null]]), queue = [source];
  for (let at = 0; at < queue.length && !parent.has(target); at++) {
    for (const g of world.getStargatesForSystem(queue[at])) {
      const n = g.destinationSolarSystemID;
      if (!parent.has(n)) { parent.set(n, queue[at]); queue.push(n); }
    }
  }
  if (!parent.has(target)) return null;
  const out = []; for (let id = target; id != null; id = parent.get(id)) out.push(id);
  return out.reverse();
};
const pirate = (extra = {}) => ({ flightID: "p1", homeFactionID: GURISTAS, family: "pirate", actorIDs: ["a"], currentSystemID: 2, ...extra });
const empire = (extra = {}) => ({ flightID: "e1", homeFactionID: AMARR, family: "traffic", actorIDs: ["a"], currentSystemID: 2, ...extra });

test("C1 identity keys on the pirate FACTION, not flight.family (M: key on family)", () => {
  assert.equal(pirateSpace.isPirateFlight(pirate()), true);
  assert.equal(pirateSpace.isPirateFlight(pirate({ family: "traffic" })), true, "a ship-fetch mover keeps its pirate faction");
  assert.equal(pirateSpace.isPirateFlight(pirate({ family: "miner" })), true);
  assert.equal(pirateSpace.isPirateFlight({ flightID: "x", factionID: 500019, family: "hauler" }), true, "no homeFactionID: factionID");
  assert.equal(pirateSpace.isPirateFlight(empire()), false);
  assert.equal(pirateSpace.isPirateFlight(empire({ family: "pirate" })), false, "family pirate alone is not the key");
  assert.equal(pirateSpace.isPirateFlight(undefined), false);
});

test("C8 piratePath: legal low/null road, null when none, memoised per authority (M: BFS over usable)", () => {
  const world = makeWorld(), authority = corridors.createAuthority({ world });
  assert.deepEqual(authority.piratePath(2, 4), [2, 5, 4], "the longer low/null road, not 2-3-4 through high-sec");
  assert.equal(authority.piratePath(2, 6), null, "a pocket reached only through high-sec has no legal road");
  assert.equal(authority.piratePath(2, 3), null, "a high-sec target");
  assert.equal(authority.piratePath(3, 4), null, "a high-sec source");
  assert.equal(authority.piratePath(8, 4), null, "excluded space is never entered");
  assert.deepEqual(authority.piratePath(2, 2), [2]);
  assert.equal(authority.piratePath(2, 4), authority.piratePath(2, 4), "same array for the same key");
  const other = corridors.createAuthority({ world: makeWorld() });
  assert.notEqual(other.piratePath(2, 4), authority.piratePath(2, 4), "a second authority does not share the memo");
  assert.equal(authority.pirateMayEnter(6), true);
  assert.equal(authority.pirateMayEnter(3), false);
  assert.equal(authority.pirateMayEnter(8), false);
});

test("C7 transitBlocked refuses high-sec and excluded space, never low/null (M: restore the excludes-only body)", () => {
  const world = makeWorld();
  assert.equal(deployments.transitBlocked(3, world), true);
  assert.equal(deployments.transitBlocked(8, world), true);
  assert.equal(deployments.transitBlocked(2, world), false);
  assert.equal(deployments.transitBlocked(5, world), false);
});

const outboundLegal = world => { const plain = shortest(world); return (a, b) => a === 2 && b === 4 ? [2, 5, 4] : plain(a, b); };
function journeyFixture({ guard = true, flightPatch = {} } = {}) {
  const world = makeWorld();
  const flight = pirate({ currentNodeIndex: 0, direction: 1, routeID: "r", phase: "virtual_transit", entityIDs: [], ...flightPatch });
  const calls = { resume: 0, notes: [], captured: 0 };
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, systemID, kind: "station", position: { x: systemID, y: 0, z: 0 } });
  const d = {
    getFlight: () => flight, getRoute: () => ({ systemIDs: [2, 5, 4, 3], endpointStationIDs: [200, 300] }),
    getSpaceRuntime: () => ({}), getPath: shortest(world),
    getGate: (s, t) => world.links.some(e => e.includes(s) && e.includes(t)) ? anchor(s, s * 10 + t) : null,
    getAnchor: (system, id) => id === system * 100 ? anchor(system) : null,
    getHomeAnchor: () => anchor(2), getOrigin: () => anchor(2), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, estimate: () => 10000, transitMs: () => 5000,
    capture: () => { calls.captured++; }, departure() {}, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    observed: () => false, spawn: () => false, pinned: () => false, landed: () => true, nearTarget: () => false,
    approach: () => false, warp: () => true, tickWarp: () => true, recordLosses() {}, resume: () => { calls.resume++; },
  };
  if (guard) {
    d.pirateGuard = (f, systems) => pirateSpace.refusesPath(f, systems, world);
    d.pirateRoute = (a, b) => pirateSpace.piratePath(world, a, b);
    d.pirateNote = (kind, f, system) => calls.notes.push({ kind, system });
  }
  return { world, flight, calls, d, journeys: createMissionJourneys(d) };
}

test("C2 validator: a pirate flight never gets a high-sec path, an empire flight does, a legal pirate road does (M: drop the guard / guard everyone)", () => {
  const f = journeyFixture();
  const blocked = f.journeys.assign("p1", { ownerID: "o1", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0);
  // getPath returns the SHORT road 2-3-4 for any flight: the validator is what refuses it.
  assert.equal(blocked.success, false);
  assert.equal(f.flight.missionJourney, undefined, "no journey saved on a refusal");
  assert.deepEqual(f.calls.notes.map(n => n.kind), ["path"]);
  const ok = journeyFixture({ flightPatch: { homeFactionID: AMARR, family: "traffic" } });
  assert.equal(ok.journeys.assign("p1", { ownerID: "o1", kind: "corp_op", destination: { systemID: 4, anchorID: 400 } }, 0).success, true,
    "an empire flight keeps crossing high-sec (C10)");
  const legal = journeyFixture();
  legal.d.getPath = (a, b) => legal.world.getStargatesForSystem(a) && [2, 5, 4];
  assert.equal(createMissionJourneys(legal.d).assign("p1", { ownerID: "o1", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0).success, true);
});

const KINDS = ["pirate_hunt", "pirate_hunt_support", "pirate_pursuit", "pirate_gank", "conflict_attack", "conflict_reinforcement",
  "security_response", "known_space_ice", "shipment_escort", "mining_expedition", "lowsec_expedition", "manufacturer_research",
  "ship_fetch", "pirate_scout_patrol", "returnHome"];
for (const kind of KINDS) {
  test(`C3 ${kind}: only road crosses high-sec -> assign fails, nothing saved (M: bypass the validator for this kind)`, () => {
    const f = journeyFixture();
    const r = f.journeys.assign("p1", { ownerID: `o:${kind}`, kind, destination: { systemID: 4, anchorID: 400 } }, 0);
    assert.equal(r.success, false);
    assert.equal(r.errorMsg, "JOURNEY_ROUTE_UNAVAILABLE");
    assert.equal(f.flight.missionJourney, undefined);
  });
}

test("C5 flightless pathTo keeps the old road for empire callers; piratePathTo is flight independent (M: share one cache key)", () => {
  const f = journeyFixture();
  assert.deepEqual(f.journeys.pathTo(2, 4), [2, 3, 4], "no flight: unchanged");
  assert.deepEqual(f.journeys.piratePathTo(2, 4), [2, 5, 4]);
  assert.deepEqual(f.journeys.pathTo(2, 4), [2, 3, 4], "the pirate road did not leak into the plain caller");
  assert.equal(f.journeys.piratePathTo(2, 6), null);
});

test("r2 piratePathTo: a non-pirate flight keeps the plain road, a pirate's is low/null; no rule wired = the plain road (M: ignore the flight / return null when unwired)", () => {
  const f = journeyFixture();
  f.d.pirateFlight = pirateSpace.isPirateFlight;
  const wired = createMissionJourneys(f.d);
  assert.deepEqual(wired.piratePathTo(2, 4, empire()), [2, 3, 4]);
  assert.deepEqual(wired.piratePathTo(2, 4, pirate()), [2, 5, 4]);
  assert.deepEqual(wired.piratePathTo(2, 4), [2, 5, 4], "no flight (hunt and scout candidates): the pirate road");
  assert.deepEqual(journeyFixture({ guard: false }).journeys.piratePathTo(2, 4), [2, 3, 4]);
});

test("r2 a pursuit asks its road out and its road home for the flight that pursues (M: drop the flight in livingHuntTravel)", () => {
  const { createHuntTravel } = require(path.join(root, "livingHuntTravel"));
  const asked = [];
  const travel = createHuntTravel({ journeys: { piratePathTo: (a, b, f) => { asked.push([a, b, f && f.flightID]); return [a, b]; },
    assign: () => ({ success: true }) }, gate: () => ({ itemID: 25 }), safe: () => true, mark() {}, clear() {} });
  const flight = pirate();
  assert.equal(travel.follow(flight, { source: "gate", systemID: 2, observedAtMs: 1, expiresAtMs: 60_000,
    location: { exitSystemID: 5, gateID: 25 } }, 1), true);
  assert.deepEqual(asked, [[2, 5, "p1"], [5, 2, "p1"]]);
});

test("C4 sourcing: the pirate pathFor offers the legal road (not high-sec, not allowsRoute-starved); scouts keep their candidate (M: drop the pathFor branch / drop piratePathTo)", () => {
  const world = makeWorld(), plain = shortest(world);
  const state = { flights: {}, corporateTerritories: {} };
  const road = territorial.pathFor(state, pirate({ homeCorporationID: 1000162 }), 2, 4, world, () => plain(2, 4), "pirate_hunt");
  assert.deepEqual(road, [2, 5, 4], "legal road although the short one crosses high-sec");
  assert.equal(territorial.pathFor(state, pirate({ homeCorporationID: 1000162 }), 2, 6, world, () => plain(2, 6), "pirate_hunt"), null);
  assert.deepEqual(territorial.pathFor(state, empire(), 2, 4, world, () => plain(2, 4), "corp_op"), [2, 3, 4], "empire unchanged");
  // Scout side: the candidate list is built on piratePathTo and the high-sec refusal; the scout keeps its system.
  const t = createMissionTravel({ worldData: world, getState: () => state, getFlight: () => null,
    getGate: () => ({ itemID: 1 }) });
  const scout = { flightID: "s", pirateRole: "scout", currentSystemID: 2, dynamicRouteSpec: { offensiveSystemIDs: [4] } };
  const claims = [];
  const d = { contact: () => false, pinned: () => false, safe: () => true,
    path: (a, b) => t.journeys.piratePathTo(a, b), blocked: id => deployments.transitBlocked(id, world),
    anchor: systemID => ({ systemID, anchorID: systemID * 100 }), mark() {}, refused: (f, why) => { if (why) claims.push(why); },
    claim: (f, spec) => { claims.push(spec.destination.systemID); return { success: true }; }, journeys: {} };
  patrolScouts([scout], 1, d);
  assert.deepEqual(claims, [4], "claimed, never 'no-candidate-system-within-reach'");
  const old = { ...d, path: (a, b) => plain(a, b) };
  const s2 = { flightID: "s2", pirateRole: "scout", currentSystemID: 2, dynamicRouteSpec: { offensiveSystemIDs: [4] } }; claims.length = 0;
  patrolScouts([s2], 1, old);
  assert.deepEqual(claims, ["no-candidate-system-within-reach"], "the old flightless road is dropped (the starving this row prevents)");
});

test("C-wiring: createMissionTravel wires ONE pirate rule into the journey engine (M: remove the wiring)", () => {
  const world = makeWorld();
  const t = createMissionTravel({ worldData: world, getState: () => ({ flights: {} }), getFlight: () => null, getGate: () => ({ itemID: 1 }) });
  assert.deepEqual(t.journeys.piratePathTo(2, 4), [2, 5, 4]);
  assert.equal(t.journeys.piratePathTo(2, 6), null);
});

function encounterFixture({ attackerFaction = GURISTAS, defenderFaction = AMARR, security = 0.8, adapter = true, defenderAt = 1, legacy = false } = {}) {
  const state = { createdAtMs: 1000, flights: {}, actors: {} };
  state.actors.a = { actorID: "a", role: "pirate" };
  state.actors.d = { actorID: "d", role: "miner" };
  state.flights.att = { flightID: "att", family: "pirate", actorIDs: ["a"], currentSystemID: 2, homeFactionID: attackerFaction, homeCorporationID: 1000134 };
  state.flights.def = { flightID: "def", family: "miner", actorIDs: ["d"], currentSystemID: defenderAt, homeFactionID: defenderFaction, homeCorporationID: 1000035 };
  const adapters = { config: { livingConflictEnabled: true, livingUniverseOffGridActivityTimeMultiplier: 1 }, isFlightEligible: () => true,
    gateGraph: new Map([[1, [2]], [2, [1]]]), isLegacyAttacker: f => f.family === "pirate", pirateNote: () => {} };
  if (adapter) adapters.getSecurity = () => security;
  const st = conflict._testing.ensureState(state, 10_000, adapters.config);
  return { state, adapters, st };
}
const forced = (fx, extra = {}) => conflict.scheduleEncounter(fx.st, 10_000, fx.adapters,
  { attackerFlightIDs: ["att"], defenderFlightIDs: ["def"], targetSystemID: 1, ...extra });

test("C6 encounter: a pirate attacker into a high-sec target is refused, nothing moves (M: drop the check)", () => {
  const fx = encounterFixture();
  const notes = []; fx.adapters.pirateNote = (...a) => notes.push(a);
  assert.equal(forced(fx), null);
  assert.equal(fx.state.flights.att.currentSystemID, 2, "no teleport");
  assert.equal(Object.keys(fx.st.encounters || {}).length, 0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0][0], "encounter");
});

test("C6 encounter: a pirate DEFENDER moved from elsewhere into high-sec is refused too (M: only check attackers)", () => {
  const fx = encounterFixture({ attackerFaction: AMARR, defenderFaction: GURISTAS, defenderAt: 2 });
  fx.state.flights.att.family = "pirate"; fx.state.flights.att.homeFactionID = AMARR;
  assert.equal(forced(fx), null);
});

test("C6 encounter: empire against empire in high-sec is still made; a pirate in low-sec is still made (M: apply to everyone)", () => {
  const e = encounterFixture({ attackerFaction: AMARR, defenderFaction: AMARR });
  assert.ok(forced(e), "empire vs empire in high-sec");
  const low = encounterFixture({ security: 0.3 });
  assert.ok(forced(low), "pirate in low-sec");
});

test("C6 encounter: a pirate already standing in the high-sec target is not 'entering' (documented deviation)", () => {
  const fx = encounterFixture({ attackerFaction: AMARR, defenderFaction: GURISTAS, defenderAt: 1 });
  fx.state.flights.att.currentSystemID = 1;
  assert.ok(forced(fx));
});

test("C6 encounter: missing getSecurity adapter with a pirate in the fight refuses, never allows (M: allow)", () => {
  const fx = encounterFixture({ adapter: false });
  assert.equal(forced(fx), null);
});

test("C6c legacy lane: a pirate raid wing on a high-sec defender makes no encounter (M: drop the check)", () => {
  const fx = encounterFixture({ attackerFaction: GURISTAS, defenderFaction: AMARR, defenderAt: 1 });
  conflict.tick(fx.state, 1000, fx.adapters);
  conflict.tick(fx.state, fx.state.nextConflictAtMs, fx.adapters);
  assert.equal(Object.keys(fx.state.encounters || {}).length, 0);
});

test("C9 counter: a hit counts, the summary prints once per sim minute, zero hits print nothing", () => {
  pirateSpace.resetCounters();
  const lines = [], log = { info: l => lines.push(l) };
  assert.equal(pirateSpace.summary(0, log), null);
  pirateSpace.note("path", { flightID: "p1" }, 3, 1000, log);
  pirateSpace.note("encounter", { flightID: "p2" }, 3, 20_000, log);
  assert.equal(lines.length, 0, "inside the minute");
  pirateSpace.note("path", { flightID: "p3" }, 3, 61_001, log);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[C32\] refused kind=path n=2 kind=encounter n=1 rerouted=0 exit-home=0 flightExample=p3 system=3$/);
  assert.equal(pirateSpace.summary(70_000, log), null, "nothing new, nothing printed");
  assert.deepEqual(pirateSpace.totals().refused, { path: 2, encounter: 1 });
  pirateSpace.resetCounters();
});

test("r1-1 a VIRTUAL pirate whose way home crosses high-sec completes home as a data move, owner released, nothing lost (M: fail JOURNEY_ROUTE_UNAVAILABLE / hold virtual)", () => {
  const f = journeyFixture();
  f.d.getPath = outboundLegal(f.world);            // outbound is legal, the way back is the short road
  const j = createMissionJourneys(f.d);
  assert.equal(j.assign("p1", { ownerID: "hunt:1", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0).success, true);
  // The pirate now stands in B(4)'s neighbour high-sec 3 (arrived there before the rule): its road home is the only way through 3.
  f.flight.currentSystemID = 3;
  f.flight.missionJourney.status = "arrived"; f.flight.missionJourney.stage = "holding";
  f.flight.casualties = undefined;
  f.flight.encounterID = null;
  const hull = { a: { hp: 1 } }; f.flight.missionJourney.hulls = hull;
  const r = j.returnHome("p1", "hunt:1", 100);
  assert.equal(r.success, true, "not stranded");
  assert.equal(f.flight.missionJourney.pending.dataMove, true);
  j.tick({}, f.flight, 200);
  assert.equal(f.flight.missionJourney, null, "journey closed through the normal 'returned' path");
  assert.equal(f.flight.lastMissionJourney.status, "returned");
  assert.equal(f.flight.lastMissionJourney.ownerID, "hunt:1");
  assert.equal(f.flight.currentSystemID, 2, "set at the journey's home, by data");
  assert.equal(f.flight.journeyHullState, hull, "hull state kept (nothing lost, nothing minted)");
  assert.equal(f.calls.resume, 1, "the owner's resume ran exactly once");
  assert.deepEqual(f.calls.notes.map(n => n.kind).filter(k => k === "exit-home"), ["exit-home"]);
  j.tick({}, f.flight, 300);
  assert.equal(f.calls.resume, 1, "a second tick is idempotent");
});

test("r1-1 a MATERIALIZED pirate with no legal way home holds in place until no player watches (M: send home while watched)", () => {
  const f = journeyFixture();
  f.d.getPath = outboundLegal(f.world);
  const j = createMissionJourneys(f.d);
  j.assign("p1", { ownerID: "hunt:1", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0);
  f.flight.currentSystemID = 3; f.flight.materialized = true;
  f.flight.missionJourney.status = "arrived"; f.flight.missionJourney.stage = "holding";
  assert.equal(j.returnHome("p1", "hunt:1", 100).success, true);
  j.tick({}, f.flight, 200);
  assert.ok(f.flight.missionJourney, "still held while materialized");
  assert.equal(f.flight.currentSystemID, 3, "not moved");
  assert.equal(f.flight.lastError, "C32_PIRATE_HOLD_WATCHED");
  f.flight.materialized = false;
  j.tick({}, f.flight, 300);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.currentSystemID, 2);
});

test("r1-1 a pirate in a low-sec POCKET (only reachable through high-sec) goes home by data (M: pocket stranded)", () => {
  const f = journeyFixture();
  f.d.getPath = outboundLegal(f.world);
  const j = createMissionJourneys(f.d);
  j.assign("p1", { ownerID: "hunt:2", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0);
  f.flight.currentSystemID = 6;
  f.flight.missionJourney.status = "arrived"; f.flight.missionJourney.stage = "holding";
  assert.equal(j.returnHome("p1", "hunt:2", 100).success, true);
  j.tick({}, f.flight, 200);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.currentSystemID, 2);
});

// r1-1 through the PRODUCTION road source (livingMissionTravel getPath / validatePath): pathFor offers a pirate NO road when
// none is legal (high-sec start, pocket), so the guard never sees one. Rows above use a plain-shortest fixture; these do not.
function productionFixture(standIn, extra = {}) {
  const f = journeyFixture();
  const state = { flights: {}, corporateTerritories: {} }, plain = shortest(f.world);
  const road = (source, target, fl, kind) => territorial.pathFor(state, fl, source, target, f.world,
    () => source === target ? [source] : plain(source, target), kind);
  f.d.getPath = road;
  f.d.validatePath = (fl, systemIDs, kind) => territorial.allowsMissionRoute(state, fl, systemIDs, f.world, kind);
  f.d.pirateFlight = pirateSpace.isPirateFlight;
  Object.assign(f.d, extra);
  const j = createMissionJourneys(f.d);
  assert.equal(j.assign("p1", { ownerID: "hunt:1", kind: "pirate_hunt", destination: { systemID: 4, anchorID: 400 } }, 0).success, true);
  f.flight.currentSystemID = standIn;
  f.flight.missionJourney.status = "arrived"; f.flight.missionJourney.stage = "holding";
  return { ...f, j };
}
for (const [label, standIn] of [["high-sec start", 3], ["low-sec pocket", 6]]) {
  test(`r1-1 PRODUCTION pathFor: a virtual pirate in a ${label} goes home by data, not stranded (M: set the flag only when the guard saw a road)`, () => {
    const f = productionFixture(standIn);
    assert.equal(f.d.getPath(standIn, 2, f.flight, "pirate_hunt"), null, "premise: production pathFor offers no road");
    const r = f.j.returnHome("p1", "hunt:1", 100);
    assert.equal(r.success, true, `not stranded: ${JSON.stringify(r)}`);
    f.j.tick({}, f.flight, 200);
    assert.equal(f.flight.missionJourney, null);
    assert.equal(f.flight.lastMissionJourney.status, "returned");
    assert.equal(f.flight.currentSystemID, 2);
    assert.equal(f.calls.resume, 1);
  });
}
test("r1-1 PRODUCTION pathFor: a MATERIALIZED pirate in high-sec holds, then goes home once unwatched (M: send home while watched)", () => {
  const f = productionFixture(3);
  f.flight.materialized = true;
  assert.equal(f.j.returnHome("p1", "hunt:1", 100).success, true);
  f.j.tick({}, f.flight, 200);
  assert.ok(f.flight.missionJourney); assert.equal(f.flight.currentSystemID, 3);
  assert.equal(f.flight.lastError, "C32_PIRATE_HOLD_WATCHED");
  f.flight.materialized = false;
  f.j.tick({}, f.flight, 300);
  assert.equal(f.flight.missionJourney, null); assert.equal(f.flight.currentSystemID, 2);
});
test("r1-1 PRODUCTION pathFor: an empire flight with no road home still fails (M: data-move for everyone)", () => {
  const f = journeyFixture({ flightPatch: { homeFactionID: AMARR, family: "traffic" } });
  f.d.getPath = () => null; f.d.pirateFlight = pirateSpace.isPirateFlight;
  const j = createMissionJourneys(f.d);
  f.flight.missionJourney = { ownerID: "o", kind: "corp_op", status: "arrived", stage: "holding", systemIDs: [2], cursor: 0, revision: 1,
    home: { systemID: 2, anchorID: 200 }, destination: { systemID: 2, anchorID: 200 }, hulls: {}, casualties: [] };
  f.flight.currentSystemID = 6;
  assert.equal(j.returnHome("p1", "o", 100).success, false);
});
test("r1-1 data move runs d.prepareReturn once, so a pirate miner drops its fleet (M: skip prepareReturn in the data-move branch)", () => {
  let prepared = 0;
  const f = productionFixture(3, { prepareReturn: () => { prepared++; } });
  assert.equal(f.j.returnHome("p1", "hunt:1", 100).success, true);
  assert.equal(prepared, 1);
  f.j.tick({}, f.flight, 200);
  assert.equal(f.flight.missionJourney, null);
});

test("r1-1 an EMPIRE flight with no road home still fails as before (M: data-move for everyone)", () => {
  const f = journeyFixture({ flightPatch: { homeFactionID: AMARR, family: "traffic" } });
  f.d.getPath = outboundLegal(f.world);
  const j = createMissionJourneys(f.d);
  j.assign("p1", { ownerID: "o", kind: "corp_op", destination: { systemID: 4, anchorID: 400 } }, 0);
  f.flight.currentSystemID = 6;
  f.d.getPath = () => null;
  assert.equal(j.returnHome("p1", "o", 100).success, false);
});

// ---- r1-2: refusal at the SOURCE, before any reservation / claim ---------------------------------------------------
const { createShipFetch } = require(path.join(root, "livingShipFetch"));
const miningPerm = require("../src/_secondary/miningSitePermissions");

test("r1-2 ship fetch: a pirate pilot whose only stock road crosses high-sec reserves NOTHING (M: validate after reserveFit)", () => {
  const world = makeWorld();
  let reserved = 0;
  const authority = { graph: new Map(world.links.flatMap(([a, b]) => [[a, []], [b, []]]).map(([id]) => [id, []])), area: () => new Map() };
  for (const [a, b] of world.links) { authority.graph.get(a).push(b); authority.graph.get(b).push(a); }
  const reach = { reach: (graph, starts, ok) => { const seen = new Map(starts.map(s => [s, null])), q = [...starts];
      for (let i = 0; i < q.length; i++) for (const n of graph.get(q[i]) || []) if (!seen.has(n) && ok(n)) { seen.set(n, q[i]); q.push(n); }
      return seen; },
    paths: seen => new Map([...seen.keys()].map(id => { const p = []; for (let c = id; c != null; c = seen.get(c)) p.push(c); return [id, p.reverse()]; })) };
  const fetch = createShipFetch({ deploymentSupply: { reserveFit: () => { reserved++; return { status: "reserved", token: "t" }; } },
    getLedger: () => ({ factionResources: { listBalances: () => [] } }), resolveFit: () => null, worldData: world,
    territories: { forState: () => ({ baseFor: () => ({ operatingSystemIDs: [2, 3, 4, 5] }), empireCorporation: () => null }) },
    allowsRoute: () => true, getAuthority: () => authority, reach, originStationID: () => 200 });
  world.getStationByID = id => ({ stationID: id, solarSystemID: 3 });          // berthed in HIGH-sec: no legal reach at all
  const state = { flights: { p1: pirate({ homeCorporationID: 1000162, operationalBaseStationID: 200 }) }, actors: { a: { actorID: "a", flightID: "p1" } } };
  assert.equal(fetch.reachable(state, state.flights.p1 && { flightID: "p1" }).size, 0, "a pirate berthed in high-sec has no legal stock road");
  world.getStationByID = id => ({ stationID: id, solarSystemID: 2 });
  const legal = fetch.reachable(state, { flightID: "p1" });
  assert.deepEqual([...legal.keys()].sort(), [2, 4, 5, 7].filter(id => [2, 4, 5].includes(id)), "only low/null systems of the base area");
  assert.equal(legal.has(3), false, "high-sec is never a stock destination");
  for (const path of legal.values()) assert.ok(path.every(id => id !== 3), "no road crosses high-sec");
  assert.equal(reserved, 0);
});

test("r1-2 manufacturer: a pirate faction's frozen research trip permits only low/null systems (M: any system)", () => {
  const src = require("fs").readFileSync(path.join(root, "livingUniverseRuntime.js"), "utf8");
  assert.match(src, /pirateSpace\.PIRATE_FACTIONS\.has\(Number\(factionID\)\) \? pirateSpace\.mayEnter\(worldData, id\)/);
  const world = makeWorld();
  assert.equal(pirateSpace.mayEnter(world, 3), false);
  assert.equal(pirateSpace.mayEnter(world, 5), true);
});

test("r1-2 alt gas/ice: a pirate-faction alternate trip is passable only through low/null (M: any non-excluded space)", () => {
  const world = makeWorld(), authority = corridors.createAuthority({ world });
  const flight = pirate({ homeCorporationID: 1000162, operationalBaseStationID: 200, routeID: "r",
    gasExpedition: { status: "outbound", ownerID: "g", destinationSolarSystemID: 4 }, miningSiteJourney: null });
  const perm = miningPerm.createMiningSitePermissions({
    state: () => ({}), world, corridors: { forWorld: () => authority },
    territories: { forState: () => ({ baseFor: () => ({ stationID: 200, operatingSystemIDs: [2, 3, 4, 5] }), empireCorporation: () => null, empireRevision: () => 1 }), authority: () => ({}) },
    catalog: undefined, moon: () => false });
  const ctx = perm.context(flight, { routeID: "r", systemIDs: [2, 3, 4, 5], systemID: 2, stationID: 200 }, { catalog: (k, f) => f() });
  assert.ok(ctx, "context built");
  assert.equal(ctx.passable(3), false, "high-sec");
  assert.equal(ctx.passable(5), true);
});

test("C10 empire unchanged: an empire flight's allowsMissionRoute / pathFor answers do not change", () => {
  const world = makeWorld(), plain = shortest(world);
  const state = { flights: {}, corporateTerritories: {} };
  assert.equal(territorial.allowsMissionRoute(state, empire({ homeCorporationID: 0 }), [2, 3, 4], world, "corp_op"), true);
  assert.deepEqual(territorial.pathFor(state, empire(), 2, 6, world, () => plain(2, 6), "corp_op"), [2, 3, 6]);
});

test("C4b the hunts module judges scout candidates on piratePathTo (the legal road), never the flightless shortest road (M: hunts pathTo back to journeys.pathTo)", () => {
  const { world } = require("./helpers/scoutAnchorWorld");
  const patch = { journeysPatch: { pathTo: (from, to) => [from, 9, to], piratePathTo: (from, to) => [from, to] },
    deploymentsPatch: { transitBlocked: id => id === 9 } };
  const w = world({ ...patch });
  w.tick(10);
  assert.equal(w.flights.scout.missionJourney?.kind, "pirate_scout_patrol", "the scout took a patrol on the legal road");
  const old = world({ journeysPatch: { pathTo: (from, to) => [from, 9, to] }, deploymentsPatch: patch.deploymentsPatch });
  old.tick(10);
  assert.equal(old.flights.scout.missionJourney, undefined, "without piratePathTo the blocked road drops the candidate (what the old flightless path did)");
});

// The plain map plus a legal way round 5 that is one jump longer: 2-9-10-4.
function detourWorld() {
  const world = makeWorld();
  for (const id of [9, 10]) world.systems.push({ solarSystemID: id, solarSystemName: `S${id}`, regionID: 10000001, security: -0.3 });
  world.links.push([2, 9], [9, 10], [10, 4]);
  return world;
}

test("an Incursion on the legal road: a pirate takes the longer legal detour, an empire flight its short one (M: search the detour through every system)", () => {
  const { createDangerMap } = require("../src/_secondary/livingDangerMap");
  const trip = flightPatch => {
    const world = detourWorld(), f = journeyFixture({ flightPatch });
    const dangerMap = createDangerMap({ now: () => 0, blocked: { has: id => Number(id) === 5, version: () => 1, ids: () => [5], size: () => 1 } });
    Object.assign(f.d, { dangerMap: () => dangerMap, getPath: () => [2, 5, 4],
      marketTopology: { getNeighborSystemIDs: id => new Set(world.getStargatesForSystem(id).map(g => g.destinationSolarSystemID)) },
      getGate: (s, t) => world.links.some(e => e.includes(s) && e.includes(t)) ? { itemID: s * 100 + t, position: { x: 0, y: 0, z: 0 } } : null,
      pirateGuard: (fl, systems) => pirateSpace.refusesPath(fl, systems, world), pirateFlight: pirateSpace.isPirateFlight,
      pirateRoute: (a, b) => pirateSpace.piratePath(world, a, b) });
    const r = createMissionJourneys(f.d).assign("p1", { ownerID: "o", kind: "mining_expedition", destination: { systemID: 4, anchorID: 400 } }, 0);
    return [r.errorMsg || "ok", f.flight.missionJourney?.systemIDs];
  };
  assert.deepEqual(trip({}), ["ok", [2, 9, 10, 4]], "pirate: the legal way round");
  assert.deepEqual(trip({ homeFactionID: AMARR, family: "traffic" }), ["ok", [2, 3, 4]], "everyone else: unchanged");
});

test("a pirate shipment escort whose shortest road crosses high-sec flies the legal road out and home, no data move (M: offer the plain shortest road)", () => {
  const owner = require(path.join(root, "factionProductionOwners")).EMPLOYERS.find(row => row.pirate && row.factionID === GURISTAS);
  const world = makeWorld(), plain = shortest(world);
  world.getStationByID = id => id === 200 ? { stationID: 200, solarSystemID: 2, corporationID: owner.corporationID } : null;
  const state = { flights: {}, corporateTerritories: { rules: { empireTerritoryRevision: 1 },
    corporations: [{ corporationID: owner.corporationID, factionID: GURISTAS, bases: [{ stationID: 200, systemID: 2, operatingSystemIDs: [2] }] }] } };
  const f = journeyFixture({ flightPatch: { family: "escort", homeCorporationID: owner.corporationID, operationalBaseStationID: 200 } });
  Object.assign(f.d, { pirateFlight: pirateSpace.isPirateFlight,
    getPath: (a, b, fl, kind) => territorial.pathFor(state, fl, a, b, world, () => plain(a, b), kind),
    validatePath: (fl, systemIDs, kind) => territorial.allowsMissionRoute(state, fl, systemIDs, world, kind) });
  const j = createMissionJourneys(f.d);
  const r = j.assign("p1", { ownerID: "ship:1", kind: "shipment_escort", destination: { systemID: 4, anchorID: 400 } }, 0);
  assert.deepEqual([r.errorMsg || "ok", f.flight.missionJourney?.systemIDs], ["ok", [2, 5, 4]]);
  Object.assign(f.flight.missionJourney, { status: "arrived", stage: "holding" });
  f.flight.currentSystemID = 4;
  assert.equal(j.returnHome("p1", "ship:1", 100).success, true);
  assert.equal(f.flight.missionJourney.pending.dataMove, undefined, "flies home, not moved by data");
  assert.deepEqual(territorial.pathFor(state, f.flight, 4, 2, world, () => plain(4, 2), "shipment_escort"), [4, 5, 2]);
});
