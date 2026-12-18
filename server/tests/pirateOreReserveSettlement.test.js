"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { settleDeposit } = require("../src/_secondary/pirateEconomy");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owner = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.pirate);

test("new and pending legacy deposits retain all mined ore without paying a fake buyer across restart", () => {
  let rows = new Map(), disk = new Map(), lostReply = false;
  const deps = { authorize: () => true, read: id => rows.has(id) ? structuredClone(rows.get(id)) : null,
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; }, remove: id => rows.delete(id),
    flush() { disk = structuredClone(rows); if (lostReply) { lostReply = false; throw Error("reply lost"); } } };
  let pool = createFactionResources(deps);
  const account = { cashISK: 1000 }, deposit = { depositID: "old", status: "pending", corporationID: owner.corporationID,
    destinationStationID: 10, arrivalStationID: 10, ore: [{ typeID: 1230, quantity: 1000 }],
    pirateOreSettlement: { corporationID: owner.corporationID, stationID: 10, token: "pirate-ore:old",
      keptItems: [{ typeID: 1230, quantity: 300 }], soldItems: [{ typeID: 1230, quantity: 700, unitPrice: 1 }], amount: 700 } };
  pool.credit({ ...deposit.pirateOreSettlement, items: deposit.pirateOreSettlement.keptItems });
  const d = { employer: () => owner, account: () => account, canRetain: () => true,
    keep() { throw Error("old shelf allocator must not decide a new split"); }, good: () => ({ priceAnchor: 1 }),
    receipt: plan => pool.getOperation(plan.corporationID, plan.token), credit: value => pool.credit(value), checkpoint() {} };
  lostReply = true;
  assert.throws(() => settleDeposit(deposit, owner.corporationID, 1000, d), /reply lost/);
  const frozen = structuredClone(deposit);
  rows = structuredClone(disk); pool = createFactionResources(deps);
  assert.equal(settleDeposit(frozen, owner.corporationID, 1001, d), true);
  assert.equal(pool.available(owner.factionID, 1230, 10), 1000);
  assert.equal(account.cashISK, 1000);
  assert.deepEqual(pool.getOperation(owner.corporationID, "pirate-ore:old").items, [{ typeID: 1230, quantity: 300 }]);
  settleDeposit(frozen, owner.corporationID, 1002, d);
  assert.equal(pool.available(owner.factionID, 1230, 10), 1000);
  const fresh = { ...deposit, depositID: "new", pirateOreSettlement: undefined, status: "pending" };
  settleDeposit(fresh, owner.corporationID, 1003, d);
  assert.equal(fresh.pirateOreSettlement.keptItems[0].quantity, 1000);
  assert.deepEqual(fresh.pirateOreSettlement.soldItems, []);
  assert.equal(pool.available(owner.factionID, 1230, 10), 2000);
  assert.equal(account.cashISK, 1000);
});
