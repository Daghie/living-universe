"use strict";

// go1q 85 (7 Dec 2026): a stock custody fence that names the WHOLE dirty set of
// livingCorporationStock (a boot bulk fence: genesis, pending hull returns) has
// nothing to gain from the row-scoped synchronous lane - the store flushes the
// table anyway - so it must keep base's queued handoff: durable with no wait
// while the persistence worker is free, and the 5 s sync deadline only when the
// worker is busy. go1q 76 sent every named-row fence to the direct lane, so a
// free worker could still pay the deadline (DIAG c34 stock fence Q1-Q4: rows
// R6/G2 of pirateMiningRestartWorld, stack livingCorporationStock.js:158).
//
// The rows use a stub repo, so they never open a store and can model both
// answers of the fence exactly: flushTableAsync accepts (worker free) while
// flushTableSync answers the sync-deadline shape (busy + timedOut).

require("./helpers/testEnv")({ isolate: false, durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const STATION_ID = 60003760;
const BALANCE_KEY = `${EMPLOYERS[0].factionID}:34`;

// A repository stub with the fence contract the ledger uses (and nothing else):
// it keeps rows in memory, records the row keys a write scope sees (the same
// seam gameStore write()/beginWriteScope() provide), and answers the two lanes.
//   dirtyCount   what getDirtyRowCount reports for the table (omit = the repo
//                cannot answer, the compatibility path)
//   syncResult   "timedOut" = the PERSISTENCE_SYNC_WAIT_TIMEOUT answer
//                (success:false, busy:true, timedOut:true - gameStore index.js
//                "the batch stays in the worker FIFO and commits later")
//   syncSpinMs   time a sync fence would spend before that answer (models the
//                deadline so the timing row measures a real wait)
function createStubRepo({ dirtyCount, syncResult = "timedOut", syncSpinMs = 0 } = {}) {
  const rows = new Map();
  const scopes = new Set();
  const calls = { sync: 0, async: 0 };
  const keyOf = pathArg => String(pathArg).split("/").filter(Boolean).join("/");
  const repo = {
    calls,
    lastScope: null,
    read(table, pathArg) {
      const key = keyOf(pathArg);
      if (rows.has(key)) return { success: true, data: rows.get(key) };
      const prefix = key + "/";
      const group = {};
      let any = false;
      for (const [rowKey, value] of rows) {
        if (!rowKey.startsWith(prefix)) continue;
        group[rowKey.slice(prefix.length)] = value;
        any = true;
      }
      return { success: true, data: any ? group : null };
    },
    write(table, pathArg, value) {
      const key = keyOf(pathArg);
      rows.set(key, value);
      for (const scope of scopes) scope.keys.add(key);
      return { success: true };
    },
    remove(table, pathArg) {
      const key = keyOf(pathArg);
      rows.delete(key);
      for (const scope of scopes) scope.keys.add(key);
      return { success: true };
    },
    ensureTable() {},
    beginWriteScope() {
      const scope = { keys: new Set(), end() { scopes.delete(scope); } };
      scopes.add(scope);
      repo.lastScope = scope;
      return scope;
    },
    getTableJournalEpoch: () => 0,
    getTableJournalMark: () => 0,
    isDurableFenceQueueEnabled: () => true,
    // Worker free: the journal takes the batch and the fence is durable at once.
    flushTableAsync() { calls.async += 1; return { success: true, errorMsg: null, flushed: true }; },
    flushTableSync() {
      calls.sync += 1;
      if (syncSpinMs > 0) {
        const until = performance.now() + syncSpinMs;
        while (performance.now() < until) { /* the wait a sync fence would spend */ }
      }
      return syncResult === "timedOut"
        ? { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true }
        : { success: true, errorMsg: null, flushed: true };
    },
  };
  if (dirtyCount !== undefined) repo.getDirtyRowCount = () => dirtyCount;
  return repo;
}

function ledgerFor(repo) {
  return createCorporationStockLedger({ repo, factionMigrationStation: () => STATION_ID });
}

// One unlocalized balance: importDeployments moves it to the headquarters station
// and marks the source row localized - two rows in one custody transaction.
function seedUnlocalizedBalance(repo) {
  repo.write("livingCorporationStock", "/factionBalancesByID/" + BALANCE_KEY,
    { factionID: EMPLOYERS[0].factionID, typeID: 34, available: 7 });
  repo.calls.sync = 0;
  repo.calls.async = 0;
}

test("a fence naming the whole dirty set takes the queued handoff, not the sync lane", () => {
  const repo = createStubRepo({ dirtyCount: 2 });
  const ledger = ledgerFor(repo);
  seedUnlocalizedBalance(repo);
  // The operation returns nothing (importDeployments has no return value); a throw
  // is the failure it reports, so "passes" = the fence answered durable.
  assert.doesNotThrow(() => ledger.factionResources.importDeployments());
  assert.equal(repo.lastScope.keys.size, 2, "the scope names the two rows the transaction wrote");
  assert.equal(repo.calls.sync, 0, "a whole-dirty-set scope must not enter the sync lane");
  assert.equal(repo.calls.async, 1, "the queued handoff carried the fence instead");
});

// The observed cost (Q1/Q3): the sync lane waits on the game thread for the
// worker's ack, up to the 5 s deadline. With the worker free the queued handoff
// answers durable at once, so the fence must spend no part of that wait.
test("a free-worker fence spends no sync-deadline wait when it names the whole dirty set", () => {
  const SPIN_MS = 3000;
  const repo = createStubRepo({ dirtyCount: 2, syncSpinMs: SPIN_MS });
  const ledger = ledgerFor(repo);
  seedUnlocalizedBalance(repo);
  let failure = null;
  const started = performance.now();
  try { ledger.factionResources.importDeployments(); } catch (error) { failure = error; }
  const elapsed = performance.now() - started;
  assert.equal(failure, null, failure ? String(failure.message) : "");
  assert.equal(repo.calls.sync, 0, `the sync lane was entered ${repo.calls.sync}x (it models a ${SPIN_MS} ms wait)`);
  assert.ok(elapsed < SPIN_MS / 2, `fence took ${elapsed.toFixed(0)} ms; the sync lane's wait is what 76 made unconditional`);
});

// The other side of the same predicate: a scope that IS smaller than the dirty
// set still takes the direct row-scoped lane (76's guarantee, unchanged). If the
// fix routed every fence to the queued handoff this row turns red.
test("a scope smaller than the dirty set keeps the direct row-scoped lane", () => {
  const repo = createStubRepo({ dirtyCount: 6, syncResult: "success" });
  const ledger = ledgerFor(repo);
  seedUnlocalizedBalance(repo);
  assert.doesNotThrow(() => ledger.factionResources.importDeployments());
  assert.equal(repo.lastScope.keys.size, 2);
  assert.equal(repo.calls.sync, 1, "a narrowing scope is submitted and acknowledged on the direct lane");
  assert.equal(repo.calls.async, 0);
});

// A repository that cannot answer the dirty count (an injected fake, an older
// seam) keeps base's queued handoff instead of guessing: durable with no wait
// while the worker is free, the sync deadline only when it is busy.
test("a repo without the dirty count falls back to the queued handoff", () => {
  const repo = createStubRepo({});
  const ledger = ledgerFor(repo);
  seedUnlocalizedBalance(repo);
  assert.doesNotThrow(() => ledger.factionResources.importDeployments());
  assert.equal(repo.calls.sync, 0);
  assert.equal(repo.calls.async, 1);
});

// Q4: pending is never success. A timed-out direct fence still throws the
// retryable pending (the transaction contract), the rows stay in the cache (no
// rollback), and the next transaction fences first before its own writes.
test("a timed-out direct fence still throws pending and keeps the rows for the retry", () => {
  const repo = createStubRepo({ dirtyCount: 6 });
  const ledger = ledgerFor(repo);
  seedUnlocalizedBalance(repo);
  assert.throws(() => ledger.factionResources.importDeployments(), error => {
    assert.equal(error.pending, true, "the caller must see a retryable pending, not a hard failure");
    assert.equal(error.timedOut, true);
    return true;
  });
  assert.equal(repo.calls.sync, 1);
  // The batch still lands later, and the rows were written before the fence:
  // the retry fences first (queued lane, the mark makes it unscoped) and then
  // finds them already localized - no duplicate, no lost row.
  assert.doesNotThrow(() => ledger.factionResources.importDeployments());
  assert.equal(repo.calls.sync, 1, "the retry's leading fence is the queued one");
  assert.equal(repo.calls.async, 1);
});
