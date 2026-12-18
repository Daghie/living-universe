"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { policy, types, factions, memoryLedger, grantor } = require("./helpers/startingSalvage");

test("all nine factions get only 60 salvage types, 5,000 each, split over their workplaces with permanent receipts", () => {
  const h = memoryLedger();
  assert.deepEqual(grantor(h.pool).initialize([], 1000, "creation"), { salvageGranted: 2700000, salvageFactions: 9 });
  assert.equal(h.pool.listBalances().length, 9 * 60 * 2);
  assert.equal(h.pool.listCustody().length, 18);
  for (const [index, owner] of factions.entries()) {
    const receipt = h.pool.getStartingSalvage(owner.factionID);
    assert.equal(receipt.authority, policy.AUTHORITY); assert.equal(receipt.mode, "creation");
    assert.equal(receipt.types.length, 60); assert.equal(receipt.bases.length, 2);
    for (const type of types) {
      assert.equal(h.pool.available(owner.factionID, type.typeID), 5000);
      for (const stationID of [index * 10 + 1, index * 10 + 2]) assert.equal(h.pool.available(owner.factionID, type.typeID, stationID), 2500);
    }
  }
  assert.ok([...h.cache.keys()].every(id => /^\/(factionBalancesByID|factionCustodyByID|factionReceiptSerial|factionReceiptsByID|factionStartingSalvageByID)\//.test(id)), "no wallet, equipment or other starting-material state");
});

test("published group membership is resolved by name and each separate count is guarded", () => {
  const extra = { ...types[0], typeID: 999, published: false };
  assert.equal(policy.resolveSalvageTypes([...types, extra]).length, 60);
  assert.throws(() => policy.resolveSalvageTypes(types.slice(1)), /GROUP_COUNT:Salvaged Materials:40:41/);
  assert.throws(() => policy.resolveSalvageTypes([...types, { ...extra, published: true, groupName: "Ancient Salvage" }]), /GROUP_COUNT:Ancient Salvage:20:19/);
});

test("one workplace receives all; three share it equally with a stable indivisible remainder", () => {
  for (const count of [1, 3]) {
    const h = memoryLedger(); grantor(h.pool, count, factions.slice(0, 1)).initialize([], 1000, "existing-world");
    const bases = h.pool.getStartingSalvage(factions[0].factionID).bases;
    assert.deepEqual(bases.map(base => base.quantity), count === 1 ? [5000] : [1667, 1667, 1666]);
    assert.equal(h.pool.available(factions[0].factionID, types[0].typeID), 5000);
  }
  assert.deepEqual(policy.splitQuantity(5001, [{ stationID: 1 }, { stationID: 2 }]).map(base => base.quantity), [2501, 2500]);
});

test("creation and upgrade share the receipt; use, growth, base moves and restart cannot refill salvage", () => {
  const h = memoryLedger(); grantor(h.pool).initialize([], 1000, "creation");
  const owner = factions[0], type = types[0], spending = { corporationID: owner.corporationID,
    stationID: 1, token: "rig-inputs", items: [{ typeID: type.typeID, quantity: 7 }] };
  h.pool.reserve(spending); h.pool.consume(spending);
  const before = structuredClone([...h.cache]);
  const pool = h.restart();
  assert.equal(grantor(pool, 3).initialize([], 2000, "existing-world").salvageGranted, 0);
  assert.deepEqual([...h.cache], before);
  assert.equal(pool.available(owner.factionID, type.typeID), 4993);
  assert.equal(pool.getStartingSalvage(owner.factionID).mode, "creation");
  const credited = pool.listCustody().filter(op => op.status === "credited" && op.factionID === owner.factionID);
  assert.equal(credited.flatMap(op => op.items).filter(item => item.typeID === type.typeID)
    .reduce((sum, item) => sum + item.quantity, 0), pool.available(owner.factionID, type.typeID) + 7, "ledger conservation");
});

test("a refused row write rolls back both stations and the permanent receipt before retry", () => {
  const h = memoryLedger(), owner = factions[0];
  h.failWrite(`/factionStartingSalvageByID/${owner.factionID}`);
  assert.throws(() => grantor(h.pool, 2, [owner]).initialize([], 1000, "existing-world"), /FACTION_RESOURCE_WRITE_FAILED/);
  assert.equal(h.pool.listBalances().length, 0); assert.equal(h.pool.listCustody().length, 0);
  h.failWrite(""); const restarted = h.restart();
  assert.equal(grantor(restarted, 2, [owner]).initialize([], 2000, "existing-world").salvageGranted, 300000);
  assert.equal(grantor(restarted, 2, [owner]).initialize([], 3000, "existing-world").salvageGranted, 0);
});

for (const lostReply of [false, true]) test(`a ${lostReply ? "lost successful reply" : "refused flush"} fences before retry and conserves the grant across restart`, () => {
  const h = memoryLedger(), owner = factions[0];
  if (lostReply) h.lostReply(true); else h.failFlush(true);
  assert.throws(() => grantor(h.pool, 2, [owner]).initialize([], 1000, "existing-world"), /FIXTURE_(FLUSH_FAILED|LOST_REPLY)/);
  h.failFlush(false); h.lostReply(false);
  assert.equal(grantor(h.pool, 2, [owner]).initialize([], 2000, "existing-world").salvageGranted, 0);
  const pool = h.restart();
  assert.equal(grantor(pool, 2, [owner]).initialize([], 3000, "existing-world").salvageGranted, 0);
  for (const type of types) assert.equal(pool.available(owner.factionID, type.typeID), 5000);
  assert.equal(pool.listCustody().length, 2);
});
