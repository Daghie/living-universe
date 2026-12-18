"use strict";

// There is one corporation stock table, so there is one ledger over it.
//
// `getDefaultCorporationStockLedger` existed and nothing called it, so
// `livingUniverseRuntime.js:4029` and `livingEconomyRuntime.js:1430` each built
// their own instance over the same table — and with **different receipt caps**,
// because only one of them read
// `livingUniverseCorporationStockReceiptMaxRows` and the other took the 20,000
// default.
//
// Two instances is worse than untidy. Each keeps its own in-memory `receiptRing`
// and trims the shared `receiptsByID` against it, so two rings that disagree
// about what they hold can trim rows the other still counts.
//
// These cases are about the singleton and the one place its options are
// resolved. The ledger's own behaviour is livingCorporationStock.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const MODULE_PATH =
  "server/src/space/npc/ambientTraffic/livingCorporationStock";
const livingCorporationStock = require(path.join(repoRoot, MODULE_PATH));

const {
  DEFAULT_MAX_RECEIPT_ROWS,
  getDefaultCorporationStockLedger,
} = livingCorporationStock;
const {
  resetDefaultCorporationStockLedgerForTest,
  resolveDefaultLedgerOptions,
} = livingCorporationStock._testing;

test("the receipt cap is resolved in exactly one place", () => {
  // The clamp migration's lesson, on 2026-08-29: a setting whose default is
  // written out at each read site is a setting whose value depends on which
  // reader asked first. That was the encounter-cap bug.
  assert.deepEqual(
    resolveDefaultLedgerOptions({ livingUniverseCorporationStockReceiptMaxRows: 500 }),
    { maxReceiptRows: 500 },
  );
  // Unset, absent and unparseable all land on the module's own default rather
  // than on a literal written at the call site. `null` and `""` are the two that
  // matter: `Number()` makes both of them 0, which is finite, so a naive
  // `toInt(value, DEFAULT)` hands back 0 — and the ledger floors that at 100,
  // giving a silently tiny receipt ring rather than an error. This test caught
  // exactly that when the resolver was first written.
  const configs = [
    {},
    null,
    undefined,
    { livingUniverseCorporationStockReceiptMaxRows: "" },
    { livingUniverseCorporationStockReceiptMaxRows: 0 },
    { livingUniverseCorporationStockReceiptMaxRows: -5 },
    { livingUniverseCorporationStockReceiptMaxRows: "nonsense" },
  ];
  for (const config of configs) {
    assert.deepEqual(
      resolveDefaultLedgerOptions(config),
      { maxReceiptRows: DEFAULT_MAX_RECEIPT_ROWS },
      `${JSON.stringify(config)} should fall back to DEFAULT_MAX_RECEIPT_ROWS`,
    );
  }
});

test("the default ledger is one instance, however many callers ask", () => {
  resetDefaultCorporationStockLedgerForTest();
  const first = getDefaultCorporationStockLedger({});
  const second = getDefaultCorporationStockLedger({});
  assert.equal(first, second, "two callers got two ledgers over one table");
});

test("a later caller with a different config gets the existing ledger", () => {
  // Correct rather than unfortunate: there is one table. The alternative is two
  // instances disagreeing about it, which is the bug this replaced.
  resetDefaultCorporationStockLedgerForTest();
  const first = getDefaultCorporationStockLedger({
    livingUniverseCorporationStockReceiptMaxRows: 200,
  });
  const second = getDefaultCorporationStockLedger({
    livingUniverseCorporationStockReceiptMaxRows: 9_000,
  });
  assert.equal(first, second);
});

test("neither runtime builds its own ledger any more", () => {
  // The regression guard, read as source: requiring either runtime constructs
  // most of the world. `createCorporationStockLedger` stays exported for the
  // tests that want an isolated one against a scratch repository — what must not
  // come back is a *runtime* calling it.
  const fs = require("fs");
  for (const runtime of ["livingUniverseRuntime.js", "livingEconomyRuntime.js"]) {
    const source = fs.readFileSync(
      path.join(repoRoot, "server/src/space/npc/ambientTraffic", runtime),
      "utf8",
    );
    assert.ok(
      !/livingCorporationStock\.createCorporationStockLedger\(/.test(source),
      `${runtime} builds its own corporation stock ledger again; there is one ` +
      "table, so it must go through getDefaultCorporationStockLedger(config)",
    );
    assert.match(
      source,
      /getDefaultCorporationStockLedger\(config\)/,
      `${runtime} does not take the shared ledger`,
    );
  }
});
