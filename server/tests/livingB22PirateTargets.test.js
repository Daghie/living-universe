"use strict";

// b22 B1 #285 (legal pirate targets), unit rows R4 + R5 and the TRIP rows that live in the same harness.
//   R4  T1: a pirate raider + an empire/civilian hauler or miner in its low/null corridor is admitted.
//   R5  T2: a hauler on a freight trip / a miner on a mining expedition is admitted; the journey owner is unchanged;
//       the trip is HELD during the fight (no new status, no cursor movement) and resumes at its cursor afterwards.
//       Cargo/custody is untouched by a call-off.
// Same line harness as livingConflictTravel.test.js (real conflict runtime + real journey mover).

const test = require("node:test");
const assert = require("node:assert/strict");
const { world } = require("./helpers/b22ConflictLine");

const RAIDER = { raider: true };
const FAR = { systemID: 10 };

function trip(w, flightID, kind, ownerID = "trip-1") {
  const flight = w.state.flights[flightID];
  const destination = w.travel.responseDestination({ targetSystemID: FAR.systemID, defenderFlightID: flightID });
  const result = w.travel.journeys.assign(flightID, { ownerID, kind, destination }, 0);
  assert.equal(result.success, true, result.errorMsg);
  return flight;
}
const rows = (family = "miner") => [["raider", "pirate", 1, RAIDER], [family, family, 3]];

for (const [family, kind] of [["miner", "mining_expedition"], ["hauler", "freight"]]) {
  test(`R4/R5 ${family} on a ${kind} trip in the raider's corridor is admitted, and the journey owner is unchanged`, () => {
    const w = world(rows(family));
    trip(w, family, kind);
    const before = JSON.stringify(w.state.flights[family].missionJourney);
    const encounter = w.schedule();
    assert.ok(encounter, "a legal target: the trip no longer excludes it");
    assert.deepEqual(encounter.defenderFlightIDs, [family]);
    const journey = w.state.flights[family].missionJourney;
    assert.equal(journey.ownerID, "trip-1", "no custody transfer");
    assert.equal(journey.kind, kind);
    assert.equal(JSON.stringify(journey), before, "scheduling alone changes nothing in the journey");
  });
}

test("R4 controls: highsec corridor, own faction and an empire raider wing are refused", () => {
  const high = world(rows());
  trip(high, "miner", "mining_expedition");
  high.adapters.permitsTarget = (_flight, systemID) => systemID !== 3;     // system 3 is highsec
  assert.equal(high.schedule(), null, "highsec -> refused");

  const own = world(rows());
  trip(own, "miner", "mining_expedition");
  own.state.flights.miner.homeCorporationID = own.state.flights.raider.homeCorporationID;
  assert.equal(own.schedule(), null, "own faction -> refused");

  const empire = world([["raider", "police", 1, RAIDER], ["miner", "miner", 3]]);
  trip(empire, "miner", "mining_expedition");
  assert.equal(empire.schedule(), null, "an empire raider wing is not an attacker");
});

test("R5 controls: escort, shipmentEscort, security_standby, retiring, returning, player-owned and encounter-owned journeys stay refused", () => {
  const cases = {
    escort: (f) => { f.missionJourney.kind = "mining_escort"; },
    shipmentEscort: (f) => { f.shipmentEscort = { id: "s" }; f.missionJourney.kind = "freight"; },
    "security_standby": (f) => { f.missionJourney.kind = "security_standby"; },
    retiring: (f) => { f.retirementOperationID = "ret-1"; },
    returning: (f) => { f.missionJourney.status = "returning"; },
    "pending return": (f) => { f.missionJourney.pending = { returning: true }; },
    "player-owned": (f) => { f.capsuleerGroupRecovery = { id: "g" }; },
    "encounter-owned": (f) => { f.missionJourney.ownerID = "LUC-00000099"; f.missionJourney.kind = "conflict_reinforcement"; },
  };
  for (const [name, make] of Object.entries(cases)) {
    const w = world(rows());
    const flight = trip(w, "miner", "mining_expedition");
    make(flight);
    assert.equal(w.schedule(), null, `${name} -> refused`);
  }
});

test("R5 hold: the trip stands in the target system through the fight, then resumes at its cursor", () => {
  const w = world(rows());
  const miner = trip(w, "miner", "mining_expedition");
  const journey = miner.missionJourney;
  const encounter = w.schedule();
  assert.ok(encounter);
  const fixed = () => JSON.stringify({ ...journey, stage: undefined, readyAtMs: undefined, dueAtMs: undefined,
    legStartedAtMs: undefined, legDurationMs: undefined, physicalStage: undefined });
  const frozen = fixed();
  assert.ok(w.advanceUntil(() => encounter.phase === "active"), "the attackers land");
  assert.equal(encounter.phase, "active", `got ${encounter.calledOffReason}`);
  assert.equal(miner.currentSystemID, 3, "it waited at the spot until the fight began");
  assert.equal(journey.cursor, 0);
  assert.equal(fixed(), frozen, "status, owner, destination and path are byte-identical during the hold");
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"));
  assert.equal(miner.encounterID, null);
  assert.equal(miner.missionJourney, journey, "the same journey record");
  assert.notEqual(journey.status, "returning", "it was not turned for home");
  const endedAt = w.now;
  assert.ok(w.advanceUntil(() => journey.cursor > 0 || journey.status === "arrived", endedAt + 600_000), "it resumes");
  assert.equal(journey.ownerID, "trip-1");
  assert.equal(miner.lastMissionJourney, undefined, "never closed");
});

test("R5 call-off keeps the trip: attacker lost on the way -> the miner is released and flies on, nothing lost", () => {
  const w = world(rows());
  const miner = trip(w, "miner", "mining_expedition");
  const journey = miner.missionJourney;
  const encounter = w.schedule();
  w.advance(12_000);
  w.state.flights.raider.missionJourney.casualties.push("raider");
  w.advance(w.now + 1_000);
  assert.equal(encounter.calledOffReason, "attacker-lost");
  assert.equal(miner.encounterID, null);
  assert.deepEqual(journey.casualties, [], "no hull lost");
  assert.ok(w.advanceUntil(() => journey.cursor > 0, w.now + 600_000), "the trip resumes at its cursor");
  assert.equal(miner.missionJourney, journey);
});

// TRIP-4: the hull dies. The hold swallows nothing: the loss is booked on the journey exactly once, and the
// journey closes lost (by the mover's existing path) only when the whole flight is gone.
test("TRIP-4: the held trip's only hull dies -> the journey closes lost exactly once, back at home, no restart", () => {
  const w = world(rows());
  const miner = trip(w, "miner", "mining_expedition");
  const journey = miner.missionJourney;
  const encounter = w.schedule();
  assert.ok(w.advanceUntil(() => encounter.phase === "active"));
  journey.casualties.push("miner");                       // what finalizeConflictEncounter / recordLosses book
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"));
  w.advance(w.now + 10_000);
  assert.equal(miner.missionJourney, null, "closed");
  assert.equal(miner.lastMissionJourney.status, "lost");
  assert.equal(miner.lastMissionJourney.ownerID, "trip-1");
  assert.deepEqual(miner.lastMissionJourney.casualties, ["miner"], "booked once");
  assert.equal(miner.encounterID, null);
  const closed = miner.lastMissionJourney;
  w.advance(w.now + 30_000);
  assert.equal(miner.lastMissionJourney, closed, "nothing closes it a second time");
});

test("TRIP-4: a flight that loses one of two hulls keeps its journey for the survivor", () => {
  const w = world([["raider", "pirate", 1, RAIDER], ["miner", "miner", 3, { actorIDs: ["miner", "miner-2"] }]]);
  w.state.actors["miner-2"] = { actorID: "miner-2", role: "miner" };
  const miner = trip(w, "miner", "mining_expedition");
  const journey = miner.missionJourney;
  const encounter = w.schedule();
  assert.ok(w.advanceUntil(() => encounter.phase === "active"));
  journey.casualties.push("miner-2");
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"));
  assert.ok(w.advanceUntil(() => journey.cursor > 0, w.now + 600_000), "the survivor flies on");
  assert.equal(miner.missionJourney, journey);
  assert.equal(miner.lastMissionJourney, undefined);
});

// R7: the #285 corridor shape (many haulers/miners on trips, a few raiders): legal targets > 0, and the number of
// fights is bounded by the attackers (one wing per fight) -- the legacy cadence and maxActiveEncounters sit above this.
test("R7: corridor shape -> legal targets > 0; fights never exceed the raiders; the old predicate admitted none of the trips", () => {
  const build = (kind) => {
    const spec = [["raider-1", "pirate", 1, RAIDER], ["raider-2", "pirate", 2, RAIDER], ["raider-3", "pirate", 4, RAIDER]];
    for (let i = 0; i < 24; i += 1) spec.push([`work-${i}`, i % 2 ? "hauler" : "miner", 5 + (i % 5)]);
    const w = world(spec);
    for (let i = 0; i < 24; i += 1) trip(w, `work-${i}`, kind);
    return w;
  };
  const admitted = (kind) => {
    const w = build(kind); let fights = 0;
    while (w.schedule()) fights += 1;
    return fights;
  };
  const withTrips = admitted("freight_job");
  assert.ok(withTrips >= 1 && withTrips <= 3, `${withTrips} fights from 3 raiders`);
  assert.equal(admitted("security_standby"), 0, "control: the old predicate (any journey refuses) -> 0 targets");
});

// Perf row (Perf f97edd35): 200 held trips + 50 late-join candidates. The hold is O(1) per flight (an encounterID
// check, no scans); the candidate filter runs once per scheduling attempt. Smoke bound is loose (shared CI slice);
// the measured figure is printed for the report.
test("PERF: 200 held trips tick, and 50 candidate attempts filter, in a few ms", () => {
  const spec = [["raider", "pirate", 1, RAIDER]];
  for (let i = 0; i < 200; i += 1) spec.push([`held-${i}`, i % 2 ? "hauler" : "miner", 3 + (i % 8)]);
  const w = world(spec);
  for (let i = 0; i < 200; i += 1) {
    const f = trip(w, `held-${i}`, "mining_expedition", `trip-${i}`);
    f.encounterID = "LUC-HELD";
  }
  const tickAll = () => { for (let i = 0; i < 200; i += 1) w.travel.journeys.tick({ scenes: new Map() }, w.state.flights[`held-${i}`], 1_000); };
  tickAll();
  const t0 = process.hrtime.bigint();
  for (let r = 0; r < 10; r += 1) tickAll();
  const heldMs = Number(process.hrtime.bigint() - t0) / 1e6 / 10;
  for (let i = 0; i < 200; i += 1) w.state.flights[`held-${i}`].encounterID = null;
  const t1 = process.hrtime.bigint();
  for (let r = 0; r < 50; r += 1) w.schedule();
  const filterMs = Number(process.hrtime.bigint() - t1) / 1e6;
  console.log(`ℹ PERF held-trip tick for 200 flights: ${heldMs.toFixed(3)} ms; 50 candidate attempts over 201 flights: ${filterMs.toFixed(3)} ms`);
  assert.ok(heldMs < 20 && filterMs < 500);
});

// Perf P1 (persistence half): a held trip causes 0 dirty marks while held and marks on release (spy = the mover's
// own mark callback).
test("P1: a held trip is never marked dirty while held, and is marked when it is released", () => {
  const w = world(rows());
  const miner = trip(w, "miner", "mining_expedition");
  const encounter = w.schedule();
  assert.ok(w.advanceUntil(() => encounter.phase === "active"));
  const held = w.marks.miner || 0;
  w.advance(w.now + 20_000);
  assert.equal(w.marks.miner || 0, held, "0 marks across 20 s of hold");
  assert.ok(w.advanceUntil(() => encounter.phase === "resolved"));
  w.advance(w.now + 20_000);
  assert.ok((w.marks.miner || 0) > held, "marked once the trip moves again");
  assert.equal(miner.encounterID, null);
});

// CPL review fix: the hold stops route advance/dock/warp-out only while the encounter is STAGING. While it is ACTIVE
// the trip still may not advance a leg, but the existing escape ladder stays available, as for any attacked trip.
test("CPL: a held trip may escape while the fight is ACTIVE, never while it is still STAGING", () => {
  const w = world(rows());
  trip(w, "miner", "mining_expedition");
  const encounter = w.schedule();
  assert.ok(w.advanceUntil(() => encounter.phase === "active"));
  const staging = w.escapes.filter(e => e.flightID === "miner" && e.phase === "staging");
  assert.equal(staging.length, 0, "no escape ladder while staging");
  w.advance(w.now + 10_000);
  const active = w.escapes.filter(e => e.flightID === "miner" && e.phase === "active");
  assert.ok(active.length > 0, "the escape ladder runs while the fight is active");
  assert.equal(w.state.flights.miner.missionJourney.cursor, 0, "still no leg advance while active");
});
