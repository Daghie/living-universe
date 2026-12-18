"use strict";

require("./helpers/testEnv")({ mutationDetector: true, walletReceiptTrimEnabled: true });

// In-process (compatibility) mode: no wallet worker, so corpWalletState writes
// through the real corporationRuntimeState on a scratch game store, with the
// lost-write detector armed. Process mode is corpWalletReceiptTrimOwnerStore.test.js.

const assert = require("node:assert/strict");
const test = require("node:test");

const database = require("../src/gameStore");
const runtimeState = require("../src/services/corporation/corporationRuntimeState");
const corpWalletState = require("../src/services/corporation/corpWalletState");
const trim = require("../src/services/corporation/corpWalletReceiptTrim");
const mutationDetector = require("../src/gameStore/mutationDetector");
const { receiptMap, DAY_MS } = require("./helpers/corpWalletReceipts");

const { KEEP_NEWEST, TRIM_ABOVE } = trim;
const RUNTIME_TABLE = runtimeState.CORPORATION_RUNTIME_TABLE || "corporationRuntime";
const PAID = 98000001;
const UNPAID = 98000002;

function seedCorporationRecords(ids) {
  database.ensureTable("corporations");
  const records = {};
  for (const id of ids) {
    records[String(id)] = { corporationID: id, corporationName: `Receipt Test ${id}`, tickerName: `RT${id % 100}`, isNPC: false };
  }
  const existing = database.read("corporations", "/");
  const table = existing.success && existing.data && typeof existing.data === "object" ? existing.data : {};
  const written = database.write("corporations", "/", {
    ...table,
    records: { ...(table.records || {}), ...records },
  });
  assert.equal(written.success, true, written.errorMsg);
}

function seedReceipts(corporationID, receipts) {
  const written = runtimeState.updateCorporationRuntime(corporationID, (runtime) => {
    runtime.wallet = {
      divisions: {
        1000: { key: 1000, balance: 1_000_000, journal: [], transactions: [], adjustmentReceipts: receipts },
        1001: { key: 1001, balance: 5, journal: [], transactions: [], adjustmentReceipts: receiptMap(3, Date.now()) },
      },
    };
    return runtime;
  });
  assert.equal(written.success, true, written && written.errorMsg);
}

function persistedReceipts(corporationID, division = 1000) {
  const row = database.readPersisted(RUNTIME_TABLE, `/corporations/${corporationID}`);
  assert.equal(row.success, true, row.errorMsg);
  return row.data.wallet.divisions[String(division)].adjustmentReceipts;
}

test("in-process mode: a keyed adjustment trims in its own write, durably, and touches no other corporation", () => {
  assert.equal(mutationDetector.isEnabled(), true, "the lost-write detector is armed");
  assert.notEqual(process.env.EVEJS_WALLET_AUTHORITY_OWNER, "1", "in-process mode");
  assert.equal(trim.readEnabled(), true);
  seedCorporationRecords([PAID, UNPAID]);
  seedReceipts(PAID, receiptMap(TRIM_ABOVE, Date.now() - 10 * DAY_MS));
  seedReceipts(UNPAID, receiptMap(TRIM_ABOVE + 400, Date.now() - 10 * DAY_MS, 60 * 60_000));
  assert.equal(database.flushTableSync(RUNTIME_TABLE).success, true);
  assert.equal(Object.keys(persistedReceipts(PAID)).length, TRIM_ABOVE, "seeded as written");

  const paid = corpWalletState.adjustCorporationWalletDivisionBalance(PAID, 1000, 25, { idempotencyKey: "pcp-tax:test:1" });
  assert.equal(paid.success, true, paid.errorMsg);
  assert.equal(database.flushTableSync(RUNTIME_TABLE).success, true);
  const afterPay = persistedReceipts(PAID);
  assert.equal(Object.keys(afterPay).length, KEEP_NEWEST);
  assert.ok(afterPay["pcp-tax:test:1"], "the new receipt is kept");
  assert.deepEqual([trim.stats().writeTrims, trim.stats().writeRemoved], [1, TRIM_ABOVE + 1 - KEEP_NEWEST], "the committed trim was reported");
  assert.ok(!afterPay.k0, "the oldest went");
  assert.equal(Object.keys(persistedReceipts(PAID, 1001)).length, 3, "the other division is untouched");
  const replay = corpWalletState.adjustCorporationWalletDivisionBalance(PAID, 1000, 25, { idempotencyKey: "pcp-tax:test:1" });
  assert.equal(replay.duplicate, true);
  assert.equal(corpWalletState.getCorporationWalletBalance(PAID, 1000), 1_000_025);

  // The boot pass runs only in the wallet worker. Here a corporation is trimmed
  // at its own next keyed payment and not before.
  assert.equal(Object.keys(persistedReceipts(UNPAID)).length, TRIM_ABOVE + 400);
  const second = corpWalletState.adjustCorporationWalletDivisionBalance(UNPAID, 1000, 1, { idempotencyKey: "pcp-tax:test:2" });
  assert.equal(second.success, true, second.errorMsg);
  assert.equal(database.flushTableSync(RUNTIME_TABLE).success, true);
  assert.equal(Object.keys(persistedReceipts(UNPAID)).length, KEEP_NEWEST);
  assert.equal(Object.keys(persistedReceipts(PAID)).length, KEEP_NEWEST);

  // Reads and flushes went through the armed detector without a lost write,
  // and it does catch one: an edit of the live root with no write throws.
  const live = database.read(RUNTIME_TABLE, "/").data;
  live.corporations[String(UNPAID)].probe = 1;
  assert.throws(() => database.read(RUNTIME_TABLE, "/"), (error) => error.name === "LostWriteError");
  delete live.corporations[String(UNPAID)].probe;
});
