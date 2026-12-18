"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { HUNT_RATE, createHuntRateGuard } = require("../src/space/npc/ambientTraffic/pirateHuntRateGuard");
const { world } = require("./helpers/scoutAnchorWorld");

// CPL + LU Mining decision (1 Nov 2026): natural hunt starts per pirate faction and per system are capped.
const MIN = 60 * 1000, HOUR = 60 * MIN;

test("the numbers the owner tunes", () => {
  assert.deepEqual({ ...HUNT_RATE }, { startsPerFactionPerWindow: 3, windowMs: HOUR, systemCooldownMs: 30 * MIN });
});

test("a faction's 4th start inside a rolling hour is refused and clears when the first one ages out", () => {
  const g = createHuntRateGuard();
  for (let i = 0; i < 3; i++) { assert.equal(g.check(500010, 100 + i, i * 5 * MIN), null); g.record(500010, 100 + i, i * 5 * MIN); }
  const refused = g.check(500010, 200, 20 * MIN);
  assert.equal(refused.scope, "faction");
  assert.equal(refused.untilMs, HOUR, "it clears when the first start is an hour old");
  assert.equal(g.check(500011, 200, 20 * MIN), null, "another faction is not held back");
  assert.equal(g.check(500010, 200, HOUR)?.scope === "faction", false, "the first start has aged out at one hour");
});

test("a second start in the same system inside 30 minutes is refused and clears after the window", () => {
  const g = createHuntRateGuard();
  g.record(500010, 7, 0);
  assert.equal(g.check(500010, 7, 29 * MIN)?.scope, "system");
  assert.equal(g.check(500011, 7, 29 * MIN)?.scope, "system", "any faction: the system is the unit");
  assert.equal(g.check(500010, 8, 29 * MIN), null, "another system is free");
  assert.equal(g.check(500010, 7, 30 * MIN), null, "clear after 30 minutes");
});

test("a refusal is told once per window, not per tick, and again in the next window", () => {
  const g = createHuntRateGuard();
  g.record(500010, 7, 0);
  const r = g.check(500010, 7, 1 * MIN);
  assert.equal(g.shouldTell(r, 1 * MIN), true);
  assert.equal(g.shouldTell(g.check(500010, 7, 2 * MIN), 2 * MIN), false);
  assert.equal(g.shouldTell(g.check(500010, 7, 20 * MIN), 20 * MIN), false);
  g.record(500010, 7, 31 * MIN);
  assert.equal(g.shouldTell(g.check(500010, 7, 32 * MIN), 32 * MIN), true, "a new window tells again");
});

test("reset forgets everything (a different world)", () => {
  const g = createHuntRateGuard();
  g.record(500010, 7, 0);
  g.reset();
  assert.equal(g.check(500010, 7, 1), null);
});

// Through the hunt module: the second sighting in a system that just had a hunt start is refused, with its line.
test("natural starts are guarded: a second scout sighting in the same system within 30 minutes starts no hunt", () => {
  const w = world({ extraScouts: 1 });
  const [a, b] = [w.flights.scout, w.flights.scout0];
  w.tick(10);
  for (const f of [a, b]) { f.currentSystemID = 1; f.missionJourney.status = "arrived"; f.missionJourney.stage = "holding"; }
  b.huntCooldownUntilMs = 0;
  w.tick(70000);
  const started = [a, b].filter(f => f.pirateHunt);
  assert.equal(started.length, 1, "one hunt started in the system, the other was held back");
  assert.ok(w.logs.some(line => /refused rate-guard system/.test(line)), w.logs.join("\n"));
  assert.equal(w.logs.filter(line => /refused rate-guard system/.test(line)).length, 1, "told once");
});
