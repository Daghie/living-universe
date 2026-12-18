"use strict";

// b22 A2 step 3, TO ruling #1 item 5 (option A, already how the lease works): renewal is the
// keeper inside the persistence worker, ASYNC to the game thread. A stalled/saturated lane
// never makes the game thread renew or wait for a renewal, and a stalled lock is not lease
// loss. The busy-renewal-is-not-loss mutant lives in persistenceKeeperStall.test.js
// (mutant: treat "unreachable" as superseded -> RED).
require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
const { foreignWriteLock } = require("./helpers/foreignLock");

test("lease renewal runs in the worker keeper: the game thread never renews while the lane is saturated and stalled, and the lease advances", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-lease-"));
  const dbPath = path.join(root, "lease.sqlite");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 8000 });
  t.after(async () => { await controller.shutdown(); sqliteStore.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  controller.configureOwner({ role: "world", instanceId: "lease-lane", leaseMs: 3000 });
  const first = controller.acquireOwner(dbPath, { leaseMs: 3000 });
  controller.startOwnerLease(dbPath, { leaseMs: 3000, renewMs: 300 });
  controller.submitDirect(dbPath, "warm", [["w", "{}"]], []);
  await delay(400);
  const before = controller.getOwnerFence().leaseExpiresAt;
  const mainRenewals = t.mock.method(sqliteStore, "renewPersistenceOwner");
  const lock = await foreignWriteLock(dbPath, 1500);
  const started = performance.now();
  for (let i = 0; i < 8; i++) controller.submitDirect(dbPath, `lane${i}`, [["k", "{}"]], []);
  assert.equal(controller.directSaturated(), true, "the lane is saturated");
  assert.ok(performance.now() - started < 100, "the game thread posts without waiting");
  await lock.done;
  await delay(1200);                                          // the keeper renews on its own after the stall
  assert.equal(mainRenewals.mock.callCount(), 0, "no renewal ran on the game thread's connection");
  assert.equal(controller.getOwnerError(), null, "a stalled lane is not lease loss");
  assert.ok(controller.getOwnerFence().leaseExpiresAt > before, "the keeper extended the lease");
  assert.ok(first.epoch === controller.getOwnerFence().epoch, "same epoch: ownership was never lost");
});
