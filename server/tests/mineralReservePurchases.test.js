"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(e => e.specialty === "industry");

test("procurement buys the working shortage and ignores strategic placement requests", async t => {
  // #254/#264 owner, 3 October 2026: strategic stock is freely spendable and only blocks selling.
  const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { 34: 200000 }, quantities: { 34: 500000000 } }] }] };
  const view = stationView(base, policy), good = catalog.getGood(34);
  const inputs = catalog.PROCUREMENT_INPUT_GOODS, calls = [];
  catalog.PROCUREMENT_INPUT_GOODS = [good];
  t.mock.method(marketDaemonClient, "call", async (method, input) => {
    calls.push({ method, input });
    if (method === "GetOrders") return { buys: [], sells: [] };
    if (method === "PlaceOrder") return { order_id: "101" };
    throw Error("unexpected market call " + method);
  });
  try {
    const state = { metrics: {} };
    await procurement.review(state, new Map(), () => ({ quantity: 100000 }), () => {}, 1800000000000, {
      stations: [view], forceReview: true, checkpoint() {}, reportFailure(_stage, _item, error) { throw error; },
      priorityRequirements: [{ stationID: base.stationID, corporationID: base.corporationID,
        typeID: 34, remainingQuantity: 500000000, demandKind: "production_input", demandClass: "reserve" }],
    });
    const orders = calls.filter(c => c.method === "PlaceOrder");
    assert.equal(orders.length, 1);
    assert.equal(orders[0].input.quantity, 100000);
    assert.equal(catalog.getTargetQuantity(view, good), 200000);
    assert.equal(catalog.getReserveTargetQuantity(view, good), 500000000, "internal placement retains the strategic share");
  } finally { catalog.PROCUREMENT_INPUT_GOODS = inputs; }
});
