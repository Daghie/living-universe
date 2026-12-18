"use strict";

// The shutdown flush must not treat a starved lease as a lost one.
//
// The symptom was a server that exited code 1 and took five tables with it:
//
//   shutdown flush — writing 5 dirty table(s)...
//   shutdown flush FAILED for xEveRuntime: database is locked
//   shutdown flush FAILED for miningMissionState: database is locked
//   ... npcRuntimeState, miningRuntimeState, livingEconomyEventJournal
//   shutdown flush incomplete — unresolved durable state remains
//
// Every one of those landed in the same millisecond, which is far too fast to
// have attempted a write of a table that takes hundreds of milliseconds just to
// serialize. Nothing was written because nothing was tried: a 64 s WAL
// checkpoint had starved the lease renewals of all three roles, the lease
// lapsed, and the per-table gate rejected each table before its flush ran.
//
// renewPersistenceOwner is right to refuse a lapsed lease -- a fenced authority
// must stop writing. But "my renewal could not get the write lock" and "another
// process owns this role now" are different facts, and only the second one
// justifies discarding state. _persistence_owners is keyed by owner_role, so the
// row answers the second question directly: acquirePersistenceOwner bumps the
// epoch and rewrites instance_id, releasePersistenceOwner clears active. These
// tests pin both halves -- a starved owner may still save, a superseded one may
// not.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const LEASE_MS = 1000;

test("a 50-second lapse preserves a queued SQLite batch until its exact owner recovers", t => {
  const store = scratchStore(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fence = store.acquirePersistenceOwner("world", "queued-owner", { leaseMs: 30_000 });
  const operation = store.enqueuePersistenceOperation("npcRuntimeState", [["saved", '{"amount":5}']], [], fence);
  now += 50_000;
  assert.throws(() => store.applyPersistenceOperation(operation.operationId, "npcRuntimeState", fence),
    { code: "PERSISTENCE_OWNER_STALE" }, "no write may bypass an expired database fence");
  const { DatabaseSync } = require("node:sqlite");
  const reader = new DatabaseSync(store.getDatabasePath(), { readOnly: true });
  try {
    const pending = reader.prepare("SELECT * FROM _persistence_outbox WHERE operation_id = ?").get(operation.operationId);
    assert.equal(pending.state, "pending");
    assert.deepEqual(JSON.parse(pending.upserts_json), operation.upserts);
  } finally { reader.close(); }
  const recovered = store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 120_000 });
  assert.equal(recovered.epoch, fence.epoch);
  store.applyPersistenceOperation(operation.operationId, "npcRuntimeState", recovered);
  // A lost successful reply does not change the identity or duplicate the batch.
  store.applyPersistenceOperation(operation.operationId, "npcRuntimeState", recovered);
  store.acknowledgePersistenceOperation(operation.operationId, "npcRuntimeState", recovered);
  assert.deepEqual(store.loadTableObject("npcRuntimeState").saved, { amount: 5 });
  assert.equal(store.listPersistenceOperations(recovered).length, 0);
});

function scratchStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-shutdown-reclaim-"));
  const store = require("../src/gameStore/sqliteStore");
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  store.init(path.join(root, "test.sqlite"));
  return store;
}

// The lease has to actually lapse, and MIN_LEASE_MS is 1 s, so this waits out
// the floor rather than manipulating the clock.
async function waitForLapse(store, fence) {
  for (let n = 0; n < 60; n++) {
    await delay(100);
    try {
      store.assertPersistenceOwner(fence);
    } catch (error) {
      if (error.code === "PERSISTENCE_OWNER_STALE") return;
      throw error;
    }
  }
  assert.fail("the lease never lapsed");
}

test("a starved owner can still reclaim its own row to flush", { timeout: 15000 }, async t => {
  const store = scratchStore(t);
  const fence = store.acquirePersistenceOwner("world", "starved-instance", { leaseMs: LEASE_MS });

  await waitForLapse(store, fence);
  assert.throws(
    () => store.renewPersistenceOwner(fence, { leaseMs: LEASE_MS }),
    { code: "PERSISTENCE_OWNER_STALE" },
    "the steady-state renewal stays strict",
  );

  const reclaimed = store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 30_000 });
  assert.equal(reclaimed.ownerRole, "world");
  assert.equal(reclaimed.epoch, fence.epoch, "reclaiming is not a new acquisition");
  assert.equal(reclaimed.instanceId, "starved-instance");
  assert.ok(reclaimed.leaseExpiresAt > Date.now(), "and the lease is usable again");

  // The point of the reclaim: writes are possible again, which is what the
  // shutdown flush needs. assertPersistenceOwner is the gate every write passes.
  store.assertPersistenceOwner(reclaimed);
});

test("an owner whose role was taken over cannot reclaim", { timeout: 15000 }, async t => {
  const store = scratchStore(t);
  const original = store.acquirePersistenceOwner("world", "original-instance", { leaseMs: LEASE_MS });

  await waitForLapse(store, original);
  const successor = store.acquirePersistenceOwner("world", "successor-instance", { leaseMs: 30_000 });
  assert.equal(successor.epoch, original.epoch + 1, "a takeover bumps the epoch");

  assert.throws(
    () => store.reclaimPersistenceOwnerIfUnclaimed(original, { leaseMs: 30_000 }),
    { code: "PERSISTENCE_OWNER_SUPERSEDED" },
    "the displaced owner must not write over the live one",
  );
  // And the successor's lease is untouched by the attempt.
  store.assertPersistenceOwner(successor);
});

// What the lease keeper does after a missed renewal window: reclaim, then carry
// on renewing normally. Without this the keeper can only fence the whole role,
// which is how a slow checkpoint became a server exit.
test("a reclaimed lease resumes ordinary renewals", { timeout: 15000 }, async t => {
  const store = scratchStore(t);
  const fence = store.acquirePersistenceOwner("scheduler", "recovering-instance", { leaseMs: LEASE_MS });

  await waitForLapse(store, fence);
  const reclaimed = store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 30_000 });

  const renewed = store.renewPersistenceOwner(reclaimed, { leaseMs: 30_000 });
  assert.equal(renewed.epoch, fence.epoch, "recovery is not a takeover of ourselves");
  assert.ok(renewed.leaseExpiresAt >= reclaimed.leaseExpiresAt);
  store.assertPersistenceOwner(renewed);
});

// The reclaim is itself a write, so during the stall it is meant to survive it
// will often fail to get the lock too. That answer means "I learned nothing",
// not "somebody took my role", and only the latter may fence the process.
test("a reclaim blocked by the write lock is not a takeover", { timeout: 20000 }, async t => {
  const store = scratchStore(t);
  const fence = store.acquirePersistenceOwner("world", "blocked-instance", { leaseMs: LEASE_MS });
  await waitForLapse(store, fence);

  // A second connection holding a write transaction is what a long checkpoint
  // looks like to the renewal: the lock is simply unavailable.
  const Database = require("better-sqlite3");
  // Closed inside the test, not in t.after: scratchStore registered its rmSync
  // first, and on Windows an open handle makes that removal fail with EPERM.
  const blocker = new Database(store.getStorageFootprint().path);
  blocker.exec("BEGIN IMMEDIATE");

  let code = null;
  try { store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 30_000 }); }
  catch (error) { code = error.code; }
  assert.ok(code, "the reclaim must not silently succeed while the lock is held");
  assert.notEqual(code, "PERSISTENCE_OWNER_SUPERSEDED",
    `a busy database must not look like a takeover (got ${code})`);

  // Once the lock frees, the same fence reclaims cleanly.
  blocker.exec("ROLLBACK");
  blocker.close();
  const reclaimed = store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 30_000 });
  assert.equal(reclaimed.epoch, fence.epoch);
  store.assertPersistenceOwner(reclaimed);
});

test("a released owner cannot reclaim", { timeout: 15000 }, async t => {
  const store = scratchStore(t);
  const fence = store.acquirePersistenceOwner("wallet", "released-instance", { leaseMs: 30_000 });
  store.releasePersistenceOwner(fence);

  assert.throws(
    () => store.reclaimPersistenceOwnerIfUnclaimed(fence, { leaseMs: 30_000 }),
    { code: "PERSISTENCE_OWNER_SUPERSEDED" },
    "a clean handover is not something to take back",
  );
});
