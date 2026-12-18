"use strict";

// Capsuleer option (b), FIND-capsuleer-checkpoints-per-pass s6+s8 (coord ruling v2, 21 Nov 2026).
//
// At 10k pilots the capsuleer stage cost ~28 ms per call, 13-21 % of the LU tick:
// every loss batch and every rejoin forced a whole-state persistState plus a
// durable flush of its own. With a fence port those steps save nothing. Their
// effects are marked dirty as before; the recovery row stays settling/rejoining
// until a later successful persist staged them and the journal took a batch
// after that persist. These tests use the real Living Universe recovery port and
// the real recovery owner over a fake journal: persist() is a successful
// persistState (stages every dirty row, records the journal mark), take() is the
// persistence worker taking a batch (its rows become durable, the epoch moves).

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingCapsuleerRecovery } = require("../src/space/npc/ambientTraffic/livingCapsuleerRecovery");

const INTERVAL_MS = 30_000, CAP_MS = 2 * INTERVAL_MS;
const ids = count => count === 1 ? ["a"] : Array.from({ length: count }, (_, index) => `a${index}`);

function fixture(role = "hauler", count = 1) {
  const buildState = () => {
    const actors = {};
    for (const actorID of ids(count)) {
      actors[actorID] = { actorID, flightID: "f", role, corporationID: 999, pilot: { characterID: 42 },
        homeStationID: 100, homeSystemID: 1, currentSystemID: 3, shipTypeID: 50,
        primaryShipTypeID: 50, stockReservationID: `old-fit:${actorID}`, stockDrawn: true, stockGeneration: 0, losses: 0 };
    }
    const parent = { flightID: "f", routeID: "r", actorIDs: ids(count), family: "patrol", currentSystemID: 3,
      homeSystemID: 1, homeStationID: 100, currentNodeIndex: 1, phase: "virtual_transit", freightJobID: "old-job" };
    return { createdAtMs: 2, actors, flights: { f: parent } };
  };
  let state = buildState();
  // The durable copy of the LU state, and what the last persist staged.
  let durable = structuredClone(state), staged = null;
  const rows = { pilots: {}, holds: {} };
  const calls = { checkpoints: 0, flushes: 0, settled: new Map(), cleanups: 0, logs: [], marks: [] };
  // markActor/markFlight are what make the runtime persist at all (dirty), T3d rule.
  let dirty = false, lastPersistAtMs = 0, flushFails = false;
  const issues = new Map();
  // Process-local, as in the runtime: a restart starts the count again.
  const journal = { count: 0, mark: null, taken: 0, held: false };
  const anchor = (s, id = s * 100) => ({ itemID: id, stationID: id, systemID: s,
    kind: "station", position: { x: s * 1e6, y: 0, z: 0 } });
  const world = { getStationByID: id => id % 100 === 0 && id > 0 ? { stationID: id, solarSystemID: id / 100 } : null,
    getStaticSceneForSystem: s => [anchor(s)], getStargatesForSystem: () => [] };
  const runtime = { scenes: new Map() };
  const d = {
    storage: { list: c => structuredClone(rows[c] || {}),
      put: (c, id, row) => { (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } },
    state: () => state, world, live: () => [], storedHull: () => null, runtime: () => runtime,
    log: { warn: line => calls.logs.push(["WARN", line]), info: line => calls.logs.push(["INFO", line]) },
    preparationMs: () => 1000, stockEnabled: () => true, presenceDirty() {},
    markActor: actor => { dirty = true; calls.marks.push(`actor:${actor.actorID}`); },
    markFlight: flight => { dirty = true; calls.marks.push(`flight:${flight.flightID}`); },
    workplace: () => 200, rendezvous: () => anchor(3),
    // The real ledger settles a fit once per operation; this keeps that count.
    ledger: () => ({ deployments: {
      lose: details => { calls.settled.set(details.operationID, (calls.settled.get(details.operationID) || 0) + 1); return { success: true }; },
      getIssue: (_corp, token) => issues.get(token) } }),
    board(p, stationID) {
      const token = `new:${p.actorID}:${p.stockGeneration}`;
      if (!issues.has(token)) issues.set(token, { actorID: p.actorID, stationID, status: "issued" });
      p.stockDrawn = true; p.stockReservationID = token;
      return { success: true, issueToken: token, shipTypeID: 50 };
    },
    telemetry() {}, clearLostCargo() {},
    checkpoint() { calls.checkpoints++; durable = structuredClone(state); return true; },
    cleanup: f => { calls.cleanups++; f.materialized = false; f.entityIDs = []; },
    transferHull: () => true, holdWork: () => true, releaseWork: () => true,
    fence: {
      staged: () => ({ count: journal.count, mark: journal.mark }),
      epoch: () => journal.taken,
      capMs: () => CAP_MS,
      flush: () => { calls.flushes++; if (flushFails) return false; durable = structuredClone(state); dirty = false; return true; },
    },
    travelPorts: { worldData: world, nativeNpcStore: {}, nativeNpcService: {}, getSpaceRuntime: () => runtime,
      marketTopology: { getShortestPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + Math.sign(t - s) * i) },
      getSceneAnchor: () => null, getLiveEntities: () => [], getGate: (s, t) => ({ ...anchor(s, s * 10 + t), kind: "stargate" }),
      estimate: () => 100, transitMs: () => 50, observed: () => false, pinned: () => false,
      landed: () => true, cleanup: f => { f.materialized = false; f.entityIDs = []; },
      roamingKernel: {}, getState: () => state, markRoaming() {}, getFlightSortieActors: () => Object.values(state.actors) },
  };
  let recovery = createLivingCapsuleerRecovery(d);
  const f = {
    d, calls, journal, rows,
    get recovery() { return recovery; }, get pilot() { return Object.values(state.actors)[0]; }, get durable() { return durable; },
    flushFails: value => { flushFails = value; },
    // The flights pass books its losses in one batch (livingUniverseRuntime runPopulation).
    loseInPass: (nowMs = 0) => recovery.batchLosses(nowMs, () => {
      for (const actor of Object.values(state.actors)) {
        recovery.lose(actor, "physical", { lossID: count === 1 ? "death" : `death:${actor.actorID}`, nowMs, entityID: 7 });
      }
    }),
    persist() { journal.count++; journal.mark = journal.taken; staged = structuredClone(state); dirty = false; },
    // The runtime's closePass: it persists only when something is dirty and the interval has passed.
    idle(nowMs) {
      if (dirty && nowMs - lastPersistAtMs >= INTERVAL_MS) { f.persist(); lastPersistAtMs = nowMs; }
      f.take();
    },
    take() { if (journal.held || !staged) return; journal.taken++; durable = staged; },
    // kill -9: memory is gone; the LU state and the journal come back from what was durable.
    crash() {
      state = structuredClone(durable); staged = null; dirty = false; lastPersistAtMs = 0;
      Object.assign(journal, { count: 0, mark: null, held: false });
      recovery = createLivingCapsuleerRecovery(d); recovery.migrate(0);
    },
    phase: () => Object.values(rows.pilots)[0]?.phase,
    phases: () => Object.values(rows.pilots).map(row => row.phase),
    warnings: () => calls.logs.filter(([level]) => level === "WARN"),
  };
  return f;
}

test("a loss batch and a rejoin make no save of their own; each row moves on after a later persist is durable", () => {
  const f = fixture();
  f.loseInPass(0);
  assert.equal(f.calls.checkpoints, 0, "the loss batch forced no persistState/flush");
  assert.equal(f.phase(), "settling");
  assert.equal(f.pilot.losses, 1, "the loss effects are applied at once, only the row waits");

  f.recovery.tick(1000);
  assert.equal(f.phase(), "settling", "no persist yet: the row waits");
  assert.equal(f.recovery.status().fence.pending, 1);

  f.persist(); f.take();
  f.recovery.tick(2000);
  // Settled, boarded at home, and rejoined in memory; the rejoin's row waits in turn.
  assert.equal(f.pilot.capsuleerRejoinedLossID, "death");
  assert.equal(f.phase(), "rejoining");
  assert.equal(f.calls.checkpoints, 0, "the rejoin forced no persistState/flush");

  f.recovery.tick(3000);
  assert.equal(f.phase(), "rejoining", "the rejoin's effects are not durable yet");
  f.persist(); f.take();
  f.recovery.tick(4000);
  assert.equal(f.phase(), "complete");
  assert.equal(f.calls.checkpoints, 0);
  assert.equal(f.calls.flushes, 0, "no fallback in the normal case");
  assert.equal(f.calls.settled.get("death"), 1, "the old fit settled once");
  assert.equal(f.calls.cleanups, 1, "the rejoin's effects ran once");
  assert.deepEqual(f.recovery.status().fence, { pending: 0, waits: 2, fallbacks: 0 });
  assert.deepEqual(f.warnings(), [], "a waiting row is not reported as an error");
});

test("only a persist after the effects counts, and only once the journal has taken a batch after it", () => {
  const f = fixture();
  f.persist(); f.take();                  // an earlier persist, fully durable
  f.loseInPass(0);
  f.take();                               // the worker takes a batch, but nothing staged the effects since
  f.recovery.tick(1000);
  assert.equal(f.phase(), "settling", "the epoch moved without a persist of these effects");

  f.journal.held = true;                  // a held/suspended table flush
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.equal(f.phase(), "settling", "staged but not in the journal: still waiting");

  f.journal.held = false; f.take();
  f.recovery.tick(3000);
  assert.notEqual(f.phase(), "settling");
  assert.equal(f.calls.checkpoints, 0);
});

test("a row waiting past the cap saves once synchronously and moves on, counted as a fallback", () => {
  const f = fixture();
  f.loseInPass(0);
  f.recovery.tick(CAP_MS - 1000);
  assert.equal(f.phase(), "settling");
  assert.equal(f.calls.flushes, 0);
  f.recovery.tick(CAP_MS);
  assert.notEqual(f.phase(), "settling");
  assert.equal(f.calls.flushes, 1, "one synchronous fallback, not one per visit");
  assert.equal(f.durable.actors.a.losses, 1, "the fallback made the loss effects durable");
  assert.equal(f.recovery.status().fence.fallbacks, 1);
});

test("a crash before the effects are durable replays the loss once and takes a fresh token", () => {
  const f = fixture();
  f.loseInPass(0);
  f.crash();
  assert.equal(f.pilot.losses, 0, "the effects were never durable");
  f.recovery.tick(1000);                  // replay: settle + effects again, a new batch, a new token
  assert.equal(f.pilot.losses, 1);
  assert.equal(f.phase(), "settling");
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.notEqual(f.phase(), "settling");
  assert.equal(f.pilot.losses, 1, "booked once after the replay");
  assert.equal(f.calls.checkpoints, 0);
});

test("a pending row reloaded after a crash with durable effects is replayed once, neither stuck nor advanced at once", () => {
  const f = fixture();
  // A long-running process: its staged count is far above what a new process starts with.
  for (let index = 0; index < 5; index++) { f.persist(); f.take(); }
  f.loseInPass(0);
  f.persist(); f.take();                  // effects durable; the row has not advanced yet
  f.crash();
  assert.equal(f.pilot.losses, 1);
  assert.equal(f.phase(), "settling");
  f.recovery.tick(1000);
  assert.equal(f.phase(), "settling", "the old token is gone: a fresh one waits for this process's persist");
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.notEqual(f.phase(), "settling");
  assert.equal(f.pilot.losses, 1, "the replay booked nothing twice");
  assert.equal(f.calls.flushes, 0, "not left to the cap");
});

test("a crash after a rejoin's effects are durable completes the rejoin once after reload", () => {
  const f = fixture();
  f.loseInPass(0);
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.equal(f.phase(), "rejoining");
  f.persist(); f.take();                  // the rejoin's effects are durable, the row is not complete
  f.crash();
  assert.equal(f.pilot.capsuleerRejoinedLossID, "death");
  f.recovery.tick(3000);
  assert.equal(f.phase(), "rejoining", "replayed to its durability step with a fresh token");
  f.persist(); f.take();
  f.recovery.tick(4000);
  assert.equal(f.phase(), "complete");
  assert.equal(f.calls.cleanups, 1, "the rejoin's effects did not run twice");
  assert.equal(f.calls.checkpoints, 0);
});

test("five rows past the cap share one synchronous fallback; a failed one restarts every row's cap", () => {
  const f = fixture("hauler", 5);
  f.loseInPass(0);
  assert.deepEqual(f.phases(), Array(5).fill("settling"));
  f.flushFails(true);
  f.recovery.tick(CAP_MS);
  assert.equal(f.calls.flushes, 1, "one fallback attempt for the whole pass, not one per row");
  assert.deepEqual(f.phases(), Array(5).fill("settling"));
  f.recovery.tick(CAP_MS + 1000);
  assert.equal(f.calls.flushes, 1, "the failure restarted every row's cap");
  f.flushFails(false);
  f.recovery.tick(2 * CAP_MS);
  assert.equal(f.calls.flushes, 2, "one landed fallback releases every row opened before it");
  assert.ok(f.phases().every(phase => phase !== "settling"));
  assert.equal(f.recovery.status().fence.fallbacks, 1);
});

test("the loss and the rejoin mark the pilot and its flight dirty, which is what a later persist carries", () => {
  const f = fixture();
  f.loseInPass(0);
  assert.ok(f.calls.marks.includes("actor:a"), "settleLoss/afterLoss mark the pilot");
  assert.ok(f.calls.marks.includes("flight:f"), "afterLoss marks the lost pilot's flight");
  f.persist(); f.take();
  f.calls.marks.length = 0;
  f.recovery.tick(2000);
  assert.equal(f.phase(), "rejoining");
  assert.ok(f.calls.marks.includes("actor:a"), "the rejoin marks the pilot");
  assert.ok(f.calls.marks.includes("flight:f"), "the rejoin marks the flight it rejoins");
});

test("in an idle world the interval persist carries the loss and the rejoin, within two intervals, with no fallback", () => {
  const f = fixture();
  f.loseInPass(0);
  let settledAtMs = null;
  for (let nowMs = 1000; nowMs <= 4 * CAP_MS && f.phase() !== "complete"; nowMs += 1000) {
    f.idle(nowMs); f.recovery.tick(nowMs);
    if (settledAtMs === null && f.phase() !== "settling") settledAtMs = nowMs;
  }
  assert.equal(f.phase(), "complete");
  assert.ok(settledAtMs <= CAP_MS, `the loss row moved on within two intervals (at ${settledAtMs} ms)`);
  assert.equal(f.calls.flushes, 0, "no fallback: the interval persist carried both steps");
  assert.equal(f.calls.checkpoints, 0);
});

test("after a reload in a quiet world a replayed rejoin marks its pilot, so the interval persist completes it", () => {
  const f = fixture();
  f.loseInPass(0);
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.equal(f.phase(), "rejoining");
  f.persist(); f.take();
  f.crash();
  // completeStartup saves after capsuleers.migrate (its "persist" stage), so the
  // marks migrate's restore made are spent and the world starts clean.
  f.persist(); f.take();
  assert.equal(f.phase(), "rejoining");
  for (let nowMs = 3000; nowMs <= 3000 + CAP_MS && f.phase() !== "complete"; nowMs += 1000) {
    f.idle(nowMs); f.recovery.tick(nowMs);
  }
  assert.equal(f.phase(), "complete");
  assert.equal(f.calls.flushes, 0, "the replay's own mark made the world dirty: no wait to the cap");
  assert.equal(f.calls.cleanups, 1);
});

// b30 gate run 3 slow red (gasHarvestingNativeWorld): rejoin() wakes the wing's group recovery when it applies the
// effects, but with the fence the row is still 'rejoining' then, so the pilot is not crew yet and the group sleeps to
// its cancel time (1 h). The fenced completion wakes the group again, now with the pilot as crew.
test("b30: the wing's group is woken again when the fenced rejoin completes, with the pilot back as crew", () => {
  const f = fixture();
  const wakes = [];
  f.d.rejoined = (flight, now) => wakes.push({ flightID: flight.flightID, now, crew: !f.pilot.capsuleerRecovery });
  f.loseInPass(0);
  f.persist(); f.take();
  f.recovery.tick(2000);
  assert.equal(f.phase(), "rejoining");
  assert.deepEqual(wakes, [{ flightID: "f", now: 2000, crew: false }], "rejoin() wakes it while the pilot still recovers");
  f.persist(); f.take();
  f.recovery.tick(4000);
  assert.equal(f.phase(), "complete");
  assert.deepEqual(wakes, [{ flightID: "f", now: 2000, crew: false }, { flightID: "f", now: 4000, crew: true }],
    "the fenced completion wakes the group again, once, with the pilot as crew");
});
