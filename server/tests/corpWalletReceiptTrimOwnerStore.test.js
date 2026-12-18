"use strict";

require("./helpers/testEnv")({
  gameStoreOwnerRole: "wallet",
  walletAuthorityOwner: "1",
  mutationDetector: true,
  walletReceiptTrimEnabled: true,
});

// Process mode, as the wallet worker runs it: corpWalletState over the real
// walletAuthorityOwnerState on a scratch game store, with the lost-write
// detector armed, so a trim that edited the live table instead of the clone it
// was handed would throw here. The in-process (compatibility) mode is
// corpWalletReceiptTrimRuntimeStore.test.js; the rules are corpWalletReceiptTrim.test.js.

const assert = require("node:assert/strict");
const test = require("node:test");

const database = require("../src/gameStore");
const ownerState = require("../src/services/account/walletAuthorityOwnerState");
const corpWalletState = require("../src/services/corporation/corpWalletState");
const trim = require("../src/services/corporation/corpWalletReceiptTrim");
const mutationDetector = require("../src/gameStore/mutationDetector");
const { filetime, receiptMap, DAY_MS } = require("./helpers/corpWalletReceipts");

const { KEEP_NEWEST, TRIM_ABOVE } = trim;
const TABLE = ownerState.TABLE_NAME;
const PAID = 98000001;
const SEEDED = 98000002;
const SMALL = 98000003;

function seedRow(corporationID, receipts) {
  const written = database.write(TABLE, `/corporation:${corporationID}`, {
    corporationID,
    wallet: {
      divisions: {
        1000: { key: 1000, balance: 1_000_000, journal: [], transactions: [], adjustmentReceipts: receipts },
        1001: { key: 1001, balance: 5, journal: [], transactions: [], adjustmentReceipts: receiptMap(3, Date.now()) },
      },
      authorityReceipts: [],
    },
  });
  assert.equal(written.success, true, written.errorMsg);
}

function persistedReceipts(corporationID, division = 1000) {
  const row = database.readPersisted(TABLE, `/corporation:${corporationID}`);
  assert.equal(row.success, true, row.errorMsg);
  return row.data.wallet.divisions[String(division)].adjustmentReceipts;
}

test("process mode: a keyed adjustment trims in its own write, durably; the boot pass trims the rest", () => {
  assert.equal(mutationDetector.isEnabled(), true, "the lost-write detector is armed");
  assert.equal(trim.readEnabled(), true);
  database.ensureTable(TABLE);
  seedRow(PAID, receiptMap(TRIM_ABOVE, Date.now() - 10 * DAY_MS));
  seedRow(SEEDED, { "contract:test:1": receiptMap(1, Date.now() - 40 * DAY_MS).k0, ...receiptMap(TRIM_ABOVE + 400, Date.now() - 10 * DAY_MS, 60 * 60_000) });
  seedRow(SMALL, receiptMap(50, Date.now() - 10 * DAY_MS));
  assert.equal(ownerState.flushSync().success, true);

  const paid = corpWalletState.adjustCorporationWalletDivisionBalance(PAID, 1000, 25, { idempotencyKey: "pcp-tax:test:1" });
  assert.equal(paid.success, true, paid.errorMsg);
  assert.equal(ownerState.flushSync().success, true);
  const afterPay = persistedReceipts(PAID);
  assert.equal(Object.keys(afterPay).length, KEEP_NEWEST);
  assert.ok(afterPay["pcp-tax:test:1"], "the new receipt is kept");
  assert.deepEqual([trim.stats().writeTrims, trim.stats().writeRemoved], [1, TRIM_ABOVE + 1 - KEEP_NEWEST], "the committed trim was reported");
  assert.ok(!afterPay.k0, "the oldest went");
  assert.equal(Object.keys(persistedReceipts(PAID, 1001)).length, 3, "the other division is untouched");
  const replay = corpWalletState.adjustCorporationWalletDivisionBalance(PAID, 1000, 25, { idempotencyKey: "pcp-tax:test:1" });
  assert.equal(replay.duplicate, true);
  assert.equal(ownerState.getCorporationRuntime(PAID).wallet.divisions[1000].balance, 1_000_025);

  // Every read so far went through the armed detector; the boot pass reads the live root.
  const before = JSON.stringify(ownerState.peekOwnedTableUnsafe()[`corporation:${SMALL}`]);
  const summary = trim.trimOwnedCorporations(ownerState, { readTable: () => ownerState.peekOwnedTableUnsafe(), uptimeS: 1 });
  assert.equal(summary.ran, true);
  assert.equal(summary.written, 1, "only the seeded oversized row is written");
  assert.equal(summary.flushed, true);
  assert.equal(summary.removed, TRIM_ABOVE + 400 - KEEP_NEWEST);
  const seeded = persistedReceipts(SEEDED);
  assert.equal(Object.keys(seeded).length, KEEP_NEWEST + 1);
  assert.ok(seeded["contract:test:1"], "a protected receipt stays");
  assert.equal(JSON.stringify(ownerState.peekOwnedTableUnsafe()[`corporation:${SMALL}`]), before);
  assert.equal(Object.keys(persistedReceipts(PAID)).length, KEEP_NEWEST);
  // A further read and flush still see no edit without a write.
  assert.doesNotThrow(() => ownerState.listOwnedRecords());
  assert.equal(ownerState.flushSync().success, true);

  // And the detector does catch one: an edit of the live root with no write throws.
  const live = ownerState.peekOwnedTableUnsafe();
  live[`corporation:${SMALL}`].probe = 1;
  assert.throws(() => ownerState.peekOwnedTableUnsafe(), (error) => error.name === "LostWriteError");
  delete live[`corporation:${SMALL}`].probe;
});

test("aged operations, repair and recruitment receipts still replay after the wallet boot trim", () => {
  const corp = 98000004;
  const movements = [
    ["pco:98000004-1:gross", 7000],
    ["pco:98000004-1:fund-share:2129000004", -1750],
    ["assigned-repair:98000004-1:2129000004:charge", -8750],
    ["pcr-accept:98000004:1:bonus", -1000],
  ];
  const adjust = (key, delta) =>
    corpWalletState.adjustCorporationWalletDivisionBalance(corp, 1000, delta, { idempotencyKey: key });
  database.ensureTable(TABLE);
  seedRow(corp, {});
  for (const [key, delta] of movements) assert.equal(adjust(key, delta).success, true, key);
  const balance = ownerState.getCorporationRuntime(corp).wallet.divisions[1000].balance;
  const now = Date.now();
  const seeded = ownerState.updateCorporationRuntime(corp, (row) => {
    const division = row.wallet.divisions[1000];
    for (const [key] of movements) {
      division.adjustmentReceipts[key].result.data.journalEntry.transactionDate = filetime(now - 40 * DAY_MS);
    }
    Object.assign(division.adjustmentReceipts, receiptMap(TRIM_ABOVE + 400, now, 180_000));
    return row;
  });
  assert.equal(seeded.success, true, seeded.errorMsg);
  assert.equal(ownerState.flushSync().success, true);

  const summary = trim.trimOwnedCorporations(ownerState, { readTable: () => ownerState.peekOwnedTableUnsafe(), uptimeS: 1 });
  assert.equal(summary.flushed, true);
  const after = persistedReceipts(corp);
  assert.equal(Object.keys(after).length, KEEP_NEWEST + movements.length);
  assert.equal(after.k0, undefined);
  for (const [key, delta] of movements) {
    assert.ok(after[key], key);
    assert.equal(adjust(key, delta).duplicate, true, key);
  }
  assert.equal(ownerState.getCorporationRuntime(corp).wallet.divisions[1000].balance, balance);
});
