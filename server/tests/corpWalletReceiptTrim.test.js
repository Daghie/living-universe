"use strict";

require("./helpers/testEnv")();

// Corporation wallet adjustment receipts are trimmed in the same write as the
// payment (corpWalletState) and once at wallet worker start
// (walletAuthorityProcess.worker), by services/corporation/corpWalletReceiptTrim.
//
// corpWalletState needs a whole game store to load, so its wallet functions are
// cut out of the file's own text and run in a sandbox over a fake corporation
// table. "Stock" below is the same text with the receipt write put back to the
// stock EveJS spread, so the two runs differ only in the hunk under test. The
// worker's own text runs with a fake require. The same writes against the real
// owner modules on a scratch store, with the lost-write detector armed:
// corpWalletReceiptTrimOwnerStore.test.js (wallet process) and
// corpWalletReceiptTrimRuntimeStore.test.js (in-process).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const trim = require("../src/services/corporation/corpWalletReceiptTrim");
const { DAY_MS, filetime, receipt, receiptMap } = require("./helpers/corpWalletReceipts");

const SRC = path.join(__dirname, "../src");
const CORP_FILE = path.join(SRC, "services/corporation/corpWalletState.js");
const WORKER_FILE = path.join(SRC, "services/account/walletAuthorityProcess.worker.js");
const readLf = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

const { KEEP_NEWEST, TRIM_ABOVE, CEILING, RECENT_WINDOW_MS } = trim;
// A literal, not trim.BATCH, so these tests also run against a module without it.
const BATCH = 256;
const NOW_MS = 1_800_000_000_000;
const CORP = 98000001;
const OTHER_CORP = 98000002;

const quietLog = () => {
  const lines = [];
  return { lines, info: (m) => lines.push(["info", m]), warn: (m) => lines.push(["warn", m]) };
};
const on = (extra = {}) => trim.create({ isEnabled: () => true, log: quietLog(), ...extra });

// ---------------------------------------------------------------- helper rules

test("timeOf reads the journal entry's filetime; anything else is null", () => {
  assert.equal(trim.timeOf(receipt(NOW_MS)), NOW_MS);
  assert.equal(trim.timeOf({ result: { data: { journalEntry: { transactionDate: BigInt(filetime(NOW_MS)) } } } }), NOW_MS);
  for (const bad of [null, {}, receipt(null), { result: { data: { journalEntry: { transactionDate: "0" } } } },
    { result: { data: { journalEntry: { transactionDate: "1.5e17" } } } }, { result: { data: { journalEntry: { transactionDate: "x" } } } }]) {
    assert.equal(trim.timeOf(bad), null, JSON.stringify(bad));
  }
});

test("at or below the trigger nothing is removed", () => {
  const map = receiptMap(TRIM_ABOVE, NOW_MS - 30 * DAY_MS);
  assert.equal(trim.planTrim(map).remove.length, 0);
  assert.equal(on().trimAtBoot(map), 0);
  assert.equal(Object.keys(map).length, TRIM_ABOVE);
});

test("above the trigger the oldest go and the newest 2,048 stay", () => {
  assert.equal(KEEP_NEWEST, 2048);
  assert.equal(TRIM_ABOVE, 2304);
  assert.equal(CEILING, 8192);
  assert.equal(trim.BATCH, BATCH);
  assert.equal(RECENT_WINDOW_MS, 2 * DAY_MS);
  const map = receiptMap(TRIM_ABOVE + 1, NOW_MS, 3 * DAY_MS / (TRIM_ABOVE + 1) * 10);
  const keys = Object.keys(map);
  const trimmed = on().trimOnWrite(map, { newestKey: keys[keys.length - 1] });
  assert.deepEqual(trimmed, { removed: TRIM_ABOVE + 1 - KEEP_NEWEST, total: TRIM_ABOVE + 1, kept: KEEP_NEWEST });
  assert.deepEqual(Object.keys(map), keys.slice(-KEEP_NEWEST));
});

test("receipts within 2 days of the newest are kept beyond 2,048", () => {
  // 500 old receipts, then a burst of 3,000 in the last 2 days.
  const map = { ...receiptMap(500, NOW_MS - 10 * DAY_MS, 60_000, "old"), ...receiptMap(3000, NOW_MS, 50_000, "burst") };
  const plan = trim.planTrim(map);
  assert.equal(plan.remove.length, 500);
  assert.ok(plan.remove.every((key) => key.startsWith("old")));
  assert.equal(plan.kept, 3000);
});

test("the 8,192 ceiling overrides the 2-day window", () => {
  const map = receiptMap(CEILING + 700, NOW_MS, 1000);
  // A write makes room for the next batch of writes; the boot pass stops at the ceiling.
  const plan = trim.planTrim(map);
  assert.equal(plan.kept, CEILING - BATCH);
  assert.deepEqual(plan.remove, Object.keys(map).slice(0, 700 + BATCH));
  const boot = trim.planTrim(map, { batch: 1 });
  assert.equal(boot.kept, CEILING);
  assert.deepEqual(boot.remove, Object.keys(map).slice(0, 700));
});

// One new receipt per write, as corpWalletState does it: add it, then trim.
// Counts the writes that remove something: each of them misses the short save path.
function steadyFlow(map, { writes, stepMs }) {
  const helper = on();
  const run = { trims: 0, removed: 0, largest: 0 };
  for (let n = 1; n <= writes; n += 1) {
    const key = `new${n}`;
    map[key] = receipt(NOW_MS + n * stepMs, n);
    const trimmed = helper.trimOnWrite(map, { newestKey: key });
    run.trims += trimmed ? 1 : 0;
    run.removed += trimmed ? trimmed.removed : 0;
    run.largest = Math.max(run.largest, Object.keys(map).length);
  }
  return run;
}

test("a steady flow at the 2-day limit trims at most one write in 256", () => {
  // 3,800 receipts over exactly 2 days: each new receipt ages the oldest one out.
  const stepMs = RECENT_WINDOW_MS / 3800;
  const map = receiptMap(3800, NOW_MS, stepMs);
  const run = steadyFlow(map, { writes: 3 * BATCH, stepMs });
  assert.ok(run.trims >= 1 && run.trims <= 3, `${run.trims} of ${3 * BATCH} writes removed receipts`);
  assert.ok(run.removed >= run.trims * BATCH, `${run.removed} receipts in ${run.trims} trims`);
  assert.ok(run.largest <= 3800 + BATCH + 1, `the map grew to ${run.largest}`);
  const newestMs = NOW_MS + 3 * BATCH * stepMs;
  const inWindow = Object.values(map).filter((value) => trim.timeOf(value) >= newestMs - RECENT_WINDOW_MS);
  assert.ok(inWindow.length >= 3800, "every receipt of the last 2 days is still there");
});

test("a steady flow at the ceiling trims one write in 256 and never leaves more than 8,192", () => {
  const map = receiptMap(CEILING, NOW_MS, 1000);
  const run = steadyFlow(map, { writes: 2 * BATCH, stepMs: 1000 });
  assert.equal(run.trims, 2, `${run.trims} of ${2 * BATCH} writes removed receipts`);
  assert.ok(run.largest <= CEILING, `the map held ${run.largest} after a write`);
});

test("on write fewer than 256 wait for a full batch; at boot they go at once", () => {
  const mixed = (aged) => ({ ...receiptMap(aged, NOW_MS - 10 * DAY_MS, 60_000, "old"), ...receiptMap(3800, NOW_MS, 40_000) });
  const waiting = mixed(BATCH - 1);
  assert.equal(on().trimOnWrite(waiting, { newestKey: "k3799" }), null);
  assert.equal(on().trimOnWrite(mixed(BATCH), { newestKey: "k3799" }).removed, BATCH);
  assert.equal(on().trimAtBoot(waiting), BATCH - 1);
});

test("protected prefixes, integer-like keys and odd values are never removed nor counted", () => {
  assert.deepEqual([...trim.PROTECTED_PREFIXES],
    ["contract:", "incursion:", "freelance:", "flashpoint-v1:", "campaign:", "discovery:", "nodegraph:",
      "pco:", "assigned-repair:", "pcr-accept:", "medal-award:"]);
  const old = NOW_MS - 20 * DAY_MS;
  const keepers = {};
  for (const prefix of trim.PROTECTED_PREFIXES) keepers[`${prefix}test:1`] = receipt(old);
  keepers["12345"] = receipt(old);
  keepers["odd-array"] = [1, 2];
  keepers["odd-string"] = "x";
  keepers["odd-no-result"] = { fingerprint: "fp" };
  keepers["odd-fingerprint"] = { fingerprint: 7, result: {} };
  const map = { ...keepers, ...receiptMap(TRIM_ABOVE + 10, NOW_MS - 5 * DAY_MS, 60 * 60_000) };
  on().trimAtBoot(map);
  for (const key of Object.keys(keepers)) assert.ok(Object.prototype.hasOwnProperty.call(map, key), key);
  assert.equal(Object.keys(map).length, Object.keys(keepers).length + KEEP_NEWEST);

  // Below the trigger once the protected ones are not counted: nothing goes.
  const small = { ...receiptMap(3000, old, 1000, "freelance:x"), ...receiptMap(TRIM_ABOVE, old) };
  assert.equal(trim.planTrim(small).remove.length, 0);
});

test("the boot variant measures from the newest receipt, never the clock", () => {
  // Every receipt is 10 days old but all are within 2 days of each other.
  const map = receiptMap(4000, NOW_MS - 10 * DAY_MS, 40_000);
  const helper = on({ now: () => NOW_MS });
  assert.equal(helper.trimAtBoot(map), 0);
  assert.equal(Object.keys(map).length, 4000);
  // Spread across 4 days instead: about 2,000 are within 2 days of the newest, so 2,048 stay.
  const spread = receiptMap(4000, NOW_MS - 10 * DAY_MS, 4 * DAY_MS / 4000);
  assert.equal(helper.trimAtBoot(spread), 4000 - KEEP_NEWEST);
  assert.equal(Object.keys(spread).length, KEEP_NEWEST);
});

test("on write, a receipt without a date measures from the newest dated one", () => {
  const map = receiptMap(4000, NOW_MS - 10 * DAY_MS, 40_000);
  map.zeroDelta = receipt(null);
  const helper = on();
  assert.equal(helper.trimOnWrite(map, { newestKey: "zeroDelta" }), null, "all within 2 days of the newest dated receipt");
  // Undated receipts are not protected by the window.
  const undated = {};
  for (let n = 0; n < TRIM_ABOVE + 5; n += 1) undated[`u${n}`] = receipt(null, n);
  assert.equal(helper.trimOnWrite(undated, { newestKey: `u${TRIM_ABOVE + 4}` }).removed, TRIM_ABOVE + 5 - KEEP_NEWEST);
});

test("the receipt just written is never removed, nor anything after it", () => {
  const map = receiptMap(TRIM_ABOVE + 100, NOW_MS - 30 * DAY_MS, 3 * DAY_MS);
  const keys = Object.keys(map);
  assert.equal(on().trimOnWrite(map, { newestKey: keys[300] }).removed, 300);
  assert.equal(Object.keys(map)[0], keys[300]);
});

test("switched off, nothing is removed; a throwing switch or a bad map removes nothing", () => {
  for (const isEnabled of [() => false, () => { throw new Error("config"); }, () => "true"]) {
    const map = receiptMap(TRIM_ABOVE + 100, NOW_MS - 30 * DAY_MS);
    const helper = trim.create({ isEnabled, log: quietLog() });
    assert.equal(helper.trimOnWrite(map, { newestKey: "k0" }), null);
    assert.equal(helper.trimAtBoot(map), 0);
    assert.equal(helper.trimOwnedCorporations(fakeOwnerState(walletRows()), { uptimeS: 1 }).skipped, "disabled");
    assert.equal(Object.keys(map).length, TRIM_ABOVE + 100);
  }
  for (const bad of [null, undefined, [], "x", 7]) assert.equal(on().trimOnWrite(bad, { newestKey: "k" }), null);
});

test("the setting is declared in the xeve schema, default on, and read from config", () => {
  const schema = require("../src/config/schema/xeve.js");
  const entries = schema.filter((entry) => entry.key === "walletReceiptTrimEnabled");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].domain, "xeve");
  assert.equal(entries[0].defaultValue, true);
  assert.equal(entries[0].envType, "boolean");
  assert.equal(entries[0].envVar, "EVEJS_WALLET_RECEIPT_TRIM_ENABLED");
  const config = require("../src/config");
  assert.equal(typeof config.walletReceiptTrimEnabled, "boolean");
  assert.equal(trim.readEnabled(), config.walletReceiptTrimEnabled !== false);
});

test("a trim on write is counted and logged only once its write committed, at most once a minute", () => {
  let clock = NOW_MS;
  const log = quietLog();
  const helper = trim.create({ isEnabled: () => true, log, now: () => clock });
  const trimOnly = () => helper.trimOnWrite(receiptMap(TRIM_ABOVE + 1, NOW_MS - 30 * DAY_MS, 60 * 60_000), { newestKey: `k${TRIM_ABOVE}` });
  // Trimmed but not committed (the write failed): nothing counted, nothing logged.
  assert.equal(trimOnly().removed, 257);
  assert.equal(log.lines.length, 0);
  assert.equal(helper.stats().writeTrims, 0);
  const write = () => helper.noteCommittedTrim(trimOnly(), { corporationID: CORP, divisionKey: "1000" });
  assert.doesNotThrow(() => helper.noteCommittedTrim(null));
  assert.doesNotThrow(() => trim.create({ isEnabled: () => true, log: { info() { throw new Error("log"); } } })
    .noteCommittedTrim({ removed: 1, total: 2, kept: 1 }, {}));
  for (let n = 0; n < 3; n += 1) {
    write();
    clock += 1000;
  }
  assert.equal(log.lines.length, 1);
  clock += 60_000;
  write();
  assert.equal(log.lines.length, 2);
  assert.match(log.lines[0][1], /trimmed 257 of 2305 adjustment receipt\(s\) in corporation 98000001 division 1000, kept 2048/);
  assert.match(log.lines[1][1], /771 removed in 3 trims since the last line/);
  assert.equal(helper.stats().writeRemoved, 4 * 257);
});

test("a 10,000-receipt map is planned quickly", () => {
  const map = receiptMap(10_000, NOW_MS, 1000);
  const started = performance.now();
  const plan = trim.planTrim(map);
  const ms = performance.now() - started;
  assert.equal(plan.kept, CEILING - BATCH);
  assert.ok(ms < 250, `planTrim took ${ms.toFixed(1)} ms`);
});

// ------------------------------------------------------------- boot pass gates

// A fake walletAuthorityOwnerState with the real one's clone semantics.
function fakeOwnerState(rows, faults = {}) {
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const store = clone(rows);
  const calls = { list: 0, update: [], flush: 0 };
  return {
    store,
    calls,
    TABLE_NAME: "walletAuthorityState",
    listOwnedRecords() {
      calls.list += 1;
      // Only the first list (the boot pass's own) fails; the projection lists after it.
      if (faults.list && calls.list === 1) throw new Error("list failed");
      return Object.values(store).map(clone);
    },
    // Stock 261130.2's worker publishes the whole owned table at start, keyed.
    listOwnedEntries() {
      return Object.entries(store).map(([key, record]) => ({ key, record: clone(record) }));
    },
    peekOwnedTableUnsafe() {
      calls.rawReads = (calls.rawReads || 0) + 1;
      return store;
    },
    // Stock 261223.2's worker reads its table without copying it (peek...).
    peekOwnedRecords() {
      calls.list += 1;
      if (faults.list && calls.list === 1) throw new Error("list failed");
      return Object.values(store);
    },
    peekOwnedEntries() {
      return Object.entries(store).map(([key, record]) => ({ key, record }));
    },
    getCharacterRecord: (id) => clone(store[`character:${id}`]) || null,
    getCorporationRuntime: (id) => clone(store[`corporation:${id}`]) || null,
    updateCorporationRuntime(id, updater) {
      calls.update.push(id);
      if (faults.update === id) throw new Error("update failed");
      if (faults.updateFails === id) return { success: false, errorMsg: "WRITE_ERROR" };
      const current = clone(store[`corporation:${id}`]);
      if (!current) return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
      const next = updater(clone(current)) || current;
      store[`corporation:${id}`] = clone({ ...next, corporationID: id });
      return { success: true, data: clone(store[`corporation:${id}`]) };
    },
    flushSync() {
      calls.flush += 1;
      if (faults.flushThrows) throw new Error("flush threw");
      return faults.flushFails ? { success: false, errorMsg: "TABLE_FLUSH_HELD" } : { success: true };
    },
  };
}

// Several corporations: one over the limit, one at it, one over it only by
// time-recent receipts, one with no wallet, and a character row.
function walletRows() {
  const corp = (id, divisions) => ({ corporationID: id, wallet: { divisions, authorityReceipts: [{ commandID: "a" }] } });
  const division = (key, receipts) => ({ key: Number(key), balance: 10, journal: [], transactions: [], adjustmentReceipts: receipts });
  return {
    "character:90000001": { characterID: 90000001, balance: 5, walletOperationReceipts: [] },
    [`corporation:${CORP}`]: corp(CORP, {
      1000: division(1000, receiptMap(6000, NOW_MS - 3 * DAY_MS, 60_000)),
      1001: division(1001, receiptMap(10, NOW_MS)),
    }),
    [`corporation:${OTHER_CORP}`]: corp(OTHER_CORP, { 1000: division(1000, receiptMap(TRIM_ABOVE, NOW_MS - 10 * DAY_MS)) }),
    "corporation:98000003": corp(98000003, { 1000: division(1000, receiptMap(4000, NOW_MS - 10 * DAY_MS, 40_000)) }),
    "corporation:98000004": { corporationID: 98000004, wallet: null },
  };
}

function recentBeyondKeep(map) {
  const times = Object.values(map).map(trim.timeOf);
  const newest = Math.max(...times);
  return Math.max(0, times.filter((ms) => ms >= newest - RECENT_WINDOW_MS).length - KEEP_NEWEST);
}

test("boot pass writes only the rows it trims, each corporation on its own, then flushes once", () => {
  const owner = fakeOwnerState(walletRows());
  const before = JSON.parse(JSON.stringify(owner.store));
  const summary = on().trimOwnedCorporations(owner, { uptimeS: 1 });
  assert.deepEqual(owner.calls.update, [CORP], "only the row with a division to trim is written");
  assert.equal(owner.calls.flush, 1);
  assert.equal(summary.written, 1);
  assert.equal(summary.flushed, true);
  const row = owner.store[`corporation:${CORP}`];
  const beforeMap = before[`corporation:${CORP}`].wallet.divisions[1000].adjustmentReceipts;
  assert.equal(Object.keys(row.wallet.divisions[1000].adjustmentReceipts).length, KEEP_NEWEST + recentBeyondKeep(beforeMap));
  assert.equal(summary.removed, 6000 - KEEP_NEWEST - recentBeyondKeep(beforeMap));
  assert.deepEqual(row.wallet.divisions[1001], before[`corporation:${CORP}`].wallet.divisions[1001], "the other division is untouched");
  assert.deepEqual(row.wallet.authorityReceipts, before[`corporation:${CORP}`].wallet.authorityReceipts, "authority receipts untouched");
  for (const key of ["character:90000001", `corporation:${OTHER_CORP}`, "corporation:98000003", "corporation:98000004"]) {
    assert.deepEqual(owner.store[key], before[key], key);
  }
});

test("boot pass never throws: list, update and flush failures are logged and skipped", () => {
  for (const faults of [{ list: true }, { update: CORP }, { updateFails: CORP }, { flushFails: true }, { flushThrows: true }]) {
    const log = quietLog();
    const owner = fakeOwnerState(walletRows(), faults);
    let summary;
    assert.doesNotThrow(() => {
      summary = trim.create({ isEnabled: () => true, log }).trimOwnedCorporations(owner, { uptimeS: 1 });
    }, JSON.stringify(faults));
    assert.ok(log.lines.some(([level]) => level === "warn"), JSON.stringify(faults));
    if (faults.update || faults.updateFails) assert.equal(owner.calls.flush, 0, "nothing written, nothing flushed");
    if (faults.flushFails || faults.flushThrows) assert.equal(summary.flushed, false);
  }
  assert.equal(on().trimOwnedCorporations(null, { uptimeS: 1 }).skipped, "owner state unavailable");
});

test("boot pass stops starting rows at its 1 s budget and still flushes what it wrote", () => {
  assert.equal(trim.BOOT_BUDGET_MS, 1000);
  let clock = 0;
  const rows = {};
  for (let n = 1; n <= 5; n += 1) {
    rows[`corporation:${98000000 + n}`] = { corporationID: 98000000 + n, wallet: { divisions: { 1000: { adjustmentReceipts: receiptMap(TRIM_ABOVE + 1, NOW_MS - 30 * DAY_MS, 60 * 60_000) } } } };
  }
  const owner = fakeOwnerState(rows);
  const realUpdate = owner.updateCorporationRuntime;
  owner.updateCorporationRuntime = (id, updater) => {
    clock += 400;
    return realUpdate(id, updater);
  };
  const summary = on({ now: () => clock }).trimOwnedCorporations(owner, { uptimeS: 1 });
  assert.equal(summary.written, 3);
  assert.equal(summary.stopped, true);
  assert.equal(owner.calls.flush, 1);
});

test("boot pass is skipped past 15 s of uptime", () => {
  assert.equal(trim.SKIP_AFTER_UPTIME_S, 15);
  const log = quietLog();
  const owner = fakeOwnerState(walletRows());
  const late = trim.create({ isEnabled: () => true, log }).trimOwnedCorporations(owner, { uptimeS: 16 });
  assert.equal(late.skipped, "start budget");
  assert.deepEqual(owner.calls.update, []);
  assert.equal(owner.calls.flush, 0);
  assert.ok(log.lines.some(([level, text]) => level === "warn" && /already 16 s old/.test(text)));
  assert.equal(on().trimOwnedCorporations(owner, { uptimeS: 15 }).written, 1);
});

test("boot pass reads the raw table and only clones the rows it trims", () => {
  const owner = fakeOwnerState(walletRows());
  let reads = 0;
  const summary = on().trimOwnedCorporations(owner, { uptimeS: 1, readTable: () => { reads += 1; return owner.store; } });
  assert.equal(reads, 1);
  assert.equal(owner.calls.list, 0, "the cloning listing is not used");
  assert.deepEqual(owner.calls.update, [CORP]);
  assert.equal(summary.written, 1);
  assert.equal(owner.calls.flush, 1);
  for (const readTable of [() => { throw new Error("read"); }, () => null]) {
    const other = fakeOwnerState(walletRows());
    assert.doesNotThrow(() => on().trimOwnedCorporations(other, { uptimeS: 1, readTable }));
    assert.deepEqual(other.calls.update, []);
  }
});

// ------------------------------------------------- corpWalletState in a sandbox

function grab(text, name) {
  const start = text.search(new RegExp(`(async )?function ${name}\\(`));
  assert.ok(start >= 0, `${name} not found`);
  const open = text.indexOf("{", text.indexOf(")", start));
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    if (text[at] === "{") depth += 1;
    else if (text[at] === "}" && (depth -= 1) === 0) return text.slice(start, at + 1);
  }
  throw new Error("unbalanced braces");
}

// Stock EveJS's receipt write (261115.2), which LU's replaced.
const STOCK_RECEIPT_WRITE = `    if (adjustmentReceipt) {
      currentDivision.adjustmentReceipts = {
        ...(currentDivision.adjustmentReceipts || {}),
        [adjustmentReceipt.key]: { fingerprint: adjustmentReceipt.fingerprint, result: cloneValue(result) },
      };
    }
    return runtime;`;

function stockText(text) {
  const start = text.indexOf("    if (adjustmentReceipt) {\n      // LU:");
  assert.ok(start >= 0, "LU's receipt write is where the test expects it");
  const end = text.indexOf("\n    return runtime;", start) + "\n    return runtime;".length;
  const stock = text.slice(0, start) + STOCK_RECEIPT_WRITE + text.slice(end);
  assert.ok(!stock.includes("corpWalletReceiptTrim.trimOnWrite"));
  return stock;
}

const CORP_FUNCTIONS = [
  "cloneValue", "normalizeMoney", "normalizeCorporationWalletKey", "buildLedgerEntry", "appendLimited",
  "getCorporationWallet", "getCorporationWalletDivision", "getCorporationWalletBalance",
  "applySetCorporationWalletDivisionBalance", "applyAdjustCorporationWalletDivisionBalance",
];

// rows: { [corporationID]: runtime }.
function corpSandbox(text, rows, helper, opts = {}) {
  const constants = ["CORPORATION_WALLET_KEY_START", "CORPORATION_WALLET_KEY_END", "MAX_JOURNAL_ENTRIES", "MAX_TRANSACTION_ENTRIES"]
    .map((name) => text.match(new RegExp(`const ${name} = \\d+;`))[0]);
  const code = [
    `Date.now = () => ${NOW_MS};`,
    "Math.random = () => 0.42;",
    ...constants,
    ...CORP_FUNCTIONS.map((name) => grab(text, name)),
    "({ applyAdjustCorporationWalletDivisionBalance });",
  ].join("\n");
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const store = clone(rows);
  let tick = BigInt(filetime(NOW_MS));
  const sandbox = {
    walkCloneValue: clone,
    MAX_WALLET_BALANCE: 10_000_000_000_000,
    currentFileTime: () => (tick += 10000n),
    walletAuthorityProjection: { getCorporationProjection: () => null, getCorporationBalanceProjection: () => null },
    getCorporationRuntime: (id) => (store[id] ? clone(store[id]) : null),
    updateCorporationRuntime(id, updater) {
      if (!store[id]) return { success: false, errorMsg: "CORPORATION_NOT_FOUND" };
      const next = updater(clone(store[id])) || store[id];
      if (opts.failWrites) return { success: false, errorMsg: "WRITE_ERROR" };
      store[id] = clone({ ...next, corporationID: id });
      return { success: true };
    },
    corpWalletReceiptTrim: helper || { trimOnWrite: () => null, noteCommittedTrim() {} },
  };
  return { api: vm.runInNewContext(code, sandbox), store };
}

function corpRow(corporationID, receipts) {
  return {
    corporationID,
    wallet: { divisions: { 1000: { key: 1000, balance: 1_000_000, journal: [], transactions: [], adjustmentReceipts: receipts } } },
  };
}

// Keyed, unkeyed, duplicate, fingerprint mismatch and zero-delta adjustments.
const SEQUENCE = [
  { delta: 100, options: { idempotencyKey: "pcp-tax:1", description: "tax" } },
  { delta: -40, options: {} },
  { delta: 100, options: { idempotencyKey: "pcp-tax:1", description: "tax" } },
  { delta: 999, options: { idempotencyKey: "pcp-tax:1", description: "tax" } },
  { delta: 0, options: { idempotencyKey: "pcp-zero:1" } },
  { delta: 25, options: { idempotencyKey: "pcp-sale:2", accountKey: 1001 } },
  { delta: -5, options: { idempotencyKey: "pcp-buy:3" } },
];

function runSequence(text, rows, helper, sequence = SEQUENCE) {
  const box = corpSandbox(text, rows, helper);
  const results = sequence.map(({ corporationID = CORP, delta, options }) => JSON.parse(JSON.stringify(
    box.api.applyAdjustCorporationWalletDivisionBalance({ corporationID, accountKey: options.accountKey || 1000, delta, options }),
  )));
  return { results, store: box.store, row: box.store[CORP], json: JSON.stringify(box.store) };
}

const LU_TEXT = readLf(CORP_FILE);
const STOCK_TEXT = stockText(LU_TEXT);

test("corpWalletState requires the trim module and calls it inside the receipt write", () => {
  assert.match(LU_TEXT, /const corpWalletReceiptTrim = require\(path\.join\(\s*__dirname,\s*"\.\/corpWalletReceiptTrim",?\s*\)\);/);
  const applySet = grab(LU_TEXT, "applySetCorporationWalletDivisionBalance");
  const write = applySet.indexOf("corpWalletReceiptTrim.trimOnWrite(");
  assert.ok(write > applySet.indexOf("updateCorporationRuntime(normalizedCorporationID, (runtime) => {"));
  assert.ok(write < applySet.indexOf("if (adjustmentReceipt && !writeResult?.success)"), "inside the updater, before the write result");
});

test("below the trigger the writes leave the same row, key order included, and the same results as stock", () => {
  for (const receipts of [undefined, {}, receiptMap(50, NOW_MS - DAY_MS), receiptMap(TRIM_ABOVE - SEQUENCE.length, NOW_MS - 30 * DAY_MS)]) {
    const rows = { [CORP]: corpRow(CORP, receipts) };
    const stock = runSequence(STOCK_TEXT, rows);
    const lu = runSequence(LU_TEXT, rows, on());
    assert.deepEqual(lu.results, stock.results);
    assert.equal(lu.json, stock.json);
  }
  // The fixture exercises what it claims to.
  const stock = runSequence(STOCK_TEXT, { [CORP]: corpRow(CORP, {}) });
  assert.equal(stock.results[2].duplicate, true);
  assert.equal(stock.results[3].errorMsg, "IDEMPOTENCY_KEY_REUSED");
  assert.equal(stock.results[4].data.journalEntry, null);
  assert.ok(stock.row.wallet.divisions[1001].adjustmentReceipts["pcp-sale:2"], "a new division gets its first receipt");
});

test("above the trigger the oldest receipts go in the same write; results match stock and the new receipt stays", () => {
  const seeded = { "freelance:test:1": receipt(NOW_MS - 40 * DAY_MS), ...receiptMap(TRIM_ABOVE, NOW_MS - 10 * DAY_MS) };
  const rows = { [CORP]: corpRow(CORP, seeded) };
  const stock = runSequence(STOCK_TEXT, rows);
  const lu = runSequence(LU_TEXT, rows, on());
  assert.deepEqual(lu.results, stock.results);
  const stockKeys = Object.keys(stock.row.wallet.divisions[1000].adjustmentReceipts);
  const luReceipts = lu.row.wallet.divisions[1000].adjustmentReceipts;
  assert.equal(stockKeys.length, TRIM_ABOVE + 1 + 3);
  // The first keyed write tripped the trim: the newest 2,048 ordinary ones, plus the protected one.
  const expected = ["freelance:test:1", ...stockKeys.filter((key) => !key.startsWith("freelance:")).slice(-(KEEP_NEWEST + 2))];
  assert.deepEqual(Object.keys(luReceipts), expected);
  for (const key of ["pcp-tax:1", "pcp-zero:1", "pcp-buy:3"]) {
    assert.deepEqual(luReceipts[key], stock.row.wallet.divisions[1000].adjustmentReceipts[key], key);
  }
  // Everything but the receipts is the same row.
  const strip = (row) => {
    const copy = JSON.parse(JSON.stringify(row));
    for (const division of Object.values(copy.wallet.divisions)) delete division.adjustmentReceipts;
    return copy;
  };
  assert.deepEqual(strip(lu.row), strip(stock.row));
});

// A receipt map whose fingerprints are the ones stock builds for a 7 ISK
// adjustment, so a replay of the same key matches.
function replayableMap(corporationID) {
  const seeded = receiptMap(TRIM_ABOVE, NOW_MS - 10 * DAY_MS);
  for (const value of Object.values(seeded)) {
    value.fingerprint = JSON.stringify({ corporationID, accountKey: 1000, delta: 7, referenceID: 0, entryTypeID: 10,
      ownerID1: corporationID, ownerID2: 0, currency: 1, sortValue: 1, description: "Corporation wallet balance change", requireExactCredit: false });
  }
  return seeded;
}

test("after a trim a kept key replays as a duplicate; a trimmed key applies again (the accepted risk)", () => {
  const keptKey = `k${TRIM_ABOVE - 1}`;
  const trimmedKey = "k0";
  const run = runSequence(LU_TEXT, { [CORP]: corpRow(CORP, replayableMap(CORP)) }, on(), [
    { delta: 1, options: { idempotencyKey: "trigger" } },
    { delta: 7, options: { idempotencyKey: keptKey } },
    { delta: 7, options: { idempotencyKey: trimmedKey } },
  ]);
  const receipts = run.row.wallet.divisions[1000].adjustmentReceipts;
  assert.equal(run.results[0].success, true);
  assert.equal(run.results[1].duplicate, true, "kept key: answered from its receipt");
  assert.equal(run.results[2].duplicate, undefined, "trimmed key: applied as new");
  assert.equal(run.row.wallet.divisions[1000].balance, 1_000_000 + 1 + 7);
  assert.ok(receipts[keptKey] && receipts.trigger && receipts[trimmedKey]);
  // Stock never trims, so both replays answer from their receipts.
  const stock = runSequence(STOCK_TEXT, { [CORP]: corpRow(CORP, replayableMap(CORP)) }, undefined, [
    { delta: 1, options: { idempotencyKey: "trigger" } },
    { delta: 7, options: { idempotencyKey: trimmedKey } },
  ]);
  assert.equal(stock.results[1].duplicate, true);
});

test("setting off, a throwing trim or a non-object map: the write is stock", () => {
  const seeded = receiptMap(TRIM_ABOVE + 50, NOW_MS - 10 * DAY_MS);
  const stock = runSequence(STOCK_TEXT, { [CORP]: corpRow(CORP, seeded) });
  const throwing = trim.create({ isEnabled: () => true, log: { info() { throw new Error("log"); }, warn() {} } });
  for (const helper of [trim.create({ isEnabled: () => false, log: quietLog() }),
    trim.create({ isEnabled: () => { throw new Error("config"); }, log: quietLog() })]) {
    const lu = runSequence(LU_TEXT, { [CORP]: corpRow(CORP, seeded) }, helper);
    assert.deepEqual(lu.results, stock.results);
    assert.equal(lu.json, stock.json);
  }
  // A throwing logger cannot stop the payment either.
  const logged = runSequence(LU_TEXT, { [CORP]: corpRow(CORP, seeded) }, throwing);
  assert.deepEqual(logged.results, stock.results);
  // A map stored as something else is replaced the way stock replaces it.
  for (const odd of [[], "x"]) {
    const rows = { [CORP]: corpRow(CORP, odd) };
    assert.equal(runSequence(LU_TEXT, rows, on()).json, runSequence(STOCK_TEXT, rows).json, JSON.stringify(odd));
  }
});

test("two corporations: a trim of one corporation's division never touches another's", () => {
  const rows = {
    [CORP]: corpRow(CORP, receiptMap(TRIM_ABOVE, NOW_MS - 10 * DAY_MS)),
    [OTHER_CORP]: corpRow(OTHER_CORP, receiptMap(TRIM_ABOVE + 500, NOW_MS - 10 * DAY_MS)),
  };
  const before = JSON.parse(JSON.stringify(rows));
  const run = runSequence(LU_TEXT, rows, on(), [{ corporationID: CORP, delta: 3, options: { idempotencyKey: "pcp-tax:a" } }]);
  assert.equal(Object.keys(run.store[CORP].wallet.divisions[1000].adjustmentReceipts).length, KEEP_NEWEST);
  assert.deepEqual(run.store[OTHER_CORP], before[OTHER_CORP], "the other corporation, over the limit itself, is untouched");
  // Its own next payment trims it, and leaves the first corporation as it was.
  const after = JSON.parse(JSON.stringify(run.store));
  const second = runSequence(LU_TEXT, after, on(), [{ corporationID: OTHER_CORP, delta: 3, options: { idempotencyKey: "pcp-tax:b" } }]);
  assert.equal(Object.keys(second.store[OTHER_CORP].wallet.divisions[1000].adjustmentReceipts).length, KEEP_NEWEST);
  assert.deepEqual(second.store[CORP], after[CORP]);
});

test("a trim is reported only when its write committed", () => {
  const rows = { [CORP]: corpRow(CORP, receiptMap(TRIM_ABOVE, NOW_MS - 10 * DAY_MS)) };
  const helper = on();
  const failed = corpSandbox(LU_TEXT, rows, helper, { failWrites: true });
  assert.throws(() => failed.api.applyAdjustCorporationWalletDivisionBalance({
    corporationID: CORP, accountKey: 1000, delta: 3, options: { idempotencyKey: "pcp-tax:fail" },
  }), (error) => error.code === "WALLET_ADJUSTMENT_WRITE_AMBIGUOUS");
  assert.equal(helper.stats().writeTrims, 0, "a write that failed reports no trim");
  assert.equal(Object.keys(failed.store[CORP].wallet.divisions[1000].adjustmentReceipts).length, TRIM_ABOVE, "and changed nothing");
  runSequence(LU_TEXT, rows, helper, [{ delta: 3, options: { idempotencyKey: "pcp-tax:ok" } }]);
  assert.deepEqual([helper.stats().writeTrims, helper.stats().writeRemoved], [1, TRIM_ABOVE + 1 - KEEP_NEWEST]);
});

// ---------------------------------------------------------- worker onStart

// Runs the worker file's text with a fake require; returns the options it hands
// createOrderedProcessHost.
function loadWorker(owner, trimModule) {
  let hostOptions = null;
  const fakes = {
    processLifecycle: { installProcessLifecycleLogging() {} },
    gameStore: { shutdown: () => true },
    ownerProcessShutdown: { installOwnerProcessShutdown() {} },
    orderedProcessHost: { createOrderedProcessHost: (options) => { hostOptions = options; } },
    walletCommandAuthority: { executeWalletCommand() {} },
    walletAuthorityReceiptState: { executeIdempotently() {} },
    walletAuthorityOwnerState: owner,
    // Stock 261223.2: what a published record leaves out. Pure, so the real module.
    walletAuthorityMirror: require(path.join(SRC, "services/account/walletAuthorityMirror")),
    walletState: {},
    corpWalletState: {},
    corpWalletReceiptTrim: trimModule,
    // Stock 261130.2's worker publishes the owners a command touches; the real module is pure, no stubs needed.
    walletCommandOwners: require(path.join(SRC, "services/account/walletCommandOwners")),
    // Port 261126.2: stock's own boot prune of expired market transactions (a separate pass from the LU trim under test).
    walletMarketTransactionRetention: { pruneOwnedMarketTransactions: () => 0 },
    logger: { info() {}, warn() {}, error() {} }, // stock's prune logs its count through the logger
  };
  const fakeRequire = (request) => {
    if (request === "node:path" || request === "path") return path;
    const base = path.basename(request, ".js");
    assert.ok(Object.prototype.hasOwnProperty.call(fakes, base), `unexpected require ${request}`);
    return fakes[base];
  };
  const sandbox = { process: { env: {} }, structuredClone, console };
  const wrapper = vm.runInNewContext(`(function (exports, require, module, __filename, __dirname) {${readLf(WORKER_FILE)}\n})`, sandbox);
  wrapper({}, fakeRequire, { exports: {} }, "walletAuthorityProcess.worker.js", "/srv/services/account");
  assert.ok(hostOptions && typeof hostOptions.onStart === "function");
  return hostOptions;
}

function startWorker(trimModule, faults) {
  const owner = fakeOwnerState(walletRows(), faults);
  const order = [];
  const update = owner.updateCorporationRuntime;
  owner.updateCorporationRuntime = (...args) => {
    order.push("update");
    return update(...args);
  };
  const published = [];
  const host = loadWorker(owner, trimModule);
  host.onStart({ publish: (kind, payload) => {
    order.push("publish");
    published.push([kind, JSON.parse(JSON.stringify(payload))]);
    return true;
  } });
  return { owner, order, published };
}

// The module's own entry point, bound to a test instance and a young process.
const bootWith = (helper) => ({ trimOwnedCorporations: (ownerState, options) => helper.trimOwnedCorporations(ownerState, { ...options, uptimeS: 1 }) });

test("worker onStart trims before the startup projection, from the raw table; the projection is unchanged", () => {
  const off = startWorker(bootWith(trim.create({ isEnabled: () => false, log: quietLog() })));
  const lu = startWorker(bootWith(on()));
  // Stock 261130.2 publishes the startup projection and then the whole owned
  // table ("wallet.records"): two publishes, and the LU trim writes before both.
  assert.deepEqual(off.order, ["publish", "publish"], "switched off: nothing written");
  assert.deepEqual(lu.order, ["update", "publish", "publish"]);
  assert.equal(lu.owner.calls.flush, 1);
  assert.equal(lu.owner.calls.list, 1, "only the projection lists rows; the pass read the raw table");
  assert.equal(lu.owner.calls.rawReads, 1);
  assert.deepEqual(lu.published[0], off.published[0], "the projection strips receipts either way");
  for (const run of [off, lu]) {
    assert.deepEqual(run.published.map(([kind]) => kind), ["wallet.snapshot", "wallet.records"]);
    assert.equal(run.published[1][1].complete, true, "the whole owned table is published once at start");
  }
  const publishedRecords = (run) => Object.fromEntries(
    run.published[1][1].records.map((entry) => [entry.key, entry.record]));
  // Stock 261223.2 leaves the adjustment receipts out of the published copy, so the trim shows in the owned table only.
  for (const run of [off, lu]) {
    const division = publishedRecords(run)[`corporation:${CORP}`].wallet.divisions[1000];
    assert.equal(Object.hasOwn(division, "adjustmentReceipts"), false, "published without adjustment receipts");
  }
  assert.deepEqual(lu.published[1], off.published[1], "the trim changes nothing the game sees");
  const ownedMap = (run) => run.owner.store[`corporation:${CORP}`].wallet.divisions[1000].adjustmentReceipts;
  assert.equal(Object.keys(ownedMap(off)).length, 6000, "switched off: the owned table keeps every receipt");
  assert.equal(Object.keys(ownedMap(lu)).length, KEEP_NEWEST + recentBeyondKeep(ownedMap(off)), "the owned table is the trimmed one");
});

test("worker onStart is never stopped by the boot pass", () => {
  const reference = startWorker(bootWith(trim.create({ isEnabled: () => false, log: quietLog() })));
  const run = startWorker({ trimOwnedCorporations: () => { throw new Error("boom"); } });
  assert.deepEqual(run.order, ["publish", "publish"]);
  assert.deepEqual(run.published, reference.published);
  for (const faults of [{ update: CORP }, { updateFails: CORP }, { flushThrows: true }, { flushFails: true }]) {
    let run = null;
    assert.doesNotThrow(() => { run = startWorker(bootWith(on()), faults); }, JSON.stringify(faults));
    assert.equal(run.published.length, 2, JSON.stringify(faults));
  }
});
