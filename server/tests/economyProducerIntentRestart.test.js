"use strict";
// #438 step 1: a producer re-offer after a RESTART must reuse the event already in the source journal
// (no LEE-2 next to LEE-1). Synthetic memory journal shared by two runtimes; no world/market DB.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const A = "../src/space/npc/ambientTraffic/";
const held = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };

function boot(journal, publish, flush, epoch) {
  let flushImpl = flush || (() => (publish.result.success ? { success: true } : publish.result.pending ? held : publish.result));
  const base = require(A + "livingEconomyState");
  const store = Object.create(base);
  store.writeState = () => ({ success: true });
  store.flushDurably = () => ({ success: true });
  store.appendSourceEvent = (event, options) => {
    journal.events.push(JSON.parse(JSON.stringify(event))); journal.nextEventNumber = options.nextEventNumber;
    return { success: true };
  };
  store.readSourceJournal = () => ({ exists: true, sourceEpochMs: journal.epoch || 100, nextEventNumber: journal.nextEventNumber,
    events: journal.events.map(e => ({ ...e })), repaired: false });
  store.replaceSourceJournal = () => ({ success: true });
  store.clearSourceEventIntent = id => { const row = journal.events.find(e => e.eventID === id); if (row) delete row.producerKey; return { success: true }; };
  store.flushSourceJournalDurably = options => flushImpl(options || {});
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore: store,
    config: { ...require("../src/config"), xEveEnabled: true },
    xEveEventBridge: { publishLivingUniverseEvent: (_event, options) => (options && options.reconciling && publish.replay ? publish.replay : publish.result), isLivingEconomyEventObserved: () => publish.observed === true, reportLivingEconomyDurabilityFailure() {},
      getStatus: () => ({ productionPaused: publish.paused === true }) },
    log: { info() {}, debug() {}, warn() {}, error() {} } });
  const state = base.buildDefaultState(); state.createdAtMs = epoch || journal.epoch || 100;
  runtime._testing.setRuntimeStateForTest(state, 100);
  return { runtime, add: runtime._testing.buildPulsePort().addEvent, setFlush: fn => { flushImpl = fn; } };
}
// One COMPLETED economy pulse (S1e ages orphans in these, not in ms). A no-op before the pulse-seq change, so the
// rows below fail on their ID assertions there, not on a missing hook.
const pulse = (f, nowMs) => f.runtime._testing.completeEconomyPulse?.(nowMs);

test("438 restart: a re-offer of a pending job event reuses the journalled eventID (one row, same ID)", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const first = boot(journal, publish);
  assert.throws(() => first.add("output", { jobID: "frozen-factory" }, { quantity: 3 }, 100), e => e.pending);
  assert.deepEqual(journal.events.map(e => e.eventID), ["LEE-00000001"], "the source journal committed the event");
  // Restart: a fresh runtime reads the same journal, then the producer re-offers the same job/kind/details/time.
  publish.result = { success: true };
  const second = boot(journal, publish);
  second.runtime._testing.reconcileSourceJournal(100);
  const again = second.add("output", { jobID: "frozen-factory" }, { quantity: 3 }, 100);
  assert.equal(again.eventID, "LEE-00000001", "same identity after restart");
  assert.deepEqual(journal.events.map(e => e.eventID), ["LEE-00000001"], "no LEE-00000002 appended");
});

test("438 ack and hard failure clear the intent: a later identical offer is a NEW event, the row keeps no key", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: { success: true } };
  const cleared = [];
  const f = boot(journal, publish);
  const first = f.add("output", { jobID: "j" }, { quantity: 3 }, 100);
  assert.equal(first.producerKey, undefined, "acked event carries no producer key");
  assert.equal(f.add("output", { jobID: "j" }, { quantity: 3 }, 100).eventID, "LEE-00000002", "acked identity is not reused");
  // hard failure releases too
  publish.result = { success: false, errorMsg: "SQLITE_IOERR" };
  assert.throws(() => f.add("output", { jobID: "k" }, { quantity: 1 }, 100));
  publish.result = { success: true };
  assert.equal(f.add("output", { jobID: "k" }, { quantity: 1 }, 100).eventID, "LEE-00000004", "a hard failure releases the intent");
  assert.deepEqual(cleared, []);
});

test("438 restart reuse is bounded by what the journal still marks pending; acked rows (no key) are never reused", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const first = boot(journal, publish);
  for (let n = 0; n < 3; n++) assert.throws(() => first.add("output", { jobID: "job" + n }, { quantity: n }, 100), e => e.pending);
  // one row acked in the journal (key removed), two still pending
  delete journal.events[0].producerKey;
  publish.result = { success: true };
  const second = boot(journal, publish);
  second.runtime._testing.reconcileSourceJournal(100);
  assert.equal(second.add("output", { jobID: "job0" }, { quantity: 0 }, 100).eventID, "LEE-00000004", "acked row: new event");
  assert.equal(second.add("output", { jobID: "job1" }, { quantity: 1 }, 100).eventID, "LEE-00000002", "pending row: same id");
  assert.equal(second.add("output", { jobID: "job2" }, { quantity: 2 }, 100).eventID, "LEE-00000003");
  assert.ok(journal.events.every(e => e.producerKey === undefined || /^[0-9a-f]{40}$/.test(e.producerKey)), "key is a 40-char hash");
});

test("438 the producer key never reaches the sinks: the ingest payload has no producerKey", () => {
  const bridge = require("../src/services/xEve/xEveEventBridge");
  const request = bridge._testing.buildLivingEconomyIngestRequest({ eventID: "LEE-00000001", kind: "output", occurredAtMs: 1, jobID: "j", producerKey: "a".repeat(40) }, 100);
  if (request) assert.equal(request.payload.producerKey, undefined);
  else assert.fail("buildLivingEconomyIngestRequest not exported");
});

test("438 real source journal store: appendSourceEvent keeps the producerKey on the row, clearSourceEventIntent removes only that member", () => {
  const store = require(A + "livingEconomyState");
  const state = store.buildDefaultState(); state.createdAtMs = 100;
  assert.equal(store.replaceSourceJournal({ createdAtMs: 100, events: [], nextEventNumber: 1 }, { durable: false, nowMs: 100 }).success, true);
  const event = { eventID: "LEE-00000001", kind: "output", jobID: "j", occurredAtMs: 100, producerKey: "b".repeat(40) };
  assert.equal(store.appendSourceEvent(event, { sourceEpochMs: 100, nextEventNumber: 2, nowMs: 100 }).success, true);
  assert.equal(store.readSourceJournal({ strict: true }).events[0].producerKey, "b".repeat(40), "same batch, row carries the key");
  assert.equal(store.clearSourceEventIntent("LEE-00000001").success, true);
  const row = store.readSourceJournal({ strict: true }).events[0];
  assert.equal(row.producerKey, undefined); assert.equal(row.jobID, "j", "the rest of the row stays");
  assert.equal(store.clearSourceEventIntent("LEE-00000001").success, true, "idempotent");
  assert.equal(store.clearSourceEventIntent("bogus").success, false);
});

test("438 S2 mixed held worker: owned job events add no synchronous wait, all go pending, resume with the same IDs, 0 errors", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const seen = [];
  const f = boot(journal, publish, options => {
    seen.push(options);
    // A held worker: a foreground flush sits out the 5 s fence; a queued one answers pending at once (shared 250 ms bucket).
    return options.background === false ? { ...held, waitedMs: 5000 } : { ...held, waitedMs: 0 };
  });
  const first = [];
  for (let n = 0; n < 10; n++) {
    assert.throws(() => f.add("output", { jobID: "job" + n }, { quantity: n }, 100), e => { first.push(e); return e.pending === true; });
  }
  assert.equal(first.length, 10, "all pending");
  assert.ok(seen.length >= 10 && seen.every(o => o.background === true), "no foreground (5 s) flush for owned identities");
  assert.ok(first.every(e => !e.xEveProductionPaused), "pending is not a production pause / error");
  publish.result = { success: true };
  f.setFlush(() => ({ success: true }));
  const ids = [];
  for (let n = 0; n < 10; n++) ids.push(f.add("output", { jobID: "job" + n }, { quantity: n }, 100).eventID);
  assert.deepEqual(ids, Array.from({ length: 10 }, (_, n) => "LEE-" + String(n + 1).padStart(8, "0")), "resume: same IDs, no double effect");
});

// #452 coordinator Q1: the key is (epoch, kind, job, details), so equal-looking events collide only while the first is
// still PENDING (an unresolved offer cannot be told from its own re-offer); once acked the identity is released.
test("438 Q1 two identical-looking distinct events after an ack get two IDs and two journal rows", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: { success: true } };
  const f = boot(journal, publish);
  const a = f.add("payout", { jobID: "j1" }, { quantity: 5 }, 100), b = f.add("payout", { jobID: "j1" }, { quantity: 5 }, 100);
  assert.deepEqual([a.eventID, b.eventID], ["LEE-00000001", "LEE-00000002"]);
  assert.equal(journal.events.length, 2, "two effects, nothing dropped");
});
test("438 Q1 events that differ in details are distinct even while pending", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish);
  assert.throws(() => f.add("payout", { jobID: "j1" }, { quantity: 5 }, 100), e => e.pending);
  assert.throws(() => f.add("payout", { jobID: "j1" }, { quantity: 6 }, 100), e => e.pending);
  assert.deepEqual(journal.events.map(e => e.eventID), ["LEE-00000001", "LEE-00000002"]);
});
test("438 Q1 pinned limit: an identical offer while the first is still pending is its re-offer (same ID)", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish);
  assert.throws(() => f.add("payout", { jobID: "j1" }, { quantity: 5 }, 100), e => e.pending);
  assert.throws(() => f.add("payout", { jobID: "j1" }, { quantity: 5 }, 100), e => e.pending);
  assert.equal(journal.events.length, 1, "one row: a pending offer and its retry are the same event");
});
// Q2: the epoch is the economy state's createdAtMs, persisted with the state and equal to the journal's sourceEpochMs.
test("438 Q2 the epoch is read from the persisted journal on both sides of the restart; a new epoch never matches", () => {
  const journal = { events: [], nextEventNumber: 1, epoch: 4242 }, publish = { result: held };
  const first = boot(journal, publish);
  assert.throws(() => first.add("output", { jobID: "frozen" }, { quantity: 3 }, 100), e => e.pending);
  publish.result = { success: true };
  const second = boot(journal, publish); // state.createdAtMs comes from journal.epoch, not a literal
  second.runtime._testing.reconcileSourceJournal(100);
  assert.equal(second.add("output", { jobID: "frozen" }, { quantity: 3 }, 300).occurredAtMs, 100, "same epoch: the journalled event is reused");
  const fresh = { events: journal.events.map(e => ({ ...e })), nextEventNumber: journal.nextEventNumber, epoch: 4242 };
  const other = boot(fresh, publish, undefined, 9999); // a NEW world epoch
  other.runtime._testing.reconcileSourceJournal(100);
  assert.equal(other.add("output", { jobID: "frozen" }, { quantity: 3 }, 300).occurredAtMs, 300, "different epoch: never reuses");
});

// Load-hardening (#457): this row asserted the WORST of 500 single-call wall times < 50 ms, so one preemption or GC
// pause in a loaded lane failed it (64 ms seen) although the call never waits. What it protects is "no synchronous
// wait on an ack, the delete rides the normal flush": that is now counted directly. Every synchronous fence and
// worker wait is spied during the acks and must be 0 (a sync flush or a worker wait on an ack fails on any host).
// Wall time stays reported; the bar moves from the max to the median, which a stall would still move (every ack
// would pay it) but one scheduler hiccup cannot.
test("438 per-ack cost: clearSourceEventIntent is an in-memory path delete queued with the normal flush (max ms per ack reported)", t => {
  const store = require(A + "livingEconomyState");
  const gameStore = require("../src/gameStore"), worker = require("../src/gameStore/persistenceWorker");
  assert.equal(store.replaceSourceJournal({ createdAtMs: 100, events: [], nextEventNumber: 1 }, { durable: false, nowMs: 100 }).success, true);
  let max = 0, total = 0, acking = false;
  const syncWaits = { flushTableSync: 0, flushAllSync: 0, waitDirect: 0, flushTableAsync: 0 };
  for (const [owner, name] of [[gameStore, "flushTableSync"], [gameStore, "flushAllSync"], [gameStore, "flushTableAsync"], [worker, "waitDirect"]]) {
    const real = owner[name];
    t.mock.method(owner, name, (...args) => { if (acking) syncWaits[name]++; return real.apply(owner, args); });
  }
  const N = 500, perAck = [];
  for (let n = 1; n <= N; n++) {
    const id = "LEE-" + String(n).padStart(8, "0");
    assert.equal(store.appendSourceEvent({ eventID: id, kind: "output", jobID: "j", occurredAtMs: 100, producerKey: "c".repeat(40) },
      { sourceEpochMs: 100, nextEventNumber: n + 1, nowMs: 100 }).success, true);
    acking = true;
    const start = process.hrtime.bigint();
    const result = store.clearSourceEventIntent(id);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    acking = false;
    assert.equal(result.success, true); max = Math.max(max, ms); total += ms; perAck.push(ms);
  }
  const medianMs = [...perAck].sort((a, b) => a - b)[N >> 1];
  t.diagnostic(JSON.stringify({ row: "per-ack-clear", acks: N, maxMs: +max.toFixed(3), meanMs: +(total / N).toFixed(4),
    medianMs: +medianMs.toFixed(4), syncWaits }));
  assert.deepEqual(syncWaits, { flushTableSync: 0, flushAllSync: 0, waitDirect: 0, flushTableAsync: 0 },
    "no synchronous wait and no flush of its own on an ack: the delete is queued with the normal flush");
  assert.ok(medianMs < 5, "an ack is an in-memory delete: median " + medianMs + " ms (max " + max + " ms reported)");
});

test("438 S1d occurrence token: a repeatable kind with identical details gets one ID per occurrence, the same ID for its re-offer", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish);
  const offer = occurrence => f.add("freight_route_recovered", { jobID: "j1" }, { reason: "rebound" }, 100, occurrence);
  assert.throws(() => offer(1), e => e.pending);
  assert.throws(() => offer(2), e => e.pending);
  assert.throws(() => offer(1), e => e.pending);
  assert.deepEqual(journal.events.map(e => e.eventID), ["LEE-00000001", "LEE-00000002"], "occurrence 1 retried = same event; occurrence 2 = its own");
  assert.equal(journal.events.every(e => e.occurrence === undefined), true, "the token is never part of the event");
});

test("438 S1e orphaned pending offers drain at RUNTIME once the row is durable AND the kernel acknowledged it; no restart needed", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  let durable = false;
  const f = boot(journal, publish, () => (durable ? { success: true } : held));
  const N = 50;
  for (let n = 0; n < N; n++) assert.throws(() => f.add("job_created", { jobID: "orphan" + n }, { quantity: n }, 1000), e => e.pending);
  assert.deepEqual(f.runtime._testing.getPendingIntentStats(), { entries: N, peak: N }, "held worker: every swallowed pending is an entry");
  assert.equal(journal.events.filter(e => e.producerKey).length, N);
  // 4 completed pulses pass, worker still held: aged, but not durable and not acknowledged -> nothing released
  for (let p = 1; p <= 4; p++) pulse(f, 1000 + p * 15_000);
  assert.throws(() => f.add("job_created", { jobID: "later" }, {}, 1000 + 61_000), e => e.pending);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, N + 1);
  // the journal becomes durable but the kernel has NOT acknowledged the rows: still nothing released (restart re-offer must reuse the ID)
  durable = true;
  pulse(f, 1000 + 75_000);
  assert.throws(() => f.add("job_created", { jobID: "later2" }, {}, 1000 + 76_000), e => e.pending);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, N + 2, "durable alone does not release");
  // the kernel acknowledges (live ingest or the bridge reconcile replay): the next completed pulse drains the aged entries
  publish.observed = true; publish.result = { success: true };
  pulse(f, 1000 + 90_000);
  const stats = f.runtime._testing.getPendingIntentStats();
  assert.equal(stats.entries, 2, "the 50 aged orphans are released; the two fresh offers (1 and 2 pulses old) are still owed");
  assert.equal(stats.peak, N + 2);
  for (let p = 7; p <= 9; p++) pulse(f, 1000 + p * 15_000);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, 0, "4 pulses after the last offer: map 0");
  assert.equal(journal.events.some(e => e.producerKey !== undefined), false, "no producerKey left on a durable row");
});

test("438 S1e a restart re-offer BEFORE the kernel ack still reuses the ID, however many pulses pass", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  const first = boot(journal, publish);
  assert.throws(() => first.add("output", { jobID: "frozen" }, { quantity: 3 }, 100), e => e.pending);
  const second = boot(journal, publish, () => ({ success: true })); // publish still pending: the kernel cannot take the row
  second.runtime._testing.reconcileSourceJournal(100);
  assert.deepEqual(second.runtime._testing.getPendingIntentStats(), { entries: 1, peak: 1 }, "rebuilt from the durable row");
  // 10 completed pulses later, journal durable, kernel has NOT acknowledged (the catch-up replay fails too): the sweep keeps the identity
  assert.throws(() => second.add("output", { jobID: "other" }, { quantity: 1 }, 100 + 1_000), e => e.pending);
  for (let p = 1; p <= 10; p++) pulse(second, 100 + p * 60_000);
  assert.equal(second.runtime._testing.getPendingIntentStats().entries, 2, "durable-only release would drop it here");
  // ...so the producer's own re-offer still reuses the journalled ID once the kernel can take it
  publish.result = { success: true };
  assert.equal(second.add("output", { jobID: "frozen" }, { quantity: 3 }, 100 + 600_005).eventID, "LEE-00000001");
  assert.equal(journal.events.length, 2, "frozen reused (1 row) + other (1 row)");
});

test("438 S1e boot reconcile replays the row to the kernel (ack), then 4 completed pulses drain the rebuilt map to 0 and a further restart rebuilds 0", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  const first = boot(journal, publish);
  assert.throws(() => first.add("output", { jobID: "orphan" }, { quantity: 3 }, 100), e => e.pending);
  publish.result = { success: true };
  const second = boot(journal, publish);
  second.runtime._testing.reconcileSourceJournal(100);
  assert.equal(second.runtime._testing.getPendingIntentStats().entries, 1);
  publish.observed = true; // the bridge's reconcile replay has delivered the row
  for (let p = 1; p <= 3; p++) pulse(second, 100 + p * 15_000);
  assert.equal(second.runtime._testing.getPendingIntentStats().entries, 1, "aged from the boot pulse: kept for 3 pulses");
  pulse(second, 100 + 4 * 15_000);
  assert.equal(second.runtime._testing.getPendingIntentStats().entries, 0, "map 0 at the 4th completed pulse");
  const third = boot(journal, publish);
  third.runtime._testing.reconcileSourceJournal(100);
  assert.deepEqual(third.runtime._testing.getPendingIntentStats(), { entries: 0, peak: 0 }, "a further restart rebuilds 0");
});

test("438 hard failure of a re-offered pending identity releases the entry and clears the journal key", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish);
  assert.throws(() => f.add("output", { jobID: "j" }, { quantity: 1 }, 100), e => e.pending);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, 1);
  assert.ok(journal.events[0].producerKey, "pending row carries the key");
  publish.result = { success: false, errorMsg: "SQLITE_IOERR" }; // the re-offer now fails hard
  assert.throws(() => f.add("output", { jobID: "j" }, { quantity: 1 }, 101), e => !e.pending);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, 0, "entry released on hard failure");
  assert.equal(journal.events[0].producerKey, undefined, "journal key cleared on hard failure");
  publish.result = { success: true };
  assert.equal(f.add("output", { jobID: "j" }, { quantity: 1 }, 102).eventID, "LEE-00000002", "a later offer is a new event");
});

test("438 S1e catch-up: an orphan the kernel never took (the offer died at the journal fence) is replayed by the sweep, at most 8 per sweep, then released", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  const f = boot(journal, publish, () => ({ success: true })); // journal durable, kernel not reached
  const N = 20;
  for (let n = 0; n < N; n++) assert.throws(() => f.add("job_created", { jobID: "dead" + n }, { quantity: n }, 1000), e => e.pending);
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, N);
  publish.replay = { success: true }; // X-Eve takes a replayed row; live offers still pend
  for (let p = 1; p <= 3; p++) pulse(f, 1000 + p * 15_000); // not yet aged
  assert.equal(f.runtime._testing.getPendingIntentStats().entries, N);
  const seen = [];
  for (let p = 4; p <= 7; p++) { pulse(f, 1000 + p * 15_000); seen.push(f.runtime._testing.getPendingIntentStats().entries); }
  // each sweep replays at most 8 rows: drops by 8, 8, then the last 4
  assert.deepEqual(seen.map((n, i) => (i === 0 ? N : seen[i - 1]) - n), [8, 8, 4, 0], "bounded catch-up per sweep");
  assert.equal(journal.events.filter(e => e.producerKey).length, 0, "no key left on the replayed orphans");
  const ms = f.runtime._testing.getPendingIntentMaxSweepMs();
  assert.ok(ms < 50, "sweep stays cheap: " + ms);
  console.log(JSON.stringify({ row: "S1e-catchup", orphans: N, perSweep: 8, maxSweepMs: +ms.toFixed(3) }));
});

// ---- S1e pulse-seq age (Market 452 + Perf FINAL): an orphan ages in COMPLETED economy pulses with production available
// (4 without a re-offer), never in wall ms; boot-rebuilt entries are stamped at the boot pulse; the sweep runs once per
// completed pulse, never inside addEvent. Each row: the producer's retry reuses the SAME LEE ID.
test("438 S1e pulse row A: restart, the boot reconcile acks the row, the re-offer at pulse 1 or 2 reuses the ID", () => {
  for (const reofferAtPulse of [1, 2]) {
    const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
    const first = boot(journal, publish, () => ({ success: true }));
    assert.throws(() => first.add("output", { jobID: "frozen" }, { quantity: 3 }, 100), e => e.pending);
    // restart 10 minutes later; the bridge reconcile replays the row (ack) and X-Eve is healthy
    publish.result = { success: true }; publish.replay = { success: true }; publish.observed = true;
    const second = boot(journal, publish, () => ({ success: true }));
    second.runtime._testing.reconcileSourceJournal(600_100);
    let t = 600_100 + 15_000;
    if (reofferAtPulse === 2) { second.add("output", { jobID: "busy" }, { quantity: 1 }, t); pulse(second, t); t += 15_000; }
    assert.equal(second.add("output", { jobID: "frozen" }, { quantity: 3 }, t).eventID, "LEE-00000001", "re-offer at pulse " + reofferAtPulse + " keeps its ID");
    assert.equal(journal.events.filter(e => e.jobID === "frozen").length, 1, "one journal row for the event");
  }
});

test("438 S1e pulse row B: ingest ok + bridge handoff pending, pulse 120 s, the retry 1 pulse later (and pending retries after it) reuse the ID", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: true }; // the kernel ingested it
  const f = boot(journal, publish, () => ({ success: true }));
  assert.throws(() => f.add("arrival", { jobID: "j1" }, { stationID: 7 }, 1000), e => e.pending); // pulse N
  pulse(f, 1000);
  pulse(f, 1000 + 120_000); // pulse N+1 completes without the retry (120 s on the wall clock)
  let t = 1000 + 240_000; // the retry comes in pulse N+2
  for (let retry = 0; retry < 6; retry++, t += 120_000) { // still pending: each re-offer re-stamps the entry
    assert.throws(() => f.add("arrival", { jobID: "j1" }, { stationID: 7 }, t), e => e.pending);
    assert.equal(journal.events.length, 1, "pending retry " + retry + " reuses the row");
    pulse(f, t);
  }
  publish.result = { success: true };
  assert.equal(f.add("arrival", { jobID: "j1" }, { stationID: 7 }, t).eventID, "LEE-00000001");
  assert.equal(journal.events.length, 1);
});

test("438 S1e pulse row D: a late first pulse after boot (5 min) still finds the rebuilt entry; the re-offer at pulse 1 or 2 reuses the ID", () => {
  for (const reofferAtPulse of [1, 2]) {
    const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
    const first = boot(journal, publish, () => ({ success: true }));
    assert.throws(() => first.add("output", { jobID: "frozen" }, { quantity: 3 }, 100), e => e.pending);
    publish.result = { success: true }; publish.replay = { success: true }; publish.observed = true;
    const second = boot(journal, publish, () => ({ success: true }));
    second.runtime._testing.reconcileSourceJournal(5_100); // restart 5 s after the row
    let t = 5_100 + 300_000; // the first pulse comes 5 minutes after the boot
    if (reofferAtPulse === 2) { pulse(second, t); t += 15_000; }
    assert.equal(second.add("output", { jobID: "frozen" }, { quantity: 3 }, t).eventID, "LEE-00000001", "re-offer at pulse " + reofferAtPulse);
    assert.equal(journal.events.length, 1);
  }
});

test("438 S1e pulse row E: a 90 s X-Eve production pause, then resume: the retry reuses the ID (paused pulses do not age it)", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: true };
  const f = boot(journal, publish, () => ({ success: true }));
  assert.throws(() => f.add("job_lost", { jobID: "j9" }, { reason: "x" }, 1000), e => e.pending);
  pulse(f, 1000);
  publish.paused = true; // production paused: pulses are refused, none counts
  for (let t = 1000 + 15_000; t <= 1000 + 90_000; t += 15_000) pulse(f, t);
  publish.paused = false;
  pulse(f, 1000 + 105_000); // the first pulse after the resume completes before the producer retries
  publish.result = { success: true };
  assert.equal(f.add("job_lost", { jobID: "j9" }, { reason: "x" }, 1000 + 120_000).eventID, "LEE-00000001");
  assert.equal(journal.events.length, 1);
});

// #452 S1e pulse sweep cost with the REAL kernel behind the ack check and the catch-up replay (Perf ask, bar <= 5 ms per
// sweep). The bridge's own wrapper (durability barrier, handoff) is not in the loop: the replay is the kernel ingest call.
test("438 S1e per-sweep cost with the real XEveRuntime: 128 receipt lookups + 8 replays per completed pulse", () => {
  const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
  const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
  const bridge = require("../src/services/xEve/xEveEventBridge");
  const T0 = 1_700_000_000_000;
  const runtime = new XEveRuntime({ stateStore: createStateStore({ repo: createMemoryRepository() }), clock: () => T0,
    monotonicClock: () => 0, options: { enabled: true } });
  runtime.start();
  bridge._testing.setRuntimeModule({ hasObservedEvent: (...args) => runtime.hasObservedEvent(...args) });
  try {
    const journal = [];
    const base = require(A + "livingEconomyState");
    const store = Object.create(base);
    Object.assign(store, { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }),
      appendSourceEvent: event => { journal.push(event); return { success: true }; },
      clearSourceEventIntent: () => ({ success: true }), flushSourceJournalDurably: () => ({ success: true }) });
    let live = held;
    const economy = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore: store,
      config: { ...require("../src/config"), xEveEnabled: true },
      xEveEventBridge: { isLivingEconomyEventObserved: bridge.isLivingEconomyEventObserved, reportLivingEconomyDurabilityFailure() {},
        getStatus: () => ({ productionPaused: false }),
        publishLivingUniverseEvent: (event, options) => (options && options.reconciling
          ? runtime.ingestEvent(bridge._testing.buildLivingEconomyIngestRequest(event, 100), { nowMs: T0 }) : live) },
      log: { info() {}, debug() {}, warn() {}, error() {} } });
    const state = base.buildDefaultState(); state.createdAtMs = 100;
    economy._testing.setRuntimeStateForTest(state, 100);
    const add = economy._testing.buildPulsePort().addEvent;
    const OBSERVED = 600, UNSEEN = 40;
    for (let n = 0; n < OBSERVED + UNSEEN; n++) assert.throws(() => add("job_created", { jobID: "o" + n }, { quantity: n }, 1000), e => e.pending);
    for (let n = 0; n < OBSERVED; n++) runtime.ingestEvent(bridge._testing.buildLivingEconomyIngestRequest(journal[n], 100), { nowMs: T0 });
    for (let p = 1; p <= 3; p++) economy._testing.completeEconomyPulse(1000 + p * 15_000);
    assert.equal(economy._testing.getPendingIntentStats().entries, OBSERVED + UNSEEN, "nothing before 4 completed pulses");
    const wall = [], cpu = [], work = [];
    // Load-hardening (#457): the row asserted the WORST sweep's wall time < 50 ms (191 ms seen in a loaded lane).
    // The bound it protects is the sweep's WORK: <= 128 kernel receipt lookups and <= 8 catch-up replays per completed
    // pulse (SWEEP_CHECKS_MAX / CATCHUP_MAX). Both are now counted per pulse, which fails on any host if a sweep stops
    // being bounded; wall time keeps a bar on the median sweep, and the max stays reported.
    let lookups = 0, replays = 0;
    const lookup = runtime.hasObservedEvent.bind(runtime), ingest = runtime.ingestEvent.bind(runtime);
    bridge._testing.setRuntimeModule({ hasObservedEvent: (...args) => { lookups++; return lookup(...args); } });
    runtime.ingestEvent = (...args) => { replays++; return ingest(...args); };
    for (let p = 4; economy._testing.getPendingIntentStats().entries > 0 && p < 40; p++) {
      lookups = 0; replays = 0;
      const w0 = process.hrtime.bigint(), c0 = process.cpuUsage();
      economy._testing.completeEconomyPulse(1000 + p * 15_000);
      const c = process.cpuUsage(c0);
      wall.push(Number(process.hrtime.bigint() - w0) / 1e6); cpu.push((c.user + c.system) / 1000);
      work.push({ lookups, replays });
    }
    runtime.ingestEvent = ingest;
    const sweeps = wall.length, median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
    assert.equal(economy._testing.getPendingIntentStats().entries, 0, "drained at runtime");
    assert.equal(journal.length, OBSERVED + UNSEEN, "no new ID minted");
    const ms = economy._testing.getPendingIntentMaxSweepMs();
    const maxLookups = Math.max(...work.map(row => row.lookups)), maxReplays = Math.max(...work.map(row => row.replays));
    console.log(JSON.stringify({ row: "S1e-real-kernel-sweep", orphans: OBSERVED + UNSEEN, sweeps, maxSweepMs: +ms.toFixed(3),
      medianWallMs: +median(wall).toFixed(3), maxCpuMs: +Math.max(...cpu).toFixed(3), medianCpuMs: +median(cpu).toFixed(3),
      maxLookupsPerSweep: maxLookups, maxReplaysPerSweep: maxReplays }));
    assert.ok(maxLookups > 0 && maxLookups <= 128, "a sweep makes at most 128 kernel receipt lookups: " + maxLookups);
    assert.ok(maxReplays > 0 && maxReplays <= 8, "a sweep makes at most 8 catch-up replays: " + maxReplays);
    assert.ok(median(wall) < 50, "sweep stays cheap (bar 5 ms is reported, not asserted, to stay flake-free): median " +
      median(wall) + " ms, max " + ms + " ms");
  } finally { bridge._testing.setRuntimeModule(null); runtime.stop(); }
});
