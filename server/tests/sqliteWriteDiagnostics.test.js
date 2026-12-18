const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const Database = require("better-sqlite3");
const { createWriteDiagnostics, appendRecord } = require("../src/gameStore/writeDiagnostics");

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-write-diagnostics-"));
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { database: path.join(root, "test.sqlite"), cleanup: fn => cleanups.push(fn) };
}

function records(database) {
  const directory = `${database}.diagnostics`;
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.endsWith(".jsonl"))
    .flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").trim().split("\n")
      .filter(Boolean).map(line => { try { return JSON.parse(line); } catch (_) { return null; } }))
    .filter(Boolean);
}

test("a blocked renewal names the waiter while an independent observer captures the killed lock holder", { timeout: 15000 }, async t => {
  const { database, cleanup } = scratch(t);
  const oldSetting = process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
  process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS = "1";
  const store = require("../src/gameStore/sqliteStore");
  cleanup(() => {
    store.close();
    if (oldSetting === undefined) delete process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
    else process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS = oldSetting;
  });
  const db = store.init(database);
  const fence = store.acquirePersistenceOwner("wallet", "diagnostic-test-waiter", { leaseMs: 1000 });
  const child = fork(path.join(__dirname, "helpers/diagnosticLockHolder.js"), [database], {
    execArgv: [], stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "world" },
  });
  const exited = once(child, "exit");
  cleanup(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  assert.equal((await once(child, "message"))[0], "ready");
  const holding = once(child, "message");
  child.send("go");
  assert.equal((await holding)[0], "holding");
  db.pragma("busy_timeout = 100");
  assert.throws(() => store.renewPersistenceOwner(fence, { leaseMs: 60000 }), { code: "SQLITE_BUSY" });
  let captured;
  for (let n = 0; n < 60; n++) {
    captured = records(database).find(row => row.pid === child.pid && row.phase === "holding" && row.heldMs >= 900);
    if (captured) break;
    await delay(100);
  }
  assert.ok(captured, "observer must write while the holder's event loop remains blocked");
  child.kill();
  await exited;
  assert.throws(() => store.renewPersistenceOwner(fence, { leaseMs: 60000 }), { code: "PERSISTENCE_OWNER_STALE" });
  for (let n = 0; n < 100 && !records(database).some(row => row.errorCode === "PERSISTENCE_OWNER_STALE"); n++) {
    await delay(10);
  }
  const saved = records(database);
  assert.ok(saved.some(row => row.errorCode === "PERSISTENCE_OWNER_STALE" && row.leaseRemainingMs <= 0));
  const waiter = saved.find(row => row.operation === "renewPersistenceOwner" && row.event === "failed");
  assert.equal(waiter.errorCode, "SQLITE_BUSY");
  assert.equal(waiter.phase, "waiting");
  assert.equal(waiter.heldMs, 0);
  assert.equal(waiter.ownerRole, "wallet");
  assert.equal(waiter.ownerEpoch, fence.epoch);
  assert.ok(waiter.leaseRemainingMs > 0);
  assert.equal(captured.operation, "withPersistenceOwnerPublicationSync");
  assert.equal(captured.ownerRole, "world");
  assert.equal(captured.currentOperation, "replaceAll");
  assert.equal(captured.table, "diagnosticExample");
  assert.equal(captured.upsertCount, 1);
  assert.equal(captured.database, waiter.database);
  assert.ok(captured.heldMs >= 900);
  assert.ok(saved.some(row => row.pid === child.pid && row.event === "active"), "evidence survives abrupt exit");
  assert.ok(!saved.some(row => row.pid === child.pid && row.operation === captured.operation && row.event === "completed"));
});

test("short transactions stay quiet; failures retain table and row counts and still roll back", async t => {
  const { database, cleanup } = scratch(t);
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  db.exec("CREATE TABLE example (value TEXT)");
  diagnostics.transaction(db, "short", { table: "example" }, () => db.prepare("INSERT INTO example VALUES (?)").run("private payload")).immediate();
  const failure = Object.assign(new Error("private error message"), { code: "EXPECTED_FAILURE" });
  assert.throws(() => diagnostics.transaction(db, "save", {
    table: "example", upsertCount: 2, secret: "private metadata",
  }, () => { db.exec("DELETE FROM example"); throw failure; }).immediate(), error => error === failure);
  assert.equal(db.prepare("SELECT count(*) AS n FROM example").get().n, 1);
  await diagnostics.close();
  const saved = records(database);
  // #610: read the failure by its key, not by file position. A "short" transaction
  // that takes longer than SLOW_MS under load queues its own slow-save record
  // first, so records[0] is not the failure record on a loaded machine.
  const record = saved.find(row => row.errorCode === "EXPECTED_FAILURE");
  assert.ok(record, "the failed save is recorded");
  assert.equal(record.table, "example");
  assert.equal(record.upsertCount, 2);
  assert.equal(record.errorCode, "EXPECTED_FAILURE");
  assert.ok(!JSON.stringify(record).includes("private"));
  // The "no records after the short transaction" check, after close() so the
  // async writer has flushed: a committed short transaction is quiet unless it
  // really was slow enough to cross SLOW_MS -- then its only records are the
  // slow-transaction evidence (the observer's "active" snapshot and the
  // "completed" summary), never a failed record.
  const short = saved.filter(row => row.operation === "short");
  assert.ok(short.every(row => ["active", "completed"].includes(row.event) && row.elapsedMs >= 250),
    `a short transaction writes no record unless it really was slow: ${JSON.stringify(short)}`);
});

test("capture failure does not prevent writes and opt-out creates no files", t => {
  const { database, cleanup } = scratch(t);
  assert.equal(createWriteDiagnostics(database, { enabled: false }), null);
  assert.equal(fs.existsSync(`${database}.diagnostics`), false);
  fs.writeFileSync(`${database}.diagnostics`, "directory unavailable");
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  assert.equal(diagnostics.transaction(db, "write", {}, () => { db.exec("CREATE TABLE ok (id)"); return 42; }).immediate(), 42);
});

test("diagnostic logs rotate with one bounded backup", t => {
  const { database, cleanup } = scratch(t);
  const file = `${database}.jsonl`;
  fs.writeFileSync(file, "x".repeat(1024 * 1024));
  appendRecord(file, { event: "first" });
  assert.equal(fs.statSync(`${file}.1`).size, 1024 * 1024);
  fs.writeFileSync(file, "y".repeat(1024 * 1024));
  appendRecord(file, { event: "second" });
  assert.equal(fs.readFileSync(`${file}.1`, "utf8")[0], "y");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { event: "second" });
});

test("slow diagnostic output cannot delay delivery of a transaction failure", async t => {
  const { database, cleanup } = scratch(t);
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  const original = fs.appendFileSync;
  let ownerWrites = 0;
  t.mock.method(fs, "appendFileSync", function (...args) {
    if (String(args[0]).includes(".diagnostics")) {
      ownerWrites++;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    return original.apply(this, args);
  });
  const failure = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
  const started = performance.now();
  assert.throws(() => diagnostics.transaction(db, "renewPersistenceOwner", {}, () => {
    throw failure;
  }).immediate(), error => error === failure);
  const elapsed = performance.now() - started;
  assert.equal(ownerWrites, 0, "diagnostic file writes must not run on the lease owner's thread");
  assert.ok(elapsed < 200, `failure delivery took ${elapsed} ms`);
  await diagnostics.close();
  assert.ok(records(database).some(record => record.errorCode === "SQLITE_BUSY"));
});

test("a stalled completion consumer has a bounded queue and reports dropped evidence", async t => {
  const { database, cleanup } = scratch(t);
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  const failure = Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
  // Do not yield: acknowledgement delivery cannot run while these arrive.
  for (let n = 0; n < 256; n++) {
    assert.throws(() => diagnostics.transaction(db, "renewPersistenceOwner", {}, () => {
      throw failure;
    }).immediate(), error => error === failure);
  }
  await diagnostics.close();
  await diagnostics.close();
  const saved = records(database);
  assert.equal(saved.filter(row => row.event === "failed").length, 64);
  assert.equal(saved.find(row => row.event === "dropped").droppedRecords, 192);
});

test("a slow finishing phase remains visible while the connection thread is blocked", async t => {
  const { database, cleanup } = scratch(t);
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  // Wrap a real SQLite transaction to inject a deterministic finishing stall.
  const connection = { transaction(callback) {
    const transaction = db.transaction(callback);
    return { immediate() {
      const result = transaction.immediate();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1600);
      return result;
    } };
  } };
  assert.equal(diagnostics.transaction(connection, "save", {}, () => {
    db.exec("CREATE TABLE example (value)");
    return 42;
  }).immediate(), 42);
  await diagnostics.close();
  const saved = records(database);
  assert.ok(saved.some(row => row.event === "active" && row.phase === "finishing"));
  const completed = saved.find(row => row.event === "completed");
  assert.ok(completed.commitMs >= 1500);
  assert.equal(completed.phase, "finishing");
});

test("a 300 ms journal COMMIT records bounded slow-save phase diagnostics at the 250 ms threshold", async t => {
  const { database, cleanup } = scratch(t);
  const previous = process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
  process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS = "1";
  const store = require("../src/gameStore/sqliteStore");
  const ledger = require("../src/utils/mainThreadBlockLedger");
  const db = store.init(database);
  const fence = store.acquirePersistenceOwner("world", "phase-diagnostics-test", { leaseMs: 60000 });
  cleanup(() => { store.close(); if (previous === undefined) delete process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS;
    else process.env.EVEJS_SQLITE_WRITE_DIAGNOSTICS = previous; });
  const original = db.transaction;
  t.mock.method(db, "transaction", function (callback) {
    const transaction = original.call(this, callback);
    return { immediate() {
      const result = transaction.immediate();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
      return result;
    } };
  });
  ledger.beginWindow(performance.now());
  ledger.measureSave("gameStore.flushTable", "phaseExample", () => {
    ledger.measurePhase("diff", "phaseExample", () => JSON.stringify({ value: 1 }));
    store.enqueuePersistenceOperation("phaseExample", [["row", '{"value":1}']], [], fence);
  }, store.recordSaveDiagnostic);
  const phases = ledger.summarizeWindow().phases;
  for (const name of ["diff", "journal INSERT", "COMMIT"]) assert.ok(phases.some(row => row.label === name + ":phaseExample"));
  let saved;
  for (let i = 0; i < 100; i++) {
    saved = records(database).find(row => row.event === "slow-save" && row.table === "phaseExample");
    if (saved) break;
    await delay(10);
  }
  assert.ok(saved, "a transaction below the old one-second threshold must now be recorded");
  assert.ok(saved.elapsedMs >= 300); assert.ok(saved.savePhases.commitMs >= 290);
  assert.ok(saved.savePhases.journalInsertMs > 0); assert.ok(saved.savePhases.diffMs > 0);
  assert.equal(saved.savePhases.workerWaitMs, 0);
});

test("a slow-txn record carries the batch's upsertBytes (rows + bytes per txn: blocker 12 reads cost per MB), numbers only", async t => {
  const { database, cleanup } = scratch(t);
  const db = new Database(database);
  const diagnostics = createWriteDiagnostics(database, { enabled: true });
  cleanup(async () => { await diagnostics.close(); db.close(); });
  db.exec("CREATE TABLE example (value TEXT)");
  const failure = Object.assign(new Error("boom"), { code: "EXPECTED_FAILURE" });
  assert.throws(() => diagnostics.transaction(db, "save", { table: "example" }, () => {
    diagnostics.annotate({ table: "example", upsertCount: 3, upsertBytes: 123456, rowText: "private row text" });
    throw failure;
  }).immediate(), error => error === failure);
  await diagnostics.close();
  const [record] = records(database);
  assert.equal(record.upsertCount, 3);
  assert.equal(record.upsertBytes, 123456);
  assert.ok(!JSON.stringify(record).includes("private row text"), "only whitelisted numeric keys are kept");
});
