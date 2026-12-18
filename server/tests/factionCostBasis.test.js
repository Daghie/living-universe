"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const basis = require("../src/_secondary/factionMarkets/costBasis");

test("partial sales of bought and zero-cost stock retain all purchase cost until the last unit sells", () => {
  let account = { cashISK: 1000, escrowISK: 0 };
  basis.recordPurchase(account, { stationID: 10, typeID: 34, quantity: 10, unitCents: 1000, nowMs: 1 });
  const first = basis.takeSaleBasis(account, { stationID: 10, typeID: 34, quantity: 10, stockUnits: 100, nowMs: 2 });
  assert.equal(first, 1000);
  account = JSON.parse(JSON.stringify(account));
  const last = basis.takeSaleBasis(account, { stationID: 10, typeID: 34, quantity: 90, stockUnits: 90, nowMs: 3 });
  assert.equal(last, 9000, "the first sale cannot discard the remaining purchased cost");
  assert.equal(first + last, 10_000);
  assert.equal(account.ledger.basis["10:34"], undefined);
});

test("weighted partial-sale rounding conserves the exact whole-cent purchase cost", () => {
  const account = { cashISK: 1000, escrowISK: 0 };
  basis.recordPurchase(account, { stationID: 10, typeID: 34, quantity: 3, unitCents: 101, nowMs: 1 });
  let sum = 0;
  for (let stockUnits = 7; stockUnits > 0; stockUnits--) {
    sum += basis.takeSaleBasis(account, { stationID: 10, typeID: 34, quantity: 1, stockUnits, nowMs: 2 });
  }
  assert.equal(sum, 303);
  assert.equal(account.ledger.basis["10:34"], undefined);
});
