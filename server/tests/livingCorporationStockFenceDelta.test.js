"use strict";

// go1q 76 (6 Dec 2026): a stock custody fence must carry the rows its custody
// transaction wrote, not every dirty row of livingCorporationStock.
//
// The observed failure (drive1 lu/internal-docs/DIAG-escapeworld-20261206.md): in
// livingMissionEscapeWorld every faction.transaction fence waited on a batch of
// 14,911-18,911 rows / 11.7-16.5 MB, the whole dirty set of the table, and on a
// disk stall the 5 s sync-fence deadline turned it into FLUSH_ERROR. The rest
// of the world's rows are other writers' work; they have their own debounce.
//
// Rows (a) and (c) are RED on 3a1a521a1: the fence carries the table. (b) and
// (d) are the crash rows that bite if the scoped fence ever returns before its
// own batch is acknowledged, or if a scoped fence drops a row.

require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });

const stage = process.argv[2];

const TABLE = "livingCorporationStock";
const STORE_SRC = "../src/gameStore";
const LEDGER_SRC = "../src/space/npc/ambientTraffic/livingCorporationStock";
const OWNERS_SRC = "../src/space/npc/ambientTraffic/factionProductionOwners";

function employer() {
  return require(OWNERS_SRC).EMPLOYERS[0];
}

// The one-row custody write used by the rows below: a real transaction op
// (startingDeepCoreOnce in "creation" mode stages exactly one row and fences).
function deepCorePlan(overrides = {}) {
  const owner = employer();
  return { contract: "faction-starting-deepcore/2", quantity: 5, typeID: 34, stationID: 60003760,
    factionID: owner.factionID, corporationID: owner.corporationID, mode: "creation", atMs: 1000, ...overrides };
}

// A foldable custody row: status credited, old enough, one item, and a token
// whose economy source is gone (sourceLive answers false in the rows).
const FOLD_TOKEN = "LER-REPRO-700:ore:500";
function foldableCustodyRow(owner) {
  return { factionID: owner.factionID, stationID: 60003760, status: "credited", token: FOLD_TOKEN,
    items: [{ typeID: 34, quantity: 5 }], createdAtMs: 1000, updatedAtMs: 1000 };
}

// Rows another writer (genesis in the observed world) left dirty but unsent.
// `first` keeps two tests from writing the same paths with the same values:
// an unchanged row is dirty but contributes no upsert to the diff.
function seedOtherWritersRows(store, count, first = 1000) {
  store.ensureTable(TABLE);
  for (let index = 0; index < count; index += 1) {
    const written = store.write(TABLE, `/factionBalancesByID/${first + index}:60003760:34`,
      { corporationID: first + index, stationID: 60003760, typeID: 34, available: index });
    if (!written.success) throw new Error("seed write failed: " + written.errorMsg);
  }
}

// Every direct batch the persistence worker was handed for this table.
function captureStockBatches(t) {
  const worker = require("../src/gameStore/persistenceWorker");
  const batches = [];
  const realSubmit = worker.submitDirect;
  t.mock.method(worker, "submitDirect", (dbPath, table, upserts, deletes) => {
    if (table === TABLE) {
      batches.push({ upserts: upserts.length, deletes: deletes.length,
        keys: upserts.map(entry => entry[0]).slice(0, 4) });
    }
    return realSubmit(dbPath, table, upserts, deletes);
  });
  return batches;
}

// ── Child stages (the file doubles as its own worker) ─────────────────────

if (stage === "ack-upsert") {
  const store = require(STORE_SRC);
  const { createCorporationStockLedger } = require(LEDGER_SRC);
  const ledger = createCorporationStockLedger();
  seedOtherWritersRows(store, 120);
  const seedFlush = store.flushTableSync(TABLE);
  if (!seedFlush.success) throw new Error("seed flush failed: " + seedFlush.errorMsg);
  console.log("SEED-DURABLE");
  const result = ledger.factionResources.startingDeepCoreOnce(deepCorePlan());
  if (!result || result.success !== true) throw new Error("one-row transaction failed: " + JSON.stringify(result));
  console.log("ACK " + employer().factionID);
  // Acknowledged means durable: the change must already be on disk.
  process.kill(process.pid, "SIGKILL");
  process.exit(4); // not reached under a real SIGKILL
} else if (stage === "verify-upsert") {
  const store = require(STORE_SRC);
  const row = store.read(TABLE, "/factionStartingDeepCoreByID/" + employer().factionID);
  const seedRow = store.read(TABLE, "/factionBalancesByID/1000:60003760:34");
  const evidence = { present: Boolean(row && row.success === true && row.data), seedPresent: Boolean(seedRow && seedRow.success === true) };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.present || !evidence.seedPresent) process.exit(2);
  console.log("VERIFY-OK");
} else if (stage === "ack-delete") {
  const store = require(STORE_SRC);
  const { createCorporationStockLedger } = require(LEDGER_SRC);
  const ledger = createCorporationStockLedger({ stockCustodyBounded: false });
  const owner = employer();
  seedOtherWritersRows(store, 120);
  store.write(TABLE, "/factionUsageBootstrap", { revision: 2 });
  for (let index = 0; index < 5; index += 1) {
    store.write(TABLE, `/factionCustodyByID/500003:probe${index}`,
      { ...foldableCustodyRow(owner), items: [{ typeID: 34 + index, quantity: 5 }], token: FOLD_TOKEN });
  }
  store.write(TABLE, "/factionCustodyByID/500003:keep", { ...foldableCustodyRow(owner), status: "issued", token: FOLD_TOKEN });
  const seedFlush = store.flushTableSync(TABLE);
  if (!seedFlush.success) throw new Error("seed flush failed: " + seedFlush.errorMsg);
  console.log("SEED-DURABLE");
  for (let index = 0; index < 5; index += 1) {
    const result = ledger.factionResources.compactCustody({ sourceLive: () => false, nowMs: 5000, minAgeMs: 10, maxOperations: 1 });
    if (!result || result.folded !== 1) throw new Error("compaction " + index + " folded " + JSON.stringify(result));
  }
  console.log("ACK deletes=5");
  process.kill(process.pid, "SIGKILL");
  process.exit(4); // not reached under a real SIGKILL
} else if (stage === "verify-delete") {
  const store = require(STORE_SRC);
  const custody = store.read(TABLE, "/factionCustodyByID");
  const rows = custody && custody.success === true && custody.data ? custody.data : {};
  const rollup = store.read(TABLE, "/factionCustodyRollupByID");
  const rollupRows = rollup && rollup.success === true && rollup.data ? rollup.data : {};
  const seeded = store.read(TABLE, "/factionBalancesByID/1000:60003760:34");
  const evidence = {
    foldedGone: [0, 1, 2, 3, 4].every(index => rows[`500003:probe${index}`] === undefined),
    keptPresent: Boolean(rows["500003:keep"]),
    rollupTypes: Object.keys(rollupRows).length,
    seedPresent: Boolean(seeded && seeded.success === true),
  };
  console.log("EVIDENCE " + JSON.stringify(evidence));
  if (!evidence.foldedGone || !evidence.keptPresent || evidence.rollupTypes < 5 || !evidence.seedPresent) process.exit(2);
  console.log("VERIFY-OK");
} else {
  // node --test parent mode.
  const test = require("node:test");
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { spawnSync } = require("node:child_process");
  const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
  const { stoppedByHardKill } = require("./helpers/hardKill");
  const SELF = path.join(__dirname, "livingCorporationStockFenceDelta.test.js");

  test("a one-row custody transaction's fence submits one row, not the dirty table", async (t) => {
    const store = require(STORE_SRC);
    const { createCorporationStockLedger } = require(LEDGER_SRC);
    const batches = captureStockBatches(t);
    const ledger = createCorporationStockLedger();
    seedOtherWritersRows(store, 400);
    t.after(() => store.waitForTableFlush(TABLE));
    batches.length = 0;
    const result = ledger.factionResources.startingDeepCoreOnce(deepCorePlan());
    assert.equal(result.success, true);
    assert.equal(batches.length, 1, "the fence submitted one batch");
    assert.equal(batches[0].upserts + batches[0].deletes, 1,
      `the fence carried ${batches[0].upserts + batches[0].deletes} rows (other writers' rows must stay dirty)`);
  });

  test("a custody delete fence carries the delete, not the dirty table", async (t) => {
    const store = require(STORE_SRC);
    const { createCorporationStockLedger } = require(LEDGER_SRC);
    const ledger = createCorporationStockLedger({ stockCustodyBounded: false });
    const owner = employer();
    const batches = captureStockBatches(t);
    // The rows the delete acts on are durable first: a tombstone needs a row on disk.
    store.ensureTable(TABLE);
    store.write(TABLE, "/factionUsageBootstrap", { revision: 2 });
    store.write(TABLE, "/factionCustodyByID/500003:probe", foldableCustodyRow(owner));
    const seedFlush = store.flushTableSync(TABLE);
    assert.equal(seedFlush.success, true, "the delete target must be durable before the fence");
    // Other writers' rows, dirty and unsent (genesis in the observed world).
    seedOtherWritersRows(store, 400, 5000);
    t.after(() => store.waitForTableFlush(TABLE));
    batches.length = 0;
    const result = ledger.factionResources.compactCustody({ sourceLive: () => false, nowMs: 5000, minAgeMs: 10, maxOperations: 1 });
    assert.equal(result.folded, 1);
    assert.equal(batches.length, 1, "the fence submitted one batch");
    assert.equal(batches[0].deletes, 1, "the deleted custody row is carried by the fence");
    assert.ok(batches[0].upserts + batches[0].deletes <= 5,
      `the fence carried ${batches[0].upserts + batches[0].deletes} rows (the delete and its rollup only)`);
    const gone = store.read(TABLE, "/factionCustodyByID/500003:probe");
    assert.notEqual(gone.success, true, "the custody row left the cache with the transaction");
  });

  // FINAL-76 F1 (6 Dec): the scoped branch used to run sameEntityDirtyKeys per scoped key, and each call
  // split every dirty key: O(K x D). A genesis / orphan-return transaction names every dirty key (K ~= D),
  // so the whole K x D scan ran before the "nothing else is dirty" fallback could drop it; at 4,000 rows that
  // was ~1,480 ms of game-thread CPU (probe on f9ced6a55), while the flush itself is ~30 ms.
  test("a bulk scoped fence over a few thousand keys costs one linear pass, not O(K x D)", (t) => {
    const store = require(STORE_SRC);
    const { performance } = require("node:perf_hooks");
    const N = 4000;
    // Start from a clean table so the shape is exactly the observed one: the scope below names every dirty key.
    assert.equal(store.flushTableSync(TABLE).success, true, "the table starts clean");
    t.after(() => store.waitForTableFlush(TABLE));
    store.ensureTable(TABLE);
    const scope = store.beginWriteScope(TABLE);
    for (let index = 0; index < N; index += 1) {
      const written = store.write(TABLE, `/factionBalancesByID/${20000 + index}:60003760:34`,
        { corporationID: 20000 + index, stationID: 60003760, typeID: 34, available: index });
      assert.equal(written.success, true, "seed write " + index);
    }
    const onlyKeys = new Set(scope.keys);
    scope.end();
    const started = performance.now();
    const result = store.flushTableSync(TABLE, { caller: "test.bulkScope", onlyKeys });
    const elapsed = performance.now() - started;
    assert.equal(result.success, true, JSON.stringify(result));
    assert.equal(onlyKeys.size, N + 1, "the scope names every dirty key (genesis shape: K == D)");
    // Same shape on f9ced6a55 (the pre-fix head): ~1,480 ms; on the fix: ~30 ms. 800 ms fails the old code
    // and leaves a >20x margin for slice noise.
    assert.ok(elapsed < 800, `a bulk scoped fence took ${elapsed.toFixed(0)} ms (bound 800 ms; O(K x D) costs ~1,480 ms here)`);
  });

  // go1q 85 (7 Dec, DIAG c34 stock fence Q4): a fence whose scope names the whole dirty set gains nothing
  // from the direct lane - the store flushes the table anyway - so flushStock keeps base's queued handoff
  // there: durable with no wait while the worker is free, the sync deadline only when it is busy. The shape
  // is the genesis one from row (c): a clean table, then one transaction whose own writes are every dirty key.
  // The call is what this row pins (76 went straight to flushTableSync); whether the free worker answers
  // durable or the busy one forces the fallback is the worker's state, not this decision, and the stub rows
  // in livingCorporationStockFenceQueue.test.js pin the no-wait answer exactly.
  test("a fence that names the whole dirty set asks the queued handoff, not the direct lane", async (t) => {
    const store = require(STORE_SRC);
    const { createCorporationStockLedger } = require(LEDGER_SRC);
    const owner = employer();
    assert.equal(store.flushTableSync(TABLE).success, true, "the table starts clean");
    // A sync fence can return before the worker's ack clears the in-flight entry.
    await store.waitForTableFlush(TABLE);
    t.after(() => store.waitForTableFlush(TABLE));
    // The caller's predicate, end to end: the store answers, the repository forwards it.
    assert.equal(store.getDirtyRowCount(TABLE), 0, "a clean table reports no dirty rows");
    // One unlocalized balance: importDeployments moves it to the headquarters station and marks the
    // source localized - two rows, and on a clean table exactly the dirty set the fence names.
    store.ensureTable(TABLE);
    const seeded = store.write(TABLE, `/factionBalancesByID/${owner.factionID}:34`,
      { factionID: owner.factionID, typeID: 34, available: 7 });
    assert.equal(seeded.success, true, "seed write");
    assert.equal(store.flushTableSync(TABLE).success, true, "the seeded row is durable first");
    await store.waitForTableFlush(TABLE);
    const realAsync = store.flushTableAsync;
    const queued = [];
    t.mock.method(store, "flushTableAsync", (table, options) => {
      if (table === TABLE && options && options.queue === true) queued.push(table);
      return realAsync.call(store, table, options);
    });
    const ledger = createCorporationStockLedger({ factionMigrationStation: () => 60003760 });
    // importDeployments has no return value: it reports failure by throwing.
    assert.doesNotThrow(() => ledger.factionResources.importDeployments());
    assert.equal(queued.length, 1,
      "the fence asked the queued journal lane first (go1q 76 called flushTableSync directly instead)");
  });

  // FINAL-76 F3 (6 Dec): the direct (scoped) fence path answers a held table without busy:true, so flushStock
  // threw a hard DEPLOYMENT failure instead of a retryable pending. Unreachable today (no holdTableFlush on the
  // stock table), one line to make the two paths answer alike.
  test("a held table's direct fence answer is retryable (busy:true), not a hard failure", () => {
    const store = require(STORE_SRC);
    const release = store.holdTableFlush(TABLE);
    try {
      const result = store.flushTableSync(TABLE, { caller: "test.held" });
      assert.equal(result.success, false);
      assert.equal(result.errorMsg, "TABLE_FLUSH_HELD");
      assert.equal(result.busy, true, "a direct held answer must read as pending (busy), like handoffOrSync's");
    } finally {
      release();
    }
  });

  function scratchRoot() {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "go1q76-fence-"));
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(root, ".evejs-test-store-attestation.json"), JSON.stringify({
      schemaVersion: 1, kind: "evejs-test-store", createdBy: "server/tests/helpers/isolatedGameStore.js",
      storeRoot: root, dataDir, createdAtMs: Date.now(), pid: process.pid,
    }, null, 2));
    const env = {
      ...process.env,
      EVEJS_TEST_STORE_ISOLATED: "1",
      EVEJS_TEST_STORE_ROOT: root,
      EVEJS_GAMESTORE_DATA_DIR: dataDir,
      EVEJS_GAMESTORE_OWNER_ROLE: "world",
      // The verify process must take the store over after the hard kill without
      // waiting a production lease; 3 s is the documented test floor.
      EVEJS_PERSISTENCE_OWNER_LEASE_MS: "3000",
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const run = childStage => spawnSync(process.execPath, ["--max-old-space-size=768", SELF, childStage], {
      env, encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024,
    });
    return { root, run };
  }

  test("an acknowledged one-row custody change survives SIGKILL immediately after the fence returns", (t) => {
    const { root, run } = scratchRoot();
    try {
      const ack = run("ack-upsert");
      t.diagnostic(`ACK exit=${ack.status} signal=${ack.signal}\n${(ack.stdout || "").trim()}`);
      if (ack.stderr) t.diagnostic(ack.stderr);
      assert.ok(stoppedByHardKill(ack, "ACK " + employer().factionID), "the ack stage must be SIGKILLed after acknowledging");
      const verify = run("verify-upsert");
      t.diagnostic(`VERIFY exit=${verify.status}\n${(verify.stdout || "").trim()}`);
      if (verify.stderr) t.diagnostic(verify.stderr);
      assert.equal(verify.status, 0, "a fresh process must find the acknowledged row on disk");
      assert.match(verify.stdout, /VERIFY-OK/);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
  });

  test("acknowledged custody deletes survive SIGKILL and leave the rest of the table intact", (t) => {
    const { root, run } = scratchRoot();
    try {
      const ack = run("ack-delete");
      t.diagnostic(`ACK exit=${ack.status} signal=${ack.signal}\n${(ack.stdout || "").trim()}`);
      if (ack.stderr) t.diagnostic(ack.stderr);
      assert.ok(stoppedByHardKill(ack, "ACK deletes=5"), "the ack stage must be SIGKILLed after acknowledging the deletes");
      const verify = run("verify-delete");
      t.diagnostic(`VERIFY exit=${verify.status}\n${(verify.stdout || "").trim()}`);
      if (verify.stderr) t.diagnostic(verify.stderr);
      assert.equal(verify.status, 0, "a fresh process must see the deletes and the untouched rows");
      assert.match(verify.stdout, /VERIFY-OK/);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* best effort */ }
    }
  });
}
