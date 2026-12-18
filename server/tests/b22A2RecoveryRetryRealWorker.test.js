"use strict";
// b22 A2 follow-up, Perf bars B1/B3: the retry of a refused recovery write on the REAL store + worker
// (direct lane). A fresh write is pending until the worker acks it, so a retry that wrote again would
// be pending forever. The retry must re-fence its cached row: no new journal epoch while pending.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { createRecoveryStorage, TABLE } = require("../src/_secondary/capsuleerRecovery/state");
const { fixture } = require("./helpers/recoveryRetryFixture");

test("B1/B3: lose -> pending -> retries -> complete on the real worker, one journal batch per transition, none per retry", async t => {
  const storage = createRecoveryStorage(createTableRepository("in-space"), require("../src/gameStore/durableHandoff"));
  const f = fixture({ storage });
  const epoch = () => store.getTableJournalEpoch(TABLE);
  storage.get("pilots", "warm");                 // first use copies the legacy rows and writes a marker
  await store.waitForTableFlush(TABLE);
  const start = epoch();
  assert.equal(f.recovery.lose(f.pilot, f.context).success, false, "the first write is pending (awaiting the worker ack)");
  const afterLose = epoch();
  assert.ok(afterLose - start <= 1, `lose posted at most one batch (${afterLose - start})`);
  // Retry visits with NO event-loop turn: the worker cannot ack, every visit must stay pending and write nothing.
  for (let i = 0; i < 6; i++) f.recovery.tick(10 + i * 1000);
  assert.equal(epoch(), afterLose, "no retry visit made a new journal batch while its row was pending");
  assert.deepEqual(f.calls.errors, [], "pending is a wait, not a fault");
  // Now let the worker ack between owner passes.
  let passes = 0;
  const done = () => store.read(TABLE, "/capsuleerPilotsV1/epoch:p1").data?.phase === "complete";
  while (!done() && passes < 12) { await store.waitForTableFlush(TABLE); f.recovery.tick(20_000 + passes * 1000); passes++; }
  assert.ok(done(), `complete (after ${passes} acked passes)`);
  assert.ok(passes <= 7, `completed in ${passes} acked passes`);
  assert.equal(f.calls.losses, 1); assert.equal(f.calls.boarded, 1);
  assert.deepEqual(f.calls.errors, []);
  t.diagnostic(JSON.stringify({ row: "B1/B3", passes, handoffSyncFallbacks: require("../src/gameStore/durableHandoff").getFenceStats().syncFallbacks }));
});

// b22.x A2 U3 (ITEM-b22x-A2-false-durable-fence, CRITERIA U3): the livelock fix's retry path
// (settleAwaiting -> storage.fence -> handoffFence) must not adopt or publish a row before the worker
// acknowledges its batch. With no event-loop turn the ack cannot arrive, so every retry visit must leave
// the pilot unpublished and the loss unsettled. The old not-dirty branch of flushTable answered "durable"
// here (a clean table, its only batch un-acked) and the retry adopted, published and settled the loss.
test("U3: a retry visit before the ack never adopts, publishes or settles the row; after the ack it does", async t => {
  const storage = createRecoveryStorage(createTableRepository("in-space"), require("../src/gameStore/durableHandoff"));
  const f = fixture({ storage });
  f.pilot.actorID = "u3";
  storage.get("pilots", "warm-u3");
  await store.waitForTableFlush(TABLE);
  assert.equal(store.isTableFlushInFlight(TABLE), false, "control: nothing in flight before the loss");
  assert.equal(f.recovery.lose(f.pilot, f.context).success, false, "the first write is pending (awaiting the worker ack)");
  assert.equal(store.isTableFlushInFlight(TABLE), true, "its batch is in flight, un-acked");
  for (let i = 0; i < 6; i++) {
    f.recovery.tick(10 + i * 1000);
    assert.equal(store.isTableFlushInFlight(TABLE), true, `visit ${i + 1}: still un-acked (no event-loop turn)`);
    assert.equal(f.pilot.presence, undefined, `visit ${i + 1}: nothing published before the ack`);
    assert.equal(f.calls.losses, 0, `visit ${i + 1}: the loss is not settled before the ack`);
    assert.equal(f.recovery.get(f.pilot), null, `visit ${i + 1}: the owner has not adopted the row`);
  }
  assert.deepEqual(f.calls.errors, [], "pending is a wait, not a fault");
  let passes = 0;
  const done = () => store.read(TABLE, "/capsuleerPilotsV1/epoch:u3").data?.phase === "complete";
  while (!done() && passes < 12) { await store.waitForTableFlush(TABLE); f.recovery.tick(20_000 + passes * 1000); passes++; }
  assert.ok(done(), `complete after the acks (${passes} acked passes)`);
  assert.ok(passes <= 7, `the livelock fix still converges: ${passes} acked passes`);
  assert.equal(f.calls.losses, 1, "settled exactly once, after the ack");
  assert.equal(f.calls.boarded, 1);
  assert.deepEqual(f.calls.errors, []);
  const stats = require("../src/gameStore/durableHandoff").getFenceStats();
  t.diagnostic(JSON.stringify({ row: "U3", passes, handoffSyncFallbacks: stats.syncFallbacks, p99Ms: stats.syncFallbackP99Ms }));
});
