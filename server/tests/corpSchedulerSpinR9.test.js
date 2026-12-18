"use strict";

// Item 87 fixR9 rows: the corp scheduler must not spin.
//
// Proof run (50 members, proof50): ~6000 journeys.tick/s (about 100 passes/s over 50 movers)
// while members flew AND while every member was docked/no-journey. Causes (RED on f85a855a0):
//   1. corpScheduler.arm(): min(due, now + floor) is a CEILING; a due time in the past re-arms
//      at 0 ms;
//   2. livingMissionJourney keeps `max(now, min(old, now + 1000))` for a materialized leg, so an
//      overdue leg stays due "now" after every tick (no progress, due again at once);
//   3. a journey that ends (returned/lost) leaves the travel's resume() wake (now + 1000) on a
//      docked mover (only dockAt zeroed it); with no journey it falls due and stays due.
//
// Every row simulates a window on a fake clock: the scheduler is driven from its own
// state().wakeAtMs (never wall time), a pass is counted per fire, and a loop that cannot
// advance the clock is stopped by a hard cap (that is how a spin shows RED).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createCorpScheduler } = require("../src/space/npc/ambientTraffic/corp/corpScheduler");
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

// What the real journey does for a materialized leg whose own deadline is already past
// (livingMissionJourney.js: `Math.max(now, Math.min(old, now + 1000))`): the wake stays "now".
function overdueFlyingTick(mover, at) {
  mover.nextTransitionAtMs = Math.max(at, Math.min(mover.nextTransitionAtMs, at + 1000));
  return true;
}

function startFlying(e, count) {
  for (let i = 1; i <= count; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "warping_to_duty";
    mover.materialized = true;
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "outbound", stage: "travel" };
    mover.nextTransitionAtMs = e.clock.now - 30_000;   // the leg's own deadline passed 30 s ago
  }
}

test("R9 row 1: a due time in the past never re-arms at 0 ms (scheduler alone)", () => {
  const clock = { now: T0 };
  const flights = new Map([["a", { nextTransitionAtMs: T0 - 60_000, materialized: false }]]);
  let passes = 0;
  const scheduler = createCorpScheduler({ flights: () => flights, now: () => clock.now, tick: () => { passes += 1; } });
  scheduler.kick();
  const wake = scheduler.state().wakeAtMs;
  assert.ok(wake >= T0 + 250, `a past due time waits at least the 250 ms minimum (wake +${wake - T0} ms)`);
  // A tick that never settles its mover: the old code re-fired with the clock stuck.
  const n = runWindow(clock, at => scheduler._testing.fire(at), () => scheduler.state().wakeAtMs, T0 + 10 * SECOND);
  assert.ok(n <= 41, `a never-settling mover costs <= 4 passes/s over 10 s, not a spin (got ${n} passes)`);
  scheduler.stop();
});

test("R9 row 2: kick(later) never replaces an earlier armed wake", () => {
  const clock = { now: T0 };
  const flights = new Map([["a", { nextTransitionAtMs: T0 + 5000, materialized: false }],
    ["b", { nextTransitionAtMs: T0 + 60_000, materialized: false }]]);
  const scheduler = createCorpScheduler({ flights: () => flights, now: () => clock.now, tick: () => {} });
  scheduler.kick(T0 + 5000);
  scheduler.kick(T0 + 60_000);   // ensure()/assign() of the later mover
  assert.equal(scheduler.state().wakeAtMs, T0 + 5000, "the earlier deadline keeps its wake");
  scheduler.stop();
});

test("R9 row 3: 50 flying members with overdue legs wake ~1/s each, not ~100 passes/s", () => {
  const e = engine(50, overdueFlyingTick);
  startFlying(e, 50);
  e.flights.start();
  const passes = runWindow(e.clock, e.fire, e.wakeAtMs, T0 + 20 * SECOND);
  assert.ok(passes < CAP, `the window must end (a spin hits the ${CAP}-pass cap)`);
  assert.ok(passes <= 22, `passes over 20 s <= one per floor second + 1 (got ${passes})`);
  for (const [id, n] of e.ticks) assert.ok(n <= 22, `member ${id} ticked ${n} times in 20 s (<= 22)`);
  assert.ok(e.total() <= 50 * 22, `total journey ticks bounded (got ${e.total()})`);
  e.flights.stop();
});

test("R9 row 4: CPU bound - passes per sim second stay <= 4 whatever the mover count", () => {
  for (const count of [1, 10, 50]) {
    const e = engine(count, overdueFlyingTick);
    startFlying(e, count);
    e.flights.start();
    const passes = runWindow(e.clock, e.fire, e.wakeAtMs, T0 + 30 * SECOND);
    assert.ok(passes <= 4 * 30 + 1, `${count} movers: ${passes} passes in 30 s (<= 121)`);
    e.flights.stop();
  }
});

test("R9 row 5: a throwing tick does not stay due (no 0 ms retry loop)", () => {
  let thrown = 0;
  const e = engine(1, () => { thrown += 1; throw new Error("boom"); });
  startFlying(e, 1);
  e.flights.start();
  const passes = runWindow(e.clock, e.fire, e.wakeAtMs, T0 + 10 * SECOND);
  assert.ok(passes <= 11, `a throwing mover is retried at the floor (got ${passes} passes, ${thrown} throws)`);
  e.flights.stop();
});

test("R9 row 6: docked/no-journey movers with a stale wake cost one pass, then zero wakes", () => {
  const e = engine(50, () => true);
  for (let i = 1; i <= 50; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.phase = "docked";
    mover.missionJourney = null;
    mover.nextTransitionAtMs = e.clock.now - 60_000;   // the proof's docked/no-journey stage: wake -60 s
  }
  e.flights.start();
  const passes = runWindow(e.clock, e.fire, e.wakeAtMs, T0 + 60 * SECOND);
  assert.ok(passes <= 1, `one settling pass, then nothing (got ${passes})`);
  assert.equal(e.total(), 50, "each docked member ticked once");
  for (const mover of e.flights.list()) assert.equal(mover.nextTransitionAtMs, 0, "idle like dockAt");
  assert.equal(e.flights.status().armed, false, "the scheduler is disarmed: zero wakes while all are docked");
  e.flights.stop();
});

// ---- the real journey: a return that ends docked must leave no wake ---------------------------

const HOME = 30000142;
const HOME_STATION = 60003760;
const AGENT_STATION = 60000002;
function realOwnerPorts() {
  const stations = [
    { itemID: HOME_STATION, kind: "station", position: { x: 0, y: 0, z: 0 }, radius: 0 },
    { itemID: AGENT_STATION, kind: "station", position: { x: 1, y: 0, z: 0 }, radius: 0 },
  ];
  return {
    worldData: { getStaticSceneForSystem: () => stations, getStationByID: () => ({}), getStargatesForSystem: () => [] },
    getSceneAnchor: () => null,
    getSpaceRuntime: () => ({ scenes: new Map() }),
    getGate: (source, target) => (source === target ? null
      : { itemID: 90000000 + Number(target), kind: "stargate", position: { x: 2, y: 0, z: 0 }, radius: 0 }),
    getJourneyPath: (source, target) => [source, target],
    validateJourneyPath: () => true,
    marketTopology: { getShortestPath: (source, target) => [source, target] },
    dangerMap: () => ({ blockedCount: () => 0, isBlocked: () => false }),
    estimate: () => 5000,   // a 5 s leg
    observed: () => false, pinned: () => false, getLiveEntities: () => [], getFlightActors: () => [],
    capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {}, cleanup() {}, cleanupEntity() {},
  };
}

test("R9 row 7: the REAL journey ends a return docked with no wake, and the scheduler goes quiet", () => {
  const clock = { now: T0 };
  const m = member(1);
  const rows = new Map([[m.characterID, { characterID: m.characterID, flight: null }]]);
  const flights = createCorpFlights({
    ownerPorts: realOwnerPorts(), createTravel: createMissionTravel,
    getMember: id => (Number(id) === m.characterID ? m : null),
    readRow: id => rows.get(Number(id)) || null,
    saveRow: row => { rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
    getRoute: () => null,
    identity: { actorOf: () => ({ actorID: m.characterID, pilot: { characterID: m.characterID } }) },
    now: () => clock.now,
  });
  const mover = flights.ensure(m, clock.now);
  mover.routeID = `corp:${m.characterID}`;
  mover.corpRoute = { routeID: `corp:${m.characterID}`, kind: "duty", stationID: HOME_STATION,
    systemID: HOME, systemIDs: [HOME], dutyAnchorID: HOME_STATION, endpointStationIDs: [HOME_STATION, HOME_STATION] };
  const owner = `corp_work:${m.characterID}`;
  assert.equal(flights.assign(m.characterID, { kind: "corp_work", destination: { systemID: HOME, anchorID: AGENT_STATION } },
    clock.now).success, true);
  const fire = at => flights._testing.scheduler._testing.fire(at);
  const wake = () => (flights.status().armed ? flights.status().wakeAtMs : 0);
  runWindow(clock, fire, wake, T0 + 10 * 60_000);
  assert.equal(mover.missionJourney && mover.missionJourney.status, "arrived",
    `the outbound leg arrived (${JSON.stringify({ j: mover.missionJourney, ph: mover.phase, due: mover.nextTransitionAtMs - T0, err: mover.lastError, armed: flights.status() })})`);
  assert.equal(flights.returnHome(m.characterID, owner, clock.now).success, true);
  // Step pass by pass and stop on the pass that ENDS the return: the wake must already be
  // cleared there (a later pass would also zero it, which hides the missing arrival-dock clear).
  for (let guard = 0; guard < 500 && mover.missionJourney; guard += 1) {
    const w = wake();
    if (!(w > 0)) break;
    clock.now = Math.max(clock.now, w);
    fire(clock.now);
  }
  assert.equal(mover.missionJourney, null, "the return ended");
  assert.equal(mover.phase, "docked");
  assert.equal(mover.nextTransitionAtMs, 0, "the journey's own arrival dock clears the wake like dockAt");
  assert.equal(flights.status().armed, false, "no wake is armed for a docked member with no journey");
  const quiet = runWindow(clock, fire, wake, clock.now + 5 * 60_000);
  assert.equal(quiet, 0, "docked/no-journey: zero wakes over 5 minutes");
  flights.stop();
});

test("R9 row 8: a journey that ends berthed clears the wake; a mover still in space keeps it", () => {
  // The fake journey ends like the real one: journey gone, resume() has left now + 1000.
  const e = engine(2, (mover, at) => {
    mover.missionJourney = null;
    mover.phase = mover.characterID === member(1).characterID ? "docked" : "gate_arrival";
    mover.nextTransitionAtMs = at + 1000;
    return true;
  });
  for (let i = 1; i <= 2; i += 1) {
    const mover = e.flights.ensure(member(i), e.clock.now);
    mover.missionJourney = { ownerID: `corp_work:${mover.characterID}`, status: "returning", stage: "travel" };
    mover.phase = "virtual_transit";
    mover.nextTransitionAtMs = e.clock.now + 1000;
  }
  e.clock.now += 1000;
  e.flights.tickOnce(e.clock.now);
  assert.equal(e.flights.get(member(1).characterID).nextTransitionAtMs, 0, "berthed: no wake (like dockAt)");
  assert.equal(e.flights.get(member(2).characterID).nextTransitionAtMs, e.clock.now + 1000, "not berthed: keeps the wake");
  e.flights.stop();
});
