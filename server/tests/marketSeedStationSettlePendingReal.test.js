"use strict";
// PR #795 continued (reviewer FINAL T3 / F1): with the REAL station exchange, a pending thrown by the datacore sale pile write
// (before save(row) ran) is NOT a seller-side save pending: settleSale tags only the checkpoint's pending (sellerSaveOwed). The
// receipt replay then reaches save(row) -> checkpoint for the trade row.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { pendingError } = require(path.join(__dirname, "../src/_secondary/persistencePending"));

const employer = EMPLOYERS.find(row => row.specialty === "industry");
const CORE = 9001, STATION = 10;

function fixture() {
  const state = { stationTrades: {}, funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const store = new Map(), remote = new Map();
  const pool = createFactionResources({ read: id => structuredClone(store.get(id)), write: (id, v) => { store.set(id, structuredClone(v)); return true; },
    remove: id => store.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: employer.corporationID, stationID: STATION, token: "opening", items: [{ typeID: CORE, quantity: 100 }] });
  pool.writeExoticSource(`${employer.factionID}:datacore`, { factionID: employer.factionID, lane: "datacore", stationID: STATION, saleHeld: { [CORE]: 30 } });
  const control = { pileThrows: 0, checkpointThrows: 0, checkpoints: [] };
  const realWrite = pool.writeExoticSource.bind(pool);
  pool.writeExoticSource = (id, value) => {
    if (control.pileThrows > 0) { control.pileThrows--; throw pendingError({ timedOut: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"); }
    return realWrite(id, value);
  };
  const market = async (method, request) => {
    if (method === "PlaceOrder") { remote.set("1", { state: "open", vol_remaining: request.quantity }); return { order_id: "1" }; }
    return structuredClone(remote.get(request.order_id));
  };
  const exchange = createStationExchange({ state, pool, market, purchase: async row => ({ quantity: row.quantity, price: row.price }),
    bidSale: async row => ({ quantity: row.quantity, price: row.price }), accountFor: () => state.funds, canUseStation: () => true, now: () => 123,
    checkpoint: key => { control.checkpoints.push(key); if (control.checkpointThrows > 0) { control.checkpointThrows--; throw pendingError({ timedOut: true }); } } });
  return { state, exchange, control, remote };
}
const fill = order => ({ orderID: order.orderID, quantity: 7, price: 2, buyerID: 99, idempotencyKey: "fill-1" });

test("T3 a pile-write pending before save(row) is NOT tagged and never checkpointed; the replay checkpoints the trade row; the checkpoint pending IS tagged", async () => {
  const f = fixture();
  const order = await f.exchange.sell({ corporationID: employer.corporationID, stationID: STATION, typeID: CORE, quantity: 30, protectedQuantity: 70, price: 2 });
  f.remote.get(order.orderID).vol_remaining -= 7;
  f.control.checkpoints.length = 0;
  f.control.pileThrows = 1;
  let error = await f.exchange.settleSale(fill(order)).then(() => null, e => e);
  assert.ok(error && error.pending === true, "the sale pile pending surfaces");
  assert.notEqual(error.sellerSaveOwed, true, "not the exchange checkpoint: save(row) never ran");
  assert.equal(f.control.checkpoints.length, 0, "the trade row was not checkpointed");
  // the recovery replay: receipt branch -> save(row) -> checkpoint, whose pending IS the owed seller save
  f.control.checkpointThrows = 1;
  error = await f.exchange.settleSale(fill(order)).then(() => null, e => e);
  assert.ok(error && error.pending === true && error.sellerSaveOwed === true, "checkpoint pending is tagged");
  assert.equal(f.control.checkpoints.length, 1, "checkpoint called for the trade row on the replay");
  assert.deepEqual(f.control.checkpoints, Object.keys(f.state.stationTrades), "for the sell row's tradeID");
  // and a clean replay settles
  const done = await f.exchange.settleSale(fill(order));
  assert.equal(done.replayed, true);
});
