"use strict";
// go1q 80 dungeon phantom fixture: one process per store phase.
//
//   seed   write instance A (rev 0) and B, durable, clean exit.
//   save   real held train (an items batch whose worker txn holds for
//          EVEJS_TEST_DIRECT_HOLD ms), then the durable dungeon write to A
//          (rev 1). GO1Q80_HOLD_FLUSH=1 holds the dungeon table's own flush
//          instead (the non-timeout failure row). Prints one FIRST line with
//          the duration and the failure/rollback shape, then (unless the worker
//          was killed) the durable write to B and the in-memory A rev.
//   read   fresh process over the same store: the persisted A/B revs.
//
// The kill points (EVEJS_TEST_DIRECT_KILL) are the store's attested test hooks:
// after-commit:dungeonRuntimeState = crash between the forward batch and any
// later batch; in-txn:dungeonRuntimeState = the in-flight batch is dropped.
require("../helpers/testEnv")({
  persistenceDirect: true,
  durableFenceQueue: true,
  ownerReclaimRetryMs: 25,
});
const store = require("../../src/gameStore");
const runtimeState = require("../../src/services/dungeon/dungeonRuntimeState");

const TABLE = runtimeState.DUNGEON_RUNTIME_TABLE;
const A = 900001;
const B = 900002;
const PHASE = process.argv[2] || "seed";

function line(tag, value) {
  console.log(`${tag} ${JSON.stringify(value)}`);
}

function record(instanceID, rev) {
  return {
    instanceID,
    templateID: "go1q80-phantom-template",
    solarSystemID: 30000142,
    lifecycleState: "active",
    spawnState: { go1q80: { rev } },
  };
}

function revOf(instance) {
  const marker = instance && instance.spawnState && instance.spawnState.go1q80;
  return marker && Number.isFinite(Number(marker.rev)) ? Number(marker.rev) : null;
}

// The persistence worker is unref'd, so a bare await on the store's flush promise
// lets the process exit with the loop empty. Poll with a ref'd timer instead.
async function waitTableIdle(table, budgetMs = 60000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (store.isTableFlushInFlight(table) !== true) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function stop() {
  const stopped = await store.shutdown("go1q80-dungeon-phantom");
  line("STOPPED", { success: stopped && stopped.success === true });
}

async function main() {
  if (PHASE === "seed") {
    const seeded = runtimeState.writeState({
      version: runtimeState.DUNGEON_RUNTIME_VERSION,
      nextInstanceSequence: B + 1,
      instancesByID: {
        [String(A)]: record(A, 0),
        [String(B)]: record(B, 0),
      },
      universeReconcileMeta: runtimeState.normalizeUniverseReconcileMeta(),
    }, { durable: true });
    // writeState answers a boolean (the durable-fence failure detail lives in
    // mutateState's result; this seed only needs to know it committed).
    line("SEED", { success: seeded === true });
    await stop();
    return;
  }

  if (PHASE === "save") {
    // The whole child shares one env, so the mine hooks are only ever set for
    // the phases that mean them; the seed is a different process.
    if (process.env.GO1Q80_TRAIN === "1") {
      store.ensureTable("items");
      store.write("items", "/go1q80_train", { pad: "train" });
      store.flushTableAsync("items", { queue: true });
    }
    const releaseHold = process.env.GO1Q80_HOLD_FLUSH === "1"
      ? store.holdTableFlush(TABLE)
      : null;

    const startedAt = performance.now();
    const first = runtimeState.mutateState((table) => {
      table.instancesByID[String(A)].spawnState.go1q80 = { rev: 1 };
      return table;
    }, { durable: true, force: true, forceInstanceID: A });
    const firstMs = Math.round(performance.now() - startedAt);
    line("FIRST", {
      success: first && first.success === true,
      durable: first && first.durable === true,
      errorMsg: first && first.errorMsg || null,
      cause: first && first.cause || null,
      rollback: first && first.rollback || null,
      ms: firstMs,
    });

    if (releaseHold) releaseHold();
    const trainDrained = await waitTableIdle("items");
    line("TRAIN", { drained: trainDrained });

    const second = runtimeState.mutateState((table) => {
      table.instancesByID[String(B)].spawnState.go1q80 = { rev: 1 };
      return table;
    }, { durable: true, force: true, forceInstanceID: B });
    line("SECOND", {
      success: second && second.success === true,
      durable: second && second.durable === true,
      errorMsg: second && second.errorMsg || null,
    });

    const inMemory = runtimeState.getInstanceSnapshot(A);
    line("MEMORY", { a: revOf(inMemory) });
    await stop();
    return;
  }

  if (PHASE === "read") {
    const a = runtimeState.readPersistedInstanceSnapshot(A);
    const b = runtimeState.readPersistedInstanceSnapshot(B);
    line("READ", {
      a: a && a.success === true ? revOf(a.data) : { errorMsg: a && a.errorMsg || null },
      b: b && b.success === true ? revOf(b.data) : { errorMsg: b && b.errorMsg || null },
    });
    await stop();
    return;
  }

  line("BAD-PHASE", { phase: PHASE });
  process.exit(2);
}

main().catch((error) => {
  console.error(`FIXTURE-FAIL ${error && error.stack || error}`);
  process.exit(3);
});
