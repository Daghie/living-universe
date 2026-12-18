"use strict";
require("./helpers/testEnv")({ livingEconomy: true, persistenceDirect: true });
// #388: the economy must be quiet, and its last checkpoint written, BEFORE the
// GameStore flush/close. A pulse still running when the store closed logged
// LIVING_ECONOMY_STORAGE_WRITE_FAILED and lost its last checkpoint.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
const database = require("../src/gameStore");
const { createGameRuntimeLifecycle } = require("../src/network/tcp/gameRuntimeLifecycle");

function fixture(runtimeOptions = {}) {
  const events = [];
  let closed = false;
  const store = Object.create(stateStore);
  store.writeState = (state, options) => {
    if (closed) { events.push("write-after-close"); return { success: false, errorMsg: "STORE_CLOSED" }; }
    events.push("write");
    return stateStore.writeState(state, options);
  };
  store.stageDurably = () => { events.push("stage-durably"); return { success: true }; };
  store.flushDurably = () => {
    if (closed) { events.push("flush-after-close"); return { success: false, errorMsg: "STORE_CLOSED" }; }
    events.push("durable-flush");
    return { success: true };
  };
  const logs = [];
  const infos = [];
  const runtime = createLivingEconomyRuntime({
    stateStore: store,
    ...runtimeOptions,
    log: { info: (m) => infos.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m), debug() {} },
  });
  const state = stateStore.buildDefaultState();
  runtime._testing.setRuntimeStateForTest(state, 1_700_000_000_000);
  const lifecycle = createGameRuntimeLifecycle({
    spaceRuntime: { stopTicking() { events.push("stop-ticking"); } },
    tidiAutoscaler: { stop() {} },
    wormholeRuntime: { stopLifecycleScheduler() {} },
    dungeonRuntime: { stopTicker() {} },
    dungeonUniverseSiteService: { stopRuntimeSync() {} },
    livingEconomy: runtime,
  });
  // What GameStore does once the registered hooks have finished.
  const closeStore = () => { events.push("store-close"); closed = true; };
  return { events, logs, infos, runtime, lifecycle, closeStore, state };
}

test("shutdown while a pulse is mid-write: no write after close, final checkpoint present", async () => {
  const f = fixture();
  let finishPulse;
  const pulse = new Promise((resolve) => { finishPulse = resolve; }).then(() => {
    // the pulse's own last stage write, landing after shutdown began
    f.events.push("pulse-write");
    const result = stateStore.writeState(f.state, { force: true, fullRewrite: true });
    return result;
  });
  f.runtime._testing.setPulseActiveForTest(pulse);
  const stopping = f.lifecycle.shutdown();
  setImmediate(finishPulse);
  await stopping;
  f.closeStore();
  assert.equal(f.events.includes("write-after-close"), false);
  assert.equal(f.events.includes("flush-after-close"), false);
  assert.equal(f.logs.some((m) => /WRITE_FAILED|STALLED/.test(m)), false);
  const closeAt = f.events.indexOf("store-close");
  const pulseAt = f.events.indexOf("pulse-write");
  assert.ok(pulseAt > -1 && pulseAt < closeAt, "the in-flight pulse finished before the store closed");
  const finalWrite = f.events.indexOf("write");
  assert.ok(finalWrite > pulseAt && finalWrite < closeAt, "a final economy checkpoint follows the pulse");
  assert.ok(f.events.indexOf("durable-flush") > finalWrite);
});

test("control: shutdown with no pulse in flight writes the final checkpoint exactly once", async () => {
  const f = fixture();
  await f.lifecycle.shutdown();
  f.closeStore();
  assert.equal(f.events.filter((e) => e === "write").length, 1);
  assert.equal(f.events.filter((e) => e === "durable-flush").length, 1);
  assert.ok(f.events.indexOf("write") < f.events.indexOf("store-close"));
  assert.equal(f.events.some((e) => e.endsWith("after-close")), false);
});

// b31 save-fence P3b core L2-5 (R19): a pulse may stage bounded custody ops until it ends, so the owed stock fence is paid AFTER
// the in-flight pulse and BEFORE the final economy checkpoint, and no mark outlives the shutdown.
test("L2-5: a pulse that stages a bounded stock op during shutdown - the owed fence is dropped after the pulse and before the final checkpoint", async () => {
  const stock = require("../src/space/npc/ambientTraffic/livingCorporationStock");
  // A ledger of our own over a fake repo whose worker is BUSY, so the pulse's staged op really leaves an owed mark; its sync fences
  // are recorded in the shutdown event list. The runtime asks for the default ledger: this is the one it gets.
  let sink = [], epoch = 0, busy = true;
  const rows = new Map();
  const repo = {
    ensureTable: () => ({ success: true }),
    read: (_t, p) => rows.has(p) ? { success: true, data: rows.get(p) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" },
    write: (_t, p, v) => { rows.set(p, v); return { success: true }; }, remove: (_t, p) => { rows.delete(p); return { success: true }; },
    flushTableSync() { sink.push("fence-sync"); epoch += 1; busy = false; return { success: true }; },
    getTableJournalEpoch: () => epoch, isDurableFenceQueueEnabled: () => true,
    flushTableAsync() { if (busy) return { success: true, blocked: true, flushed: false }; epoch += 1; return { success: true, flushed: true, handedOff: true }; },
  };
  const ledger = stock.createCorporationStockLedger({ repo, logger: { info() {}, warn() {}, error() {} } });
  stock._testing.setDefaultCorporationStockLedgerForTest(ledger);
  try {
    const f = fixture({ isShutdownInProgress: () => false }); // the real store flag may be set by an earlier row (write-after-close); this row is about the economy checkpoint order
    sink = f.events;
    const original = ledger.dropOwedMark;
    ledger.dropOwedMark = (...args) => { f.events.push("drop-owed-mark"); return original.apply(ledger, args); };
    let finishPulse;
    const pulse = new Promise((resolve) => { finishPulse = resolve; }).then(() => {
      f.events.push("pulse-write");
      f.events.push("pulse-bounded-stage");
      ledger.boundedStage("stock.faction", () => { ledger.fenceStock(); return 1; }); // a custody op staged by the pulse after shutdown began
      if (ledger.stockOwedMark() !== null) f.events.push("owed-after-stage");
      return stateStore.writeState(f.state, { force: true, fullRewrite: true });
    });
    pulse.catch((error) => f.events.push(`pulse-error:${error && error.message}`));
    f.runtime._testing.setPulseActiveForTest(pulse);
    const stopping = f.lifecycle.shutdown();
    setImmediate(finishPulse);
    await stopping;
    f.closeStore();
    const at = name => f.events.indexOf(name);
    const dump = `${JSON.stringify(f.events)} logs=${JSON.stringify(f.logs)}`;
    assert.equal(f.events.some(event => event.startsWith("pulse-error:")), false, `staging must not throw (fix the fixture, never pass through a catch): ${dump}`);
    assert.ok(at("owed-after-stage") > at("pulse-bounded-stage") && at("pulse-bounded-stage") > -1, `the pulse's staged op left an OWED mark (not a vacuous pass): ${dump}`);
    assert.ok(at("drop-owed-mark") > at("owed-after-stage"), `the drop comes after the pulse's staging: ${dump}`);
    assert.ok(at("fence-sync") > at("drop-owed-mark"), `the drop paid ONE synchronous fence: ${dump}`);
    assert.equal(f.events.filter(event => event === "fence-sync").length, 1, `exactly one synchronous fence: ${dump}`);
    const finalWrite = f.events.lastIndexOf("write");
    assert.ok(finalWrite > at("fence-sync"), `the final economy checkpoint (${finalWrite}) follows the fence: ${dump}`);
    assert.equal(f.infos.some(line => /store is shutting down/.test(line)), false, `the economy checkpoint was not refused as a shutdown write: ${JSON.stringify(f.infos)}`);
    assert.equal(ledger.stockOwedMark(), null, "no owed mark outlives the shutdown");
  } finally {
    stock._testing.resetDefaultCorporationStockLedgerForTest();
  }
});

// R20 (b31 L2-5): a pulse that REJECTS during shutdown must not cost the final checkpoint (or skip the owed-fence drop).
test("L2-5: the final checkpoint and the owed-fence drop still happen when the in-flight pulse rejects", async () => {
  const f = fixture({ isShutdownInProgress: () => false }); // the real store flag may be set by an earlier row (write-after-close); this row is about the economy checkpoint order
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock").getDefaultCorporationStockLedger();
  const original = ledger.dropOwedMark;
  ledger.dropOwedMark = (...args) => { f.events.push("drop-owed-mark"); return original.apply(ledger, args); };
  try {
    let failPulse;
    const pulse = new Promise((_resolve, reject) => { failPulse = reject; });
    pulse.catch(() => {}); // handled here; the shutdown awaits it separately
    f.runtime._testing.setPulseActiveForTest(pulse);
    const stopping = f.lifecycle.shutdown();
    setImmediate(() => failPulse(new Error("PULSE_FAILED_DURING_SHUTDOWN")));
    await stopping;
    f.closeStore();
    const dropped = f.events.indexOf("drop-owed-mark"), finalWrite = f.events.lastIndexOf("write");
    assert.ok(dropped > -1, `the owed fence is dropped even though the pulse rejected: ${JSON.stringify(f.events)}`);
    assert.ok(finalWrite > dropped, `the final economy checkpoint (${finalWrite}) still follows the drop (${dropped}): ${JSON.stringify(f.events)} logs=${JSON.stringify(f.logs)}`);
    assert.equal(f.infos.some(line => /store is shutting down/.test(line)), false, `the economy checkpoint was not refused as a shutdown write: ${JSON.stringify(f.infos)}`);
    assert.ok(f.events.indexOf("durable-flush") > finalWrite, "and it is made durable");
  } finally {
    ledger.dropOwedMark = original;
  }
});

test("a tick after shutdown starts no new pulse", async () => {
  const f = fixture();
  await f.lifecycle.shutdown();
  f.runtime.tick({}, 1_700_000_100_000);
  assert.equal(f.runtime.getPulsePromise(), null);
});

test("an economy that never initialised shuts down without writing", async () => {
  const events = [];
  const store = Object.create(stateStore);
  store.writeState = () => { events.push("write"); return { success: true }; };
  const runtime = createLivingEconomyRuntime({ stateStore: store });
  await runtime.shutdown();
  assert.deepEqual(events, []);
});

test("the game bootstrap hands the economy to the lifecycle", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/network/tcp/index.js"), "utf8");
  assert.match(source, /createGameRuntimeLifecycle\(\{[^}]*livingEconomy/s);
});

test("hung pulse: the hook gives up within its bound, still checkpoints, and shutdown completes", async () => {
  const f = fixture({ shutdownPulseWaitMs: 20 });
  f.runtime._testing.setPulseActiveForTest(new Promise(() => {}));
  const result = await f.lifecycle.shutdown();
  f.closeStore();
  assert.equal(f.events.filter((e) => e === "write").length, 1);
  assert.ok(f.events.indexOf("write") < f.events.indexOf("store-close"));
  assert.ok(f.logs.some((m) => /pulse still running/.test(m)));
  assert.ok(result.stopped.includes("living-economy"));
});

test("idempotent: a second shutdown writes no second checkpoint", async () => {
  const f = fixture();
  await f.runtime.shutdown();
  await f.runtime.shutdown();
  await f.lifecycle.shutdown();
  assert.equal(f.events.filter((e) => e === "write").length, 1);
});

test("through the store's registered-hook runner: every economy write precedes the flush", async () => {
  const f = fixture();
  let finishPulse;
  f.runtime._testing.setPulseActiveForTest(new Promise((resolve) => { finishPulse = resolve; })
    .then(() => { f.events.push("pulse-write"); return stateStore.writeState(f.state, { force: true, fullRewrite: true }); }));
  const unregister = database.registerShutdownHook("test-game-runtime-388", () => f.lifecycle.shutdown());
  try {
    setImmediate(finishPulse);
    const hooks = await database._runShutdownHooksForTests("SIGTERM");
    f.closeStore();
    assert.equal(hooks.success, true);
    assert.ok(f.events.indexOf("write") > f.events.indexOf("pulse-write"));
    assert.ok(f.events.indexOf("write") < f.events.indexOf("store-close"));
    assert.equal(f.events.some((e) => e.endsWith("after-close")), false);
  } finally { unregister(); }
});

test("a hung pulse released after the store flush: no persist call, no FAILED/STALLED, one skip line", async () => {
  let flushing = false;
  const f = fixture({ shutdownPulseWaitMs: 20, isShutdownInProgress: () => flushing });
  const calls = f.events;
  let release;
  const hung = new Promise((resolve) => { release = resolve; });
  f.runtime._testing.setPulseActiveForTest(hung);
  await f.lifecycle.shutdown();          // abandons the hung pulse, checkpoints once
  flushing = true;                       // GameStore flush begins
  f.closeStore();
  const before = calls.length;
  release();
  await hung;
  // the late pulse persists through the economy's own paths
  const late = f.runtime._testing.persistStateForTest();
  const late2 = f.runtime._testing.persistStateForTest({ force: true, durable: true });
  assert.equal(calls.slice(before).length, 0, "no store call after the flush began");
  assert.equal(calls.some((e) => e.endsWith("after-close")), false);
  assert.equal(f.logs.some((m) => /WRITE_FAILED|CHECKPOINT_FAILED|STALLED/.test(m)), false);
  assert.equal(late || late2, false, "refused, never reported as saved: persistState is a durable fence");
  assert.equal(f.infos.filter((m) => /economy writes refused/.test(m)).length, 1);
});

test("during the store shutdown the staged durable save is refused and never stages", () => {
  let flushing = false;
  const f = fixture({ isShutdownInProgress: () => flushing });
  flushing = true;
  assert.equal(f.runtime._testing.persistStateForTest(), false);
  const staged = f.runtime._testing.stageStateDurablyForTest();
  assert.equal(staged.success, false);
  assert.equal(f.events.includes("stage-durably"), false);
  assert.equal(f.events.length, 0);
});

// b22 A2 (spec test 8, extending the #388 tests above): the same shutdown order against
// the real store with the direct lane. LAST in the file: it closes the store.
test("A2: the shutdown drains the FIFO and logs it, the final checkpoint is durable, a flush after close is refused", async (t) => {
  const logger = require("../src/utils/logger");
  const printed = [];
  t.mock.method(logger, "print", (message) => { printed.push(String(message)); });
  const Database = require("better-sqlite3");
  database.ensureTable("shipDirt");
  assert.equal(database.write("shipDirt", "/a2Shutdown1", { n: 1 }).success, true);
  assert.equal(database.flushTableAsync("shipDirt").success, true);          // an op in the FIFO at shutdown
  assert.equal(database.write("shipDirt", "/a2Shutdown2", { n: 2 }).success, true);   // dirty, not yet flushed
  const f = fixture();
  await f.lifecycle.shutdown();                                             // #388: pulse stopped, final checkpoint
  assert.equal(f.events.some((e) => e.endsWith("after-close")), false);
  const result = await database.shutdown("a2-test");
  assert.equal(result.success, true, JSON.stringify(result.worker));
  assert.ok(printed.some((m) => /persistence drained \d+ ops in \d+ ms/.test(m)), "the drain line is logged");
  const db = new Database(path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite"), { readonly: true });
  assert.equal(db.prepare(`SELECT count(*) AS n FROM "shipDirt" WHERE key LIKE 'a2Shutdown%'`).get().n, 2,
    "both the in-FIFO op and the shutdown flush are durable");
  db.close();
  // A3's fail-closed contract holds in the store itself: a write after the shutdown began is refused.
  assert.throws(() => database.write("shipDirt", "/a2Late", { n: 3 }), /shutdown is in progress/);
  assert.throws(() => require("../src/gameStore/persistenceWorker").submitDirect(
    path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite"), "shipDirt", [["a2Late", "{}"]], []),
    (error) => error.code === "PERSISTENCE_WRITE_AFTER_CLOSE");
});
