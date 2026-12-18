"use strict";
// #73: procurement.review takes (state, stockMap, dependencies, nowMs) like every other pulse stage.
// The same pirate bid scenario as pirateProcurement.test.js is run through the new call and the old
// positional one, and the stage itself is checked to use the new shape.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const config = require("../src/config"), gates = require("../src/config/subsystemGates");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { createProcurementSettlement } = require("../src/space/npc/ambientTraffic/livingProcurementSettlement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const NOW = 1_800_000_000_000;
// Book prices sit UNDER Tritanium's reference price (anchor 4.25) so the ordinary bid rule, not the anchor cap of
// work/b24-market-procurement-bid-cap, decides the empire price these tests build on (they passed 100 ISK books before;
// with the anchor cap a 100 ISK player bid no longer moves a faction bid). Same rules checked, same expectations.
const r2 = value => Math.round(value * 100) / 100;
const BID = 2.4, ASK = BID * 1.05;
const COMPETITIVE = r2(BID * 1.0025);
const pirate = EMPLOYERS.find(e => e.pirate === true);
const empire = EMPLOYERS.find(e => !e.pirate && e.specialty === "industry");
const KEYS = ["livingEconomyStationTradingEnabled", "livingEconomyProcurementEnabled",
  "livingEconomyPirateProcurementEnabled", "livingEconomyPirateProcurementPremiumPercent",
  "livingEconomyStationTradingDailyAllowanceISK", "livingEconomyMaxProcurementOrders",
  "livingEconomyMaxProcurementChangesPerReview"];

function account(owner, cashISK) {
  return { factionID: owner.factionID, cashISK, escrowISK: 0, spentISK: 0, unitsBought: 0,
    createdAtMs: NOW, updatedAtMs: NOW, fundingEvents: [],
    ledger: { version: 1, openedAtMs: NOW, baseline: { cashCents: cashISK * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: NOW, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
}

function baseView(owner, stationID, typeID) {
  const base = { ...owner, stationID, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { [typeID]: 50_000_000 }, quantities: { [typeID]: 50_000_000 } }] }] };
  return stationView(base, policy);
}

// One good (Tritanium), one pirate station; the daemon double records every call.
async function withWorld(t, settings, run) {
  const original = Object.fromEntries(KEYS.map(key => [key, config[key]]));
  const inputs = catalog.PROCUREMENT_INPUT_GOODS;
  catalog.PROCUREMENT_INPUT_GOODS = [catalog.getGood(34)];
  Object.assign(config, { livingEconomyStationTradingEnabled: true, livingEconomyProcurementEnabled: true,
    livingEconomyPirateProcurementEnabled: true, livingEconomyPirateProcurementPremiumPercent: 10,
    livingEconomyStationTradingDailyAllowanceISK: 5_000_000 }, settings);
  const market = { book: { buys: [], sells: [] }, calls: [], next: 500, orders: new Map() };
  t.mock.method(marketDaemonClient, "call", async (method, input) => {
    market.calls.push({ method, input });
    if (method === "GetOrders") return structuredClone(market.book);
    if (method === "PlaceOrder") {
      const id = String(market.next++);
      market.orders.set(id, { state: "open", owner_id: input.owner_id,
        row: { bid: true, vol_remaining: input.quantity, price: input.price, type_id: input.type_id, station_id: input.station_id } });
      return { order_id: id };
    }
    if (method === "GetOrder") return structuredClone(market.orders.get(String(input.order_id)));
    if (method === "CancelOrder") { market.orders.get(String(input.order_id)).state = "cancelled"; return {}; }
    throw Error("unexpected market call " + method);
  });
  try { await run(market); } finally {
    catalog.PROCUREMENT_INPUT_GOODS = inputs;
    Object.assign(config, original);
  }
}

function freshState(cashISK) {
  return { metrics: { procurementOrdersPlaced: 0, procurementOrdersCancelled: 0 },
    procurement: { corporations: {}, factionInitialFundingAllowed: false,
      factions: { [pirate.factionID]: account(pirate, cashISK) } } };
}


const DEPS = (extra = {}) => ({ stations: undefined, forceReview: true, checkpoint() {},
  reportFailure(_stage, _item, error) { throw error; }, ...extra });
const placements = market => market.calls.filter(c => c.method === "PlaceOrder");

async function run(t, call) {
  const out = {};
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(100_000_000);
    const events = [];
    out.result = await call(state, [baseView(pirate, 60010000, 34)], (...args) => events.push(args.slice(0, 3)));
    // Each placement carries a fresh random idempotency key (npc-procurement:<uuid>); everything else must match.
    out.placed = placements(market).map(c => ({ ...c.input, idempotency_key: String(c.input.idempotency_key || "").replace(/[0-9a-f-]{36}$/i, "<uuid>") }));
    out.cash = state.procurement.factions[pirate.factionID].cashISK;
    out.events = events;
  });
  return out;
}

test("the new call (state, stockMap, dependencies, nowMs) places the same bid as the old positional call", async t => {
  const modern = await run(t, (state, stations, addEvent) => procurement.review(state, new Map(),
    DEPS({ stations, getStockRow: () => ({ quantity: 0 }), addEvent }), NOW));
  const old = await run(t, (state, stations, addEvent) => procurement.review(state, new Map(),
    () => ({ quantity: 0 }), addEvent, NOW, DEPS({ stations })));
  assert.equal(modern.placed.length, 1, "a pirate bid was placed");
  assert.deepEqual(modern.placed, old.placed);
  assert.equal(modern.cash, old.cash);
  assert.deepEqual(modern.result, old.result);
  assert.deepEqual(modern.events.map(e => e[0]), ["procurement_order_placed"], "addEvent travels in dependencies");
  assert.deepEqual(modern.events, old.events);
});

test("the new call defaults nowMs and tolerates missing dependencies", async t => {
  await withWorld(t, {}, async () => {
    const state = freshState(100_000_000);
    const result = await procurement.review(state, new Map(), DEPS({ stations: [], getStockRow: () => ({ quantity: 0 }) }));
    assert.equal(result.reviewed, true);
    const bare = await procurement.review({}, new Map(), { checkpoint() {} }, 1);
    assert.ok(bare && typeof bare === "object");
  });
});

test("the pulse stage calls review with (state, stockMap, dependencies, nowMs)", () => {
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/22-procurement");
  const calls = [];
  const state = { s: 1 }, stockMap = new Map(), getStockRow = () => ({}), addEvent = () => {};
  const shard = { regionID: 10000002, stations: [{ stationID: 1 }] };
  const port = { runtimeState: state, addEvent, reportFailure() {},
    procurement: { review: (...args) => { calls.push(args); return "done"; } },
    createFactionSupply: () => ({ getStockRow, stations: list => list }),
    listReplacementRequirements: () => ["r"], listUncreditedCustodyStock: () => ["h"],
    commitFactionSource: () => true };
  const pass = { get: key => key === "planningShard" ? shard : stockMap };
  assert.equal(stage.run({ port, pass, nowMs: 42, workBudget: "wb" }), "done");
  assert.equal(calls.length, 1);
  const [s, m, dependencies, nowMs, ...more] = calls[0];
  assert.equal(s, state); assert.equal(m, stockMap); assert.equal(nowMs, 42); assert.equal(more.length, 0);
  assert.equal(dependencies.getStockRow, getStockRow);
  assert.equal(dependencies.addEvent, addEvent);
  assert.equal(dependencies.regionID, 10000002);
  assert.deepEqual(dependencies.priorityRequirements, ["r"]);
  assert.equal(dependencies.workBudget, "wb");
  assert.equal(dependencies.forceReview, true);
});
