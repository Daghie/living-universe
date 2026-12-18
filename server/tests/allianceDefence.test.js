"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createAllianceDefence } = require("../src/_secondary/allianceAi/allianceDefence");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createFlightAssignments } = require("../src/space/npc/ambientTraffic/livingFlightAssignments");
const copy = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const alliance = { key: "home", allianceID: 50, homeSystemID: 3 };
  let flight = { flightID: "patrol", family: "police", homeCorporationID: 7,
    actorIDs: ["a", "b"], routeID: "ordinary", currentSystemID: 1,
    currentNodeIndex: 0, direction: 1, phase: "docked", entityIDs: [] };
  let saved = null, savedFlight = null, observed = 0, pinned = false, supplied = true, budget = true;
  let failSave = false;
  const calls = { claims: 0, spawns: 0, combat: 0, returns: 0, losses: new Set() };
  const anchor = (system, id = system * 100) => ({ itemID: id, kind: "station", position: { x: system, y: 0, z: 0 } });
  const pathTo = (a, b) => Array.from({ length: Math.abs(a - b) + 1 }, (_, i) => a + Math.sign(b - a) * i);
  const journeys = createMissionJourneys({
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 2, 3] }), getSpaceRuntime: () => ({}),
    getPath: pathTo, getGate: (a, b) => anchor(a, a * 10 + b), getAnchor: anchor,
    getHomeAnchor: () => anchor(1), getOrigin: () => anchor(flight.currentSystemID),
    liveOrigin: () => anchor(flight.currentSystemID), sync() {}, mark() {}, schedule() {}, detachRoaming() {},
    capture() {}, estimate: () => 10000, transitMs: () => 5000,
    cleanup(f) { f.materialized = false; f.entityIDs = []; },
    observed: (_r, id) => id === observed, pinned: () => pinned, landed: () => true,
    nearTarget: () => true, approach: () => false, warp: () => true, tickWarp: () => true,
    spawn(_r, f) { if (!budget) return false; calls.spawns++; f.materialized = true; f.entityIDs = [11, 12]; return true; },
    recordLosses(_r, f) { for (const id of f.missionJourney.casualties) calls.losses.add(id); },
    resume() { calls.returns++; },
  });
  const assignments = createFlightAssignments({ journeys, available: () => supplied, pinned: () => pinned });
  const claim = assignments.claim;
  assignments.claim = (...args) => { calls.claims++; return claim(...args); };
  const deps = {
    load: () => copy(saved),
    save(data) { if (failSave) return false; saved = copy(data); savedFlight = copy(flight); return true; },
    corporation: id => id === 7, territorial: () => true,
    flights: () => [flight], flight: () => flight, assignments, journeys,
    entities: f => f.entityIDs, destination: () => ({ systemID: 3, anchorID: 300 }),
    clear() {}, engage() { calls.combat++; },
  };
  let defence = createAllianceDefence(deps);
  const f = { alliance, calls, journeys, deps,
    get flight() { return flight; }, get defence() { return defence; },
    member: () => defence.setMembership(alliance, [7], 0),
    request: (now = 0) => defence.request(alliance, { aggressorEntityID: 99 }, now),
    tick(now) { journeys.tick({}, flight, now); defence.tick(alliance, now); },
    checkpoint() { savedFlight = copy(flight); },
    restart(now) { flight = copy(savedFlight); defence = createAllianceDefence(deps); journeys.recover(flight, now); },
    observe: id => { observed = id; }, supply: value => { supplied = value; },
    pin: value => { pinned = value; }, budget: value => { budget = value; },
    failSave: value => { failSave = value; },
  };
  return f;
}

test("membership is explicit, exclusive, and never creates a pilot or a supply owner", () => {
  const f = fixture();
  assert.equal(f.request(), null);
  assert.equal(f.defence.setMembership(f.alliance, [999]).success, false);
  assert.equal(f.member().success, true);
  assert.equal(f.defence.setMembership({ key: "other", allianceID: 51 }, [7]).success, false);
  assert.ok(f.request());
  assert.deepEqual(f.flight.actorIDs, ["a", "b"]);
  assert.equal(f.flight.homeCorporationID, 7);
});

test("no stock, replacement hold, or an existing reservation declines dispatch", () => {
  const f = fixture(); f.member(); f.supply(false);
  assert.equal(f.request(), null);
  f.supply(true); f.flight.freightJobID = "cargo";
  assert.equal(f.request(), null);
  delete f.flight.freightJobID; f.pin(true);
  assert.equal(f.request(), null);
  f.pin(false); assert.ok(f.request());
});

test("home aggression includes member civilian flights but excludes unmapped corporations", () => {
  const f = fixture(); f.flight.currentSystemID = 3; f.flight.family = "miner";
  f.deps.contact = () => ({ aggressorEntityID: 99 });
  assert.equal(f.defence.detectAggression(f.alliance, 0), null);
  f.member();
  assert.equal(f.defence.detectAggression(f.alliance, 0).aggressorEntityID, 99);
  assert.equal(f.request(), null, "a mining flight is a victim, not an armed response");
  f.flight.currentSystemID = 2;
  assert.equal(f.defence.detectAggression(f.alliance, 0), null);
});

test("claim rechecks stock and does not persist a phantom contributing flight", () => {
  const f = fixture(); f.member();
  const claim = f.deps.assignments.claim;
  f.deps.assignments.claim = (...args) => { f.supply(false); return claim(...args); };
  assert.equal(f.request(), null);
  assert.equal(f.defence.summarize().operations.home.status, "declined");
  assert.equal(f.flight.missionJourney, undefined);
});

test("outbound restart preserves the gate clock and repeated home attacks do not duplicate claims", () => {
  const f = fixture(); f.member(); f.request(); f.tick(0); f.tick(10000);
  f.checkpoint(); f.restart(12000); f.request(12000); f.tick(14999);
  assert.equal(f.calls.claims, 1);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.flight.nextTransitionAtMs, 15000);
  f.tick(900000);
  assert.equal(f.flight.currentSystemID, 2, "a late tick cannot skip the middle system");
});

test("observing the intermediate system uses journey materialization and respects its physical budget", () => {
  const f = fixture(); f.member(); f.request(); f.tick(0); f.tick(10000);
  f.observe(2); f.budget(false); f.tick(15000); f.tick(16000);
  assert.equal(f.flight.currentSystemID, 2); assert.equal(f.calls.spawns, 0);
  f.budget(true); f.tick(17000);
  assert.equal(f.calls.spawns, 1); assert.equal(f.calls.combat, 0);
  f.tick(18000); assert.equal(f.calls.spawns, 1);
});

test("only an arrived flight joins the observed fight and unobserved travel books no virtual loss", () => {
  const f = fixture(); f.member(); f.request();
  for (const now of [0, 10000, 15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.missionJourney.status, "arrived");
  f.observe(3); f.tick(40001);
  assert.equal(f.flight.materialized, true);
  assert.ok(f.calls.combat > 0);
  assert.equal(f.calls.losses.size, 0);
});

test("total loss releases custody through the journey owner and remains terminal after recovery", () => {
  const f = fixture(); f.member(); f.request(); f.observe(1); f.tick(0);
  f.flight.missionJourney.casualties = ["a", "b"];
  f.tick(1);
  assert.equal(f.defence.summarize().operations.home.status, "lost");
  assert.equal(f.calls.losses.size, 2); assert.equal(f.calls.returns, 1);
  f.restart(2); f.tick(2);
  assert.equal(f.calls.losses.size, 2); assert.equal(f.calls.returns, 1);
  assert.equal(f.flight.missionJourney, null);
});

test("revoking membership returns survivors gate by gate, retaining custody until home", () => {
  const f = fixture(); f.member(); f.request(); f.tick(0); f.tick(10000);
  f.defence.setMembership(f.alliance, [], 11000); f.defence.tick(f.alliance, 11000);
  assert.equal(f.flight.missionJourney.status, "outbound");
  f.checkpoint(); f.restart(12000);
  for (const now of [15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.defence.summarize().operations.home.status, "returned");
  f.restart(40001); f.tick(40001);
  assert.equal(f.calls.returns, 1);
});

test("a failed checkpoint cannot issue combat, and retry keeps the same claim", () => {
  const f = fixture(); f.member(); f.failSave(true);
  assert.throws(() => f.request(), /CHECKPOINT_FAILED/);
  assert.equal(f.calls.combat, 0);
  f.failSave(false); f.request(1); f.defence.tick(f.alliance, 1);
  assert.equal(f.calls.claims, 1);
});

test("startup waits for LU rows, and disabling the war returns restored flights without abandoning custody", () => {
  const f = fixture(); f.member(); f.request(); f.tick(0); f.tick(10000);
  f.checkpoint(); f.restart(12000);
  f.deps.ready = () => false;
  f.defence.tick(f.alliance, 12000);
  assert.equal(f.defence.summarize().operations.home.status, "outbound");
  assert.equal(f.defence.recallAll(12000), false);
  assert.equal(f.flight.missionJourney.pending, undefined);
  f.deps.ready = () => true;
  assert.equal(f.defence.recallAll(12000), true);
  assert.equal(f.flight.missionJourney.pending.returning, true);
  for (const now of [15000, 25000, 30000, 40000]) f.tick(now);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
  assert.equal(f.calls.claims, 1);
});
