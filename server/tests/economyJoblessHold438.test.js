"use strict";
// b26 #438 option B (internal-docs/reviewers/performance/PLAN-b26-438-jobless-addEvent-20261117.md): a JOBLESS source
// event (job null) no longer waits the 5 s foreground fence. With the persistence worker busy it is held under its own
// key (producerKey jobless:<eventID> on its journal row), addEvent RETURNS (no pending throw, so no caller write is
// skipped), and the S1e sweep publishes it to X-Eve once it is aged, then releases it. Synthetic memory journal; no DB.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const A = "../src/space/npc/ambientTraffic/";
const held = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };

function boot(journal, publish, flush, epoch, stateExtra = {}) {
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
  store.clearSourceEventIntent = id => { journal.removes = (journal.removes || 0) + 1; const row = journal.events.find(e => e.eventID === id); if (row) delete row.producerKey; return { success: true }; };
  store.flushSourceJournalDurably = options => flushImpl(options || {});
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore: store,
    config: { ...require("../src/config"), xEveEnabled: true },
    xEveEventBridge: { publishLivingUniverseEvent: (_event, options) => { if (options && options.reconciling) publish.replays = (publish.replays || 0) + 1; return options && options.reconciling && publish.replay ? publish.replay : publish.result; }, isLivingEconomyEventObserved: () => publish.observed === true, reportLivingEconomyDurabilityFailure() {},
      getStatus: () => ({ productionPaused: publish.paused === true }) },
    log: { info() {}, debug() {}, warn() {}, error() {} } });
  const state = base.buildDefaultState(); state.createdAtMs = epoch || journal.epoch || 100; Object.assign(state, stateExtra);
  runtime._testing.setRuntimeStateForTest(state, 100);
  return { runtime, add: runtime._testing.buildPulsePort().addEvent, setFlush: fn => { flushImpl = fn; } };
}
// One COMPLETED economy pulse (S1e ages orphans in these, not in ms). A no-op before the pulse-seq change, so the
// rows below fail on their ID assertions there, not on a missing hook.
const pulse = (f, nowMs) => f.runtime._testing.completeEconomyPulse?.(nowMs);


const stats = f => f.runtime._testing.getPendingIntentStats();

test("B-S2 held worker: a jobless event takes no foreground (5 s) flush, returns its event and is held under its own key", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const seen = [];
  const f = boot(journal, publish, options => { seen.push(options); return { ...held, waitedMs: options.background === false ? 5000 : 0 }; });
  const events = [];
  for (let n = 0; n < 5; n++) events.push(f.add("industry_job_started", null, { industryJobID: "IJ-" + n }, 100));
  assert.deepEqual(events.map(e => e.eventID), ["LEE-00000001", "LEE-00000002", "LEE-00000003", "LEE-00000004", "LEE-00000005"]);
  assert.ok(seen.length >= 5 && seen.every(o => o.background === true), "no foreground flush: " + JSON.stringify(seen));
  assert.equal(stats(f).entries, 5, "each held");
  assert.deepEqual(journal.events.map(e => e.producerKey), events.map(e => "jobless:" + e.eventID), "key saved on the row");
});

test("B-S2 free worker: a jobless event publishes at once and leaves no key and no entry", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: { success: true } };
  const f = boot(journal, publish, () => ({ success: true }));
  const event = f.add("mining_arrival", null, { depositID: "LEM-1", oreUnits: 10 }, 100);
  assert.equal(event.eventID, "LEE-00000001");
  assert.equal(stats(f).entries, 0);
  assert.equal(journal.events[0].producerKey, undefined, "key cleared on the ack");
});

test("B1 a held jobless event reaches X-Eve exactly once through the sweep, with its own ID, then is released", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  const f = boot(journal, publish, () => ({ success: true }));
  publish.replay = { success: true };
  const event = f.add("industry_job_completed", null, { industryJobID: "IJ-9", quantity: 3 }, 100);
  assert.equal(stats(f).entries, 1);
  assert.equal(publish.replays || 0, 0, "nothing replayed inside addEvent");
  pulse(f, 100 + 15_000);
  assert.equal(stats(f).entries, 0, "replayed at the first completed pulse (nobody re-offers a jobless event) and released");
  assert.equal(publish.replays, 1, "exactly one replay to X-Eve");
  for (let p = 5; p <= 8; p++) pulse(f, 100 + p * 15_000);
  assert.equal(publish.replays, 1, "never replayed again");
  assert.equal(journal.events.length, 1, "one journal row");
  assert.equal(journal.events[0].eventID, event.eventID);
  assert.equal(journal.events[0].producerKey, undefined);
});

test("B1 restart before the replay: the held row is rebuilt from its key and replayed once after the restart", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held, observed: false };
  const first = boot(journal, publish, () => held);
  first.add("ore_reprocessed", null, { runID: "LER-REPRO-1" }, 100);
  assert.equal(journal.events[0].producerKey, "jobless:LEE-00000001");
  const second = boot(journal, publish, () => ({ success: true }));
  second.runtime._testing.reconcileSourceJournal(100);
  assert.equal(stats(second).entries, 1, "rebuilt from the journal key");
  publish.replay = { success: true };
  pulse(second, 100 + 15_000);
  assert.equal(stats(second).entries, 0);
  assert.equal(publish.replays, 1, "replayed once after the restart");
  assert.equal(journal.events.length, 1, "no second event ID minted for it");
  assert.equal(journal.events[0].producerKey, undefined);
  assert.equal(second.add("ore_reprocessed", null, { runID: "LER-REPRO-2" }, 200).eventID, "LEE-00000002", "no ID reused");
});

test("B3 at the 4096 cap (filled by keyed job events) a jobless event keeps today's 5 s path (foreground flush, pending thrown)", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const seen = [];
  const f = boot(journal, publish, options => { seen.push(options.background); return held; });
  for (let n = 0; n < 4096; n++) assert.throws(() => f.add("job_created", { jobID: "J-" + n }, { quantity: n }, 100), e => e.pending);
  assert.equal(stats(f).entries, 4096);
  seen.length = 0;
  assert.throws(() => f.add("industry_job_started", null, { industryJobID: "IJ-over" }, 100), e => e.pending === true);
  assert.ok(seen.includes(false), "overflow takes the foreground flush as today");
  assert.equal(stats(f).entries, 4096, "no entry beyond the cap");
});

test("owned job events are unchanged: held worker still throws pending for the producer's re-offer", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish, () => held);
  assert.throws(() => f.add("job_created", { jobID: "J1" }, { quantity: 1 }, 100), e => e.pending === true);
  assert.equal(journal.events[0].producerKey.startsWith("jobless:"), false);
});

test("B2 later writes are no longer skipped: a real jobless producer (campaign supply demand) finishes under a held worker", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish, () => held);
  let demandID;
  assert.doesNotThrow(() => {
    demandID = f.runtime.registerCampaignDemand({ campaignID: "C1", encounterID: "E1", stationID: 60003760, intensity: 1, nowMs: 100 });
  }, "today the pending throw escapes before markDirty/persist and the demand ID is never returned");
  assert.equal(demandID, "LEC-00000001", "markDirty/notify/persist ran: the return after them is reached");
  assert.equal(journal.events.length, 1);
  assert.equal(journal.events[0].kind, "campaign_supply_demand_created");
  assert.equal(stats(f).entries, 1, "the event is held for the sweep");
});

test("B5 catch-up throughput: 300 held jobless events (a stalled industry burst) drain in 5 sweeps, 64 replays each", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const f = boot(journal, publish, () => held);
  for (let n = 0; n < 300; n++) f.add("industry_job_started", null, { industryJobID: "IJ-" + n }, 100);
  assert.equal(stats(f).entries, 300);
  publish.replay = { success: true }; f.setFlush(() => ({ success: true }));
  const left = [];
  for (let p = 1; p <= 6; p++) { pulse(f, 100 + p * 15_000); left.push(stats(f).entries); }
  assert.deepEqual(left, [236, 172, 108, 44, 0, 0], "64 per completed pulse, oldest first");
  assert.equal(publish.replays, 300, "each replayed exactly once");
  assert.equal(journal.events.some(e => e.producerKey !== undefined), false);
  const ms = f.runtime._testing.getPendingIntentMaxSweepMs();
  console.log(JSON.stringify({ row: "B5-jobless-drain", held: 300, perSweep: 64, sweeps: 5, maxSweepMs: +ms.toFixed(3) }));
});

test("B6 jobless holds stop at 2048 of the 4096 slots: the next one takes today's 5 s path, keyed job events keep their room", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: held };
  const seen = [];
  const f = boot(journal, publish, options => { seen.push(options.background); return held; });
  for (let n = 0; n < 2048; n++) f.add("industry_job_started", null, { industryJobID: "IJ-" + n }, 100);
  assert.equal(f.runtime._testing.getJoblessHoldStats().held, 2048);
  seen.length = 0;
  assert.throws(() => f.add("industry_job_started", null, { industryJobID: "IJ-over" }, 100), e => e.pending === true);
  assert.ok(seen.includes(false), "jobless overflow: foreground flush as today");
  assert.throws(() => f.add("job_created", { jobID: "J1" }, { quantity: 1 }, 100), e => e.pending === true);
  assert.equal(stats(f).entries, 2049, "the keyed job event still got its slot");
});

test("B4 crash window: the caller's state save landed, the journal save did not -> the event is lost, counted once at boot", () => {
  // Before the crash: two events minted (economy state says next = 3), only the first row reached the journal.
  const journal = { events: [{ eventID: "LEE-00000001", kind: "industry_job_started", jobID: null, occurredAtMs: 100 }], nextEventNumber: 2 };
  const publish = { result: { success: true } };
  const warns = [];
  const f = boot(journal, publish, () => ({ success: true }), 100, { nextEventNumber: 3 });
  f.runtime._testing.setLogForTest?.({ warn: line => warns.push(line) });
  f.runtime._testing.reconcileSourceJournal(100);
  assert.equal(f.runtime._testing.getJoblessHoldStats().lostAtBoot, 1, "one event lost, counted");
  assert.equal(stats(f).entries, 0, "nothing to replay: the row never existed");
  assert.equal(f.add("ore_reprocessed", null, { runID: "R2" }, 200).eventID, "LEE-00000003", "IDs never reused");
});

test("B5 cost with the real XEveRuntime: 300 held jobless events replayed 64 per sweep, no receipt lookups", () => {
  const { XEveRuntime } = require("../src/services/xEve/xEveRuntime");
  const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
  const bridge = require("../src/services/xEve/xEveEventBridge");
  const T0 = 1_700_000_000_000;
  const kernel = new XEveRuntime({ stateStore: createStateStore({ repo: createMemoryRepository() }), clock: () => T0,
    monotonicClock: () => 0, options: { enabled: true } });
  kernel.start();
  let lookups = 0;
  bridge._testing.setRuntimeModule({ hasObservedEvent: (...args) => { lookups++; return kernel.hasObservedEvent(...args); } });
  try {
    const journal = [];
    const base = require(A + "livingEconomyState");
    const store = Object.create(base);
    let durable = false;
    Object.assign(store, { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }),
      appendSourceEvent: event => { journal.push(event); return { success: true }; },
      clearSourceEventIntent: () => ({ success: true }), flushSourceJournalDurably: () => (durable ? { success: true } : held) });
    let ingested = 0;
    const economy = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore: store,
      config: { ...require("../src/config"), xEveEnabled: true },
      xEveEventBridge: { isLivingEconomyEventObserved: bridge.isLivingEconomyEventObserved, reportLivingEconomyDurabilityFailure() {},
        getStatus: () => ({ productionPaused: false }),
        publishLivingUniverseEvent: (event, options) => {
          if (!(options && options.reconciling)) return held;
          ingested++;
          return kernel.ingestEvent(bridge._testing.buildLivingEconomyIngestRequest(event, 100), { nowMs: T0 });
        } },
      log: { info() {}, debug() {}, warn() {}, error() {} } });
    const state = base.buildDefaultState(); state.createdAtMs = 100;
    economy._testing.setRuntimeStateForTest(state, 100);
    const add = economy._testing.buildPulsePort().addEvent;
    for (let n = 0; n < 300; n++) add("industry_job_started", null, { industryJobID: "IJ-" + n, activity: "manufacturing", quantity: 1 }, 1000);
    durable = true;
    const wall = [];
    for (let p = 1; economy._testing.getPendingIntentStats().entries > 0 && p < 20; p++) {
      const w0 = process.hrtime.bigint();
      economy._testing.completeEconomyPulse(1000 + p * 15_000);
      wall.push(Number(process.hrtime.bigint() - w0) / 1e6);
    }
    const median = a => [...a].sort((x, y) => x - y)[a.length >> 1];
    assert.equal(economy._testing.getPendingIntentStats().entries, 0, "drained");
    assert.equal(wall.length, 5, "5 sweeps");
    assert.equal(ingested, 300, "each event reached the kernel once");
    assert.equal(lookups, 0, "jobless replays need no receipt lookup");
    console.log(JSON.stringify({ row: "B5-real-kernel", held: 300, sweeps: wall.length,
      medianSweepMs: +median(wall).toFixed(3), maxSweepMs: +Math.max(...wall).toFixed(3) }));
    assert.ok(median(wall) < 50, "sweep stays cheap: median " + median(wall) + " ms");
  } finally { bridge._testing.setRuntimeModule(null); kernel.stop(); }
});

test("B7 work count, normal path (free worker): per jobless event 1 journal append + 1 key remove, no hold, no sweep work", () => {
  const journal = { events: [], nextEventNumber: 1 }, publish = { result: { success: true } };
  const f = boot(journal, publish, () => ({ success: true }));
  const N = 1000;
  for (let n = 0; n < N; n++) f.add("industry_job_started", null, { industryJobID: "IJ-" + n }, 100);
  const counts = f.runtime._testing.getJoblessHoldStats();
  const removes = journal.removes || 0;
  console.log(JSON.stringify({ row: "B7-normal-path-work", events: N, appends: journal.events.length, keyRemoves: removes,
    held: counts.held, replays: counts.replays }));
  assert.equal(journal.events.length, N);
  assert.equal(removes, N, "one in-memory key remove per acked jobless event (coalesced into the next journal flush)");
  assert.equal(counts.held, 0);
  assert.equal(counts.replays, 0);
});
