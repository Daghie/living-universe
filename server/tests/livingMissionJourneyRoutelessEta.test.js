"use strict";

// Rally batch 2b r2 (Opus C2): plannedTiming for a docked mover that has no route (never flown) must not throw in
// getOrigin (route.edges); it prices from where the flight stands, or answers null (a clear "no price"), never a crash.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");

const pos = x => ({ x, y: 0, z: 0 });
const anchor = (system, id, x) => ({ itemID: id, systemID: system, kind: "station", position: pos(x) });

function fixture({ station = true } = {}) {
  const flight = { flightID: "pilot", actorIDs: ["a"], currentSystemID: 1, currentNodeIndex: 0, direction: 1,
    routeID: "", phase: "docked", entityIDs: [], ...(station ? { stationID: 100 } : {}) };
  const deps = {
    getFlight: () => flight, getRoute: () => null, getSpaceRuntime: () => ({}),
    getPath: (s, t) => (s === t ? [s] : [s, t]),
    getGate: (s, t) => ({ itemID: s * 10 + t, systemID: s, kind: "stargate", position: pos(50000) }),
    getAnchor: (system, id) => anchor(system, id, id === 200 ? 90000 : 0),
    getHomeAnchor: () => anchor(1, 100, 0),
    // the real getOrigin throws for a routeless flight: route.edges
    getOrigin: (_f, route) => { void route.edges; return anchor(1, 100, 0); },
    // the real liveOrigin is the first LIVE entity: a docked mover has none
    liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, capture() {}, cleanup() {},
    estimate: (_f, from, to) => Math.abs(to.position.x - from.position.x) / 10,
    transitMs: () => 5000, departure() {}, observed: () => false, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, spawn: () => false, warp: () => true, tickWarp: () => true,
    recordLosses() {}, resume() {},
  };
  return { flight, journeys: createMissionJourneys(deps) };
}

test("C2: a routeless docked mover is priced from its docking station (liveOrigin is null, as for a real docked mover): no throw, an ETA, nothing booked", () => {
  const f = fixture();
  const t = f.journeys.plannedTiming(f.flight, { systemID: 2, anchorID: 200 });
  assert.ok(t && t.etaMs > 0, `an ETA: ${JSON.stringify(t)}`);
  assert.equal(t.jumps, 1);
  assert.equal(f.flight.missionJourney, undefined, "pricing books nothing");
  assert.equal(f.flight.phase, "docked");
});

test("C2: a routeless mover with no known position answers null (a clear no-price), never throws", () => {
  const f = fixture({ station: false });
  assert.equal(f.journeys.plannedTiming(f.flight, { systemID: 2, anchorID: 200 }), null);
});
