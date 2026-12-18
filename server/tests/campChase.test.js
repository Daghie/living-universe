"use strict";
// C3 camp chase (combat-w4): 3 jumps for a gate camp's chase, 6 for a stalking hunt; the camp wing follows once its weapons timers are over.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHuntTravel } = require("../src/space/npc/ambientTraffic/livingHuntTravel");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createPirateGangs } = require("../src/_secondary/livingCombatPilots/pirateGangs");
const { createPirateGangsRuntime } = require("../src/space/npc/ambientTraffic/livingPirateGangsRuntime");

function fixture({ camp }) {
  const flight = { flightID: "wing", actorIDs: ["a"], routeID: "patrol", currentSystemID: 1, currentNodeIndex: 0, direction: 1, phase: "docked",
    ...(camp ? { roamingGroupID: "g", roamingPhase: "camping", materialized: true } : {}) };
  const anchor = (s, id = s * 100) => ({ itemID: id, position: { x: 0, y: 0, z: 0 } });
  const gate = (s, t) => Math.abs(s - t) === 1 ? anchor(s, s * 10 + t) : null;
  const journeys = createMissionJourneys({
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 9] }), getHomeAnchor: () => anchor(1), getOrigin: () => anchor(1), liveOrigin: () => null,
    getAnchor: (s, id) => anchor(s, id), getGate: gate,
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + i * Math.sign(t - s)),
    getSpaceRuntime: () => ({}), capture() {}, sync() {}, mark() {}, schedule() {}, detachRoaming() {},
    estimate: () => 1000, transitMs: () => 1000, cleanup: () => { flight.materialized = false; },
    observed: () => false, recordLosses() {}, pinned: () => false, landed: () => true, resume() {},
  });
  const logs = [];
  let timerFree = true;
  let rt;
  const gangs = createPirateGangs({ isHighsec: s => s >= 8 });
  const travel = createHuntTravel({ journeys, gate, safe: s => s > 0 && s < 8, clear: f => { f.huntReport = null; }, mark() {},
    jumpLimit: f => rt.jumpLimit(f),
    onEnd: (f, _now, reason) => rt.chaseEnded(f, reason) });
  rt = createPirateGangsRuntime({ gangs, listFlights: () => [], scene: () => null, startAllowed: () => true, tackleFit: () => false,
    setRole() {}, join() {}, log: f => logs.push(f), follow: (f, r, n) => travel.follow(f, r, n), timerFree: () => timerFree,
    onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {} });
  const report = (source, target, now) => ({ source: "gate", systemID: source, targetID: 99, observedAtMs: now, expiresAtMs: now + 60000,
    location: { gateID: source * 10 + target, exitSystemID: target } });
  return { flight, travel, journeys, rt, gangs, logs, report, setTimerFree: v => { timerFree = v; } };
}

function chase(f, legs) {
  let now = 1;
  const results = [];
  for (let leg = 0; leg < legs; leg += 1) {
    const source = f.flight.currentSystemID, target = source + 1;     // the prey keeps going up the chain 1 -> 2 -> 3 -> 4 ...
    f.flight.huntReport = f.report(source, target, now);
    const r = leg === 0 && f.flight.roamingGroupID ? f.rt.campChase(f.flight, now) : f.travel.follow(f.flight, f.flight.huntReport, now);
    results.push(r);
    for (let step = 0; step < 4; step += 1) f.journeys.tick({}, f.flight, now + step * 1000);
    now += 4000;
  }
  return results;
}

test("a camp chase stops at 3 jumps; a stalking hunt of the same flight shape keeps 6", () => {
  const camp = fixture({ camp: true });
  // systems 1..4 are hunting ground in this fixture (safe < 8); the 4th jump is refused
  assert.deepEqual(chase(camp, 4), [true, true, true, false], "jumps 1, 2, 3 follow, the 4th is refused");
  assert.equal(camp.flight.lastTransitionReason, "hunt-distance-or-time-exhausted");
  assert.ok(camp.logs.some(l => l.to === "chase" && l.reason === "prey-jumped" && l.extra.jumps === 1 && l.from === "camp"), "camp->chase logged");
  assert.ok(camp.logs.some(l => l.from === "chase" && l.to === "return" && l.reason === "hunt-distance-or-time-exhausted"), "chase->return logged");
  assert.equal(camp.gangs.isChase("wing"), false, "the chase record is gone");

  const hunt = fixture({ camp: false });
  const results = [];
  let now = 1;
  for (let leg = 0; leg < 6; leg += 1) {
    const source = hunt.flight.currentSystemID, target = source === 1 ? 2 : 1;
    const report = hunt.report(source, target, now);
    hunt.flight.huntReport = report;
    results.push(hunt.travel.follow(hunt.flight, report, now));
    for (let step = 0; step < 4; step += 1) hunt.journeys.tick({}, hunt.flight, now + step * 1000);
    now += 4000;
  }
  assert.deepEqual(results, [true, true, true, true, true, true], "a hunt (not a camp chase) still follows 6 gates");
});

test("a camp wing with a weapons timer waits; the one that never fired follows at once", () => {
  const f = fixture({ camp: true });
  f.setTimerFree(false);
  f.flight.huntReport = f.report(1, 2, 1);
  assert.equal(f.rt.campChase(f.flight, 1), false, "timer on: nobody follows");
  assert.equal(f.flight.missionJourney, undefined);
  assert.equal(f.logs.length, 0, "and it says nothing while it waits");
  f.setTimerFree(true);
  assert.equal(f.rt.campChase(f.flight, 30_000), true, "timer over: follows");
  assert.equal(f.flight.missionJourney.kind, "pirate_pursuit");
});

test("never into highsec, never outside the faction's area (verdict reasons are logged, nothing follows)", () => {
  const f = fixture({ camp: true });
  const gangs = createPirateGangs({ isHighsec: s => s === 2 });
  const rt = createPirateGangsRuntime({ gangs, listFlights: () => [], scene: () => null, startAllowed: () => true, tackleFit: () => false,
    setRole() {}, join() {}, log: x => f.logs.push(x), follow: () => { throw new Error("must not follow"); }, timerFree: () => true,
    onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {} });
  f.flight.huntReport = f.report(1, 2, 1);
  assert.equal(rt.campChase(f.flight, 1), false);
  assert.ok(f.logs.some(l => l.reason === "highsec" && l.to === "return"));
});

test("a flight that is not camping never chases through the camp code", () => {
  const f = fixture({ camp: false });
  f.flight.roamingGroupID = "g"; f.flight.roamingPhase = "transit"; f.flight.materialized = true;
  f.flight.huntReport = f.report(1, 2, 1);
  assert.equal(f.rt.campChase(f.flight, 1), false);
});

test("100 chases start and end leaving nothing in the registry", () => {
  const f = fixture({ camp: true });
  for (let i = 0; i < 100; i += 1) { f.gangs.startChase(`w${i}`, i); f.rt.chaseEnded({ ...f.flight, flightID: `w${i}` }, "x"); }
  assert.equal(f.gangs.chaseCount(), 0);
});


// Owner 31 Oct 18:01: a running camp chase keeps its 3-jump limit across a server restart. The camp-ness rides on the journey's
// EXISTING saved copy of the detached roaming group (journey.roaming.phase === "camping"); the in-memory registry is not needed.
test("a camp chase keeps its 3-jump limit after a restart (registry empty, only the saved journey remains)", () => {
  const f = fixture({ camp: true });
  const results = [];
  let now = 1;
  for (let leg = 0; leg < 4; leg += 1) {
    const source = f.flight.currentSystemID, target = source + 1;
    f.flight.huntReport = f.report(source, target, now);
    results.push(leg === 0 ? f.rt.campChase(f.flight, now) : f.travel.follow(f.flight, f.flight.huntReport, now));
    if (leg === 0) {
      f.flight.missionJourney.roaming = { phase: "camping", groupID: "g" };    // what detachRoaming saves with the journey
      f.gangs.reset();                                                          // THE SERVER RESTARTS: memory is gone
    }
    for (let step = 0; step < 4; step += 1) f.journeys.tick({}, f.flight, now + step * 1000);
    now += 4000;
  }
  assert.deepEqual(results, [true, true, true, false], "jumps 1-3 follow, the 4th is refused (a hunt would have followed 6)");
  assert.equal(f.flight.lastTransitionReason, "hunt-distance-or-time-exhausted");
});

test("a roaming (not camping) gang's pursuit keeps the hunt's 6 jumps", () => {
  const f = fixture({ camp: false });
  f.flight.huntReport = f.report(1, 2, 1);
  assert.equal(f.travel.follow(f.flight, f.flight.huntReport, 1), true);
  f.flight.missionJourney.roaming = { phase: "transit" };
  assert.equal(f.rt.jumpLimit(f.flight), 6);
});
