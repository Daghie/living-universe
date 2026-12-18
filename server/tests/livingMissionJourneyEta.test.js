"use strict";

// Rally batch 2b (G3/G4): the journey's ETA is the sum of the REAL legs along the route
// (gate in -> gate out per system, the hull's own estimate, one transit per jump), never
// "the current leg x number of systems"; and it can be priced BEFORE the flight leaves.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");

const TRANSIT = 5000;
// Systems 1..4 in a line; every system has a different length between its gates.
// Positions on the x axis (metres); estimate = distance / 10 ms (min 1 s applied by the journey).
const GATE_X = { "1>2": 0, "2>1": 100000, "2>3": 700000, "3>2": 100000, "3>4": 160000, "4>3": 50000 };
const STATION_X = { 1: 0, 4: 90000 };
const pos = x => ({ x, y: 0, z: 0 });
const stationAnchor = id => ({ itemID: id * 100, systemID: id, kind: "station", position: pos(STATION_X[id] ?? 0) });
const gateAnchor = (a, b) => ({ itemID: a * 10 + b, systemID: a, kind: "stargate", position: pos(GATE_X[`${a}>${b}`]) });

function fixture() {
  const flight = { flightID: "pilot", actorIDs: ["a"], currentSystemID: 1, currentNodeIndex: 0, direction: 1,
    routeID: "ordinary", phase: "docked", entityIDs: [] };
  const deps = {
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 4], endpointStationIDs: [100, 400] }),
    getSpaceRuntime: () => ({}),
    getPath: (s, t) => (s > 4 || t > 4 ? [] : s === t ? [s] : Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + i * Math.sign(t - s))),
    getGate: (s, t) => (Math.abs(s - t) === 1 ? gateAnchor(s, t) : null),
    getAnchor: (system, id) => (id === system * 100 ? stationAnchor(system) : null),
    getHomeAnchor: () => stationAnchor(1), getOrigin: () => stationAnchor(1), liveOrigin: () => stationAnchor(flight.currentSystemID),
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, capture() {}, cleanup() {},
    estimate: (_f, from, to) => Math.abs(to.position.x - from.position.x) / 10,
    transitMs: () => TRANSIT, departure() {}, observed: () => false, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, spawn: () => false, warp: () => true, tickWarp: () => true,
    recordLosses() {}, resume() {},
  };
  return { flight, journeys: createMissionJourneys(deps) };
}

const leg = (from, to) => Math.max(1000, Math.abs(to - from) / 10);
// Independent sum: leg in system 1 (station 0 -> gate 0), 2 (100000 -> 700000), 3 (100000 -> 160000), 4 (50000 -> 90000), 3 transits.
const EXPECTED = leg(0, GATE_X["1>2"]) + leg(GATE_X["2>1"], GATE_X["2>3"]) + leg(GATE_X["3>2"], GATE_X["3>4"]) +
  leg(GATE_X["4>3"], STATION_X[4]) + 3 * TRANSIT;

test("G3: timing sums the real per-system legs of a 3-jump route (unequal systems)", () => {
  const f = fixture();
  assert.equal(f.journeys.assign("pilot", { ownerID: "o", destination: { systemID: 4, anchorID: 400 } }, 0).success, true);
  const t = f.journeys.timing(f.flight);
  assert.equal(t.jumps, 3);
  assert.equal(t.etaMs, EXPECTED, "ETA = sum of each system's own gate-to-gate leg + one transit per jump");
});

test("G3: the ETA lands within 10 % of the simulated arrival", () => {
  const f = fixture();
  f.journeys.assign("pilot", { ownerID: "o", destination: { systemID: 4, anchorID: 400 } }, 0);
  const promised = f.journeys.timing(f.flight).etaMs;
  let arrivedAt = null;
  for (let now = 0; now <= 400000 && arrivedAt === null; now += 500) {
    f.journeys.tick({}, f.flight, now);
    if (f.flight.missionJourney.status === "arrived") arrivedAt = now;
  }
  assert.ok(arrivedAt !== null, "the simulated flight arrives");
  assert.ok(Math.abs(arrivedAt - promised) <= promised * 0.1, `promised ${promised} vs simulated ${arrivedAt}`);
});

test("G3: mid-route the ETA is what is left (current leg + the later systems), not the current leg again", () => {
  const f = fixture();
  f.journeys.assign("pilot", { ownerID: "o", destination: { systemID: 4, anchorID: 400 } }, 0);
  for (let now = 0; now <= 400000 && f.flight.currentSystemID < 3; now += 500) f.journeys.tick({}, f.flight, now);
  assert.equal(f.flight.currentSystemID, 3);
  const t = f.journeys.timing(f.flight);
  assert.equal(t.jumps, 1);
  assert.equal(t.etaMs, leg(GATE_X["3>2"], GATE_X["3>4"]) + TRANSIT + leg(GATE_X["4>3"], STATION_X[4]));
});

test("G4: the planned route is priced before the flight leaves, and no journey is created", () => {
  const f = fixture();
  assert.equal(typeof f.journeys.plannedTiming, "function", "journeys.plannedTiming exists");
  const t = f.journeys.plannedTiming(f.flight, { systemID: 4, anchorID: 400 });
  assert.equal(t.jumps, 3);
  assert.equal(t.etaMs, EXPECTED);
  assert.equal(f.flight.missionJourney, undefined, "pricing a route books nothing on the flight");
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.journeys.plannedTiming(f.flight, { systemID: 9, anchorID: 900 }), null, "no route = null, never invented");
});

test("Join J3: plannedTiming with a from-berth prices from that station, not from where the flight stands", () => {
  const f = fixture();
  f.flight.currentSystemID = 3; // out at a belt in system 3; its home berth is station 100 in system 1
  const here = f.journeys.plannedTiming(f.flight, { systemID: 4, anchorID: 400 });
  const fromHome = f.journeys.plannedTiming(f.flight, { systemID: 4, anchorID: 400 }, { fromSystemID: 1, fromStationID: 100 });
  assert.equal(fromHome.jumps, 3);
  assert.equal(fromHome.etaMs, EXPECTED, "home station -> destination, the full 3-jump route");
  assert.equal(here.jumps, 1, "without the arg it is still priced from where the flight stands");
  assert.equal(f.journeys.plannedTiming(f.flight, { systemID: 4, anchorID: 400 }, { fromSystemID: 1, fromStationID: 999 }), null, "unknown berth = null, never a guess");
});
