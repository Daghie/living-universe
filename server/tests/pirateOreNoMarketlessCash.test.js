"use strict";
// Owner rule (7 Nov 2026, 03:08): every faction trade is a real market order. A pirate
// faction's mined ore never turns into ISK without a market order, whatever a frozen
// legacy settlement plan says. Pirates sell on the market like everyone else.
const test = require("node:test"), assert = require("node:assert/strict");
const { settleDeposit } = require("../src/_secondary/pirateEconomy");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.pirate);

function settle(plan, ore = [{ typeID: 1230, quantity: 1000 }]) {
  const rows = new Map();
  const pool = createFactionResources({ authorize: () => true, read: id => rows.has(id) ? structuredClone(rows.get(id)) : null,
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; }, remove: id => rows.delete(id), flush() {} });
  const account = { cashISK: 1000, miningIncomeISK: 5 };
  const deposit = { depositID: "legacy", status: "pending", corporationID: owner.corporationID,
    destinationStationID: 10, arrivalStationID: 10, ore,
    pirateOreSettlement: { corporationID: owner.corporationID, stationID: 10, token: "pirate-ore:legacy", ...plan } };
  const d = { employer: () => owner, account: () => account, canRetain: () => true, good: () => ({ priceAnchor: 1 }),
    receipt: op => pool.getOperation(op.corporationID, op.token), credit: value => pool.credit(value), checkpoint() {} };
  pool.credit({ ...deposit.pirateOreSettlement, items: plan.keptItems });
  assert.equal(settleDeposit(deposit, owner.corporationID, 1000, d), true);
  return { account, deposit, pool };
}

// RED before the change: a frozen plan with no sold lines still carried a positive `amount`,
// and settleDeposit paid it into the faction ledger as "pirateOreSale" with no order behind it.
test("a legacy plan's amount never becomes ISK without a market order", () => {
  const { account, deposit } = settle({ keptItems: [{ typeID: 1230, quantity: 1000 }], soldItems: [], amount: 500 });
  assert.equal(account.cashISK, 1000, "no ISK arrived");
  assert.equal(account.miningIncomeISK, 5, "no mining income was booked");
  assert.equal(account.ledger?.sources?.pirateOreSale || 0, 0, "the ledger shows no ore-sale source");
  assert.equal(deposit.grossMarketValue, 0);
  assert.deepEqual(deposit.outputValuations, []);
  assert.equal(deposit.status, "delivered");
});

test("a legacy plan with sold lines retains the ore and pays nothing", () => {
  const { account, deposit, pool } = settle({ keptItems: [{ typeID: 1230, quantity: 300 }],
    soldItems: [{ typeID: 1230, quantity: 700, unitPrice: 1 }], amount: 700 });
  assert.equal(account.cashISK, 1000);
  assert.equal(account.miningIncomeISK, 5);
  assert.equal(deposit.grossMarketValue, 0);
  assert.equal(pool.available(owner.factionID, 1230, 10), 1000, "all 1000 mined units stay as faction stock");
});
