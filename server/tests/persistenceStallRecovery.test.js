"use strict";

// #628: the write-path reclaim back-off; short so the recovery below is reached.
// Port 261130.2 RETIREMENT (game-thread COMMIT row): stock forces the persistence worker for every production role
// (persistenceWorker.js PRODUCTION_OWNER = world/wallet/scheduler, EVEJS_PERSISTENCE_WORKER=0 cannot put a COMMIT back
// on the game thread), so the stall is injected in the worker instead: EVEJS_TEST_DIRECT_HOLD blocks its transaction
// in-txn for 45 s (attested-store hook). Only miningRuntimeState is held; the lease rows below keep npcRuntimeState.
require("./helpers/testEnv")({
  ownerReclaimRetryMs: 30,
  ownerReclaimRateLimit: 1,
  // The worker thread copies process.env when it is created (first direct flush), so arm the hold in this call,
  // before `fixtures/persistenceStallWorld` can spawn it.
  directHold: "in-txn:miningRuntimeState:45000",
});
require("./fixtures/persistenceStallWorld")();

const test = require("node:test");
const assert = require("node:assert/strict");
const persistence = require("../src/gameStore/persistenceWorker");
const sqlite = require("../src/gameStore/sqliteStore");
// Exercise the production world health gate with real SQLite and a blocked
// event loop. No background keeper gets to renew on behalf of this fixture.
persistence.startOwnerLease = () => persistence.getOwnerFence();
const store = require("../src/gameStore");

test.after(async () => {
  await store.shutdown("test");
  store._closeSqliteForTests();
});

test("a 45-second COMMIT held in the worker gives up at the 5 s sync fence, lands later, and the next save is preserved", { timeout: 180000 }, async () => {
  store.ensureTable("miningRuntimeState");
  assert.equal(store.read("miningRuntimeState", "/").success, true);
  assert.equal(store.write("miningRuntimeState", "/stall", { saved: 1 }).success, true);
  // The worker's transaction for this batch is held 45 s inside the transaction (EVEJS_TEST_DIRECT_HOLD).
  const startedAt = Date.now();
  const held = store.flushTableSync("miningRuntimeState");
  const waitedMs = Date.now() - startedAt;
  assert.equal(held.success, false, JSON.stringify(held));
  assert.equal(held.errorMsg, "FLUSH_ERROR", JSON.stringify(held));
  assert.equal(held.busy, true);
  assert.equal(held.timedOut, true);
  assert.ok(waitedMs >= 4000 && waitedMs < 20000, `the sync fence bounds the game thread, not the 45 s COMMIT: ${waitedMs} ms`);
  // The held batch commits on the worker's own connection: the stalled save must survive it.
  const deadline = Date.now() + 60000;
  while ((store._isTableDirtyForTests("miningRuntimeState") || !store.readPersisted("miningRuntimeState", "/stall").success) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(store._isTableDirtyForTests("miningRuntimeState"), false, "the held batch was acknowledged after its commit");
  assert.deepEqual(store.readPersisted("miningRuntimeState", "/stall").data, { saved: 1 }, "the stalled save landed");
  // The next save is preserved: the stall did not poison the lane or the owner lease.
  assert.equal(store.write("npcRuntimeState", "/after", { saved: 2 }).success, true);
  assert.equal(store.flushTableSync("npcRuntimeState").success, true);
  assert.deepEqual(store.readPersisted("npcRuntimeState", "/after").data, { saved: 2 });
  assert.equal(persistence.getOwnerError(), null);
});

test("a world whose own lease expires recovers its exact epoch before saving", t => {
  const before = persistence.getOwnerFence();
  t.mock.method(Date, "now", () => before.leaseExpiresAt + 50_000);
  assert.equal(store.write("npcRuntimeState", "/expired", { saved: 3 }).success, true);
  assert.equal(store.flushTableSync("npcRuntimeState").success, true);
  const after = persistence.getOwnerFence();
  assert.equal(after.epoch, before.epoch);
  assert.equal(after.instanceId, before.instanceId);
  assert.ok(after.leaseExpiresAt > Date.now());
  assert.deepEqual(store.readPersisted("npcRuntimeState", "/expired").data, { saved: 3 });
});

test("unreachable renewal preserves dirty writes and retries without an owner-loss notification", async t => {
  store.write("npcRuntimeState", "/retry", { saved: 4 });
  const fence = persistence.getOwnerFence();
  t.mock.method(Date, "now", () => fence.leaseExpiresAt + 35_000);
  const reclaim = sqlite.reclaimPersistenceOwnerIfUnclaimed;
  let blocked = true, losses = 0;
  const unsubscribe = store.onPersistenceOwnerLost(() => { losses++; });
  t.after(unsubscribe);
  t.mock.method(sqlite, "reclaimPersistenceOwnerIfUnclaimed", (...args) => {
    if (blocked) throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
    return reclaim(...args);
  });
  // #628: the refusal is typed and retryable; the busy error is its cause.
  assert.throws(() => store._renewPersistenceOwnerForTests(),
    error => error.code === "PERSISTENCE_OWNER_UNREACHABLE" && error.cause.code === "SQLITE_BUSY");
  assert.throws(() => store.flushTableSync("npcRuntimeState"), { code: "PERSISTENCE_OWNER_UNREACHABLE" });
  assert.equal(store._isTableDirtyForTests("npcRuntimeState"), true);
  assert.equal(persistence.getOwnerError(), null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(losses, 0);
  await new Promise(resolve => setTimeout(resolve, 60));
  blocked = false;
  assert.equal(store.flushTableSync("npcRuntimeState").success, true);
  assert.deepEqual(store.readPersisted("npcRuntimeState", "/retry").data, { saved: 4 });
  assert.equal(losses, 0);
});

test("renewal that waits past expiry recovers, while a genuine successor still fences", async t => {
  const before = persistence.getOwnerFence();
  let now = before.leaseExpiresAt - 10;
  t.mock.method(Date, "now", () => now);
  const renew = sqlite.renewPersistenceOwner;
  let stall = true;
  t.mock.method(sqlite, "renewPersistenceOwner", (...args) => {
    if (stall) { now += 45_000; stall = false; }
    return renew(...args);
  });
  assert.equal(store._renewPersistenceOwnerForTests().epoch, before.epoch);
  store.write("npcRuntimeState", "/queued", { saved: 5 });
  assert.equal(store.flushTableSync("npcRuntimeState").success, true);
  now = persistence.getOwnerFence().leaseExpiresAt + 1;
  const successor = sqlite.acquirePersistenceOwner("world", "real-successor", { leaseMs: 120_000 });
  assert.equal(successor.epoch, before.epoch + 1);
  assert.throws(() => store.write("npcRuntimeState", "/queued", { saved: 999 }),
    { code: "PERSISTENCE_OWNER_SUPERSEDED" });
  assert.throws(() => store.flushTableSync("npcRuntimeState"), { code: "PERSISTENCE_OWNER_SUPERSEDED" });
  assert.deepEqual(sqlite.loadTableObject("npcRuntimeState").queued, { saved: 5 });
  sqlite.assertPersistenceOwner(successor);
});
