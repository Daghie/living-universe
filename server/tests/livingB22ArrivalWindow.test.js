"use strict";

// b22 B1 #269 H2 (R2): the arrival window follows the attacker's REAL flight time. Slow mover so a 6-jump flight
// outlives today's deadline: transit 60 s per jump, 30 s per leg -> ETA = 6 x 60 + 7 x 30 = 570 s, step = 90 s,
// today's deadline = startsAt + 120 s (~150 s after scheduling).
//   ETA row      the staging ETA is the journey mover's own timing, not the 30 s default
//   progress row a progressing attacker is not called off at today's deadline, and the fight begins on arrival
//   control      no progress for 2 x step -> attacker-late at the stretched deadline, never later
//   CAP row      steady progress forever -> the deadline stops at exactly 2 x the initial window, then attacker-late

const test = require("node:test");
const assert = require("node:assert/strict");
const { world } = require("./helpers/b22ConflictLine");

const RAIDER = { raider: true };
const SLOW = { transitMs: 60_000, legMs: 30_000 };
const ETA_MS = (6 * 60_000) + (7 * 30_000);
const STEP_MS = 60_000 + 30_000;
const rows = () => [["raider", "pirate", 1, RAIDER], ["miner", "miner", 7]];

test("R2 ETA: the staging ETA is the journey mover's own timing for the 6-jump route, not the 30 s default", () => {
  const w = world(rows(), SLOW);
  const encounter = w.schedule();
  assert.deepEqual(w.state.flights.raider.missionJourney.systemIDs, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(w.travel.journeys.timing(w.state.flights.raider).etaMs, ETA_MS);
  assert.equal(encounter.attackerEtaMs, ETA_MS, "recorded at staging");
  assert.ok(encounter.arrivalDeadlineMs >= encounter.startsAtMs + (1.5 * ETA_MS) + 120_000,
    "deadline = startsAt + max(today's, 1.5 x ETA + 120 s)");
});

test("R2: a progressing 6-jump attacker is not called off at today's deadline and begins on arrival", () => {
  const w = world(rows(), SLOW);
  const encounter = w.schedule();
  const todays = encounter.startsAtMs + 120_000;
  assert.ok(w.advanceUntil(() => encounter.phase !== "staging", 2_000_000));
  assert.equal(encounter.phase, "active", `got ${encounter.calledOffReason}`);
  assert.ok(w.now > todays, "it arrived after the deadline today's formula would have set");
  assert.equal(w.state.flights.raider.currentSystemID, 7);
  assert.equal(w.state.flights.raider.missionJourney.status, "arrived");
});

test("R2 control: no progress for 2 x step -> attacker-late exactly at the stretched deadline", () => {
  const w = world(rows(), SLOW);
  const encounter = w.schedule();
  const { raider } = w.state.flights;
  const deadline = encounter.arrivalDeadlineMs;
  w.advance(40_000);
  raider.missionJourney.stage = "transit";            // held on the way -- tackled, say
  raider.missionJourney.dueAtMs = Number.MAX_SAFE_INTEGER;
  w.advance(deadline - 1_000);
  assert.equal(encounter.phase, "staging", "not before the stretched deadline");
  w.advance(deadline + 1_000);
  assert.equal(encounter.calledOffReason, "attacker-late");
  assert.equal(encounter.arrivalDeadlineMs, deadline, "no progress, no extension");
  assert.ok(encounter.resolvedAtMs <= deadline + 1_000);
});

test("R2 CAP: steady progress forever stops the deadline at exactly 2 x the initial window, then attacker-late", () => {
  const w = world(rows(), SLOW);
  const encounter = w.schedule();
  const { raider } = w.state.flights;
  const initial = encounter.arrivalDeadlineMs;
  const cap = encounter.scheduledAtMs + (2 * (initial - encounter.scheduledAtMs));
  assert.equal(encounter.arrivalDeadlineCapMs, cap);
  const journey = raider.missionJourney;
  journey.systemIDs = Array.from({ length: 5_000 }, (_, index) => index + 1);   // never arrives
  journey.stage = "transit";
  journey.dueAtMs = Number.MAX_SAFE_INTEGER;
  let maxDeadline = initial;
  for (let nextBumpMs = 0; encounter.phase === "staging" && w.now < cap + 600_000;) {
    if (w.now >= nextBumpMs) { journey.cursor += 1; nextBumpMs = w.now + 30_000; }   // a jump every 30 s, for ever
    w.advance(w.now + 1_000);
    maxDeadline = Math.max(maxDeadline, encounter.arrivalDeadlineMs);
  }
  assert.equal(encounter.calledOffReason, "attacker-late");
  assert.equal(maxDeadline, cap, "it moved out, and stopped exactly at the cap");
  assert.ok(maxDeadline > initial, "progress did extend it");
  assert.ok(encounter.resolvedAtMs >= cap && encounter.resolvedAtMs <= cap + 1_000, "called off at the cap");
});

test("R2 mutant shape: with no journey timing at all the window is today's formula and the flight is called off late", () => {
  const w = world(rows(), { ...SLOW, journeyTiming: false });
  const encounter = w.schedule();
  assert.equal(encounter.attackerEtaMs, undefined);
  assert.ok(w.advanceUntil(() => encounter.phase !== "staging", 2_000_000));
  assert.equal(encounter.calledOffReason, "attacker-late");
});
