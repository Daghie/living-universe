"use strict";
// B1 presence for mission journeys (patrols, responses, expeditions): a player who arrives mid-leg
// finds the wing where its leg's clock says it is, and a wing that jumps into a system a player is
// in is on the grid at once under the jump cloak instead of waiting out an invisible transit.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");

function fixture(over = {}) {
  const flight = { flightID: "patrol", actorIDs: ["a", "b"], currentSystemID: 1, currentNodeIndex: 0,
    direction: 1, routeID: "ordinary", phase: "docked", entityIDs: [] };
  const calls = { spawnOrigins: [], jumpIns: [], warpIngress: 0 };
  let observed = 0;
  const anchor = (systemID, itemID = systemID * 100) => ({ itemID, systemID, kind: "station",
    position: { x: systemID * 1000000, y: 0, z: 0 } });
  const deps = {
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 4], endpointStationIDs: [100, 400] }),
    getSpaceRuntime: () => ({}),
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_u, i) => s + i * Math.sign(t - s)),
    getGate: (s, t) => Math.abs(s - t) === 1 ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    getAnchor: (system, id) => id === system * 100 ? anchor(system) : null,
    getHomeAnchor: () => anchor(1), getOrigin: () => anchor(flight.currentSystemID),
    liveOrigin: () => ({ ...anchor(flight.currentSystemID), liveMarker: true }),
    sync: () => {}, mark: () => {}, schedule: () => {}, detachRoaming: () => {},
    estimate: () => 10000, transitMs: () => 5000, capture: () => {}, departure: () => {},
    cleanup: (f) => { f.materialized = false; f.entityIDs = []; },
    observed: (_r, system) => observed === system,
    spawn: (_r, f, at) => { calls.spawnOrigins.push(at); f.materialized = true; f.entityIDs = [11, 12]; return true; },
    pinned: () => false, landed: () => true, nearTarget: () => false, approach: () => false,
    warp: () => true, tickWarp: () => true, recordLosses: () => {}, resume: () => {},
    ...over,
  };
  deps.jumpIn = over.jumpIn || ((_r, f, gate) => { calls.jumpIns.push(gate.itemID); f.materialized = true; f.entityIDs = [11, 12]; return true; });
  const journeys = createMissionJourneys(deps);
  return { flight, calls, journeys, observe: (value) => { observed = value; },
    assign: () => journeys.assign("patrol", { ownerID: "dispatch", destination: { systemID: 1, anchorID: 100 }, holdPosition: false }, 0),
    tick: (now) => journeys.tick({}, flight, now) };
}

test("a wing first seen mid-leg is spawned at the origin the leg's progress gives, not at the leg's start", () => {
  const f = fixture({ progressOrigin: (_r, _f, origin, target, startedAtMs, durationMs, now) =>
    ({ kind: "coordinates", itemID: 0, position: { x: 5, y: 0, z: 0 }, midWarp: true, startedAtMs, durationMs, now }),
  warpIngress: () => { f.calls.warpIngress += 1; return true; }, landed: () => false });
  f.flight.materialized = false;
  const j = { ownerID: "dispatch", destination: { systemID: 1, anchorID: 100 } };
  assert.equal(f.journeys.assign("patrol", { ...j, preserveHome: false }, 0).success, true);
  // The wing is in a leg that began at t=1000 and lasts 10 s.
  Object.assign(f.flight.missionJourney, { stage: "travel", legStartedAtMs: 1000, legDurationMs: 10_000, dueAtMs: 11_000,
    origin: { itemID: 1, kind: "stargate", position: { x: 0, y: 0, z: 0 } } });
  f.observe(1);
  f.tick(6_000);
  assert.equal(f.calls.spawnOrigins.length, 1);
  assert.equal(f.calls.spawnOrigins[0].position.x, 5, "spawned at the progress point");
  assert.equal(f.calls.spawnOrigins[0].startedAtMs, 1000);
  assert.equal(f.calls.warpIngress, 1, "already warping");
  assert.equal(f.flight.missionJourney.physicalStage, "warping");
});

test("without a progress port the wing still spawns at the leg origin (older callers unchanged)", () => {
  const f = fixture();
  f.assign();
  Object.assign(f.flight.missionJourney, { stage: "travel", legStartedAtMs: 0, legDurationMs: 10_000, dueAtMs: 10_000,
    origin: { itemID: 7, position: { x: 1, y: 2, z: 3 } } });
  f.observe(1);
  f.tick(3_000);
  assert.equal(f.calls.spawnOrigins[0].itemID, 7);
});

test("a wing that completes a leg into an observed system is jumped in at once and waits out the cloak", () => {
  const f = fixture();
  f.assign();
  // Three-system path 1 -> 2 -> 3 is not what assign planned (1 -> 1); build the journey by hand.
  Object.assign(f.flight.missionJourney, { systemIDs: [1, 2, 3], cursor: 0, stage: "travel",
    legStartedAtMs: 0, legDurationMs: 10_000, dueAtMs: 10_000, destination: { systemID: 3, anchorID: 300 },
    origin: { itemID: 1, position: { x: 0, y: 0, z: 0 } } });
  f.flight.materialized = false;
  f.observe(2);
  f.tick(10_000);
  assert.equal(f.flight.currentSystemID, 2);
  assert.deepEqual(f.calls.jumpIns, [21], "jumped in through the incoming gate (2 -> 1)");
  assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.missionJourney.stage, "waiting");
  assert.equal(f.flight.missionJourney.readyAtMs, 13_000);
  assert.equal(f.flight.missionJourney.origin.liveMarker, true, "the next leg starts from where the jump-in put it");
});

test("a wing that jumps into a system nobody is in keeps the ordinary invisible transit", () => {
  const f = fixture();
  f.assign();
  Object.assign(f.flight.missionJourney, { systemIDs: [1, 2, 3], cursor: 0, stage: "travel",
    legStartedAtMs: 0, legDurationMs: 10_000, dueAtMs: 10_000, destination: { systemID: 3, anchorID: 300 },
    origin: { itemID: 1, position: { x: 0, y: 0, z: 0 } } });
  f.observe(0);
  f.tick(10_000);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.calls.jumpIns.length, 0);
  assert.equal(f.flight.missionJourney.stage, "transit");
});

test("the ~3 s pause after a jump-in does not block cancelling or sending the wing home", () => {
  const f = fixture();
  f.assign();
  Object.assign(f.flight.missionJourney, { systemIDs: [1, 2, 3], cursor: 0, stage: "travel",
    legStartedAtMs: 0, legDurationMs: 10_000, dueAtMs: 10_000, destination: { systemID: 3, anchorID: 300 },
    origin: { itemID: 1, position: { x: 0, y: 0, z: 0 } } });
  f.flight.materialized = false;
  f.observe(2);
  f.tick(10_000);
  assert.equal(f.flight.missionJourney.stage, "waiting", "in the post-jump pause");
  assert.equal(f.flight.missionJourney.readyAtMs, 13_000);
  assert.equal(f.journeys.cancel("patrol", "dispatch", 10_500).success, true);
  f.tick(10_600);
  assert.equal(f.flight.missionJourney.status, "returning", "the order is taken inside the pause");
  assert.ok(f.flight.missionJourney.readyAtMs <= 10_600, "no 3 s wait is left in front of the return leg");
});
