"use strict";
// Market Phase 2 A1 (owner 15 Nov 2026): pirate factions post funded buy orders at their own
// stations, paid from their real wallet, at a low-sec premium over the empire bid price.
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

const review = (state, stations, nowMs = NOW, extra = {}) => procurement.review(state, new Map(),
  () => ({ quantity: 0 }), () => {}, nowMs, { stations, forceReview: true, checkpoint() {},
    reportFailure(_stage, _item, error) { throw error; }, ...extra });
const placements = market => market.calls.filter(c => c.method === "PlaceOrder");

test("b30: the pirate switch ships ON and needs station trading", () => {
  assert.equal(gates.isEnabled("livingEconomy.pirateProcurement", {}), true);
  assert.equal(gates.isEnabled("livingEconomy.pirateProcurement", { livingEconomyPirateProcurementEnabled: false }), false);
  assert.equal(gates.isEnabled("livingEconomy.pirateProcurement", {
    livingEconomyPirateProcurementEnabled: true, livingEconomyStationTradingEnabled: false }), false);
  assert.equal(gates.isEnabled("livingEconomy.pirateProcurement", {
    livingEconomyPirateProcurementEnabled: true, livingEconomyStationTradingEnabled: true }), true);
  assert.ok(pirate && empire, "a pirate and an empire employer exist");
});

test("switch off: a pirate station posts no bid (unchanged behaviour)", async t => {
  await withWorld(t, { livingEconomyPirateProcurementEnabled: false }, async market => {
    const state = freshState(100_000_000);
    await review(state, [baseView(pirate, 60010000, 34)]);
    assert.equal(placements(market).length, 0);
    assert.equal(state.procurement.factions[pirate.factionID].cashISK, 100_000_000);
  });
});

test("switch on: a pirate bid escrows real pirate cash at +10%, no allowance, no ISK created", async t => {
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(100_000_000);
    const wallet = state.procurement.factions[pirate.factionID];
    await review(state, [baseView(pirate, 60010000, 34)]);
    const [placed] = placements(market);
    assert.ok(placed, "one pirate bid placed");
    assert.equal(placed.input.owner_id, pirate.corporationID);
    assert.equal(placed.input.bid, true);
    assert.equal(placed.input.price, r2(COMPETITIVE * 1.1), "player bid x1.0025, +10%");
    assert.equal(Math.round((wallet.cashISK + wallet.escrowISK) * 100), 100_000_000 * 100,
      "cash moved to escrow only; no allowance or grant added");
    assert.ok(wallet.escrowISK > 0 && wallet.escrowISK <= 100_000_000 * 0.2 + 0.01, "20% cash rule");
    assert.deepEqual(wallet.ledger.sources, {}, "no recorded source (allowance, grant) for a pirate");
    assert.equal(state.metrics.procurementPirateOrdersPlaced, 1);
    assert.equal(procurement.getStatus(state).pirateOpenOrders, 1);
  });
});

test("the premium is a setting and never reaches 98% of the best ask", async t => {
  await withWorld(t, { livingEconomyPirateProcurementPremiumPercent: 20 }, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    await review(freshState(100_000_000), [baseView(pirate, 60010000, 34)]);
    assert.equal(placements(market)[0].input.price, r2(COMPETITIVE * 1.2), "+20%");
  });
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [{ price: ASK }] };
    await review(freshState(100_000_000), [baseView(pirate, 60010000, 34)]);
    assert.equal(placements(market)[0].input.price, r2(ASK * 0.98), "capped at 0.98 x best ask");
  });
  const good = catalog.getGood(34), book = { buys: [{ price: 100 }], sells: [] };
  assert.equal(procurement._testing.applyPiratePremium(100.25, { pirate: false, good }, book), 100.25,
    "an empire candidate never gets the pirate premium");
});

test("a pirate with almost no cash posts nothing", async t => {
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(0);
    await review(state, [baseView(pirate, 60010000, 34)]);
    assert.equal(placements(market).length, 0);
    const wallet = state.procurement.factions[pirate.factionID];
    assert.equal(wallet.cashISK, 0);
    assert.equal(wallet.escrowISK, 0);
  });
});

test("pirate priority demand gets no war premium or full-cash war order", async t => {
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const station = baseView(pirate, 60010000, 34);
    const state = freshState(100_000_000);
    await review(state, [station], NOW, { priorityRequirements: [{ stationID: station.stationID,
      corporationID: pirate.corporationID, typeID: 34, remainingQuantity: 1_000_000_000,
      demandCreatedAtMs: NOW - 100 * 3_600_000 }] });
    const [placed] = placements(market);
    assert.equal(placed.input.price, r2(COMPETITIVE * 1.1), "competitive + pirate premium only, no war ramp");
    assert.ok(state.procurement.factions[pirate.factionID].escrowISK <= 100_000_000 * 0.2 + 0.01,
      "the 20% cash rule still holds");
  });
});

test("miner shortages never include pirate stations, even with the switch on", async t => {
  await withWorld(t, {}, async () => {
    const shortages = procurement.listOreShortages(new Map(), () => ({ quantity: 0 }), {
      stations: [baseView(pirate, 60010000, 34)] });
    assert.equal(shortages.some(s => s.corporationID === pirate.corporationID), false);
  });
});

test("switching off cancels open pirate bids and refunds escrow exactly once", async t => {
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(100_000_000);
    const wallet = state.procurement.factions[pirate.factionID];
    const stations = [baseView(pirate, 60010000, 34)];
    await review(state, stations);
    assert.ok(wallet.escrowISK > 0);
    config.livingEconomyPirateProcurementEnabled = false;
    await review(state, stations, NOW + 600_000);
    await review(state, stations, NOW + 1_200_000);
    assert.equal(market.calls.filter(c => c.method === "CancelOrder").length, 1);
    assert.equal(wallet.escrowISK, 0);
    assert.equal(wallet.cashISK, 100_000_000, "refunded once, not twice");
    assert.equal(procurement.getStatus(state).pirateOpenOrders, 0);
  });
});

test("a player's sale to a pirate bid credits pirate stock and spends escrow once across a restart", async t => {
  await withWorld(t, {}, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    let state = freshState(100_000_000);
    await review(state, [baseView(pirate, 60010000, 34)]);
    const order = Object.values(state.procurement.orders)[0];
    const startEscrow = state.procurement.factions[pirate.factionID].escrowISK;
    let disk = structuredClone(state), stock = 0, lose = true;
    const credits = new Set();
    const build = () => createProcurementSettlement({ state, procurement,
      checkpoint: () => { disk = structuredClone(state); },
      creditStock: async (o, receipt, identity) => {
        assert.equal(accounts.accountFor(state.procurement, o.corporationID).factionID, pirate.factionID);
        if (!credits.has(identity)) { stock += receipt.quantity; credits.add(identity); }
        if (lose) { lose = false; throw new Error("stock reply lost"); }
      } });
    const fill = { orderID: order.orderID, quantity: 10, price: order.price, sellerKind: "player",
      idempotencyKey: "sale:pirate:1", nowMs: NOW + 1 };
    await assert.rejects(build().settle(fill), /stock reply lost/);
    state = structuredClone(disk);
    await build().settle(fill);
    state = structuredClone(disk);
    await build().settle(fill);
    const wallet = state.procurement.factions[pirate.factionID];
    const spent = Math.round(order.price * 10 * 100) / 100;
    assert.equal(stock, 10, "stock credited once");
    assert.equal(state.procurement.orders[order.orderID].remainingQuantity, order.remainingQuantity - 10);
    assert.equal(Math.round(wallet.escrowISK * 100), Math.round((startEscrow - spent) * 100));
    assert.equal(Math.round(wallet.spentISK * 100), Math.round(spent * 100), "paid once");
  });
});

// Market review of A1 (FIX FIRST 1): pirates share one order pool and change budget with the empires, so they are
// bounded to a quarter of each and empire priority (war) candidates are placed before any pirate bid.
test("pirates take at most 25% of new placements and open bids; an empire war candidate still places first", async t => {
  await withWorld(t, { livingEconomyMaxProcurementOrders: 16, livingEconomyMaxProcurementChangesPerReview: 8 }, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    assert.deepEqual(procurement._testing.getPirateLimits(), { open: 4, placements: 2 });
    const state = freshState(10_000_000_000);
    state.procurement.factions[empire.factionID] = account(empire, 10_000_000_000);
    // Twelve thin pirate stations (they sort first in the round robin) and one empire station with war demand.
    const pirates = Array.from({ length: 12 }, (_, i) => baseView(pirate, 60010000 + i, 34));
    const empireStation = baseView(empire, 60020000, 34);
    const priority = [{ stationID: empireStation.stationID, corporationID: empire.corporationID, typeID: 34,
      remainingQuantity: 1_000_000, demandCreatedAtMs: NOW }];
    const owners = () => placements(market).map(c => c.input.owner_id);
    await review(state, [...pirates, empireStation], NOW, { priorityRequirements: priority });
    assert.equal(owners()[0], empire.corporationID, "the empire war candidate is placed before any pirate bid");
    assert.equal(owners().filter(id => id === pirate.corporationID).length, 2, "2 pirate placements (25% of 8 changes)");
    for (let pass = 1; pass <= 4; pass += 1) {
      await review(state, [...pirates, empireStation], NOW + pass * 600_000, { priorityRequirements: priority });
    }
    assert.equal(owners().filter(id => id === pirate.corporationID).length, 4, "open pirate bids stop at 25% of 16");
    assert.equal(procurement.getStatus(state).pirateOpenOrders, 4);
  });
});

test("with the switch off the empire placement order is unchanged (no pirate candidates, no reordering)", async t => {
  await withWorld(t, { livingEconomyPirateProcurementEnabled: false }, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(100_000_000);
    state.procurement.factions[empire.factionID] = account(empire, 100_000_000);
    await review(state, [baseView(pirate, 60010000, 34), baseView(empire, 60020000, 34)]);
    assert.deepEqual(placements(market).map(c => c.input.owner_id), [empire.corporationID]);
  });
});

// Market review of A1 (item 2), ruling 15 Nov: the resell guard lives on the SURPLUS side (a faction surplus ask never
// lists below the region's best bid x1.02, branch work/b24-market-surplus-bid-guard). This documents what the pirate
// side guarantees on its own, honestly: the 98% cap needs an ask in the region book at review time.
test("price rule: no ask in the region -> 1.1x anchor (safe only with the surplus-side guard); any ask, NPC seed included, caps it", async t => {
  const anchor = catalog.getGood(34).priceAnchor;
  await withWorld(t, {}, async market => {
    market.book = { buys: [], sells: [] };
    await review(freshState(100_000_000), [baseView(pirate, 60010000, 34)]);
    assert.equal(placements(market)[0].input.price, Math.round(anchor * 1.1 * 100) / 100,
      "remaining window: with no ask at all the bid is 1.1x anchor until an ask appears and the next review reprices it");
  });
  await withWorld(t, {}, async market => {
    // An NPC seed line is a sell row in the daemon's region book (GetOrders reads seed_stock with quantity > 0).
    market.book = { buys: [], sells: [{ price: anchor, source: "seed" }] };
    await review(freshState(100_000_000), [baseView(pirate, 60010000, 34)]);
    assert.ok(placements(market)[0].input.price <= Math.round(anchor * 0.98 * 100) / 100,
      "a seed ask in the region caps the pirate bid below it");
  });
});

test("an ask that appears after placement: the next review cancels the pirate bid (repriced on the review after)", async t => {
  const anchor = catalog.getGood(34).priceAnchor;
  await withWorld(t, {}, async market => {
    market.book = { buys: [], sells: [] };
    const state = freshState(100_000_000);
    const wallet = state.procurement.factions[pirate.factionID];
    const stations = [baseView(pirate, 60010000, 34)];
    await review(state, stations);
    market.book = { buys: [], sells: [{ price: anchor, source: "living_station" }] };
    await review(state, stations, NOW + 600_000);
    assert.equal(market.calls.filter(c => c.method === "CancelOrder").length, 1, "the over-cap bid is cancelled");
    assert.equal(wallet.escrowISK, 0, "its escrow is back");
    await review(state, stations, NOW + 1_200_000);
    assert.ok(placements(market).at(-1).input.price <= Math.round(anchor * 0.98 * 100) / 100, "the new bid is under the ask");
  });
});

// Changed with the safety-change review item: this test used DOWNWARD reprices (an ask appeared under the bids), which
// are now safety changes exempt from the caps (next test). It protects the pirate share for ordinary reprices, so it
// now moves the price UP (a player bid rose): same 4 bids, same 2-per-review bound.
test("pirate reprices count inside the pirate share of the change budget (25%)", async t => {
  await withWorld(t, { livingEconomyMaxProcurementOrders: 16, livingEconomyMaxProcurementChangesPerReview: 8 }, async market => {
    market.book = { buys: [{ price: BID, source: "player" }], sells: [] };
    const state = freshState(10_000_000_000);
    const stations = Array.from({ length: 6 }, (_, i) => baseView(pirate, 60010000 + i, 34));
    await review(state, stations);
    await review(state, stations, NOW + 600_000);
    assert.equal(procurement.getStatus(state).pirateOpenOrders, 4, "4 open (25% of 16)");
    // A player bid rises: all 4 pirate bids now want an upward reprice (cancel first).
    market.book = { buys: [{ price: BID * 1.2, source: "player" }], sells: [] };
    const cancels = () => market.calls.filter(c => c.method === "CancelOrder").length;
    await review(state, stations, NOW + 1_200_000);
    assert.equal(cancels(), 2, "only 2 pirate reprices in one review (25% of 8 changes)");
    await review(state, stations, NOW + 1_800_000);
    assert.equal(cancels(), 4, "the rest on the next review");
  });
});

test("a pirate bid that must come DOWN is repriced at once, past the pirate share and the global change budget", async t => {
  const anchor = catalog.getGood(34).priceAnchor;
  await withWorld(t, { livingEconomyMaxProcurementOrders: 16, livingEconomyMaxProcurementChangesPerReview: 8 }, async market => {
    market.book = { buys: [], sells: [] };
    const state = freshState(10_000_000_000);
    const stations = Array.from({ length: 6 }, (_, i) => baseView(pirate, 60010000 + i, 34));
    await review(state, stations);
    await review(state, stations, NOW + 600_000);
    assert.equal(procurement.getStatus(state).pirateOpenOrders, 4);
    config.livingEconomyMaxProcurementChangesPerReview = 1; // global budget 1, pirate share 1
    market.book = { buys: [], sells: [{ price: anchor * 0.9, source: "player" }] };
    await review(state, stations, NOW + 1_200_000);
    assert.equal(market.calls.filter(c => c.method === "CancelOrder").length, 4,
      "all 4 above-ask pirate bids withdrawn in the same review");
    assert.equal(state.procurement.factions[pirate.factionID].escrowISK, 0, "their escrow is back");
    assert.equal(state.metrics.procurementPirateSafetyReprices, 4);
  });
});
