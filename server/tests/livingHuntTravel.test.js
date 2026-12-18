"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHuntTravel } = require("../src/space/npc/ambientTraffic/livingHuntTravel");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");

function fixture(overrides = {}) {
  const flight = { flightID: "scout", actorIDs: ["a"], routeID: "patrol",
    currentSystemID: 1, currentNodeIndex: 0, direction: 1, phase: "docked" };
  const anchor = (s, id = s * 100) => ({ itemID: id, position: { x: 0, y: 0, z: 0 } });
  const gate = (s, t) => Math.abs(s - t) === 1 ? anchor(s, s * 10 + t) : null;
  let pinned = false;
  const journeys = createMissionJourneys({
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 9] }),
    getHomeAnchor: () => anchor(1), getOrigin: () => anchor(1), liveOrigin: () => null,
    getAnchor: (s, id) => anchor(s, id), getGate: gate,
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + i * Math.sign(t - s)),
    getSpaceRuntime: () => ({}), capture() {}, sync() {}, mark() {}, schedule() {}, detachRoaming() {},
    estimate: () => 1000, transitMs: () => 1000, cleanup: () => { flight.materialized = false; },
    observed: () => false, recordLosses() {}, pinned: () => pinned, landed: () => true, resume() {},
  });
  const travel = createHuntTravel({ journeys, gate, safe: s => s > 0 && s < 8,
    clear: f => { f.huntReport = null; }, mark() {}, ...overrides });
  const report = { source: "gate", systemID: 1, targetID: 99,
    observedAtMs: 1, expiresAtMs: 60000, location: { gateID: 12, exitSystemID: 2 } };
  flight.huntReport = report;
  return { flight, travel, journeys, report, pin: value => { pinned = value; } };
}

test("own-faction pursuit is rejected before travel and an existing pursuit returns safely", () => {
  let allowed = false;
  const f = fixture({ canTarget: () => allowed });
  assert.equal(f.travel.follow(f.flight, f.report, 1), false);
  assert.equal(f.flight.missionJourney, undefined);
  allowed = true;
  assert.equal(f.travel.follow(f.flight, f.report, 1), true);
  allowed = false;
  f.travel.tick(f.flight, 2);
  assert.equal(f.flight.missionJourney.pending.returning, true);
  f.journeys.tick({}, f.flight, 2);
  assert.equal(f.flight.missionJourney.status, "returning");
  assert.equal(f.flight.huntReport, null);
  for (const now of [1002, 2002, 3002, 4002]) f.journeys.tick({}, f.flight, now);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
  assert.equal(f.flight.currentSystemID, 1);
});

test("off-corridor pursuit spends time at gates and returns to the saved patrol node", () => {
  const f = fixture();
  assert.equal(f.travel.follow(f.flight, f.report, 1), true);
  assert.equal(f.flight.currentSystemID, 1);
  for (const now of [1, 1001, 2001, 3001]) f.journeys.tick({}, f.flight, now);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.flight.currentNodeIndex, 0);
  assert.equal(f.flight.missionJourney.status, "arrived");
  f.travel.tick(f.flight, 60000);
  for (const now of [60000, 61000, 62000, 63000]) f.journeys.tick({}, f.flight, now);
  assert.equal(f.flight.currentSystemID, 1);
  assert.equal(f.flight.currentNodeIndex, 0);
  assert.equal(f.flight.missionJourney, null);
  assert.equal(f.flight.lastMissionJourney.status, "returned");
});

test("stale reports, invented exits, highsec and missing return paths cannot start pursuit", () => {
  for (const change of [{ expiresAtMs: 1 }, { source: "local" },
    { location: { gateID: 999, exitSystemID: 2 } },
    { location: { gateID: 18, exitSystemID: 8 } }]) {
    const f = fixture();
    assert.equal(f.travel.follow(f.flight, { ...f.report, ...change }, 1), false);
    assert.equal(f.flight.missionJourney, undefined);
  }
});

test("highsec cancels pursuit while tackled survivors retain their journey and hulls", () => {
  const f = fixture(); f.travel.follow(f.flight, f.report, 1);
  f.flight.materialized = true; f.pin(true);
  f.flight.huntReport = { ...f.report, location: { exitSystemID: 8 } };
  f.travel.tick(f.flight, 2); f.journeys.tick({}, f.flight, 2);
  assert.equal(f.flight.huntReport, null);
  assert.equal(f.flight.missionJourney.pending.returning, true);
  assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.currentSystemID, 1);
});

test("fresh sightings cannot extend an expedition's fixed deadline", () => {
  const f = fixture(); f.travel.follow(f.flight, f.report, 1);
  f.flight.huntReport = { ...f.report, expiresAtMs: 999999 };
  f.travel.tick(f.flight, 300001);
  assert.equal(f.flight.missionJourney.pending.returning, true);
});

test("rebasing the same exit while LU advances cannot spend the planned gate leg twice", () => {
  const f = fixture();
  assert.equal(f.travel.follow(f.flight, f.report, 1), true);
  const { rebaseReport } = require("../src/space/npc/ambientTraffic/livingHuntClock");
  const rebased = rebaseReport(f.report, 1, 2001);
  assert.equal(f.travel.follow(f.flight, rebased, 2001), true);
  assert.equal(f.flight.huntTravel.jumps, 1, "the same destination still represents one gate leg");
  for (const now of [1, 1001, 2001, 3001]) f.journeys.tick({}, f.flight, now);
  assert.equal(f.flight.currentSystemID, 2);
  assert.equal(f.travel.follow(f.flight, { ...rebased, systemID: 2, observedAtMs: 4001,
    location: { gateID: 23, exitSystemID: 3 } }, 4001), true);
  assert.equal(f.flight.huntTravel.jumps, 2, "a different witnessed leg still spends the budget");
});

test("six followed gates exhaust the pursuit budget even with fresh evidence", () => {
  const f = fixture();
  let now = 1;
  for (let leg = 0; leg < 6; leg++) {
    const source = f.flight.currentSystemID, target = source === 1 ? 2 : 1;
    const report = { ...f.report, systemID: source, observedAtMs: now,
      expiresAtMs: now + 60000, location: { gateID: source * 10 + target, exitSystemID: target } };
    f.flight.huntReport = report;
    assert.equal(f.travel.follow(f.flight, report, now), true);
    for (let step = 0; step < 4; step++) f.journeys.tick({}, f.flight, now + step * 1000);
    assert.equal(f.flight.currentSystemID, target);
    now += 4000;
  }
  const source = f.flight.currentSystemID, target = source === 1 ? 2 : 1;
  assert.equal(f.travel.follow(f.flight, { ...f.report, systemID: source, observedAtMs: now,
    location: { gateID: source * 10 + target, exitSystemID: target } }, now), false);
  assert.equal(f.flight.lastTransitionReason, "hunt-distance-or-time-exhausted");
  assert.equal(f.flight.missionJourney.pending.returning, true);
});
