"use strict";
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), acorn = require("acorn");
const { setTimeout: delay } = require("node:timers/promises");
const store = require("../src/gameStore"), worker = require("../src/gameStore/persistenceWorker");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const A = "../src/space/npc/ambientTraffic/";

// Load-hardening (#457): the held worker used to really sleep (Atomics.wait) and R1 summed the measured sleeps
// against 300 ms, so a preempted process failed ("mixed turn cannot stall for seconds") while the product had granted
// only 250 ms. The held worker now advances a monotonic clock by exactly the wait it was granted: the production
// budget (persistenceSyncBudget reads performance.now) still sees that time pass and shares one deadline across the
// five callers, without host scheduling adding to the measured sum. The clock is never rewound.
const realNow = performance.now.bind(performance);
let heldSkewMs = 0;
performance.now = () => realNow() + heldSkewMs;

test("R1: mission + economy + source + stock + X-Eve share a single mixed held-worker turn", async t => {
  await delay(1100);
  const tables = ["miningMissionState", "npcRuntimeState", "livingEconomyEventJournal", "livingCorporationStock", "xEveRuntime"];
  for (const table of tables) { store.ensureTable(table); assert.equal(store.flushTableSync(table).success, true); }
  const waits = [], errors = [];
  const wait = t.mock.method(worker, "waitDirect", (_seq, ms = 5000, caller) => {
    const started = performance.now(); heldSkewMs += Math.max(0, ms);
    waits.push({ ms, caller, elapsed: performance.now() - started });
    return { durable: false, timedOut: true, error: "held worker" };
  });
  const logger = require("../src/utils/logger");
  t.mock.method(logger, "printError", () => {});
  t.mock.method(logger, "writeServerLog", (level, line) => { if (level === "ERR") errors.push(line); });
  t.after(async () => { wait.mock.restore(); await Promise.all(tables.map(table => store.waitForTableFlush(table))); });
  for (const table of tables) assert.equal(store.write(table, "/430b-mixed", { owned: table }).success, true);
  const repo = createTableRepository("in-space", { store });
  const mission = require("../src/_secondary/miningMissions/miningMissionStore").createMiningMissionStore({
    repo: createTableRepository("service:mining", { store }) });
  const economy = require(A + "livingEconomyState");
  const stock = require(A + "livingCorporationStock").createCorporationStockLedger({ repo });
  const xeve = require("../src/services/xEve/xEveState").createStateStore({ repo: {
    ...createTableRepository("service:x-eve", { store }), flushTableAsync: undefined } });
  const config = require("../src/config"), bridge = require("../src/services/xEve/xEveEventBridge");
  const previous = config.xEveEnabled; config.xEveEnabled = true;
  let prerequisite;
  const runtime = { registerDurabilityPrerequisite(_id, cb) { prerequisite = cb; return { success: true }; },
    unregisterDurabilityPrerequisite: () => ({ success: true }), ingestEvent: () => ({ success: true }),
    maintainPersistence: () => ({ success: true }) };
  bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule({ getDefaultRuntime: () => runtime,
    ingestEvent: (...args) => runtime.ingestEvent(...args),
    getSnapshot: () => ({ started: true, scheduler: { persistenceHealthy: true, lastDurableHandoffAtMs: Date.now(), metrics: {} } }) });
  t.after(() => { config.xEveEnabled = previous; bridge._testing.resetCircuit(); bridge._testing.setRuntimeModule(null); });
  const results = [mission.flush(), economy.flushDurably({ syncWaitMs: 250, caller: "economy.persistState" })];
  bridge.publishLivingUniverseEvent({ eventID: "LEE-00000001", kind: "test", occurredAtMs: 100 }, {
    sourceEpochMs: 100, sourceCheckpoint: () => economy.flushSourceJournalDurably({ background: true }) });
  assert.equal(typeof prerequisite, "function");
  results.push(prerequisite());
  try { stock.fenceStock({ syncWaitMs: 250, caller: "stock.transaction" }); results.push({ success: true }); }
  catch (error) { results.push(error); }
  results.push(xeve.requestDurableHandoff({ queue: true }, { syncWaitMs: 250, caller: "xEve.maintainPersistence" }));
  t.diagnostic(JSON.stringify({ row: "R1-mixed", waits, results }));
  assert.ok(waits.reduce((n, row) => n + row.ms, 0) <= 250, "one shared rolling-second budget");
  assert.ok(waits.reduce((n, row) => n + row.elapsed, 0) <= 300, "mixed turn cannot stall for seconds");
  assert.ok(waits.some(row => row.caller === "economy.persistState"), "caller option reaches the worker wait");
  assert.ok(results.every(result => result.pending === true));
  assert.deepEqual(errors, []);
});

function extracted(name) {
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/persistenceWorker.js"), "utf8");
  const ast = acorn.parse(source, { ecmaVersion: "latest" });
  let found;
  function scan(n) {
    if (!n || typeof n !== "object") return;
    if (n.type === "FunctionDeclaration" && n.id.name === name) found = source.slice(n.start, n.end);
    for (const value of Object.values(n)) {
      if (Array.isArray(value)) value.forEach(scan);
      else if (value && typeof value === "object" && value.type) scan(value);
    }
  }
  scan(ast); assert.ok(found); return found;
}

test("R1 labels: economy and default population waits have distinct save-phase labels and WARN callers", () => {
  const labels = [], warnings = [], ds = new BigInt64Array(new SharedArrayBuffer(24));
  Atomics.store(ds, 0, 1n);
  let monotonic = 0, wall = 1000000;
  const wait = vm.runInNewContext(extracted("warnSlowWait") + "\n" + extracted("waitDirect") + ";waitDirect", {
    directPending: new Map([[1, { table: "npcRuntimeState" }]]), state: { directState: ds },
    performance: { now: () => monotonic += 600 }, Date: { now: () => wall },
    Atomics, Number, Math, Map, SYNC_WAIT_DEADLINE_MS: 5000,
    DIRECT_COMPLETED_SLOT: 0, DIRECT_FAILED_SLOT: 1, DIRECT_EVENT_SLOT: 2,
    SLOW_WAIT_WARN_MS: 500, SLOW_WAIT_WARN_EVERY_MS: 60000,
    slowWaitWarnedAt: new Map(), slowWaitCounts: new Map(), settleDirect() {}, failDirect() {},
    timeoutValue: (value, fallback) => value ?? fallback,
    mainThreadBlockLedger: { measure: (_kind, _table, fn) => fn(), recordPhase: (kind, detail) => labels.push(`${kind}:${detail}`) },
    require: () => ({ warn: line => warnings.push(line) }),
    // b24: warnSlowWait's helpers for the process name and queue readout (sandbox deps only).
    blockedThreadName: () => "the game thread", describeSaveQueue: () => "queue 0 batches", saveQueueNow: () => ({}),
    waitedBatchAtStart: () => null, describeWaitedBatch: () => "", // #430 fix 3 (sandbox deps only)
  });
  wait(1, 250, "economy.persistState"); wall += 60001; wait(1); wall += 60001; wait(1, undefined, "economy.estate-438");
  assert.deepEqual(labels, ["waitDirect:npcRuntimeState:economy.persistState", "waitDirect:npcRuntimeState", "waitDirect:npcRuntimeState:economy.estate-438"]);
  assert.match(warnings[0], /caller=economy.persistState/); assert.doesNotMatch(warnings[1], /caller=/);
});

test("R1 deferred labels: a caller tag without syncWaitMs preserves the default worker timeout", t => {
  const original = worker.waitDirect, options = [];
  const wait = t.mock.method(worker, "waitDirect", (seq, timeoutMs, caller) => {
    options.push({ timeoutMs, caller }); return original(seq, timeoutMs, caller);
  });
  try {
    store.write("npcRuntimeState", "/430b-deferred", { value: 1 });
    assert.equal(store.flushTableSync("npcRuntimeState", { caller: "economy.estate-438" }).success, true);
    assert.ok(options.some(row => row.caller === "economy.estate-438"));
    assert.ok(options.every(row => row.timeoutMs === undefined), "label-only call has no short-wait option");
  } finally { wait.mock.restore(); }
});

test("L1: deferred ledger sites have no short wait option", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/services/xEve/xEveLedger.js"), "utf8");
  assert.doesNotMatch(source, /syncWaitMs/);
  assert.equal((source.match(/stateStore\.flushDurably\(\)/g) || []).length, 8);
});

test("L2: a five-second held ledger fence retains its original rollback result", () => {
  const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
  let blocked = false;
  const calls = [];
  const state = createStateStore({ repo: { ...createMemoryRepository(), flushTableSync(_table, options) {
    calls.push(options);
    if (blocked) {
      blocked = false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      return { success: false, pending: true, busy: true, timedOut: true };
    }
    return { success: true };
  } } });
  const ledger = require("../src/services/xEve/xEveLedger").createLedger({ stateStore: state, clock: () => 100 });
  ledger.createAccount({ accountID: "corp:a" }); ledger.createAccount({ accountID: "corp:b" });
  ledger.openBalance({ transactionID: "opening", accountID: "corp:a", amountCents: "5000" });
  blocked = true;
  const result = ledger.transfer({ transactionID: "held", fromAccountID: "corp:a", toAccountID: "corp:b", amountCents: "100" });
  assert.equal(result.success, false);
  assert.equal(ledger.getAccount("corp:a").balanceCents, "5000");
  assert.equal(ledger.getAccount("corp:b").balanceCents, "0");
  assert.equal(ledger.getTransaction("held").status, "failed");
  assert.equal(ledger.audit().success, true);
  assert.ok(calls.every(options => options?.syncWaitMs === undefined));
});

test("R1 fallback control: X-Eve synchronous compatibility waits opt in only from a resumable owner", () => {
  const { createStateStore, createMemoryRepository } = require("../src/services/xEve/xEveState");
  const calls = [], state = createStateStore({ repo: { ...createMemoryRepository(),
    flushTableAsync: undefined,
    flushTableSync(_table, options) { calls.push(options); return { success: true }; } } });
  state.requestDurableHandoff();
  state.requestDurableHandoff({ queue: true }, { syncWaitMs: 250, caller: "xEve.maintainPersistence" });
  assert.equal(calls[0], undefined);
  assert.equal(calls[1].syncWaitMs, 250);
  assert.equal(calls[1].caller, "xEve.maintainPersistence");
});
