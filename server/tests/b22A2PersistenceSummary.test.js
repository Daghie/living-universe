"use strict";

// b22 A2 step 3: the boot / stop summary line (log-only crash proof for the bundle-end run).
require("./helpers/testEnv")({ isolate: false });
const test = require("node:test");
const assert = require("node:assert/strict");
const { emitSummary, ledgerChecksum, formatLine, buildFields } = require("../src/space/npc/ambientTraffic/livingPersistenceSummary");
const { handoffFence, getFenceStats, resetFenceStatsForTests } = require("../src/gameStore/durableHandoff");

function fixture(overrides = {}) {
  const balances = [
    { factionID: 500001, typeID: 34, stationID: 1, available: 100 },
    { factionID: 500001, typeID: 35, stationID: 1, available: 20 },
    { factionID: 500002, typeID: 34, stationID: 2, available: 7 },
  ];
  const stock = [{ corporationID: 9, shipTypeID: 648, onHand: 3, issued: 1, lost: 0 }];
  let replays = 4;
  const ledger = {
    factionResources: { listBalances: () => balances },
    listStock: () => stock,
    deployments: { getReplayCount: () => replays },
  };
  const counters = {
    fullDiffs: { npcRuntimeState: 2 }, partialDiffs: 10, backpressureSkips: 1,
    direct: { opsByTable: { npcRuntimeState: 12, capsuleerRecoveryState: 5 } },
    ...overrides,
  };
  return { ledger, balances, stock, setReplays: n => { replays = n; },
    database: { getPersistenceCounters: () => counters }, fenceStats: { pending: { capsuleerRecoveryState: 3 } } };
}

test("boot and stop emit one line each with the same fields and the right values", () => {
  const f = fixture();
  const lines = [];
  const log = { info: line => lines.push(line) };
  const boot = emitSummary("boot", { ...f, log });
  const stop = emitSummary("stop", { ...f, log });
  assert.equal(lines.length, 2);
  const fieldsOf = line => line.replace(/^\[PersistenceSummary\] phase=\w+ /, "");
  assert.equal(fieldsOf(boot), fieldsOf(stop), "same fields, same values over identical state");
  assert.match(boot, /^\[PersistenceSummary\] phase=boot /);
  assert.match(stop, /^\[PersistenceSummary\] phase=stop /);
  for (const expected of ["ops.npcRuntimeState=12", "ops.capsuleerRecoveryState=5", "fullDiffs.npcRuntimeState=2",
    "capsuleerPendingRetries=3", "stock.500001=120", "stock.500002=7", "leiReplays=4", "backpressureSkips=1"]) {
    assert.ok(boot.includes(expected), `${expected} in ${boot}`);
  }
  assert.match(boot, /ledgerChecksum=[0-9a-f]{16}/);
});

test("the ledger checksum is stable over identical state and changes when one ledger row changes", () => {
  const a = fixture(), b = fixture();
  assert.equal(ledgerChecksum(a.ledger), ledgerChecksum(b.ledger));
  b.balances[1].available += 1;
  assert.notEqual(ledgerChecksum(a.ledger), ledgerChecksum(b.ledger), "one balance row");
  const c = fixture();
  c.stock[0].onHand -= 1;
  assert.notEqual(ledgerChecksum(a.ledger), ledgerChecksum(c.ledger), "one stock row");
});

test("fullDiffs counts only full-table diffs: the line carries the store's per-table full count", () => {
  const f = fixture({ fullDiffs: { npcRuntimeState: 0 } });
  assert.ok(formatLine("boot", buildFields(f)).includes("fullDiffs.npcRuntimeState=0"));
  const g = fixture({ fullDiffs: { npcRuntimeState: 1 } });
  assert.ok(formatLine("boot", buildFields(g)).includes("fullDiffs.npcRuntimeState=1"));
});

test("capsuleerPendingRetries: a pending capsuleer fence raises the count, a durable one does not", () => {
  resetFenceStatsForTests();
  let busy = false;
  const repo = {
    getTableJournalEpoch: () => 0, isDurableFenceQueueEnabled: () => true,
    flushTableAsync: () => busy ? { success: true, blocked: true } : { success: true },
  };
  handoffFence(repo, "capsuleerRecoveryState");
  assert.equal(getFenceStats().pending.capsuleerRecoveryState || 0, 0);
  busy = true;
  handoffFence(repo, "capsuleerRecoveryState");
  handoffFence(repo, "capsuleerRecoveryState");
  assert.equal(getFenceStats().pending.capsuleerRecoveryState, 2);
});

// b22.x A2 (#410, Perf cost note): handoffOrSync's synchronous fallback is counted with its wait, and the
// summary line carries the count and the worst wait. An idle (durable) fence is not a fallback.
// Load-hardening (#457): the 15 ms synchronous fence used to be a wall-clock busy-wait, so a preempted test process
// measured 60-190 ms and the exact-value check below failed under parallel lanes. The fence now advances an injected
// performance.now() by exactly 15 ms, so the test still proves the wait is measured AROUND flushTableSync (a missing
// or misplaced timer reads 0, not 15) and that the line carries that wait, without depending on machine load.
test("handoffSyncFallbacks: a pending handoffOrSync counts one fallback and its wait; a durable fence does not", t => {
  const { handoffOrSync } = require("../src/gameStore/durableHandoff");
  resetFenceStatsForTests();
  let pending = false, clockMs = 1000;
  t.mock.method(performance, "now", () => clockMs);
  const repo = {
    getTableJournalEpoch: () => 0, isDurableFenceQueueEnabled: () => true,
    flushTableAsync: () => pending ? { success: true, pendingDirty: true } : { success: true },
    flushTableSync: () => { clockMs += 15; return { success: true }; },
  };
  assert.equal(handoffOrSync(repo, "livingCorporationStock").durable, true);
  assert.deepEqual(getFenceStats().syncFallbacks, {}, "an idle fence is no fallback");
  pending = true;
  assert.equal(handoffOrSync(repo, "livingCorporationStock").durable, true, "the sync fence still answers durable on return");
  const row = getFenceStats().syncFallbacks.livingCorporationStock;
  assert.equal(row.count, 1);
  assert.ok(row.maxMs === 15 && row.totalMs === 15, `the wait is measured (${row.maxMs} ms)`);
  assert.equal(getFenceStats().syncFallbackP99Ms, 15);
  const f = fixture();
  const line = formatLine("stop", buildFields({ ...f, fenceStats: getFenceStats() }));
  assert.ok(line.includes("handoffSyncFallbacks=1"), line);
  assert.match(line, /handoffSyncFallbackMaxMs=15\b/);
  resetFenceStatsForTests();
  assert.ok(formatLine("boot", buildFields({ ...f, fenceStats: getFenceStats() })).includes("handoffSyncFallbacks=0 handoffSyncFallbackMaxMs=0"));
});

test("a summary that cannot be built never throws", () => {
  const warns = [];
  assert.equal(emitSummary("boot", { ledger: null, database: null, fenceStats: {}, log: { warn: m => warns.push(m) } }), null);
  assert.equal(warns.length, 1);
});

test("R27 C4: the summary line carries the un-submitted backlog per table (dirtyKeys / oldestDirtyAgeMs), miningRuntimeState always", () => {
  const f = fixture({ dirtyKeys: { miningRuntimeState: 21, npcRuntimeState: 4 }, oldestDirtyAgeMs: { miningRuntimeState: 12345.6, npcRuntimeState: 80 } });
  const line = emitSummary("stop", { ...f, log: { info: () => {} } });
  for (const expected of ["dirtyKeys.miningRuntimeState=21", "oldestDirtyAgeMs.miningRuntimeState=12346", "dirtyKeys.npcRuntimeState=4", "oldestDirtyAgeMs.npcRuntimeState=80"]) {
    assert.ok(line.includes(expected), `${expected} in ${line}`);
  }
  const clean = emitSummary("boot", { ...fixture(), log: { info: () => {} } });
  assert.ok(clean.includes("dirtyKeys.miningRuntimeState=0") && clean.includes("oldestDirtyAgeMs.miningRuntimeState=0"), "present (zero) when nothing is dirty");
});

test("R27 C4: the compact periodic [PersistenceBacklog] line carries dirtyKeys + oldestDirtyAgeMs per table (miningRuntimeState always) and no ledger checksum", () => {
  const { emitBacklogLine, startBacklogReporting } = require("../src/space/npc/ambientTraffic/livingPersistenceSummary");
  const lines = [];
  const database = { getPersistenceCounters: () => ({ dirtyKeys: { miningRuntimeState: 21 }, oldestDirtyAgeMs: { miningRuntimeState: 4321.4 } }) };
  const line = emitBacklogLine({ database, log: { info: l => lines.push(l) } });
  assert.equal(line, "[PersistenceBacklog] dirtyKeys.miningRuntimeState=21 oldestDirtyAgeMs.miningRuntimeState=4321");
  assert.deepEqual(lines, [line]);
  assert.ok(!/ledgerChecksum/.test(line));
  const quiet = emitBacklogLine({ database: { getPersistenceCounters: () => ({}) }, log: { info: () => {} } });
  assert.equal(quiet, "[PersistenceBacklog] dirtyKeys.miningRuntimeState=0 oldestDirtyAgeMs.miningRuntimeState=0");
  const timer = startBacklogReporting(3600000);
  assert.equal(typeof timer.unref, "function");
  clearInterval(timer);
});

test("FIX-2: the summary line carries the writer-gap counters (zero when none), from the real controller stats", () => {
  const f = fixture({ direct: { opsByTable: {}, gapBatches: 3, gapWaitMs: 361.4, gapCutBatches: 1 } });
  const line = emitSummary("stop", { ...f, log: { info: () => {} } });
  for (const expected of ["direct.gapBatches=3", "direct.gapWaitMs=361", "direct.gapCutBatches=1"]) assert.ok(line.includes(expected), `${expected} in ${line}`);
  const quiet = emitSummary("boot", { ...fixture(), log: { info: () => {} } });
  for (const expected of ["direct.gapBatches=0", "direct.gapWaitMs=0", "direct.gapCutBatches=0"]) assert.ok(quiet.includes(expected), `${expected} present (zero) when no gap ran: ${quiet}`);
  // the same names come out of the real controller's stats (a counter renamed there must fail here)
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  const stats = _createControllerForTests({ journal: {} }).getDirectStats();
  for (const name of ["gapBatches", "gapWaitMs", "gapCutBatches"]) assert.equal(stats[name], 0, `getDirectStats().${name}`);
});

test("B8 (R26): the summary line carries the direct lane's failed + BUSY retry counters", () => {
  const f = fixture({ direct: { opsByTable: {}, failed: 2, busyRetries: 7, busyRetryBatches: 3, busyWaitMs: 5321.6 } });
  const line = emitSummary("stop", { ...f, log: { info: () => {} } });
  for (const expected of ["direct.failed=2", "direct.busyRetries=7", "direct.busyRetryBatches=3", "direct.busyWaitMs=5322"]) {
    assert.ok(line.includes(expected), `${expected} in ${line}`);
  }
  const quiet = emitSummary("boot", { ...fixture(), log: { info: () => {} } });
  assert.ok(quiet.includes("direct.busyRetries=0"), "present (zero) even when nothing retried: the digest can pin 0");
});
