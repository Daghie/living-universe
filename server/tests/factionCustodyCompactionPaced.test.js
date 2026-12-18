"use strict";

// W38/R39 rows: the faction custody compaction is paced.
//
// Why these rows exist: in the 261126.2 rehearsal the FIRST economy pulse after
// boot folded a 5,000-row custody backlog in ONE livingCorporationStock
// transaction (5,000 factionCustodyByID deletes + 699 rollup upserts). Inside
// the post-boot WAL checkpoint that batch held the persistence writer 16,687 ms
// and the game thread fenced on it 4 x 5,000 ms (diag seq 806, 21:43:03 UTC).
//
// They drive the shipped scheduler (livingEconomyRuntime's compactFactionCustody)
// against a real ledger and the real faction resources over an in-memory stock
// table, so the transaction boundary under test is the production one: every
// remove() recorded below is one custody-row delete in that lCS batch.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const { createLivingEconomyRuntime } = require(root + "livingEconomyRuntime");
const { buildDefaultState } = require(root + "livingEconomyState");
const { createCorporationStockLedger } = require(root + "livingCorporationStock");

const TABLE = "livingCorporationStock";
const DAY = 24 * 60 * 60 * 1000;
// The shipped pulse cadence (livingEconomyPulseSeconds fallback is 15 s). The
// compaction interval itself is the runtime's; this step only decides how often
// a simulated pulse asks it to run.
const PULSE_MS = 15 * 1000;
const NOW = 10 * DAY;
// R39 (b): every compaction transaction deletes at most this many custody rows.
const TRANSACTION_DELETE_BOUND = 500;

const quietLog = { info() {}, warn() {}, error() {}, debug() {}, log() {}, success() {} };

// The in-memory stock table the custody unit suites use, plus one thing those
// rows do not need: every remove is recorded, so a row can count exactly how
// many custody deletes one compaction transaction staged.
function createMemoryRepo() {
  const tables = new Map(), removed = [];
  const ok = () => ({ success: true });
  function table(name) {
    let rows = tables.get(name);
    if (!rows) tables.set(name, rows = {});
    return rows;
  }
  const store = {
    ensureTable: name => { table(name); return ok(); },
    read(tableName, pathArg) {
      let value = table(tableName);
      for (const part of String(pathArg || "").split("/").filter(Boolean)) value = value?.[part];
      return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }
        : { success: true, data: value };
    },
    write(tableName, pathArg, value) {
      const parts = String(pathArg || "").split("/").filter(Boolean);
      if (!parts.length) { tables.set(tableName, value); return ok(); }
      let row = table(tableName);
      for (const part of parts.slice(0, -1)) row = row[part] ||= {};
      row[parts.at(-1)] = value;
      return ok();
    },
    remove(tableName, pathArg) {
      const parts = String(pathArg || "").split("/").filter(Boolean);
      let row = tables.get(tableName);
      for (const part of parts.slice(0, -1)) row = row?.[part];
      if (row) delete row[parts.at(-1)];
      removed.push(pathArg);
      return ok();
    },
    flushTableSync: () => ok(),
  };
  // W44/R39 Item 2 R2-c: a crash snapshot. restore() puts the table back exactly as the durable
  // store last had it (nothing a not-yet-landed batch staged reached disk).
  const snapshot = () => structuredClone(Object.fromEntries(tables));
  const restore = (saved) => {
    tables.clear();
    for (const [name, rows] of Object.entries(structuredClone(saved))) tables.set(name, rows);
    removed.length = 0;
  };
  return { store, removed, read: pathArg => store.read(TABLE, pathArg).data, snapshot, restore };
}

// A custody row the compaction may fold: its token names a refinery run the
// runtime's economy state does not hold, so sourceLive says the source is gone.
function custodyOp(runNumber, { factionID = 500003, stationID = 60003760, typeID = 34,
  quantity = 1, status = "credited", atMs = NOW - 2 * DAY } = {}) {
  return { token: `LER-REPRO-${runNumber}:ore:1230`, factionID, stationID, status,
    items: [{ typeID, quantity }], createdAtMs: atMs, updatedAtMs: atMs };
}

function seedOps(count, { vary = false } = {}) {
  const seeded = [];
  for (let i = 0; i < count; i++) {
    const atMs = NOW - (2 + (i % 5)) * DAY;
    const op = vary
      ? custodyOp(1_000 + i, { factionID: [500003, 500004, 500005][i % 3],
        stationID: [60003760, 60008494][i % 2], typeID: [34, 35, 36][i % 3],
        quantity: 1 + (i % 7), status: i % 4 === 0 ? "consumed" : "credited", atMs })
      : custodyOp(1_000 + i, { atMs });
    seeded.push([`op-${i}`, op]);
  }
  return seeded;
}

// One fresh runtime over its own stock table, the real ledger and the real
// faction resources. The seed is written at the table paths the ledger reads.
function fixture(seeded, options = {}) {
  const repo = createMemoryRepo();
  for (const [id, op] of seeded) repo.store.write(TABLE, `/factionCustodyByID/${id}`, op);
  repo.store.write(TABLE, "/factionUsageBootstrap", { revision: 2 });
  // W44/R39 Item 2 rows: the queue API the shipped bounded stock stage uses (ledger.stageFences).
  // Attached before the ledger is built, so its stageFences takes the staged path, not the sync one.
  const queue = options.heldWorker ? attachHeldWorker(repo, options) : null;
  const ledger = createCorporationStockLedger({ repo: repo.store, now: () => NOW, logger: quietLog });
  const runtime = createLivingEconomyRuntime({ corporationStockLedger: ledger, log: quietLog });
  runtime._testing.setRuntimeStateForTest(buildDefaultState(), NOW);
  return { repo, ledger, runtime, queue };
}

// The shipped bounded-stage seam (livingCorporationStock.stageFences) over the in-memory table.
// `held`: the worker still holds an earlier batch, so a queued handoff answers blocked and a
// synchronous flush answers TABLE_FLUSH_HELD. `land()` is the worker's ack: the journal epoch
// moves past the owed mark, exactly how a real landing batch clears it.
function attachHeldWorker(repo, { held = true } = {}) {
  let epoch = 1;
  let handoffs = 0;
  repo.store.getTableJournalEpoch = () => epoch;
  repo.store.isDurableFenceQueueEnabled = () => true;
  repo.store.flushTableSync = () => ({ success: false, errorMsg: "TABLE_FLUSH_HELD" });
  repo.store.flushTableAsync = () => {
    handoffs += 1;
    if (held) return { success: true, blocked: true, pendingDirty: true };
    epoch += 1;
    return { success: true };
  };
  return { land: () => { epoch += 1; }, handoffs: () => handoffs, epoch: () => epoch };
}

const custodyDeletes = repo => repo.removed.filter(pathArg => pathArg.startsWith("/factionCustodyByID/"));
const custodyRowIDs = repo => Object.keys(repo.read("/factionCustodyByID") || {});

// What one single-pass fold of the same rows produces, computed independently of
// the fold code under test: sums per faction/station/type, counters and stamps.
function expectedRollup(seeded) {
  const rows = new Map();
  for (const [, op] of seeded) {
    const atMs = Math.max(Number(op.createdAtMs), Number(op.updatedAtMs));
    for (const item of op.items) {
      const id = `${op.factionID}:${op.stationID}:${item.typeID}`;
      const row = rows.get(id) || { factionID: op.factionID, stationID: op.stationID, typeID: item.typeID,
        credited: 0, consumed: 0, operations: 0, firstAtMs: atMs, lastAtMs: atMs };
      row[op.status === "credited" ? "credited" : "consumed"] += item.quantity;
      row.operations += 1;
      row.firstAtMs = Math.min(row.firstAtMs, atMs);
      row.lastAtMs = Math.max(row.lastAtMs, atMs);
      rows.set(id, row);
    }
  }
  return [...rows.values()];
}

function expectedRefineryFloor(seeded) {
  let floor = 1;
  for (const [, op] of seeded) {
    floor = Math.max(floor, Number(/^LER-REPRO-(\d+)(?=:|$)/.exec(op.token)[1]) + 1);
  }
  return floor;
}

test("R-a: a 5,000+ foldable backlog folds in transactions of at most 500 custody deletes", () => {
  const seeded = seedOps(5_200);
  const { repo, runtime } = fixture(seeded);
  const perPass = [];
  for (let atMs = NOW; atMs <= NOW + 90 * 60 * 1000; atMs += PULSE_MS) {
    const before = custodyDeletes(repo).length;
    runtime._testing.compactFactionCustody(atMs);
    perPass.push(custodyDeletes(repo).length - before);
  }
  assert.ok(perPass.some(count => count > 0), "the backlog must actually be folded (not a vacuous pass)");
  assert.ok(perPass.every(count => count <= TRANSACTION_DELETE_BOUND),
    `one lCS compaction transaction deleted ${Math.max(...perPass)} custody rows; the bound is ${TRANSACTION_DELETE_BOUND}`);
  const deleted = custodyDeletes(repo);
  assert.equal(deleted.length, seeded.length, "every foldable row is folded");
  assert.equal(new Set(deleted).size, deleted.length, "no custody row is deleted twice");
  assert.deepEqual(custodyRowIDs(repo), [], "no custody rows remain");
});

test("R-b: the first pulse after boot arms the interval instead of compacting", () => {
  const seeded = seedOps(1_200);
  const { repo, runtime } = fixture(seeded);
  const count = () => custodyDeletes(repo).length;
  runtime._testing.compactFactionCustody(NOW);                        // the boot pulse
  assert.equal(count(), 0, "the boot pulse must not fold custody");
  runtime._testing.compactFactionCustody(NOW + PULSE_MS);             // a pulse inside the interval
  assert.equal(count(), 0, "a pulse inside the interval must not fold custody");
  runtime._testing.compactFactionCustody(NOW + 5 * 60 * 1000);        // one interval after the arm
  const first = count();
  assert.ok(first > 0, "the first compaction runs one interval after boot");
  assert.ok(first <= TRANSACTION_DELETE_BOUND, `the first compaction stays inside the bound (${first})`);
});

test("R-c: after enough passes every foldable row is folded and totals/meta equal a single-pass fold", () => {
  const seeded = seedOps(1_200, { vary: true });
  const { repo, ledger, runtime } = fixture(seeded);
  for (let atMs = NOW; atMs <= NOW + 2 * 60 * 60 * 1000; atMs += PULSE_MS) {
    runtime._testing.compactFactionCustody(atMs);
  }
  assert.deepEqual(custodyRowIDs(repo), [], "no custody rows remain");
  const byKey = (a, b) => a.factionID - b.factionID || a.stationID - b.stationID || a.typeID - b.typeID;
  const actual = ledger.factionResources.snapshot().custodyRollup.sort(byKey);
  assert.deepEqual(actual, expectedRollup(seeded).sort(byKey),
    "rollup totals equal a single-pass fold of the same rows");
  const meta = repo.read("/factionCustodyRollupMeta");
  assert.equal(meta.contract, "faction-custody-rollup/1");
  assert.equal(meta.foldedOperations, seeded.length, "meta counts every folded operation");
  assert.equal(meta.nextRefineryRun, expectedRefineryFloor(seeded), "the refinery-run floor matches a single-pass fold");
  assert.ok(meta.lastFoldedAtMs >= NOW, "the fold stamped its own time");
});

test("R-d: the paced compaction still folds at least 5,000 rows per simulated hour", () => {
  const seeded = seedOps(6_000);
  const { repo, runtime } = fixture(seeded);
  for (let atMs = NOW; atMs <= NOW + 60 * 60 * 1000; atMs += PULSE_MS) {
    runtime._testing.compactFactionCustody(atMs);
  }
  const folded = custodyDeletes(repo).length;
  assert.ok(folded >= 5_000, `folded ${folded} custody rows in one simulated hour; the floor is 5,000`);
});

// W44/R39 Item 2 rows: the compaction runs behind the shipped bounded stock stage
// (livingCorporationStock.compactCustody -> boundedStage("stock.faction", ...)). Its own leading
// fence and its transaction fence are staged as one queued handoff instead of waiting on the game
// thread; a refused start stages nothing and does not advance the pacing interval.
// RED on a63e325bf: compactCustody fenced synchronously, so a held worker threw before the pulse
// could return (the c2f3cf17f run: 2,225 ms waitDirect at 01:16:48Z).
const COMPACTION_INTERVAL_MS = 5 * 60 * 1000;

test("R2-a: a held worker returns the compaction within 250 ms, folds at most 500 and leaves the owed mark", () => {
  const seeded = seedOps(1_200);
  const { repo, ledger, runtime, queue } = fixture(seeded, { heldWorker: true });
  runtime._testing.compactFactionCustody(NOW);                    // the boot pulse only arms the interval
  const startedAt = performance.now();
  const result = runtime._testing.compactFactionCustody(NOW + COMPACTION_INTERVAL_MS);
  const elapsedMs = performance.now() - startedAt;
  assert.ok(result && result.folded > 0, `the pass folds (${JSON.stringify(result)})`);
  assert.ok(result.folded <= TRANSACTION_DELETE_BOUND,
    `folded ${result.folded} in one pass; the bound is ${TRANSACTION_DELETE_BOUND}`);
  assert.ok(elapsedMs <= 250,
    `the compaction waited ${elapsedMs.toFixed(1)} ms on a held worker; the bounded answer is <= 250`);
  assert.ok(queue.handoffs() >= 1, "the fence was handed off to the worker, not waited on");
  const owed = ledger.stockOwedMark();
  assert.ok(owed && Number.isFinite(owed.epoch), `the pending handoff leaves the owed mark (${JSON.stringify(owed)})`);
  assert.ok(custodyDeletes(repo).length <= TRANSACTION_DELETE_BOUND, "one pass stages at most the delete bound");
});

test("R2-b: a mark owed at the start refuses the pass fast, stages nothing and does not advance the interval", () => {
  const seeded = seedOps(1_200);
  const { repo, ledger, runtime, queue } = fixture(seeded, { heldWorker: true });
  runtime._testing.compactFactionCustody(NOW);                    // arms
  const first = runtime._testing.compactFactionCustody(NOW + COMPACTION_INTERVAL_MS);
  assert.ok(first && first.folded > 0, "the first pass stages a fold and leaves the mark owed");
  const debt = ledger.stockOwedMark();
  assert.ok(debt, "the staged handoff owes the mark");
  const stagedDeletes = custodyDeletes(repo).length;
  const refused = runtime._testing.compactFactionCustody(NOW + 2 * COMPACTION_INTERVAL_MS);
  assert.equal(refused, null, "a refused pass returns null");
  assert.equal(custodyDeletes(repo).length, stagedDeletes, "a refused pass stages nothing");
  assert.deepEqual(ledger.stockOwedMark(), debt, "the refusal leaves the mark untouched");
  queue.land();                                                   // the worker commits the queued batch
  const next = runtime._testing.compactFactionCustody(NOW + 2 * COMPACTION_INTERVAL_MS + PULSE_MS);
  assert.ok(next && next.folded > 0,
    "the refused pass did not advance the interval: the next pulse folds (RED if the timer moved)");
});

test("R2-b2: an error that is not the retryable pending answer still propagates (only isFencePending is swallowed)", () => {
  const { ledger, runtime } = fixture(seedOps(10));
  runtime._testing.compactFactionCustody(NOW);                    // arms
  const original = ledger.factionResources.compactCustody;
  ledger.factionResources.compactCustody = () => { throw new Error("FOLD_BROKEN"); };
  try {
    assert.throws(() => runtime._testing.compactFactionCustody(NOW + COMPACTION_INTERVAL_MS), /FOLD_BROKEN/);
  } finally {
    ledger.factionResources.compactCustody = original;
  }
});

test("R2-c: a staged batch lost before it lands leaves rows and rollup pre-fold; the restarted runtime refolds once to R-c parity", () => {
  const seeded = seedOps(1_200, { vary: true });
  const { repo, runtime } = fixture(seeded, { heldWorker: true });
  runtime._testing.compactFactionCustody(NOW);                    // arms
  const before = repo.snapshot();
  const staged = runtime._testing.compactFactionCustody(NOW + COMPACTION_INTERVAL_MS);
  assert.ok(staged && staged.folded > 0, "the pass stages a fold in the cache");
  assert.ok(custodyDeletes(repo).length > 0, "the staged batch deleted custody rows in the cache");
  repo.restore(before);                                           // the process died before the batch landed
  assert.equal(custodyDeletes(repo).length, 0, "durable state is pre-fold: no custody row was deleted");
  // A restarted process over the same table, with a worker that acknowledges its batches.
  const queue = attachHeldWorker(repo, { held: false });
  const restarted = createCorporationStockLedger({ repo: repo.store, now: () => NOW + COMPACTION_INTERVAL_MS, logger: quietLog });
  const runtime2 = createLivingEconomyRuntime({ corporationStockLedger: restarted, log: quietLog });
  runtime2._testing.setRuntimeStateForTest(buildDefaultState(), NOW + COMPACTION_INTERVAL_MS);
  for (let atMs = NOW + COMPACTION_INTERVAL_MS; atMs <= NOW + 2 * 60 * 60 * 1000; atMs += PULSE_MS) {
    runtime2._testing.compactFactionCustody(atMs);
    queue.land();                                                 // each queued batch lands after its pass
  }
  assert.deepEqual(custodyRowIDs(repo), [], "no custody rows remain");
  const byKey = (a, b) => a.factionID - b.factionID || a.stationID - b.stationID || a.typeID - b.typeID;
  assert.deepEqual(restarted.factionResources.snapshot().custodyRollup.sort(byKey), expectedRollup(seeded).sort(byKey),
    "rollup totals equal a single-pass fold of the same rows (R-c parity)");
  const meta = repo.read("/factionCustodyRollupMeta");
  assert.equal(meta.foldedOperations, seeded.length, "every operation is folded exactly once");
  assert.equal(meta.nextRefineryRun, expectedRefineryFloor(seeded), "the refinery-run floor matches a single-pass fold");
});
