"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCapsuleerRecovery } = require("../src/_secondary/capsuleerRecovery");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

function fixture(seeds = [], overrides = {}) {
  let monotonicMs = 0;
  const rows = { pilots: {}, holds: {} }, summaries = [], errors = [], visits = [];
  for (const [id, phase, nextWakeAtMs = 0] of seeds) rows.pilots[id] = { id, ownerPilotID: id, version: 1,
    lossID: `loss:${id}`, phase, nextWakeAtMs, readyAtMs: 200_000, homeStationID: 100, homeSystemID: 1,
    currentSystemID: 1, policy: "rejoin", continuation: {} };
  const storage = { list: collection => structuredClone(rows[collection]), put(collection, id, row) {
    rows[collection][id] = structuredClone(row); return structuredClone(row);
  } };
  const ports = { storage, key: pilot => pilot.actorID, pilot: id => ({ actorID: id }),
    home: () => ({ stationID: 100, systemID: 1 }), preparationMs: () => 1000,
    project() {}, settleLoss: () => true, afterLoss: () => true,
    board: () => ({ success: true, issueToken: "fit" }),
    travel: (_pilot, row, nowMs) => { visits.push(row.id); return { success: true, arrived: false, nextWakeAtMs: nowMs + 1000 }; },
    rejoin: () => true, holdWork: () => true, releaseWork: () => true,
    diagnosticClock: () => monotonicMs, summary: stats => summaries.push(stats), error: error => errors.push(error),
    ...overrides };
  const recovery = createCapsuleerRecovery(ports);
  return { recovery, rows, storage, ports, summaries, errors, visits,
    clock: () => monotonicMs, spend: ms => { monotonicMs += ms; } };
}

test("queue summaries measure the window and snapshot actual due phases without changing records", () => {
  const f = fixture([["a", "rejoining"], ["b", "settling"], ["c", "travelling"], ["d", "boarding"],
    ["e", "home"], ["f", "settling"], ["g", "travelling"], ["future", "home", 1_000_000], ["old", "complete"]]);
  f.rows.holds.task = { id: "task", version: 1, phase: "held", nextWakeAtMs: 30_000, holdUntilMs: 30_000 };
  f.ports.rejoin = () => { f.spend(7); return f.recovery.measureCheckpoint(() => { f.spend(13); return true; }, 0); };
  f.ports.afterLoss = () => { f.spend(2); return f.recovery.measureCheckpoint(() => { f.spend(7); return true; }, 60_000); };
  f.ports.travel = () => { f.spend(5); return { success: true, arrived: false, nextWakeAtMs: 61_000 }; };
  assert.equal(f.recovery.tick(0, { limit: 1, clock: f.clock }).visited, 1);
  assert.deepEqual(f.summaries, []);
  assert.equal(f.recovery.tick(60_000, { limit: 2, budgetMs: 100, clock: f.clock }).visited, 2);
  assert.equal(f.summaries.length, 1);
  assert.deepEqual(f.summaries[0], { passes: 2, visits: 3, visitsPerPassMax: 2, visitMs: 34, visitMsMax: 20,
    checkpointVisits: 2, checkpointVisitsMs: 29, checkpointCalls: 2, checkpointMs: 20, checkpointFailures: 0,
    windowMs: 60_000, visitsPerPassAvg: 1.5, visitMsAvg: 34 / 3, queued: 8, overdue: 5, oldestOverdueMs: 60_000,
    due: { travelling: 1, boarding: 1, home: 1, settling: 1, migrating: 0, rejoining: 0, hold: 1, retry: 0, other: 0 } });
  const before = structuredClone(f.rows);
  for (let now = 61_000; now < 120_000; now += 1000) f.recovery.tick(now, { limit: 0, clock: f.clock });
  assert.equal(f.summaries.length, 1, "a persistent backlog logs at most once per sixty seconds");
  assert.deepEqual(f.rows, before, "diagnostic snapshots never save or reschedule");
  f.recovery.tick(120_000, { limit: 0, clock: f.clock });
  assert.equal(f.summaries.length, 2);
  assert.equal(f.summaries[1].passes, 60);
  assert.equal(f.summaries[1].visits, 0, "the previous window's visits are discarded");
  assert.equal(f.summaries[1].checkpointMs, 0);
  assert.equal(f.summaries[1].visitMsAvg, 0);
  assert.deepEqual(f.rows, before);
});

test("a slow visit still exhausts the original budget after one row and old home deadlines precede re-woken travel", () => {
  const f = fixture([["a", "travelling"], ["b", "home", 100], ["c", "home", 100]]);
  f.rows.pilots.b.readyAtMs = 0; f.rows.pilots.c.readyAtMs = 0;
  const travel = f.ports.travel;
  f.ports.travel = (...args) => { f.spend(20); return travel(...args); };
  let budgetReads = 0;
  const options = { budgetMs: 8, clock: () => { budgetReads++; return f.clock(); } };
  for (const now of [1000, 2000, 3000]) assert.equal(f.recovery.tick(now, options).visited, 1);
  assert.equal(budgetReads, 6, "timing diagnostics never read the scheduler's injected clock");
  assert.deepEqual(f.visits, ["a", "b", "c"], "travellers do not overtake older queued boarding work");
  f.recovery.tick(61_000, { ...options, limit: 0 });
  assert.equal(budgetReads, 7);
  assert.equal(f.summaries[0].visitsPerPassMax, 1);
  assert.equal(f.summaries[0].visitsPerPassAvg, 0.75);
  assert.equal(f.summaries[0].visitMsAvg, 20);
  assert.equal(f.summaries[0].visitMsMax, 20);
  assert.equal(f.summaries[0].due.travelling, 3);
});

test("checkpoint attempts include refusals and throws while preserving their results and errors", () => {
  const f = fixture([["a", "settling"], ["z", "home"]]);
  const marker = Error("FENCE_THROWN"); let throwing = false;
  f.ports.afterLoss = () => f.recovery.measureCheckpoint(() => {
    f.spend(12); if (throwing) throw marker; return false;
  });
  f.recovery.tick(0, { limit: 1, clock: f.clock });
  throwing = true; f.recovery.wake({ actorID: "a" }, 0);
  f.recovery.tick(60_000, { limit: 1, clock: f.clock });
  assert.equal(f.errors[1], marker, "the original checkpoint exception reaches recovery unchanged");
  assert.equal(f.recovery.get({ actorID: "a" }).blocker, "FENCE_THROWN");
  assert.equal(f.summaries[0].checkpointVisits, 2);
  assert.equal(f.summaries[0].checkpointVisitsMs, 24);
  assert.equal(f.summaries[0].checkpointCalls, 2);
  assert.equal(f.summaries[0].checkpointMs, 24);
  assert.equal(f.summaries[0].checkpointFailures, 2);
  const result = {};
  assert.equal(f.recovery.measureCheckpoint(now => { assert.equal(now, 123); f.spend(100); return result; }, 123), result);
  assert.throws(() => f.recovery.measureCheckpoint(() => { throw marker; }), error => error === marker);
  f.recovery.tick(120_000, { limit: 0, clock: f.clock });
  assert.equal(f.summaries[1].checkpointCalls, 0, "fences outside a queue visit are not attributed to the queue");
});

test("nested checkpoint time is counted once and a visit with several fences counts once", () => {
  const f = fixture([["a", "rejoining"], ["z", "home"]]);
  f.ports.rejoin = () => {
    f.recovery.measureCheckpoint(() => {
      f.spend(2); f.recovery.measureCheckpoint(() => { f.spend(3); return true; }); f.spend(5); return true;
    });
    return f.recovery.measureCheckpoint(() => { f.spend(7); return true; });
  };
  f.recovery.tick(0, { limit: 1, clock: f.clock });
  f.recovery.tick(60_000, { limit: 0, clock: f.clock });
  assert.equal(f.summaries[0].checkpointVisits, 1);
  assert.equal(f.summaries[0].checkpointCalls, 3);
  assert.equal(f.summaries[0].checkpointMs, 17);
  assert.equal(f.summaries[0].visitMs, 17);
});

test("retry operations retain their checkpoint timing and frozen intent time", () => {
  const f = fixture(); const put = f.storage.put; let failing = true;
  f.storage.put = (...args) => { if (failing) throw Object.assign(Error("busy"), { code: "SQLITE_BUSY" }); return put(...args); };
  const seen = [];
  f.ports.afterLoss = (_pilot, _row, now) => f.recovery.measureCheckpoint(at => { seen.push(at); f.spend(11); return true; }, now);
  assert.equal(f.recovery.lose({ actorID: "a" }, { confirmed: true, lossID: "a", nowMs: 0 }).success, false);
  failing = false;
  f.recovery.tick(30_000, { limit: 1, clock: f.clock });
  f.recovery.tick(90_000, { limit: 0, clock: f.clock });
  assert.deepEqual(seen, [0]);
  assert.equal(f.summaries[0].checkpointVisits, 1);
  assert.equal(f.summaries[0].checkpointMs, 11);
  assert.equal(f.summaries[0].due.home, 1);
  assert.equal(f.recovery.get({ actorID: "a" }).nextWakeAtMs, 1000);
});

test("summaries stay silent for idle, future, exactly due and normally completed queues", () => {
  for (const seeds of [[], [["a", "home", 120_000]], [["a", "home", 60_000]], [["a", "rejoining"]]]) {
    const f = fixture(seeds);
    f.recovery.tick(0, { limit: 1, clock: f.clock });
    f.recovery.tick(60_000, { limit: 0, clock: f.clock });
    assert.deepEqual(f.summaries, [], JSON.stringify(seeds));
    f.recovery.tick(120_000, { clock: f.clock });
    assert.deepEqual(f.summaries, [], "ordinary work drains before observing the queue");
  }
});

test("clear discards window counters and no due-queue walk happens between windows", t => {
  const f = fixture([["a", "home"]]);
  let scans = 0;
  const scan = DeadlineQueue.prototype.forEachDue;
  t.mock.method(DeadlineQueue.prototype, "forEachDue", function (...args) { scans++; return scan.apply(this, args); });
  f.recovery.tick(0, { limit: 0 });
  for (let now = 1000; now < 60_000; now += 1000) f.recovery.tick(now, { limit: 0 });
  assert.equal(scans, 0);
  f.recovery.clear(); f.recovery.tick(60_000, { limit: 0 });
  assert.equal(scans, 0);
  f.recovery.tick(120_000, { limit: 0 });
  assert.equal(scans, 1); assert.equal(f.summaries.length, 1);
  assert.equal(f.summaries[0].passes, 2, "the old owner's passes were discarded");
});

test("an owner without a summary port does no timing or summary reads", () => {
  const f = fixture([["a", "rejoining"]], { summary: undefined, diagnosticClock() { throw Error("DIAGNOSTIC_READ"); } });
  f.ports.rejoin = () => f.recovery.measureCheckpoint(() => true);
  assert.equal(f.recovery.tick(0, { clock: () => 0 }).visited, 1);
  f.recovery.tick(60_000, { clock: () => 0 });
  assert.deepEqual(f.summaries, []);
});
