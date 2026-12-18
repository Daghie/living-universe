"use strict";
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const procurement = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyProcurement"));
const { createProcurementSettlement } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingProcurementSettlement"));

function fixture() {
  let state = { procurement: { corporations: { 1: { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 } },
    orders: { 7: { orderID: "7", corporationID: 1, stationID: 10, typeID: 34, price: 10,
      state: "open", remainingQuantity: 20, escrowISK: 200 } } },
  metrics: { procurementUnitsBought: 0, procurementIskSpent: 0, procurementPlayerUnitsBought: 0, procurementPlayerIskSpent: 0 } };
  let disk = structuredClone(state), stock = 0, loseCreditReply = false, failFinalSave = false;
  const credits = new Set();
  const build = () => createProcurementSettlement({ state, procurement,
    checkpoint: order => {
      if (failFinalSave && Object.values(order.fillReceipts || {}).some(r => r.state === "settled")) throw new Error("disk failed");
      disk = structuredClone(state);
    },
    creditStock: async (order, receipt, identity) => {
      if (!credits.has(identity)) { stock += receipt.quantity; credits.add(identity); }
      if (loseCreditReply) { loseCreditReply = false; throw new Error("stock reply lost"); }
    },
  });
  return { build, get state() { return state; }, get stock() { return stock; },
    restart() { state = structuredClone(disk); return build(); },
    loseCreditReply() { loseCreditReply = true; }, failFinalSave(value) { failFinalSave = value; },
    fill: { orderID: "7", quantity: 6, price: 10, sellerKind: "player", idempotencyKey: "sale:1", nowMs: 100 },
  };
}

test("a stock reply lost after credit replays once after restart", async () => {
  const f = fixture(); f.loseCreditReply();
  await assert.rejects(f.build().settle(f.fill), /stock reply lost/);
  assert.equal(f.stock, 6);
  assert.equal(f.state.procurement.orders[7].remainingQuantity, 20);
  await f.restart().settle(f.fill);
  await f.restart().settle(f.fill);
  assert.equal(f.stock, 6);
  assert.equal(f.state.procurement.orders[7].remainingQuantity, 14);
  assert.equal(f.state.procurement.corporations[1].escrowISK, 140);
  assert.equal(f.state.procurement.corporations[1].spentISK, 60);
  assert.equal(f.state.metrics.procurementPlayerUnitsBought, 6);
});

for (const restart of [false, true]) test(`failed final checkpoint retries without duplication, restart=${restart}`, async () => {
  const f = fixture(); f.failFinalSave(true);
  await assert.rejects(f.build().settle(f.fill), /disk failed/);
  f.failFinalSave(false);
  await (restart ? f.restart() : f.build()).settle(f.fill);
  assert.equal(f.stock, 6);
  assert.equal(f.state.procurement.orders[7].remainingQuantity, 14);
  assert.equal(f.state.procurement.corporations[1].spentISK, 60);
});

test("concurrent recovery of the same sale spends escrow only once", async () => {
  const f = fixture();
  await Promise.all([f.build().settle(f.fill), f.build().settle(f.fill)]);
  assert.equal(f.stock, 6);
  assert.equal(f.state.procurement.corporations[1].spentISK, 60);
  await assert.rejects(f.build().settle({ ...f.fill, quantity: 7 }), /IDENTITY_COLLISION/);
});

test("an accepted fill can finish while cancellation waits for its receipt", async () => {
  const f = fixture();
  f.state.procurement.orders[7].state = "cancelling";
  await f.build().settle(f.fill);
  assert.equal(f.state.procurement.orders[7].state, "cancelling");
  assert.equal(f.state.procurement.orders[7].escrowISK, 140);
});

test("missing identities, changed prices and clipped quantities cannot credit stock", async () => {
  const f = fixture();
  await assert.rejects(f.build().settle({ ...f.fill, idempotencyKey: "" }), /IDENTITY_REQUIRED/);
  await assert.rejects(f.build().settle({ ...f.fill, price: 9 }), /FILL_CHANGED/);
  await assert.rejects(f.build().settle({ ...f.fill, quantity: 21 }), /FILL_CHANGED/);
  assert.equal(f.stock, 0);
});
