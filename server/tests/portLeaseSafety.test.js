"use strict";

// LEASE SAFETY (port 261126.2; W15 DESIGN sec 19 L1 / L1b / L3; R35 C1-C6). Real persistence worker + real SQLite in an attested isolated store (the b22A2LeaseLane pattern).
// The 84 s npcRuntimeSyncBatch of the rehearse ended with the world lease expired although no renewal had failed: the lease keeper is a timer on the SAME thread that runs the write
// txns. Now a fenced write txn refreshes the lease as its LAST statement (L1), a BUSY renewal is retried soon instead of a full interval later (L1b), and the keeper's counters are
// visible (L3). Test hooks (attested store only, R35 C4): EVEJS_TEST_DIRECT_HOLD '<point>:<table>:<ms>', EVEJS_TEST_DIRECT_THROW '<point>:<table>', EVEJS_TEST_LEASE_BUSY_MS.
//   R-L1a the rehearse case: a 5 s txn with a 3 s lease and 2 batches behind it all commit, no lapse            (RED on 50d3a3dc2: the next batch fails 'stale or inactive')
//   R-L1b fail closed: a takeover between two batches fails ours with PERSISTENCE_OWNER_STALE and leaves the successor's lease alone; the refresh UPDATE carries the full fence
//   R-L1c bounded cost: many short batches refresh at most once per renew interval
//   R-L1d rollback: a txn that throws after its refresh advances neither the stored lease nor the published one
//   R-L1f a foreign writer holds the lock across two due renews: the busy renewal is retried and the lease never lapses; with the retry off (the old keeper) it lapses  (RED on 50d3a3dc2)
//   R-L3  the keeper counters (renewBusySkipped, maxRenewGapMs, ...) are reported
require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
const { foreignWriteLock } = require("./helpers/foreignLock");

const ENV_KEYS = ["EVEJS_GAMESTORE_OWNER_ROLE", "EVEJS_DIRECT_CHUNK_MAX_ROWS", "EVEJS_DIRECT_WRITER_GAP_MS", "EVEJS_TEST_DIRECT_HOLD", "EVEJS_TEST_DIRECT_THROW", "EVEJS_TEST_LEASE_BUSY_MS", "EVEJS_OWNER_RENEW_RETRY_MS", "EVEJS_OWNER_RENEW_RETRY_BUSY_MS"];

function boot(t, { leaseMs, renewMs, env = {} }) {
  const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-leasesafety-"));
  const dbPath = path.join(root, "lease.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  const failed = [], recovered = [];
  controller.onDirectFailed(op => failed.push(op));
  controller.onOwnerRecovered(info => recovered.push(info));
  let down = false;
  const shutdown = async () => { if (down) return; down = true; await controller.shutdown(); };
  t.after(async () => {
    await shutdown();
    sqliteStore.close();
    for (const key of ENV_KEYS) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  controller.configureOwner({ role: "world", instanceId: "lease-safety", leaseMs });
  controller.acquireOwner(dbPath, { leaseMs });
  controller.startOwnerLease(dbPath, { leaseMs, renewMs });
  const stored = () => { const db = new Database(dbPath, { readonly: true }); try { return db.prepare("SELECT lease_expires_at, epoch FROM _persistence_owners WHERE owner_role = 'world'").get(); } finally { db.close(); } };
  return { controller, dbPath, failed, recovered, shutdown, stored };
}
const rows = (key) => [[key, JSON.stringify({ k: key })]];

test("R-L1a the rehearse case: a 5 s txn with a 3 s lease, two batches queued behind it - all commit, no lapse, the lease is fresh after the commit", { timeout: 60000 }, async t => {
  const f = boot(t, { leaseMs: 3000, renewMs: 1000, env: { EVEJS_TEST_DIRECT_HOLD: "in-txn:holdT:5000" } });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const startedAt = Date.now();
  const hold = f.controller.submitDirect(f.dbPath, "holdT", rows("h"), []);
  f.controller.submitDirect(f.dbPath, "behindA", rows("a"), []);
  const last = f.controller.submitDirect(f.dbPath, "behindB", rows("b"), []);
  const waited = f.controller.waitDirect(last.seq, 30000);
  assert.ok(Date.now() - startedAt >= 4900, `the test hold really ran (${Date.now() - startedAt} ms): a tree without the attested hold hook fails here`);
  assert.equal(waited.durable, true, JSON.stringify(waited));
  assert.equal(f.controller.waitDirect(hold.seq, 1000).durable, true);
  assert.deepEqual(f.failed, [], "no batch failed (0c97af5f3: the next batch fails 'stale or inactive', the two behind it 'blocked behind failed batch')");
  assert.deepEqual(f.recovered, [], "no 'lapsed' recovery");
  const lease = f.stored().lease_expires_at;
  assert.ok(lease - Date.now() >= 3000 - 1000 - 400, `the stored lease has ${lease - Date.now()} ms left after the commits (>= lease - renewMs)`);
});

test("R-L1b fail closed: a takeover between two batches fails OUR next batch with the stale-owner error and leaves the successor's lease alone; the refresh UPDATE carries the whole fence and runs after the assert", { timeout: 30000 }, async t => {
  const f = boot(t, { leaseMs: 3000, renewMs: 1000 });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const successorLease = Date.now() + 600_000;
  const db = new Database(f.dbPath);
  db.pragma("busy_timeout = 5000");
  try { db.prepare("UPDATE _persistence_owners SET epoch = epoch + 1, instance_id = 'successor', lease_expires_at = ? WHERE owner_role = 'world'").run(successorLease); }
  finally { db.close(); }
  const after = f.controller.submitDirect(f.dbPath, "afterTakeover", rows("x"), []);
  const waited = f.controller.waitDirect(after.seq, 10000);
  assert.equal(waited.durable, false, "our batch must not commit after a takeover");
  assert.equal(f.stored().lease_expires_at, successorLease, "the successor's lease is untouched");
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/sqliteStore.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(source, /UPDATE _persistence_owners SET lease_expires_at = \?\n\s+WHERE owner_role = \? AND epoch = \? AND instance_id = \? AND active = 1/, "the refresh carries role + epoch + instance + active");
  const body = source.slice(source.indexOf("function applyDirectBatch("), source.indexOf("function directCrashPoint("));
  assert.ok(body.indexOf("assertActivePersistenceOwner(requestedFence)") < body.indexOf("refreshOwnerLeaseInTxn(fenced)"), "the refresh runs after the owner assert in the same txn");
  assert.ok(body.indexOf("txn.immediate()") < body.indexOf("noteCommittedLeaseRefresh(refreshedLease)"), "the new expiry is handed over only after the COMMIT");
});

test("R-L1c bounded cost: many short batches refresh the lease at most once per renew interval (and only when a renewal is due)", { timeout: 60000 }, async t => {
  const f = boot(t, { leaseMs: 3000, renewMs: 1000 });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const started = performance.now();
  let last;
  for (let i = 0; i < 100; i += 1) last = f.controller.submitDirect(f.dbPath, `short${i % 4}`, rows(`k${i}`), []);
  assert.equal(f.controller.waitDirect(last.seq, 30000).durable, true);
  const elapsed = performance.now() - started;
  await f.shutdown();
  const stats = f.controller.getDirectStats().lease.world;
  assert.ok(stats.inTxnRefreshes <= Math.ceil(elapsed / 1000) + 1, `${stats.inTxnRefreshes} in-txn refreshes over ${Math.round(elapsed)} ms`);
  assert.ok(stats.inTxnRefreshes < 20, "far fewer than the 100 batches");
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/sqliteStore.js"), "utf8");
  assert.match(source, /Number\(fence\.leaseExpiresAt\) - Date\.now\(\) < inTxnLease\.leaseMs - inTxnLease\.renewMs/, "only when a renewal is due");
});

test("R-L1d rollback: a txn that throws AFTER its refresh advances neither the stored lease nor the published one (no in-txn refresh counted)", { timeout: 60000 }, async t => {
  const f = boot(t, { leaseMs: 3000, renewMs: 1000, env: { EVEJS_TEST_DIRECT_HOLD: "in-txn:holdT:2600", EVEJS_TEST_DIRECT_THROW: "after-refresh:holdT" } });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const bad = f.controller.submitDirect(f.dbPath, "holdT", rows("h"), []);
  const waited = f.controller.waitDirect(bad.seq, 20000);
  assert.equal(waited.durable, false, "the batch failed (test throw after the refresh)");
  // (the stored lease is not compared: the blocked keeper renews itself the moment the txn is gone, which is correct and hides a leaked refresh; the published/counted side is the proof)
  await f.shutdown();
  const stats = (f.controller.getDirectStats().lease || {}).world || { inTxnRefreshes: 0 };
  assert.equal(stats.inTxnRefreshes, 0, "a rolled-back refresh is never counted or published");
});

test("R-L1f a foreign writer holds the lock across two due renews: the busy renewal is RETRIED soon and the lease never lapses; with the retry off (the old keeper) it lapses", { timeout: 90000 }, async t => {
  const scenario = async retryMs => {
    const f = boot(t, { leaseMs: 2800, renewMs: 1000, env: { EVEJS_TEST_LEASE_BUSY_MS: 300, EVEJS_OWNER_RENEW_RETRY_MS: retryMs, EVEJS_OWNER_RENEW_RETRY_BUSY_MS: 300 } });
    f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
    assert.equal(f.controller.drain(10000).timedOut, false);
    // a lapse = the STORED lease is in the past at any instant (a read-only WAL connection is not blocked by the foreign write lock)
    let lapsedSamples = 0, minLeft = Infinity;
    const sampler = setInterval(() => { try { const left = f.stored().lease_expires_at - Date.now(); minLeft = Math.min(minLeft, left); if (left < 0) lapsedSamples += 1; } catch (_) { /* a sample may race a commit */ } }, 50);
    await delay(700);
    const lock = await foreignWriteLock(f.dbPath, 1600);          // held across the due renews at ~1 s and ~2 s, released at ~2.3 s; the lease (2.8 s) ends before the old keeper's next try at ~3 s, but after the retry's ~2.5 s
    await lock.done;
    await delay(3000);                                            // the keeper catches up (or has lapsed)
    clearInterval(sampler);
    await f.shutdown();
    return { recovered: f.recovered.slice(), failed: f.failed.slice(), lapsedSamples, minLeft, stats: (f.controller.getDirectStats().lease || {}).world || {} };
  };
  const withRetry = await scenario(200);
  assert.equal(withRetry.lapsedSamples, 0, `the lease never lapsed with the retry (min left ${withRetry.minLeft} ms)`);
  assert.deepEqual(withRetry.recovered, [], "no 'lapsed ... reclaimed unclaimed' / 'owner row could not be read' with the retry");
  assert.ok(withRetry.stats.renewBusySkipped >= 1, `a busy renewal was counted (${JSON.stringify(withRetry.stats)})`);
  assert.ok(withRetry.stats.retries >= 1, "and retried");
  const old = await scenario(0);
  assert.ok(old.lapsedSamples >= 1, `the old keeper (retry off) lets the stored lease lapse across two due renews (min left ${old.minLeft} ms)`);
  const index = fs.readFileSync(path.join(__dirname, "../src/gameStore/luSaveEngine.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(index, /lapsed and was reclaimed `\s*\+\s*`unclaimed|lapsed and was reclaimed \$\{[^}]*\}\s*`?\s*\+/, "the world/wallet 'lapsed and was reclaimed' wording");
  assert.match(index, /could not be read; keeping the role/, "the exact wallet text the rehearse showed ('owner row could not be read') comes from a lapse the game thread sees");
});

test("R-L3 the keeper counters are reported: busy skips, retries, in-txn refreshes, lease writes, and the largest gap between two lease writes", { timeout: 60000 }, async t => {
  const f = boot(t, { leaseMs: 3000, renewMs: 500, env: { EVEJS_TEST_LEASE_BUSY_MS: 200 } });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  await delay(1300);
  const lock = await foreignWriteLock(f.dbPath, 1200);
  await lock.done;
  await delay(1500);
  await f.shutdown();
  const stats = f.controller.getDirectStats().lease.world;
  assert.ok(stats.renewOk >= 1, JSON.stringify(stats));
  assert.ok(stats.renewBusySkipped >= 1, JSON.stringify(stats));
  assert.ok(stats.maxRenewGapMs >= 500, `max gap ${stats.maxRenewGapMs}`);
  assert.ok(stats.lastRenewOkAtMs > 0);
});

test("C1 stopping: once the lease renewal is stopped (shutdown / supersession) a write txn does NOT refresh the lease", { timeout: 60000 }, async t => {
  const f = boot(t, { leaseMs: 4000, renewMs: 1000, env: { EVEJS_TEST_DIRECT_HOLD: "in-txn:holdT:2600" } });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  f.controller.stopOwnerLease();
  await delay(200);
  const before = f.stored().lease_expires_at;
  const held = f.controller.submitDirect(f.dbPath, "holdT", rows("h"), []);
  assert.equal(f.controller.waitDirect(held.seq, 20000).durable, true);
  assert.ok(f.stored().lease_expires_at <= before, "a refresh would have moved the lease forward (a hold of 2.6 s makes one due)");
  await f.shutdown();
  assert.equal(((f.controller.getDirectStats().lease || {}).world || { inTxnRefreshes: 0 }).inTxnRefreshes, 0);
  const source = fs.readFileSync(path.join(__dirname, "../src/gameStore/sqliteStore.js"), "utf8");
  assert.match(source, /inTxnLease\.isStopped\(\)/, "the refresh asks isStopped()");
});

test("C4 the test hold/throw hooks are inert outside an attested isolated store", () => {
  const saved = Object.fromEntries(["EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_DIRECT_HOLD", "EVEJS_TEST_DIRECT_THROW"].map(key => [key, process.env[key]]));
  try {
    process.env.EVEJS_TEST_DIRECT_HOLD = "in-txn:holdT:1500";
    process.env.EVEJS_TEST_DIRECT_THROW = "in-txn:holdT";
    process.env.EVEJS_TEST_STORE_ISOLATED = "0";
    const started = Date.now();
    assert.doesNotThrow(() => sqliteStore.directTestPoint("in-txn", "holdT"));
    assert.ok(Date.now() - started < 300, "no hold when not attested");
    process.env.EVEJS_TEST_STORE_ISOLATED = "1";
    assert.throws(() => sqliteStore.directTestPoint("in-txn", "holdT"), /test throw at in-txn:holdT/, "attested: the throw hook bites");
    process.env.EVEJS_TEST_DIRECT_HOLD = "in-txn:holdT:50";
    process.env.EVEJS_TEST_DIRECT_THROW = "x:y";
    const t0 = Date.now();
    sqliteStore.directTestPoint("in-txn", "holdT");
    assert.ok(Date.now() - t0 >= 40, "and it bites when attested (the hold ran)");
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("R-L1g (R35 23:19, X2 integration) a CHUNKED batch publishes the lease after EACH chunk that refreshed it, not only when the batch is acknowledged", { timeout: 60000 }, async t => {
  // world role, one row per chunk, every chunk txn held 700 ms: a 4-chunk batch runs ~2.8 s on a 3 s lease. A refresh is due in chunk 2 (> 1 s since the last write) and again in chunk 4.
  const f = boot(t, { leaseMs: 3000, renewMs: 1000, env: { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_CHUNK_MAX_ROWS: 1, EVEJS_DIRECT_WRITER_GAP_MS: 0, EVEJS_TEST_DIRECT_HOLD: "in-txn:miningRuntimeState:700" } });
  f.controller.submitDirect(f.dbPath, "warm", rows("w"), []);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const batch = Array.from({ length: 4 }, (_, i) => [`systems\u001fL${i}`, JSON.stringify({ i, ore: 100 })]);
  const op = f.controller.submitDirect(f.dbPath, "miningRuntimeState", batch, []);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  assert.deepEqual(f.failed, [], "no batch failed");
  await f.shutdown();
  const directStats = f.controller.getDirectStats();
  assert.ok(directStats.chunks >= 4, `the batch really ran chunked (chunks=${directStats.chunks})`);
  const stats = directStats.lease.world;
  assert.ok(stats.inTxnRefreshes >= 2, `in-txn refreshes published per chunk: ${JSON.stringify(stats)} (published only at the batch end: 1)`);
  const worker = fs.readFileSync(path.join(__dirname, "../src/gameStore/luDirectLane.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(worker, /sqliteStore\.applyDirectBatch\(message\.table, rows, deletes, host\.ownerFence[^\n]*\);\n\s+publishCommittedLeaseRefresh\(\);/, "applyDirect (the one call every chunk goes through) publishes after the commit");
});

test("R-L1h (R37 S1) EVERY committed fenced txn hands its refreshed lease over: each applyDirectBatch / applyPersistenceOperation call site in the worker is followed by publishCommittedLeaseRefresh, and a new call site fails this pin until it is classified", () => {
  // LU's lane (luDirectLane.js) and the stock worker file whose two journaled lanes call back into it
  const read = file => fs.readFileSync(path.join(__dirname, "../src/gameStore", file), "utf8").replace(/\r\n/g, "\n");
  const lane = read("luDirectLane.js"), stock = read("persistenceWorker.worker.js"), worker = lane + stock;
  const sites = [...worker.matchAll(/sqliteStore\.(applyDirectBatch|applyPersistenceOperation)\(/g)];
  assert.equal(sites.length, 3, `the worker has exactly 3 fenced-txn call sites (found ${sites.length}): applyDirect, applyWrite, finishDeferredWrite - classify a new one`);
  // 1. the direct lane (plain batch, jumped batch and every X2 chunk all go through applyDirect)
  assert.match(worker, /sqliteStore\.applyDirectBatch\(message\.table, rows, deletes, host\.ownerFence[^\n]*\);\n\s+publishCommittedLeaseRefresh\(\);/);
  // 2. the 'write' lane: applyWrite wraps applyPersistenceOperation; its only caller publishes right after
  assert.match(stock, /applied = applyWrite\(msg\);\n\s+\} finally \{\n\s+writeEnded\(\);\n\s+\}\n\s+if \(lu\.on\) lu\.journaledWriteSaved\(msg\);/);
  assert.match(lane, /function journaledWriteSaved\(msg\) \{[^}]*publishCommittedLeaseRefresh\(\);\n/);
  assert.equal((worker.match(/applyWrite\(msg\)/g) || []).length, 1, "applyWrite has one caller");
  // 3. the deferred (shutdown-flush) lane
  assert.match(stock, /applied = sqliteStore\.applyPersistenceOperation\(operationId, table, ownerFence\);\n\s+\} finally \{\n\s+writeEnded\(\);\n\s+\}\n\s+if \(!applied\) \{\n\s+throw new Error\([^\n]+\);\n\s+\}\n\s+if \(lu\.on\) lu\.publishCommittedLeaseRefresh\(\);/, "finishDeferredWrite publishes after its apply");
});
