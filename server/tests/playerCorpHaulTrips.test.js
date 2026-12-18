"use strict";

require("./helpers/testEnv")();

// b34 hauling in view, slice 1: where a virtual corp trip is at a given time
// (pure maths, no scene). The trip's own clock is the only clock.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const dir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { visitAt, splitOf } = require(path.join(dir, "playerCorpHaulTrips"));
const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require(path.join(dir, "jobs", "couriers"));

const START = 5_000_000;
const ROUTE = [30000001, 30000002, 30000003, 30000004]; // 3 jumps
const TOTAL = TRIP_BASE_MS + 3 * TRIP_PER_JUMP_MS;
const trip = (extra = {}) => ({ startedAtMs: START, arriveAtMs: START + TOTAL, route: ROUTE, ...extra });

test("the origin owns the base time, each jump owns one per-jump slice in the system it reaches", () => {
  const split = splitOf(trip());
  assert.deepEqual(split.map((s) => [s.systemID, s.endMs - s.startMs]), [
    [30000001, TRIP_BASE_MS], [30000002, TRIP_PER_JUMP_MS], [30000003, TRIP_PER_JUMP_MS], [30000004, TRIP_PER_JUMP_MS],
  ]);
  assert.equal(split[0].startMs, 0);
  assert.equal(split[3].endMs, TOTAL);
});

test("visitAt names the system, the role and the leg ends at every point of the trip", () => {
  const at = (ms) => visitAt(trip(), START + ms);
  assert.deepEqual([at(0).systemID, at(0).role], [30000001, "origin"]);
  assert.equal(at(0).nextSystemID, 30000002);
  assert.equal(at(0).fraction, 0);
  assert.equal(at(TRIP_BASE_MS - 1).systemID, 30000001);
  assert.deepEqual([at(TRIP_BASE_MS).systemID, at(TRIP_BASE_MS).role], [30000002, "via"]);
  assert.equal(at(TRIP_BASE_MS).previousSystemID, 30000001);
  assert.equal(at(TRIP_BASE_MS).nextSystemID, 30000003);
  const half = at(TRIP_BASE_MS + TRIP_PER_JUMP_MS + TRIP_PER_JUMP_MS / 2);
  assert.deepEqual([half.systemID, half.role, half.fraction], [30000003, "via", 0.5]);
  assert.deepEqual([at(TOTAL - 1).systemID, at(TOTAL - 1).role], [30000004, "dest"]);
  assert.equal(at(TOTAL - 1).nextSystemID, 0);
  assert.equal(at(TOTAL - 1).segEndMs, START + TOTAL);
});

test("before the start and from the arrival instant there is nothing to show", () => {
  assert.equal(visitAt(trip(), START - 1), null);
  assert.equal(visitAt(trip(), START + TOTAL), null);
  assert.equal(visitAt(trip(), START + TOTAL + 99999), null);
});

test("a trip inside one system is one local visit (undock and dock again)", () => {
  const local = { startedAtMs: START, arriveAtMs: START + TRIP_BASE_MS, route: [30000009] };
  const v = visitAt(local, START + 1000);
  assert.deepEqual([v.systemID, v.role, v.nextSystemID], [30000009, "local", 0]);
});

test("the trip's own clock rules: a longer or shorter record is scaled, never re-priced", () => {
  const long = trip({ arriveAtMs: START + TOTAL * 2 });
  assert.equal(splitOf(long)[0].endMs, TRIP_BASE_MS * 2);
  assert.equal(visitAt(long, START + TOTAL).systemID, 30000002, "half way through a doubled trip is still in jump 1 (slices end at 4,6,8,10 min)");
  assert.equal(visitAt(long, START + TOTAL * 1.5).systemID, 30000003);
});

test("a trip with no route, no clock or a backwards clock is refused", () => {
  assert.equal(visitAt(trip({ route: [] }), START + 10), null);
  assert.equal(visitAt(trip({ arriveAtMs: START }), START), null);
  assert.equal(visitAt(trip({ arriveAtMs: START - 5 }), START - 1), null);
  assert.equal(visitAt(null, START), null);
});
