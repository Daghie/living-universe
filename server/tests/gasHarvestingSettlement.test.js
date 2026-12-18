"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { settleGasDeposit } = require("../src/_secondary/gasHarvestingSettlement");
function fixture() {
  let allowed = true, failAt = 0, checks = 0, ready = 0;
  const receipts = new Map(), deposit = { depositID: "finite-source", resourceFamily: "gas", status: "pending",
    destinationStationID: 20, arrivalStationID: 20, creditRawOre: true, ore: [{ typeID: 1, quantity: 7 }] };
  const d = { gas: id => id === 1, checkpoint() { if (++checks === failAt) throw Error("checkpoint stopped"); },
    pool: { getOperation: (_corp, token) => receipts.get(token), canCreditAt: () => allowed,
      credit(row) { if (!receipts.has(row.token)) { ready += row.items[0].quantity;
        receipts.set(row.token, { ...structuredClone(row), status: "credited" }); } return { success: true }; } } };
  return { deposit, d, receipts, get ready() { return ready; }, fail: at => { failAt = at; }, deny: () => { allowed = false; } };
}
test("gas credits real faction inputs once, without refining, a market call or money", () => {
  const f = fixture(); assert.equal(settleGasDeposit(f.deposit, 10, 100, f.d), true);
  assert.equal(f.ready, 7); assert.equal(f.deposit.grossMarketValue, 0);
  assert.equal(f.deposit.settlement, "faction-raw-gas");
  settleGasDeposit(f.deposit, 10, 101, f.d); assert.equal(f.ready, 7);
});
test("stopped source intent does not create stock; stopped credit acknowledgement replays its receipt", () => {
  for (const at of [1, 2]) {
    const f = fixture(); f.fail(at);
    assert.throws(() => settleGasDeposit(f.deposit, 10, 100, f.d), /checkpoint stopped/);
    assert.equal(f.ready, at === 1 ? 0 : 7); assert.equal(f.deposit.status, "pending");
    settleGasDeposit(f.deposit, 10, 101, f.d); assert.equal(f.ready, 7); assert.equal(f.receipts.size, 1);
  }
});
test("lost access keeps gas in arrival custody, and altered receipt quantities cannot credit again", () => {
  const f = fixture(); f.deny(); assert.throws(() => settleGasDeposit(f.deposit, 10, 100, f.d), /NOT_AUTHORIZED/);
  assert.equal(f.ready, 0); assert.equal(f.deposit.status, "pending");
  f.d.pool.canCreditAt = () => true; settleGasDeposit(f.deposit, 10, 101, f.d);
  f.deposit.status = "pending"; f.deposit.ore[0].quantity++;
  assert.throws(() => settleGasDeposit(f.deposit, 10, 102, f.d), /RECEIPT_CONFLICT/); assert.equal(f.ready, 7);
});
