"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { openLedger } = require(path.join(__dirname, "../../tools/npc-station-trading/ledger"));
const { createSettlement } = require(path.join(__dirname, "../../tools/npc-station-trading/settlement"));
const { createModelMarket } = require(path.join(__dirname, "../../tools/npc-station-trading/model-market"));
const { reservePlan, chooseOffer, allocateStock, priceFromReserve } = require(path.join(__dirname, "../../tools/npc-station-trading/planner"));

test("station trading protects reserves and counts inbound only for planning", () => {
  assert.deepEqual(reservePlan({ onHand: 1400, inbound: 0, minimum: 100, desired: 700, saleThreshold: 1000 }), { buy: 0, sell: 400, urgent: false, usable: 1400 });
  assert.deepEqual(reservePlan({ onHand: 0, inbound: 500, openBuys: 100, minimum: 100, desired: 700, saleThreshold: 1000 }), { buy: 100, sell: 0, urgent: true, usable: 0 });
  const rows = allocateStock(3, Array.from({ length: 100 }, (_, i) => ({ station: String(i), weight: 1 })));
  assert.equal(rows.reduce((n, row) => n + row.quantity, 0), 3);
  assert.equal(rows.filter(r => r.quantity > 0).length, 3);
  assert.throws(() => allocateStock(10, [{ station: "1", weight: NaN }]));
});

test("shopping uses batch delivery cost, route capacity and bounded reference prices", () => {
  const offers = [
    { id: "far", owner: "2", station: "20", item: "ore", price: 2, remaining: 100, state: "open" },
    { id: "near", owner: "3", station: "10", item: "ore", price: 3, remaining: 100, state: "open" },
  ];
  const choice = chooseOffer({ owner: "1", item: "ore", quantity: 10, budget: 1000, ceiling: 50, offers,
    routes: { 20: { accessible: true, slot: "far", capacity: 100, fee: 100 }, 10: { accessible: true, slot: "near", capacity: 10, fee: 1 } } });
  assert.equal(choice.offer.id, "near");
  assert.equal(choice.batchCost, 31);
  assert.equal(priceFromReserve({ reference: 100, onHand: 0, desired: 100, previous: 1000000 }), 150);
});

for (const bid of [false, true]) {
  for (const crash of ["placement-prepared", "placement-daemon", "placement-recorded", "trade-prepared", "trade-daemon", "trade-recorded", "cancel-prepared", "cancel-daemon", "cancel-recorded"]) {
    test(`station settlement replays ${bid ? "bid" : "ask"} after ${crash}`, async () => {
      const ledger = openLedger(), market = createModelMarket();
      try {
        ledger.income("capital1", "1", 10000, 10000); ledger.income("capital2", "2", 10000, 10000);
        ledger.grant("goods", bid ? "2" : "1", "10", "ore", 20);
        let fail = true;
        let service = createSettlement({ ledger, market, checkpoint: stage => { if (stage === crash && fail) { fail = false; throw new Error("crash"); } } });
        const order = { id: "order1", owner: "1", station: "10", item: "ore", typeID: 34, price: 100, quantity: 20, bid };
        const route = { accessible: true, slot: "hauler", capacity: 10 };
        const fill = { id: "fill1", orderID: order.id, taker: "2", quantity: 6, destination: "30", route };
        if (crash.startsWith("placement")) {
          await assert.rejects(service.place(order), /crash/);
          ledger.audit(); service = createSettlement({ ledger, market }); await service.recover();
        } else await service.place(order);
        await service.place(order);
        if (crash.startsWith("trade")) {
          await assert.rejects(service.trade(fill), /crash/);
          ledger.audit(); service = createSettlement({ ledger, market }); await service.recover();
        } else await service.trade(fill);
        await service.trade(fill);
        if (crash.startsWith("cancel")) {
          await assert.rejects(service.cancel(order.id), /crash/);
          ledger.audit(); service = createSettlement({ ledger, market }); await service.recover();
        } else await service.cancel(order.id);
        await service.cancel(order.id);
        const buyer = bid ? "1" : "2", seller = bid ? "2" : "1";
        assert.equal(ledger.cash(buyer), 9400); assert.equal(ledger.cash(seller), 10600);
        assert.equal(ledger.stock(buyer, "10", "ore"), 6);
        assert.equal(ledger.stock(buyer, "30", "ore"), 0);
        const cargo = { id: "cargo1", buyer, from: "10", to: "30", item: "ore", quantity: 6, arrive: 2, route };
        service.dispatch(cargo); service.dispatch(cargo);
        assert.equal(service.arrive("cargo1", 1), false);
        assert.equal(service.arrive("cargo1", 2), true);
        assert.equal(service.arrive("cargo1", 3), false);
        assert.equal(ledger.stock(buyer, "30", "ore"), 6);
        ledger.audit();
      } finally { ledger.close(); }
    });
  }
}

test("station settlement refuses self trades, unfunded orders, invalid routes and retry collisions", async () => {
  const ledger = openLedger(), market = createModelMarket(), service = createSettlement({ ledger, market });
  try {
    ledger.income("capital", "2", 1000, 1000); ledger.grant("goods", "1", "10", "ore", 10);
    const order = { id: "order", owner: "1", station: "10", item: "ore", typeID: 34, price: 100, quantity: 10, bid: false };
    await service.place(order);
    await assert.rejects(service.place({ ...order, quantity: 9 }), /collision/);
    await assert.rejects(service.place({ ...order, id: "unfunded", bid: true }), /cash/);
    const fill = { id: "fill", orderID: "order", taker: "1", quantity: 1, destination: "20", route: { accessible: true, capacity: 1, slot: "h1" } };
    await assert.rejects(service.trade(fill), /Self trading/);
    await assert.rejects(service.trade({ ...fill, taker: "2", route: { accessible: false } }), /transport/);
    await service.trade({ ...fill, taker: "2" });
    service.dispatch({ id: "lost", buyer: "2", from: "10", to: "20", item: "ore", quantity: 1, arrive: 2, route: fill.route });
    assert.equal(service.arrive("lost", 2, true), true);
    assert.equal(service.arrive("lost", 3, false), false);
    assert.equal(ledger.stock("2", "20", "ore"), 0);
    ledger.audit();
  } finally { ledger.close(); }
});

test("a failed local settlement write rolls back cash and goods after the daemon fill", async () => {
  const ledger = openLedger(), market = createModelMarket();
  try {
    ledger.income("capital", "2", 1000, 1000); ledger.grant("goods", "1", "10", "ore", 10);
    let service = createSettlement({ ledger, market });
    await service.place({ id: "order", owner: "1", station: "10", item: "ore", typeID: 34, price: 100, quantity: 10, bid: false });
    const originalSave = ledger.save;
    ledger.save = (id, value) => { if (id === "trade:fill" && value.state === "settled") throw new Error("durability refusal"); return originalSave(id, value); };
    const fill = { id: "fill", orderID: "order", taker: "2", quantity: 3, destination: "20", route: { accessible: true, capacity: 3, slot: "h1" } };
    await assert.rejects(service.trade(fill), /durability refusal/);
    assert.equal(ledger.cash("1"), 0);
    assert.equal(ledger.stock("2", "10", "ore"), 0);
    assert.equal(ledger.read("trade:fill").state, "prepared");
    ledger.audit();
    ledger.save = originalSave; service = createSettlement({ ledger, market });
    await service.recover(); await service.trade(fill);
    assert.equal(ledger.cash("1"), 300); assert.equal(ledger.stock("2", "10", "ore"), 3);
    ledger.audit();
  } finally { ledger.close(); }
});

test("cancellation retains commitments when the daemon has an unaccounted fill", async () => {
  const ledger = openLedger(), market = createModelMarket(), service = createSettlement({ ledger, market });
  try {
    ledger.grant("goods", "1", "10", "ore", 10);
    const order = await service.place({ id: "order", owner: "1", station: "10", item: "ore", typeID: 34, price: 100, quantity: 10, bid: false });
    await market.fill({ order_id: order.remoteID, fill_quantity: 3, idempotency_key: "external" });
    await assert.rejects(service.cancel("order"), /Reconcile external fills/);
    assert.equal(ledger.stock("1", "10", "ore"), 0);
    assert.equal(ledger.read("order:order").remaining, 10);
  } finally { ledger.close(); }
});
