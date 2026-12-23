"use strict";

// b27 L7 trade wars. Design + review: internal-docs/reviewers/market/DESIGN-b27-L7-trade-wars-20261117.md (section 7).
// Proof rows: L7-1 opens only during a war, in its region, 1 per faction; L7-2 spend never passes the budget, stops at
// the reserve; L7-3 ends on time / war end, own orders cancelled for free; L7-4 restart: no double count; L7-5 OFF.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const policy = require("../src/_secondary/factionMarkets/policy");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProcurementSettlement } = require("../src/space/npc/ambientTraffic/livingProcurementSettlement");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const empires = employers.EMPLOYERS.filter(row => !row.pirate);
const A = empires[0], B = empires.find(row => row.factionID !== A.factionID);
const pirate = employers.EMPLOYERS.find(row => row.pirate);
const REGION = 10000002, SYSTEM = 30000142;
const NOW = 100 * DAY;

const flights = { a1: { homeCorporationID: A.corporationID }, b1: { homeCorporationID: B.corporationID },
  p1: { homeCorporationID: pirate.corporationID } };
const factionOf = flight => employers.getEmployer(flight?.homeCorporationID)?.factionID || 0;
const isEmpire = id => empires.some(row => row.factionID === Number(id));
const fight = (id, atMs, attackers = ["a1"], defenders = ["b1"]) => ({ [id]: { kind: "regional_campaign_engagement",
  attackerFlightIDs: attackers, defenderFlightIDs: defenders, targetSystemID: SYSTEM, startsAtMs: atMs - HOUR, resolvedAtMs: atMs } });
const wars = (encounters, nowMs = NOW) => campaigns.detectWars({ encounters, flights, factionOf, friendly: () => false,
  isEmpire, regionOfSystem: () => REGION, nowMs });

test("L7-1 war detection: 2+ engagements between two empire factions in the window; mixed / pirate / friendly sides skipped", () => {
  let found = wars({ ...fight("e1", NOW - HOUR), ...fight("e2", NOW - 2 * HOUR) });
  assert.equal(found.get(`${A.factionID}:${B.factionID}:${REGION}`).count, 2);
  assert.equal(found.get(`${B.factionID}:${A.factionID}:${REGION}`).count, 2, "both sides see the war");
  found = wars({ ...fight("e1", NOW - HOUR, ["a1", "b1"], ["b1"]), ...fight("e2", NOW - HOUR, ["p1"], ["b1"]) });
  assert.equal(found.size, 0, "a mixed side and a pirate side are skipped");
  assert.equal(campaigns.detectWars({ encounters: fight("e1", NOW - HOUR), flights, factionOf, friendly: () => true,
    isEmpire, regionOfSystem: () => REGION, nowMs: NOW }).size, 0, "friends are never at war");
  found = wars({ ...fight("e1", NOW - 30 * HOUR), ...fight("e2", NOW - 40 * HOUR) });
  assert.equal(found.get(`${A.factionID}:${B.factionID}:${REGION}`).count, 0, "older than 24 h: not counted for opening");
});

function service(root = {}, nowMs = NOW) {
  return campaigns.createTradeWars({ root, nowMs });
}
const basket = [{ typeID: 34, mode: "undercut", enemyAsk: 10 }, { typeID: 35, mode: "premium" }];
const openWith = async (root, { spendable = 1_000_000_00, encounters = { ...fight("e1", NOW - HOUR), ...fight("e2", NOW - 2 * HOUR) }, nowMs = NOW } = {}) =>
  service(root, nowMs).check({ wars: wars(encounters, nowMs), spendableCents: () => spendable, pickBasket: async () => basket });

test("L7-1 opening: in the war's region, at most 1 per faction, budget 2% of spendable; no war -> nothing; global hourly stamp", async () => {
  const root = {};
  const result = await openWith(root);
  assert.equal(result.opened.length, 1, "1 per war pair: the enemy does not mirror an open campaign (design 3b)");
  assert.ok(!Object.values(root.factionMarkets.tradeWars.campaigns).some(c => c.factionID === B.factionID), "no mirror");
  const mine = Object.values(root.factionMarkets.tradeWars.campaigns).find(c => c.factionID === A.factionID);
  assert.equal(mine.regionID, REGION);
  assert.equal(mine.enemyFactionID, B.factionID);
  assert.equal(mine.budgetCents, 2_000_000, "2% of 1,000,000 ISK");
  assert.equal(mine.endsAtMs, NOW + 7 * DAY);
  const again = await openWith(root, { nowMs: NOW + 30 * 60_000 });
  assert.deepEqual(again, { skipped: true }, "one stamp for every shard: once per sim hour");
  await openWith(root, { nowMs: NOW + 2 * HOUR });
  assert.equal(Object.values(root.factionMarkets.tradeWars.campaigns).filter(c => c.factionID === A.factionID).length, 1, "never a second");
  const quiet = {};
  assert.equal((await openWith(quiet, { encounters: {} })).opened.length, 0, "no war, no campaign");
  const broke = {};
  assert.equal((await openWith(broke, { spendable: 0 })).opened.length, 0, "at the emergency reserve: no campaign");
});

test("undercut: 3% under the enemy's lowest ask, floor 50% of the un-marked-down reference, sized to the budget, counted once", async () => {
  const root = {};
  await openWith(root);
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10 });
  assert.equal(quote.reference, 9.7);
  assert.equal(quote.perUnitCents, 230);
  assert.equal(quote.maxUnits, Math.floor(2_000_000 / 230));
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 30, enemyAsk: 10 }).reference, 15, "50% floor");
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: REGION + 1, typeID: 34, baseReference: 12, enemyAsk: 10 }), null, "other region");
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 36, baseReference: 12, enemyAsk: 10 }), null, "not in the basket");
  assert.equal(tw.noteListing(quote.campaignID, "station-sale:1", 230, 100), 23_000);
  assert.equal(tw.noteListing(quote.campaignID, "station-sale:1", 230, 100), 0, "the stage wrapper calls onCreated twice: counted once");
  assert.equal(root.factionMarkets.tradeWars.campaigns[quote.campaignID].spentCents, 23_000);
});

test("L7-2 + must-fix 3: the review lists at the campaign price (buy-back waived, bid floor kept), sized to the budget; markdown skipped", async () => {
  const root = {};
  await openWith(root);
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns).find(c => c.factionID === A.factionID);
  campaign.budgetCents = 50_000; // 500 ISK left
  const rows = [], calls = [];
  const exchange = { list: () => rows, cancel: async () => true, sellToBid: async () => { throw Error("no bid fill"); },
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", tradeID: `station-sale:${rows.length}` };
      rows.push(row); calls.push(input); onCreated?.(row); onCreated?.(row); return row; } };
  const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 12 } };
  const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: good => good?.category === "low_mineral" };
  const account = { factionID: A.factionID, cashISK: 1e9, escrowISK: 0 };
  let markdownAsked = 0;
  const markdown = { reference: () => { markdownAsked++; return 6; }, observe: () => ({}), idleDue: () => false, clear: () => {} };
  const enemyAsk = { order_id: "e1", owner_id: B.corporationID, station_id: 60003761, price: 10, vol_remaining: 100, source: "living_station" };
  const markets = createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, markdown,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [], readBook: async () => ({ sells: [enemyAsk], buys: [] }) });
  await markets.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: 60003760, typeID: 34, quantity: 10 },
    station: { stationID: 60003760, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  assert.equal(markdownAsked, 0, "exactly one of markdown / undercut applies");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].price, 9.7, "under the enemy's 10 ISK ask, below the 12 ISK buy-back floor");
  assert.equal(calls[0].quantity, Math.floor(50_000 / 230), "sized to the budget left");
  assert.equal(calls[0].tradeWarCampaignID, campaign.id);
  assert.ok(campaign.spentCents <= campaign.budgetCents, "never past the budget");
  assert.equal(campaign.spentCents, calls[0].quantity * 230, "counted once although onCreated ran twice");
  // With a deep bid above the campaign price the bid floor still wins (no buy-and-resell).
  const deep = createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [],
    readBook: async () => ({ sells: [enemyAsk], buys: [{ order_id: "b", price: 11, vol_remaining: 1e6, source: "player", station_id: 1 }] }) });
  rows.length = 0; calls.length = 0;
  await deep.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: 60003762, typeID: 34, quantity: 10 },
    station: { stationID: 60003762, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  if (calls.length) assert.ok(calls[0].price >= 11 * policy.BID_FLOOR_MULTIPLIER - 0.01 || calls[0].price >= 11.22);
});

test("premium: +15% capped under the best ask; a fill counts (paid - base) x qty once per receipt (settlement + replay)", async () => {
  const root = {};
  await openWith(root);
  const tw = service(root);
  const quote = tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200 });
  assert.equal(quote.price, 115);
  assert.equal(tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 110 }).price, 107.8, "faucet guard");
  assert.equal(tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 34, price: 100, bestAsk: 200 }), null, "undercut type");
  // Real settlement: the fill and its replay call afterSettle; the receipt id is counted once.
  const order = { orderID: "p1", price: 115, remainingQuantity: 10, tradeWar: quote.tag };
  const state = { procurement: { orders: { p1: order } } };
  const settlement = createProcurementSettlement({ state, checkpoint: () => {}, creditStock: async () => {},
    procurement: { previewFill: () => ({ success: true, quantity: 4, price: 115, spent: 460 }),
      settleFill: () => ({ success: true, quantity: 4 }) },
    afterSettle: (o, id, receipt) => campaigns.forState(root, NOW).noteFill(o, id, receipt.quantity, receipt.price) });
  await settlement.settle({ orderID: "p1", idempotencyKey: "fill-1", quantity: 4, price: 115, nowMs: NOW });
  await settlement.settle({ orderID: "p1", idempotencyKey: "fill-1", quantity: 4, price: 115, nowMs: NOW });
  const campaign = root.factionMarkets.tradeWars.campaigns[quote.tag.campaignID];
  assert.equal(campaign.spentCents, 4 * 1500, "15 ISK premium x 4, once");
});

test("L7-4 restart: spend on durable rows missing from the campaign (meta lagged) is adopted under the same ids, never twice", async () => {
  const root = {};
  await openWith(root);
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns).find(c => c.factionID === A.factionID);
  const trades = [{ kind: "sell", tradeID: "station-sale:9", tradeWarCampaignID: campaign.id, tradeWarPerUnitCents: 200, quantity: 10 }];
  const orders = [{ orderID: "p9", tradeWar: { campaignID: campaign.id, basePrice: 100 },
    fillReceipts: { r1: { state: "settled", quantity: 2, price: 110 }, r2: { state: "prepared", quantity: 1, price: 110 } } }];
  const saved = JSON.parse(JSON.stringify(root)); // the meta row as on disk, before any spend
  const tw = service(root);
  tw.noteListing(campaign.id, "station-sale:9", 200, 10);
  const restarted = service(saved);
  assert.equal(restarted.adopt({ trades, orders }), 2);
  assert.equal(restarted.adopt({ trades, orders }), 0, "a second adoption adds nothing");
  assert.equal(saved.factionMarkets.tradeWars.campaigns[campaign.id].spentCents, 2000 + 2 * 1000);
  assert.equal(service(root).adopt({ trades, orders }), 1, "the live state had the listing; only the fill was missing");
});

test("L7-2/L7-3 closing: budget, time, war end, reserve; a closed campaign cancels its own asks for free and stops pricing", async () => {
  const reasons = {};
  for (const [label, setup, at] of [
    ["BUDGET", c => { c.spentCents = c.budgetCents; }, NOW + 2 * HOUR],
    ["TIME", () => {}, NOW + 7 * DAY + 1],
    ["WAR_ENDED", () => {}, NOW + 49 * HOUR],
  ]) {
    const root = {};
    await openWith(root);
    const campaign = Object.values(root.factionMarkets.tradeWars.campaigns).find(c => c.factionID === A.factionID);
    setup(campaign);
    const cancelled = [];
    await service(root, at).check({ wars: new Map(), spendableCents: () => 1e8, pickBasket: async () => null,
      cancelCampaignOrders: async (c, limit) => { cancelled.push([c.id, limit]); return 0; } });
    reasons[label] = campaign.closeReason;
    assert.equal(campaign.status, "closed");
    assert.ok(cancelled.some(([id]) => id === campaign.id), `${label}: own orders cancelled`);
    assert.equal(service(root, at).undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10 }), null);
    assert.equal(service(root, at).isOpen(campaign.id), false, "premium bids: the procurement review cancels a closed campaign's bids");
  }
  assert.deepEqual(reasons, { BUDGET: "BUDGET", TIME: "TIME", WAR_ENDED: "WAR_ENDED" });
  const root = {};
  await openWith(root);
  await service(root, NOW + 2 * HOUR).check({ wars: wars({ ...fight("e3", NOW + HOUR), ...fight("e4", NOW + HOUR) }, NOW + 2 * HOUR),
    spendableCents: () => 0, pickBasket: async () => null });
  assert.ok(Object.values(root.factionMarkets.tradeWars.campaigns).every(c => c.closeReason === "RESERVE"), "stops at the reserve");
});

test("L7-5 OFF: the hooks see nothing (no state, none created), the stage parks the state once (1.0.2 MK-3: kept, not dropped) and reads nothing else", async () => {
  assert.equal(campaigns.forState({}, NOW), null);
  const root = {};
  assert.equal(campaigns.forState(root, NOW)?.noteFill({ tradeWar: { campaignID: "x" } }, "r", 1, 1) ?? 0, 0);
  assert.equal(root.factionMarkets, undefined, "no state created by a hook");
  const state = { factionMarkets: { tradeWars: { campaigns: {} } } };
  const touched = [];
  let dirty = 0;
  const port = { runtimeState: state, tradeWarsEnabled: () => false, markEconomyMetaDirty: () => { dirty++; } };
  const proxy = new Proxy(port, { get: (target, name) => { touched.push(name); return target[name]; } });
  await stage.run({ port: proxy, livingState: {}, nowMs: NOW });
  await stage.run({ port: proxy, livingState: {}, nowMs: NOW });
  assert.equal(state.factionMarkets.tradeWars.paused, true, "parked, campaigns kept");
  assert.deepEqual(state.factionMarkets.tradeWars.campaigns, {});
  assert.equal(campaigns.forState(state, NOW), null, "the hooks see nothing while parked");
  assert.equal(dirty, 1, "parked once");
  assert.ok(touched.every(name => ["tradeWarsEnabled", "runtimeState", "markEconomyMetaDirty"].includes(name)));
  assert.equal(stage.order, 211);
});

test("ruling 17 Nov: a pirate faction gets no L7 campaign and no L7 premium (empire vs empire only)", async () => {
  const root = {};
  const encounters = { ...fight("p1", NOW - HOUR, ["p1"], ["b1"]), ...fight("p2", NOW - 2 * HOUR, ["p1"], ["b1"]),
    ...fight("p3", NOW - 3 * HOUR, ["b1"], ["p1"]) };
  const result = await openWith(root, { encounters });
  assert.equal(result.opened.length, 0, "pirate vs empire fighting opens no campaign for either side");
  const tw = service(root);
  assert.equal(tw.premium({ factionID: pirate.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200 }), null);
  assert.equal(tw.undercut({ factionID: pirate.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10 }), null);
  // The procurement hook itself is guarded too: it never asks for a premium on a pirate candidate.
  const source = require("node:fs").readFileSync(require.resolve("../src/space/npc/ambientTraffic/livingEconomyProcurement"), "utf8");
  assert.match(source, /tradeWars && !candidate\.pirate \? tradeWars\.premium\(/);
});

test("review must-fix: an existing untagged bid never takes the premium price in place - a reprice cancels it", async () => {
  const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
  const order = { orderID: "o1", price: 100, remainingQuantity: 10, state: "open" };
  const cancels = [];
  const journal = { cancel: async (row) => { cancels.push(row.orderID); return true; } };
  const economyState = { metrics: { procurementOrdersCancelled: 0 } };
  const result = await procurement._testing.repriceOrder(economyState, order, 115, NOW, null, {}, journal);
  assert.equal(result, true);
  assert.deepEqual(cancels, ["o1"], "cancelled, to be replaced by a tagged placeOrder on a later review");
  assert.equal(order.price, 100, "the price is never changed in place");
  assert.equal(order.tradeWar, undefined);
});

test("review must-fix (coordinator): an existing bid in the basket is tagged before any reprice; its fills count once", async () => {
  const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
  const root = {};
  await openWith(root);
  const tw = service(root);
  const premium = tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200 });
  const existing = { orderID: "old", price: 115, remainingQuantity: 10, state: "open" }; // untagged, at a premium price
  assert.equal(procurement._testing.tagExistingForTradeWar(existing, premium), true);
  assert.deepEqual(existing.tradeWar, premium.tag);
  assert.equal(procurement._testing.tagExistingForTradeWar(existing, { tag: { campaignID: "other", basePrice: 1 } }), false,
    "a tag already there stays");
  assert.equal(procurement._testing.tagExistingForTradeWar({ orderID: "x" }, null), false, "no campaign: nothing");
  const campaign = root.factionMarkets.tradeWars.campaigns[premium.tag.campaignID];
  assert.equal(tw.noteFill(existing, "r1", 3, 115), 4500);
  assert.equal(tw.noteFill(existing, "r1", 3, 115), 0, "once per receipt id");
  assert.equal(tw.noteFill(existing, "r2", 3, 90), 0, "a fill below the base price counts 0");
  assert.equal(campaign.spentCents, 4500);
  // Restart-safe: the tag lives on the order record; adoption recounts the same ids only.
  const saved = JSON.parse(JSON.stringify(root));
  saved.factionMarkets.tradeWars.campaigns[premium.tag.campaignID].counted = {};
  saved.factionMarkets.tradeWars.campaigns[premium.tag.campaignID].spentCents = 0;
  existing.fillReceipts = { r1: { state: "settled", quantity: 3, price: 115 } };
  service(saved).adopt({ orders: [existing] });
  assert.equal(saved.factionMarkets.tradeWars.campaigns[premium.tag.campaignID].spentCents, 4500);
});
