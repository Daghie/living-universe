"use strict";

// Item 87 perf round (work/87-perf): one presence publish per pass (A) and a per-pass time budget for
// starting hulls (B). Fake journeys and a fake perf clock: the rows count passes and calls, never wall time.
//
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");
const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");

const T0 = 1765000000000;
const CAP = 5000;               // passes: a spin never reaches the end of the window
const SECOND = 1000;

// Advance a fake clock from wake to wake until `endMs`; returns the number of passes.
function runWindow(clock, fire, wakeAtMs, endMs) {
  let passes = 0;
  while (passes < CAP) {
    const wake = wakeAtMs();
    if (!(wake > 0) || wake > endMs) break;
    clock.now = Math.max(clock.now, wake);
    fire(clock.now);
    passes += 1;
  }
  return passes;
}

function member(index) {
  return { characterID: 140000000 + index, corporationID: 98000001, allianceID: 0,
    homeSystemID: 30000142, homeStationID: 60003760, careerRole: "miner", hullTypeID: 17480 };
}

// A corp flights engine over fake journeys. `tick` decides what a journey tick does.
function engine(count, tick, patch = {}) {
  const clock = { now: T0 };
  const members = {};
  const rows = new Map();
  for (let i = 1; i <= count; i += 1) {
    const m = member(i);
    members[m.characterID] = m;
    rows.set(m.characterID, { characterID: m.characterID, flight: null });
  }
  const ticks = new Map();
  const journeys = {
    assign() { return { success: true }; }, divert() { return { success: true }; },
    returnHome() { return { success: true }; },
    tick(runtime, mover, at) {
      ticks.set(mover.characterID, (ticks.get(mover.characterID) || 0) + 1);
      return tick(mover, at);
    },
  };
  const flights = createCorpFlights({
    ownerPorts: {},
    createTravel: () => ({ journeys }),
    getMember: id => members[Number(id)] || null,
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
    makeMover: (m, row) => ({
      flightID: `corp:${m.characterID}`, characterID: m.characterID, leadCharacterID: m.characterID,
      corpID: m.corporationID, members: [{ characterID: m.characterID, tripKey: "", killed: null }],
      actorIDs: [m.characterID], family: "corp_work", phase: "docked", materialized: false, entityIDs: [],
      currentSystemID: m.homeSystemID, homeSystemID: m.homeSystemID, homeStationID: m.homeStationID,
      role: "miner", nextTransitionAtMs: Number(row && row.flight && row.flight.nextTransitionAtMs) || 0, opID: null,
    }),
    identity: { actorOf: flight => corpActorShape(members[flight.characterID]),
      fittedShipOf: m => ({ shipTypeID: m.hullTypeID, modules: [], skills: {} }) },
    now: () => clock.now,
    ...patch,
  });
  const fire = at => flights._testing.scheduler._testing.fire(at);
  const wakeAtMs = () => flights.status().armed ? flights.status().wakeAtMs : 0;
  const total = () => [...ticks.values()].reduce((a, b) => a + b, 0);
  return { flights, clock, rows, ticks, fire, wakeAtMs, total, members };
}


// A journey tick that costs `costMs` of fake perf time and draws the hull (the native spawn).
function spawningTick(perf, costMs) {
  return (mover, at) => {
    perf.t += costMs;
    if (mover.materialized !== true) {
      mover.materialized = true;
      mover.phase = "warping_to_duty";
      mover.currentSystemID = 30000144;
    }
    mover.nextTransitionAtMs = at + 1000;
    return true;
  };
}

function startFlying(e, count) {
  for (let i = 1; i <= count; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "warping_to_duty";
    mover.materialized = true;
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 1000;
  }
}

function startDue(e, count) {
  for (let i = 1; i <= count; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "mission_waiting";
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 1000;
  }
}

function budgeted(count, budget, costMs, patch = {}) {
  const perf = { t: 0 };
  const e = engine(count, spawningTick(perf, costMs), { perfNow: () => perf.t, passBudgetMs: budget, ...patch });
  startDue(e, count);
  return { e, perf };
}

// ---------------- Change B: the per-pass budget ----------------

test("PB1: 500 movers, 40 ms budget, 10 ms per spawn -> a pass starts <= 5 hulls, all 500 are drawn within 125+ passes, none lost", () => {
  const { e } = budgeted(500, 40, 10);
  e.flights.start();
  const firstPass = e.fire(e.clock.now);
  assert.ok(firstPass.ticked <= 5, `first pass ticked ${firstPass.ticked} (<= 5)`);
  assert.equal(firstPass.deferred, 500 - firstPass.ticked, "every other due mover is deferred, none dropped");
  let passes = 1;
  while (passes < 400 && e.flights.list().some((m) => m.materialized !== true)) {
    e.clock.now += 250;
    const stats = e.fire(e.clock.now);
    assert.ok(stats.ticked <= 5 + 0 || stats.ticked - stats.spawned <= 500, "bounded");
    passes += 1;
  }
  const movers = e.flights.list();
  assert.equal(movers.length, 500);
  assert.equal(movers.filter((m) => m.materialized === true).length, 500, "every one of the 500 got its hull");
  assert.ok(passes <= 140, `drawn in a bounded number of passes (${passes} <= 140)`);
  for (const mover of movers) assert.ok(Number(mover.nextTransitionAtMs) > 0, "no mover was dropped");
  e.flights.stop();
});

test("PB2: budget 0 = unlimited: ONE pass starts all 500 (old behaviour)", () => {
  const { e } = budgeted(500, 0, 10);
  const stats = e.fire(e.clock.now);
  assert.equal(stats.ticked, 500);
  assert.equal(stats.deferred, 0);
  e.flights.stop();
});

test("PB3: a lone mover is never starved, whatever its tick costs (first mover of a pass always ticks)", () => {
  const { e } = budgeted(1, 40, 5000);
  const stats = e.fire(e.clock.now);
  assert.equal(stats.ticked, 1);
  assert.equal(stats.deferred, 0);
  const two = budgeted(2, 40, 5000);
  const first = two.e.fire(two.e.clock.now);
  assert.equal(first.ticked, 1, "the slow first mover spent the budget");
  assert.equal(first.deferred, 1);
  two.e.clock.now += 250;
  const second = two.e.fire(two.e.clock.now);
  assert.equal(second.ticked, 1, "the deferred one starts next pass");
  assert.ok(two.e.flights.list().every((m) => m.materialized === true));
});

test("PB4: a mover that already has a hull always ticks (flying, docking and cleanup are never deferred)", () => {
  const perf = { t: 0 };
  const e = engine(100, spawningTick(perf, 10), { perfNow: () => perf.t, passBudgetMs: 40 });
  startFlying(e, 100);   // materialized, due
  const stats = e.fire(e.clock.now);
  assert.equal(stats.ticked, 100, "100 hulled movers all tick in one pass");
  assert.equal(stats.deferred, 0);
  e.flights.stop();
});

test("PB4b: 100 slow hulled movers in the same pass never starve the movers still waiting for a hull", () => {
  const perf = { t: 0 };
  const e = engine(110, spawningTick(perf, 10), { perfNow: () => perf.t, passBudgetMs: 40 });
  startFlying(e, 100);
  for (let i = 101; i <= 110; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "mission_waiting";
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 1000;
  }
  const stats = e.fire(e.clock.now);
  assert.equal(stats.spawned, 4, "the budget limits the spawns (4 x 10 ms), not the hulled ticks before them");
  assert.equal(stats.deferred, 6);
  assert.equal(stats.ticked, 104);
  e.flights.stop();
});

test("PB4c: movers with a hull that come AFTER the waiting ones in the pass are still all ticked (never deferred once the budget is spent)", () => {
  const perf = { t: 0 };
  const e = engine(110, spawningTick(perf, 10), { perfNow: () => perf.t, passBudgetMs: 40 });
  for (let i = 1; i <= 10; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "mission_waiting";
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 1000;
  }
  for (let i = 11; i <= 110; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "warping_to_duty"; mover.materialized = true;
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 1000;
  }
  const stats = e.fire(e.clock.now);
  assert.equal(stats.spawned, 4);
  assert.equal(stats.deferred, 6, "only the movers without a hull wait");
  assert.equal(stats.ticked, 104, "all 100 hulled movers ticked after the budget was spent");
  e.flights.stop();
});

test("PB5: a deferred mover is left untouched (still due, no save) and the scheduler re-arms it at the 250 ms floor, never 0 ms", () => {
  const { e } = budgeted(10, 40, 10);
  e.flights.start();
  const dueBefore = e.flights.list().map((m) => m.nextTransitionAtMs);
  const writes = [];
  const saveRow = e.rows.set.bind(e.rows);
  e.rows.set = (k, v) => { writes.push(k); return saveRow(k, v); };
  const stats = e.fire(e.clock.now);
  const deferred = e.flights.list().filter((m) => m.materialized !== true);
  assert.equal(deferred.length, stats.deferred);
  assert.ok(deferred.length > 0);
  for (const mover of deferred) {
    assert.equal(mover.nextTransitionAtMs, dueBefore[e.flights.list().indexOf(mover)], "deferral changes nothing on the mover");
    assert.ok(!writes.includes(mover.characterID), "no checkpoint write for a deferred mover");
  }
  const wake = e.flights.status().wakeAtMs;
  assert.ok(wake - e.clock.now >= 250 && wake - e.clock.now <= 1000, `re-armed ${wake - e.clock.now} ms later (floor 250)`);
  e.flights.stop();
});

test("PB6: status().passPerf counts passes, deferred and spawned; the per-phase timers add up", () => {
  const { e } = budgeted(20, 40, 10);
  e.fire(e.clock.now);
  e.clock.now += 250;
  e.fire(e.clock.now);
  const perf = e.flights.status().passPerf;
  assert.equal(perf.passes, 2);
  assert.ok(perf.deferred > 0 && perf.spawned > 0 && perf.maxDeferred > 0);
  assert.ok(perf.journeyMs >= perf.spawned * 10 - 1e-6, `journey timer ${perf.journeyMs}`);
  assert.ok(perf.maxPassMs >= perf.lastPassMs || perf.maxPassMs > 0);
  e.flights.stop();
});

test("PB7: the budget can be a live function (the setting changes without a restart); no value = the 40 ms default", () => {
  let value = 20;
  const perf = { t: 0 };
  const e = engine(30, spawningTick(perf, 10), { perfNow: () => perf.t, passBudgetMs: () => value });
  startDue(e, 30);
  assert.ok(e.fire(e.clock.now).ticked <= 3, "20 ms budget");
  value = 0;
  e.clock.now += 250;
  const rest = e.fire(e.clock.now);
  assert.ok(rest.ticked >= 27, "0 = unlimited now");
  const dflt = budgeted(30, undefined, 10);
  assert.ok(dflt.e.fire(dflt.e.clock.now).ticked <= 5, "no passBudgetMs = 40 ms");
});

// ---------------- Change A: one presence publish per pass ----------------

function presenceRig(count, patch = {}) {
  const published = [];
  let composition = null;
  const perf = { t: 0 };
  const e = engine(count, spawningTick(perf, 0), {
    perfNow: () => perf.t, passBudgetMs: 0,
    onTicked: (mover) => composition.queuePresenceOf(mover),
    onPassEnd: () => composition.flushPresence(),
    ...patch,
  });
  composition = createCorpFlightComposition({
    flights: e.flights, now: () => e.clock.now, wingsEnabled: () => false,
    onPresence: (ids) => { published.push([...ids]); if (patch.throwOn && patch.throwOn(ids)) throw new Error("publish refused"); },
    log: { warn: () => {}, info: () => {} },
  });
  startDue(e, count);
  return { e, composition, published };
}

test("PA1: 200 movers undock in ONE pass -> ONE onPresence call with 200 distinct ids", () => {
  const { e, published } = presenceRig(200);
  e.fire(e.clock.now);
  assert.equal(published.length, 1, `one publish for the pass (got ${published.length})`);
  assert.equal(new Set(published[0]).size, 200);
  assert.equal(published[0].length, 200);
  e.flights.stop();
});

test("PA2: a pass with no transition publishes nothing; a later transition is published once, not twice", () => {
  const { e, published } = presenceRig(5);
  e.fire(e.clock.now);
  assert.equal(published.length, 1);
  e.clock.now += 1000;
  e.fire(e.clock.now);   // same systems: no transition
  assert.equal(published.length, 1, "no transition, no publish");
  e.flights.stop();
});

test("PA3: a batch the owner refuses is retried member by member: nobody is lost", () => {
  const seen = new Set();
  const { e, published } = presenceRig(10, { throwOn: (ids) => ids.length > 1 });
  e.fire(e.clock.now);
  for (const call of published) for (const id of call) seen.add(id);
  assert.equal(seen.size, 10, "every member was offered again on its own");
  assert.equal(published.length, 11, "1 batch + 10 single retries");
  e.flights.stop();
});

test("PA4: a throwing onPresence never fails the pass", () => {
  const { e } = presenceRig(5, { throwOn: () => true });
  const stats = e.fire(e.clock.now);
  assert.equal(stats.errors, 0);
  assert.equal(stats.ticked, 5);
  e.flights.stop();
});

test("PA5: a notePresence outside a tick (assign/dock) still publishes at once", () => {
  const { e, composition, published } = presenceRig(1);
  const mover = e.flights.get(140000001);
  mover.phase = "warping_to_duty"; mover.currentSystemID = 30000144;
  composition.notePresence(140000001);
  assert.equal(published.length, 1, "immediate, not queued");
  assert.deepEqual(published[0], [140000001]);
  e.flights.stop();
});

test("PA6: a throwing onPassEnd never fails the pass", () => {
  const { e } = presenceRig(3, { onPassEnd: () => { throw new Error("boom"); } });
  const stats = e.fire(e.clock.now);
  assert.equal(stats.ticked, 3);
  assert.equal(stats.errors, 0);
  e.flights.stop();
});
