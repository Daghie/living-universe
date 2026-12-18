"use strict";

// b24 epoch-ack window (saves review b25, pre-existing since b22 A2 dec7b9a7).
// On the direct lane the table's journal epoch moves at the worker's ACK. A resumable
// fence reads a value, hands off, and on "pending" waits until getTableJournalEpoch()
// passes the stored value. If an OLDER batch of the same table was in flight (taken
// before the caller's writes), that older ack moved the epoch past the stored value and
// the caller treated rows that were in no batch as durable (cargo credited for a mining
// debit a crash could still lose). Fences now store getTableJournalMark(): batches taken,
// the in-flight one included.
//
// Deterministic: another process holds the SQLite write lock, so batch X stays in flight
// until the test releases it, and holdTableFlush keeps the next batch from being taken.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const store = require("../src/gameStore");
const { handoffFence } = require("../src/gameStore/durableHandoff");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const miningRows = require("./helpers/miningRowFixture");

const DB_PATH = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const T = "shipDirt", OTHER = "shipKillCounters";        // non-LU tables, as b22A2DirectStore

async function lockFromAnotherProcess(holdMs = 15000) {
  const script = `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});const db=new D(${JSON.stringify(DB_PATH)});` +
    `db.pragma("busy_timeout=5000");db.exec("BEGIN IMMEDIATE");console.log("locked");const end=()=>{try{db.exec("ROLLBACK")}catch(e){}process.exit(0)};` +
    `setTimeout(end,${holdMs});process.stdin.on("data",end);`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
  // The lock may already have let go on its own timer: a write to its closed stdin then fails as an
  // async EPIPE, so swallow pipe errors and do not write once the child has exited.
  child.stdin.on("error", () => {});
  const done = new Promise(resolve => child.once("exit", resolve));
  return { done, release: () => { try { if (child.exitCode === null && child.signalCode === null) child.stdin.write("x"); } catch (error) { /* already gone */ } return done; } };
}
function durableCount(table, like) {
  const db = new Database(DB_PATH, { readonly: true });
  try { return db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(like).n; }
  catch (error) { return 0; } finally { db.close(); }
}
async function until(check, ms, what) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await delay(5);
  }
}

test("RED before the fix: an OLDER in-flight batch's ack does not pass a later pending fence", async t => {
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());

  assert.equal(store.write(T, "/ackwin_x1", { n: 1 }).success, true);
  assert.equal(store.flushTableAsync(T).success, true);               // batch X, taken now
  assert.equal(store.isTableFlushInFlight(T), true, "X is held in flight by the lock");

  assert.equal(store.write(T, "/ackwin_c1", { n: 2 }).success, true); // the caller's row: in no batch
  const fenced = handoffFence(store, T);
  assert.equal(fenced.pending, true, "blocked behind X: pending");
  assert.ok(Number.isFinite(fenced.epoch));

  const releaseHold = store.holdTableFlush(T);                        // no batch Y yet
  await lock.release();
  await until(() => !store.isTableFlushInFlight(T), 10000, "X acknowledged");
  assert.equal(durableCount(T, "ackwin_x1%"), 1, "control: X committed");
  assert.equal(durableCount(T, "ackwin_c1%"), 0, "control: the caller's row is in no batch yet");
  assert.equal(store.getTableJournalEpoch(T) > fenced.epoch, false,
    `X's ack must not pass the fence (epoch ${store.getTableJournalEpoch(T)}, stored ${fenced.epoch})`);

  releaseHold();
  await store.waitForTableFlush(T);
  await until(() => store.getTableJournalEpoch(T) > fenced.epoch, 10000, "the caller's own batch");
  assert.equal(durableCount(T, "ackwin_c1%"), 1, "passed only once the row is durable");
});

test("mark counts the in-flight batch; the epoch reaches it at the ack", async t => {
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  const before = store.getTableJournalEpoch(T);
  assert.equal(store.getTableJournalMark(T), before, "idle: mark == epoch");
  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());
  assert.equal(store.write(T, "/ackwin_m1", { n: 1 }).success, true);
  store.flushTableAsync(T);
  assert.equal(store.getTableJournalMark(T), before + 1, "the taken batch counts in the mark");
  assert.equal(store.getTableJournalEpoch(T), before, "not in the epoch before its ack");
  await lock.release();
  await until(() => !store.isTableFlushInFlight(T), 10000, "acknowledged");
  assert.equal(store.getTableJournalEpoch(T), before + 1);
  assert.equal(store.getTableJournalMark(T), before + 1);
});

test("control (no starvation): a fence blocked by ANOTHER table's batch passes after its own batch", async t => {
  store.ensureTable(T); store.ensureTable(OTHER);
  assert.equal(store.flushTableSync(T).success, true);
  assert.equal(store.flushTableSync(OTHER).success, true);
  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());
  assert.equal(store.write(OTHER, "/ackwin_o1", { n: 1 }).success, true);
  store.flushTableAsync(OTHER);                                       // another table in flight
  assert.equal(store.write(T, "/ackwin_c2", { n: 2 }).success, true);
  const fenced = handoffFence(store, T);
  assert.equal(fenced.pending, true, "queued behind the other table's batch");
  await lock.release();
  await until(() => store.getTableJournalEpoch(T) > fenced.epoch, 10000, "T's own queued batch");
  assert.equal(durableCount(T, "ackwin_c2%"), 1, "durable when the epoch passed");
});

// Cross-table: the LU runtime credits the pilot's cargo (npcRuntimeState) only once the
// virtual-mining receipt + rock debit (miningRuntimeState) answer success. An older mining
// batch's ack must not open that gate while the receipt is in no batch.
test("cross-table: an older mining batch's ack does not let a virtual-mining receipt pass (no cargo credit yet)", async t => {
  const M = "miningRuntimeState", S = 30007001, S2 = 30007002;
  store.ensureTable(M);
  assert.equal(store.write(M, `/systems/${S}`, miningRows.system(S, 1, 10, 0)).success, true);
  assert.equal(store.write(M, `/systems/${S2}`, miningRows.system(S2, 1, 10, 0)).success, true);
  assert.equal(store.flushTableSync(M).success, true);
  const rocks = id => Object.keys(store.read(M, `/systems/${id}/entities`).data || {});
  const service = createVirtualMiningTransactionService({ repository: store, tableName: M });
  const request = { transactionID: "b24-ackwin:virtual:1", eventID: "b24-ackwin", systemID: S, beltID: 40_291_748,
    allocations: [{ entityID: Number(rocks(S)[0]), requestedQuantity: 5 }] };
  const options = { nowMs: 1_000_000, isSystemSceneLoaded: () => false };
  const receiptCount = () => {
    const db = new Database(DB_PATH, { readonly: true });
    try { return db.prepare(`SELECT count(*) AS n FROM "${M}" WHERE json LIKE ?`).get("%b24-ackwin:virtual:1%").n; }
    finally { db.close(); }
  };

  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());
  assert.equal(store.write(M, `/systems/${S2}/entities/${rocks(S2)[0]}/remainingQuantity`, 1).success, true);
  assert.equal(store.flushTableAsync(M).success, true);               // older batch X (no receipt)
  assert.equal(store.isTableFlushInFlight(M), true);

  const first = service.applyPersistedMiningBatch(request, options);  // receipt + debit, blocked behind X
  assert.equal(first.success, false);
  assert.equal(first.pending, true, "staged behind X");

  const releaseHold = store.holdTableFlush(M);
  await lock.release();
  await until(() => !store.isTableFlushInFlight(M), 10000, "X acknowledged");
  assert.equal(receiptCount(), 0, "control: the receipt is in no batch");
  const early = service.applyPersistedMiningBatch(request, options);
  assert.equal(early.success, false, "X's ack must not answer success: the runtime would credit cargo now");
  // Under the fix the retry passes the epoch check and reaches the held table (the store answers
  // TABLE_FLUSH_HELD, the service PERSISTENCE_FAILED); no other failure may satisfy this row.
  assert.equal(early.errorMsg, "PERSISTENCE_FAILED", JSON.stringify(early));
  assert.equal(early.pending, false, "the held flush, not a pending epoch wait");

  releaseHold();
  await store.waitForTableFlush(M);
  const settled = service.applyPersistedMiningBatch(request, options);
  assert.equal(settled.success, true, "durable once its own batch is acknowledged");
  assert.equal(receiptCount() > 0, true, "the receipt is in the journal");
});

// Economy: livingEconomyState.stageTable / isStagedDurable (source journal, stock, home work).
test("economy stageTable: an older batch's ack does not make a staged checkpoint durable", async t => {
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const J = economy.SOURCE_JOURNAL_TABLE_NAME;
  store.ensureTable(J);
  assert.equal(store.flushTableSync(J).success, true);
  const inJournal = like => {
    const db = new Database(DB_PATH, { readonly: true });
    try { return db.prepare(`SELECT count(*) AS n FROM "${J}" WHERE json LIKE ?`).get(like).n; }
    catch (error) { return 0; } finally { db.close(); }
  };
  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());
  assert.equal(store.write(J, "/eventsByID/ackwin_old", { eventID: "ackwin_old" }).success, true);
  assert.equal(store.flushTableAsync(J).success, true);               // older batch X
  assert.equal(store.write(J, "/eventsByID/ackwin_new", { eventID: "ackwin_new" }).success, true);
  const staged = economy.stageTable(J, () => ({ success: true }));
  assert.equal(staged.pending, true, "blocked behind X");

  const releaseHold = store.holdTableFlush(J);
  await lock.release();
  await until(() => !store.isTableFlushInFlight(J), 10000, "X acknowledged");
  assert.equal(inJournal("%ackwin_new%"), 0, "control: the staged row is in no batch");
  assert.equal(economy.isStagedDurable(staged), false, "X's ack must not make the checkpoint durable");

  releaseHold();
  await store.waitForTableFlush(J);
  await until(() => economy.isStagedDurable(staged), 10000, "its own batch");
  assert.equal(inJournal("%ackwin_new%") > 0, true, "durable only once the row is in the journal");
});

// Saves review: a sync flush resolves the older in-flight batch first, then bumps; the epoch
// never goes backwards and mark == epoch once nothing is in flight.
test("a sync flush over an in-flight batch keeps the epoch monotonic and ends with mark == epoch", async t => {
  store.ensureTable(T);
  assert.equal(store.flushTableSync(T).success, true);
  // The sync fence blocks this thread, so the lock lets go on its own timer (another process).
  const lock = await lockFromAnotherProcess(400);
  t.after(() => lock.release());
  assert.equal(store.write(T, "/ackwin_s1", { n: 1 }).success, true);
  store.flushTableAsync(T);
  const xMark = store.getTableJournalMark(T);
  const epochBefore = store.getTableJournalEpoch(T);
  assert.equal(store.write(T, "/ackwin_s2", { n: 2 }).success, true);
  assert.equal(store.flushTableSync(T).success, true);                // waits behind X, then its own batch
  assert.equal(store.isTableFlushInFlight(T), false);
  assert.ok(store.getTableJournalEpoch(T) > xMark, "past X's mark: X and the sync batch are both durable");
  assert.ok(store.getTableJournalEpoch(T) >= epochBefore, "monotonic");
  assert.equal(store.getTableJournalMark(T), store.getTableJournalEpoch(T), "idle: mark == epoch");
});

// Exactly-once: the LU runtime applies the virtual-mining debit only after its mining intent
// (npcRuntimeState) is durable: livingStateStore.flushDurably({ queue: true }) stores
// fenced.epoch, and the retry waits for journalEpoch() > it (livingUniverseRuntime
// completeVirtualMiningDuty). An older npcRuntimeState batch's ack must not pass it.
test("mining intent (exactly-once): an older npcRuntimeState ack does not release the debit", async t => {
  const lus = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const N = "npcRuntimeState";
  store.ensureTable(N);
  assert.equal(store.flushTableSync(N).success, true);
  const inJournal = like => {
    const db = new Database(DB_PATH, { readonly: true });
    try { return db.prepare(`SELECT count(*) AS n FROM "${N}" WHERE json LIKE ?`).get(like).n; }
    catch (error) { return 0; } finally { db.close(); }
  };
  const lock = await lockFromAnotherProcess();
  t.after(() => lock.release());
  assert.equal(store.write(N, "/livingUniverseFlightsV2/ackwin_f_old", { flightID: "ackwin_f_old" }).success, true);
  assert.equal(store.flushTableAsync(N).success, true);               // older batch X
  assert.equal(store.write(N, "/livingUniverseFlightsV2/ackwin_f_intent",
    { flightID: "ackwin_f_intent", miningManifest: { pendingVirtualMining: { cyclesRun: 1 } } }).success, true);
  const fenced = lus.flushDurably({ queue: true });                    // the runtime's intent fence
  assert.equal(fenced.pending, true, "blocked behind X");
  assert.ok(Number.isFinite(fenced.epoch));

  const releaseHold = store.holdTableFlush(N);
  await lock.release();
  await until(() => !store.isTableFlushInFlight(N), 10000, "X acknowledged");
  assert.equal(inJournal("%ackwin_f_intent%"), 0, "control: the intent is in no batch");
  assert.equal(lus.journalEpoch() > fenced.epoch, false,
    "X's ack must not release the debit while the intent is in no batch");

  releaseHold();
  await store.waitForTableFlush(N);
  await until(() => lus.journalEpoch() > fenced.epoch, 10000, "the intent's own batch");
  assert.equal(inJournal("%ackwin_f_intent%") > 0, true, "released only once the intent is durable");
});
