"use strict";

// b25 saves review (VERDICT-b25-lag-mining-diff-bound-saves-20261115.md, section 5): the
// budgeted handoff opens a diff cursor that later callers meet. Real gameStore, direct lane,
// queued fences on, a 64 KB slice so a few mined systems take many slices.
// - (a) a moon-belt reconcile over a cursor bigger than one slice: pending first, then
//   durable through the journal epoch, and its rows land in ONE batch.
// - (c) a virtual-mining flushDurably arriving mid handoff-cursor: one batch carries the
//   generation rows and the debit together; the debit never lands ahead of them.
// (b) kill -9 between slices of a handoff-opened cursor is in b24BudgetedMiningDiff.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true, budgetedDiffSliceBytes: 65536 });
const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const store = require("../src/gameStore");
const worker = require("../src/gameStore/persistenceWorker");
const fixture = require("./helpers/miningRowFixture");
const policy = require("../src/_secondary/moonBeltPolicy");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");

const TABLE = "miningRuntimeState";
const MOON_SYSTEM = 30000001;
const BELT = { itemID: Array.from({ length: 100 }, (_, i) => 40000001 + i).find(id => policy.occupied(id, "highsec")),
  position: { x: 100, y: 200, z: 300 } };
let nextSystem = 30006000;

async function settled() {
  await store.waitForTableFlush(TABLE);
  await delay(20);
}
async function seed(count) {
  store.ensureTable(TABLE);
  const ids = [];
  for (let i = 0; i < count; i += 1) {
    const systemID = nextSystem++;
    ids.push(systemID);
    assert.equal(store.write(TABLE, `/systems/${systemID}`, fixture.system(systemID, 4, 500, 2)).success, true);
  }
  assert.equal(store.flushTableSync(TABLE).success, true);
  await settled();
  return ids;
}
const rockIDs = systemID => Object.keys(store.read(TABLE, `/systems/${systemID}/entities`).data || {});
function mine(ids, quantity) {
  for (const systemID of ids) {
    for (const id of rockIDs(systemID)) {
      assert.equal(store.write(TABLE, `/systems/${systemID}/entities/${id}/remainingQuantity`, quantity).success, true);
    }
  }
}
function batchesFor(t) {
  const submit = t.mock.method(worker, "submitDirect");
  return () => submit.mock.calls.filter(call => call.arguments[1] === TABLE).map(call => ({
    upserts: new Map(call.arguments[2]), deletes: call.arguments[3],
  }));
}
function drain() {
  for (let i = 0; i < 1000; i += 1) {
    store._runFlushTimerForTests(TABLE);
    if (!store._diffCursorStateForTests(TABLE).active) return;
  }
  throw new Error("cursor never closed");
}
const batchText = batch => [...batch.upserts.values()].join("\n");

// The moon-belt dependencies exactly as miningRuntimeState wires them (fence, handoff, epoch).
function moonDeps() {
  return {
    read: key => store.read(TABLE, key).data || null,
    write: (key, value) => store.write(TABLE, key, value),
    remove: key => store.remove(TABLE, key),
    fence() {
      const result = store.flushTableAsync(TABLE, { queue: true, budgeted: true });
      if (result?.success && (result.blocked || result.pendingDirty)) {
        return { ...result, success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" };
      }
      return result;
    },
    journalEpoch: () => store.getTableJournalEpoch(TABLE),
    handoff: () => store.flushTableAsync(TABLE, { queue: true, syncFallback: false, budgeted: true }),
    busy: () => store.isTableFlushInFlight() === true,
    nowMs: () => 1_000_000,
    baseline: rock => ({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID,
      originalQuantity: rock.quantity, remainingQuantity: rock.quantity, resourceSource: policy.SOURCE,
      resourceGeneration: rock.generation, resourcePolicyRevision: policy.REVISION }),
  };
}

test("(a) moon-belt reconcile over a multi-slice cursor: pending, then durable via the epoch, one batch", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids, 300);                                   // ~2 MB owed: many 64 KB slices
  const owner = createDeposits(moonDeps());
  assert.throws(() => owner.reconcile(MOON_SYSTEM, BELT, "highsec"),
    error => error.pending === true, "the slot fence answers pending while the cursor runs");
  assert.equal(store._diffCursorStateForTests(TABLE).active, true, "the fence spent one slice only");
  assert.equal(batches().length, 0, "nothing committed mid-cursor");
  drain();
  await settled();
  const all = batches();
  assert.equal(all.length, 1, "the mined rocks and the moon slot went in ONE batch");
  assert.match(batchText(all[0]), new RegExp(`"beltID":${BELT.itemID}\\b`), "the moon slot rows are in it");
  const result = owner.reconcile(MOON_SYSTEM, BELT, "highsec");
  assert.ok(Array.isArray(result.rocks) && result.rocks.length > 0, "the retry is durable through the epoch");
  await settled();
});

test("(c) virtual-mining flushDurably mid handoff-cursor: generation rows and debit in one batch", async t => {
  const ids = await seed(3);
  const batches = batchesFor(t);
  mine(ids.slice(1), 300);                          // the "generation" rows of two other systems
  const handoff = store.flushTableAsync(TABLE, { queue: true, syncFallback: false, budgeted: true });
  assert.equal(handoff.pendingDirty, true);
  assert.equal(store._diffCursorStateForTests(TABLE).active, true, "a handoff-opened cursor");
  const service = createVirtualMiningTransactionService({ repository: store, tableName: TABLE });
  const rock = Number(rockIDs(ids[0])[0]);
  const request = { transactionID: "b25-c:virtual:1", eventID: "b25-c", systemID: ids[0], beltID: 40_291_748,
    allocations: [{ entityID: rock, requestedQuantity: 5 }] };
  const options = { nowMs: 1_000_000, isSystemSceneLoaded: () => false };
  const first = service.applyPersistedMiningBatch(request, options);
  assert.equal(first.success, false, "not durable before the worker acknowledges");
  assert.equal(first.pending, true);
  drain();
  await settled();
  const all = batches();
  const withDebit = all.findIndex(batch => batchText(batch).includes("b25-c:virtual:1"));
  const withGeneration = all.findIndex(batch => batch.upserts.size > 0 &&
    [...batch.upserts.keys()].some(key => key.includes(String(ids[1]))));
  assert.ok(withDebit >= 0 && withGeneration >= 0, `both committed (${all.length} batches)`);
  assert.ok(withGeneration <= withDebit, "the debit never lands ahead of the generation rows");
  assert.equal(all.length, 1, "the open cursor was finished as ONE batch with the debit");
  const retry = service.applyPersistedMiningBatch(request, options);
  assert.equal(retry.success, true, "the retry is the same transaction, durable now");
  assert.equal(store.read(TABLE, `/systems/${ids[0]}/entities/${rock}/remainingQuantity`).data, 395, "debited once");
});
