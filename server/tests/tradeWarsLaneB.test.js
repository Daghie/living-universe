"use strict";

// Market lane B (7 Dec 2026, owner item 3): economic casus belli, cold start, two campaigns, basket growth,
// spend on SOLD units, the phantom bid floor, war order caps and the owner's pool order.
// Every row below is written to fail on c5c8a9344 (the widened engine/functions do not exist there except the
// legacy ones; the RED notes say which assertion catches it).

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");
const worldData = require("../src/space/worldData");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const config = require("../src/config");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const empires = employers.EMPLOYERS.filter(row => !row.pirate);
// EMPLOYERS holds several corporations per empire: pick distinct FACTIONS, not adjacent rows.
const A = empires[0];
const B = empires.find(row => row.factionID !== A.factionID);
const C = empires.find(row => row.factionID !== A.factionID && row.factionID !== B.factionID);
const REGION = 10000002, REGION2 = 10000043;
const NOW = 100 * DAY;
const basket = [{ typeID: 34, mode: "undercut", enemyAsk: 10 }, { typeID: 35, mode: "premium" }];

const modesOn = { spendOnSold: true, warLanes: true, growth: true, twoCampaigns: true, bidFloor: true };
function service(root = {}, nowMs = NOW) {
  return campaigns.createTradeWars({ root, nowMs });
}
async function openWith(root, { spendable = 1_000_000_00, warList = [], nowMs = NOW, modes = modesOn,
  coldStartCandidates = null, worldAgeMs = 0, growBasket = null, cancelCampaignOrders = async () => 0,
  // A fresh array per campaign: the same rows in two baskets made growth in one campaign show in the other.
  pickBasket = async () => basket.map(row => ({ ...row })) } = {}) {
  const wars = new Map(warList.map(war => [`${war.factionID}:${war.enemyFactionID}:${war.regionID}`, war]));
  return service(root, nowMs).check({ wars, spendableCents: () => spendable, pickBasket, growBasket,
    modes, coldStartCandidates, worldAgeMs, cancelCampaignOrders });
}
const war = (factionID, enemyFactionID, regionID = REGION, count = 2, lastAtMs = NOW) =>
  ({ factionID, enemyFactionID, regionID, count, lastAtMs });

test("LB-1 economic casus belli: 8 goods undercut 3% (or 8 procurement lines won) at two hourly checks open a war", () => {
  const regionOf = () => REGION;
  const corpA = A.corporationID, corpB = B.corporationID;
  const askRow = (corporationID, typeID, price) => ({ kind: "sell", corporationID, stationID: 60003760, typeID, price, status: "open" });
  const trades = [];
  for (let i = 0; i < 8; i += 1) {
    trades.push(askRow(corpA, 900 + i, 100));
    trades.push(askRow(corpB, 900 + i, 97));      // exactly the 3% undercut
  }
  trades.push(askRow(corpB, 950, 100), askRow(corpA, 950, 99)); // 1%: not counted
  const pairs = campaigns.economicSignals({ trades, orders: [], factionOf: corp => employers.getEmployer(corp)?.factionID,
    regionOfStation: regionOf, isEmpire: id => empires.some(row => row.factionID === Number(id)), friendly: () => false });
  const ab = pairs.find(pair => pair.factionID === A.factionID && pair.enemyFactionID === B.factionID);
  assert.ok(ab, "the pair is read from the market rows");
  assert.equal(ab.goods, 8, "8 goods undercut by 3%; the 1% good is not one");
  const root = {};
  const state = campaigns.stateOf(root);
  assert.equal(campaigns.applyEconomicTension({ state, signals: [ab], nowMs: NOW }).size, 0, "one check is not a war");
  const fired = campaigns.applyEconomicTension({ state, signals: [ab], nowMs: NOW + HOUR });
  const entry = fired.get(`${A.factionID}:${B.factionID}:${REGION}`);
  assert.ok(entry, "the second check within 24 h is a war");
  assert.equal(entry.count, 2);
  assert.equal(campaigns.applyEconomicTension({ state, signals: [ab], nowMs: NOW + 26 * HOUR }).size, 0,
    "checks older than the window no longer count");
  // Procurement lines: B bids on 8 types where A does not bid at all.
  const orders = [];
  for (let i = 0; i < 8; i += 1) {
    orders.push({ state: "open", corporationID: corpB, stationID: 60003760, typeID: 960 + i, remainingQuantity: 1, price: 10 });
  }
  const stations = [{ factionID: A.factionID, stationID: 60003760 }, { factionID: B.factionID, stationID: 60003760 }];
  const procurementPairs = campaigns.economicSignals({ trades: [], orders,
    factionOf: corp => employers.getEmployer(corp)?.factionID, regionOfStation: regionOf,
    isEmpire: id => empires.some(row => row.factionID === Number(id)), friendly: () => false, stations });
  const won = procurementPairs.find(pair => pair.factionID === A.factionID && pair.enemyFactionID === B.factionID);
  assert.equal(won.procurementWins, 8, "8 procurement lines won by the enemy");
});

test("LB-2 cold start: a world past 12 h with no war opens the strongest candidate once, then never by cold start again", async () => {
  const root = {};
  const candidate = [{ factionID: A.factionID, enemyFactionID: B.factionID, regionID: REGION }];
  const tooYoung = await openWith(root, { coldStartCandidates: candidate, worldAgeMs: 6 * HOUR });
  assert.equal(tooYoung.opened.length, 0, "not before 12 game hours");
  const first = await openWith(root, { coldStartCandidates: candidate, worldAgeMs: 13 * HOUR, nowMs: NOW + HOUR });
  assert.equal(first.opened.length, 1, "cold start opened the first campaign");
  assert.ok(first.coldStarted, "the result names the cold-start campaign");
  assert.equal(first.opened[0].modes.spendOnSold, true, "the campaign recorded its modes");
  const campaign = first.opened[0];
  campaign.status = "closed"; campaign.closeReason = "TIME"; campaign.closedAtMs = NOW + HOUR;
  const again = await openWith(root, { coldStartCandidates: candidate, worldAgeMs: 20 * HOUR, nowMs: NOW + 3 * HOUR });
  assert.equal(again.coldStarted, null, "the cold start is spent for the world");
  assert.equal(Object.values(root.factionMarkets.tradeWars.campaigns).filter(c => c.id !== campaign.id).length, 0);
});

test("LB-3 two campaigns per faction and basket growth in the owner's pool order", async () => {
  const root = {};
  const result = await openWith(root, { warList: [war(A.factionID, B.factionID, REGION), war(A.factionID, C.factionID, REGION2)] });
  assert.equal(result.opened.length, 2, "two campaigns against two enemies");
  assert.deepEqual(result.opened.map(c => c.factionID), [A.factionID, A.factionID]);
  const grew = [];
  const grown = await openWith(root, { nowMs: NOW + DAY + 2 * HOUR, warList: [],
    growBasket: async campaign => { grew.push(campaign.id); return [{ typeID: 700, mode: "undercut", enemyAsk: 5 }]; } });
  assert.equal(grew.length, 2, "both campaigns grow at +1 day");
  assert.equal(grown.grown.length, 2);
  for (const campaign of result.opened) assert.equal(campaign.basket.length, 3, "20 -> 21 (the test returns one row)");
  assert.ok(result.opened[0].nextGrowAtMs > NOW + DAY, "the next tranche waits another day");
  // Owner pool order: ammo, modules, drones, gas, ice, minerals, PI, salvage, ships.
  const rank = campaigns.categoryRank;
  assert.ok(rank("ammo") < rank("combat_module") && rank("combat_module") < rank("drone"));
  assert.ok(rank("drone") < rank("raw_gas") && rank("raw_gas") < rank("ice_product"));
  assert.ok(rank("ice_product") < rank("low_mineral") && rank("low_mineral") < rank("planetary"));
  assert.ok(rank("planetary") < rank("salvage") && rank("salvage") < rank("ship"));
});

test("LB-4 spend on SOLD units: listing counts nothing, the sold delta counts once, restart adopts the same id", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  assert.equal(quote.reference, 9.7);
  assert.equal(tw.noteListing(quote.campaignID, "sale:1", quote.perUnitCents, 100), 0, "no spend at listing");
  const saved = JSON.parse(JSON.stringify(root));   // what the campaign row held before the sales scan
  const trade = { kind: "sell", tradeID: "sale:1", tradeWarCampaignID: campaign.id, tradeWarPerUnitCents: 230,
    quantity: 100, vol_remaining: 60 };
  assert.equal(tw.settleSales([trade]), 40, "40 of 100 sold");
  assert.equal(campaign.spentCents, 40 * 230, "the given-up value on the SOLD units");
  assert.equal(tw.settleSales([trade]), 0, "a repeated scan adds nothing");
  assert.equal(service(saved).adopt({ trades: [trade] }), 1, "a restart adopts the same sold quantity once");
  assert.equal(saved.factionMarkets.tradeWars.campaigns[campaign.id].spentCents, 40 * 230);
  assert.equal(saved.factionMarkets.tradeWars.campaigns[campaign.id].sold["sale:1"], 40);
  const trade2 = { ...trade, tradeID: "sale:2", quantity: 10, vol_remaining: 10 };
  assert.equal(tw.settleSales([trade2]), 0, "an unsold line spends nothing");
});

test("LB-5 phantom bid floor: a war ask never sits under the best regional bid (phantom included) x 1.02", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const tw = service(root);
  // 50% of the 12 reference is 6; the enemy ask 10 gives 9.7; a phantom bid at 9.8 lifts it to 10.0.
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 9.8 }).reference, 10);
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 12.5 }), null,
    "a bid at/above the reference leaves nothing to give up: no war ask");
  const source = require("node:fs").readFileSync(require.resolve("../src/_secondary/factionMarkets/campaigns"), "utf8");
  assert.match(source, /vol_remaining/, "bestRegionalBid counts every buy row with volume, phantom included");
});

test("LB-6 war order lanes: war asks list beside the normal sell cap up to 120 per campaign; premium bids stop at 120", async () => {
  const root = {};
  const result = await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = result.opened[0];
  campaign.budgetCents = 100_000_000;
  const rows = [], calls = [];
  const exchange = { list: () => rows, cancel: async () => true, sellToBid: async () => { throw Error("no bid fill"); },
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", tradeID: `station-sale:${rows.length}` };
      rows.push(row); calls.push(input); onCreated?.(row); return row; } };
  const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 12 } };
  const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: good => good?.category === "low_mineral" };
  const account = { factionID: A.factionID, cashISK: 1e9, escrowISK: 0 };
  // The enemy's faction ask the war line undercuts (10 ISK against the 12 ISK reference).
  const enemyAskRow = { order_id: "e1", owner_id: B.corporationID, station_id: 60003761, price: 10, vol_remaining: 100, source: "living_station" };
  const markets = createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [], readBook: async () => ({ sells: [enemyAskRow], buys: [] }) });
  const review = () => markets.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: 60003760, typeID: 34, quantity: 10 },
    station: { stationID: 60003760, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  // 128 normal asks: the normal cap is full, but a war ask of a war-lane campaign still lists.
  for (let i = 0; i < 128; i += 1) {
    rows.push({ kind: "sell", status: "open", corporationID: A.corporationID, stationID: 60003760, typeID: 2000 + i, price: 5, tradeID: `normal:${i}` });
  }
  await review();
  assert.equal(calls.length, 1, "war ask listed beside the normal cap");
  assert.equal(calls[0].tradeWarCampaignID, campaign.id);
  assert.equal(calls[0].stationID, 60003760, "lane D OFF (shipped default): the war ask stays at today's station");
  // 120 war asks of the campaign: its own cap is full.
  rows.length = 0; calls.length = 0;
  for (let i = 0; i < 120; i += 1) {
    rows.push({ kind: "sell", status: "open", corporationID: A.corporationID, stationID: 60003760, typeID: 3000 + i, price: 5,
      tradeID: `war:${i}`, tradeWarCampaignID: campaign.id });
  }
  await review();
  assert.equal(calls.length, 0, "no 121st war ask");
  // A legacy campaign's war ask stays inside the normal cap.
  campaign.modes = undefined;
  rows.length = 0; calls.length = 0;
  for (let i = 0; i < 128; i += 1) {
    rows.push({ kind: "sell", status: "open", corporationID: A.corporationID, stationID: 60003760, typeID: 4000 + i, price: 5, tradeID: `plain:${i}` });
  }
  const legacy = createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [], readBook: async () => ({ sells: [enemyAskRow], buys: [] }) });
  await legacy.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: 60003760, typeID: 34, quantity: 10 },
    station: { stationID: 60003760, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  assert.equal(calls.length, 0, "legacy campaign: normal cap applies");
  // Premium bids: 119 open war bids leave room, 120 do not.
  campaign.modes = { ...modesOn };
  const tw = service(root);
  const quote = tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200, openBids: () => 119 });
  assert.ok(quote, "room for one more war bid");
  assert.equal(tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200, openBids: () => 120 }), null,
    "the 121st war bid is refused");
});

test("LB-7 lane D: a war ask follows sellStationFor - OFF at today's station, ON only at the sell point", async () => {
  const root = {};
  const result = await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = result.opened[0];
  campaign.budgetCents = 100_000_000;
  const rows = [], calls = [];
  const exchange = { list: () => rows, cancel: async () => true, sellToBid: async () => { throw Error("no bid fill"); },
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", tradeID: `station-sale:${rows.length}` };
      rows.push(row); calls.push(input); onCreated?.(row); return row; } };
  const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 12 } };
  const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: good => good?.category === "low_mineral" };
  const account = { factionID: A.factionID, cashISK: 1e9, escrowISK: 0 };
  const enemyAskRow = { order_id: "e1", owner_id: B.corporationID, station_id: 60003761, price: 10, vol_remaining: 100, source: "living_station" };
  // A fresh markets index per phase: the OFF ask stays in the first instance's internal index, so re-reviewing the
  // same instance would take the existing-ask path (the R5 red); the ON phase starts from an empty exchange to
  // prove the LISTING path, which is the wiring this row owns.
  const newMarkets = () => createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [], readBook: async () => ({ sells: [enemyAskRow], buys: [] }) });
  const reviewAt = (markets, stationID) => markets.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID, typeID: 34, quantity: 10 },
    station: { stationID, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  // OFF (the shipped default): the real sellPoints module answers the caller's own station.
  await reviewAt(newMarkets(), 60003760);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stationID, 60003760);
  assert.equal(calls[0].tradeWarCampaignID, campaign.id, "OFF: today's station keeps the war ask");
  // ON: lane D designates another station as the faction's sell point. The home review lists only its normal
  // surplus ask; the war ask waits for the sell point's own review and lists there. The frozen module is
  // stubbed because the shipped sell points are pirate-only while wars are empire-only; lane D's own test
  // proves the real point pick (OFF = today's station is the row above).
  const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");
  const original = sellPoints.sellStationFor;
  sellPoints.sellStationFor = () => 60009999;
  try {
    rows.length = 0; calls.length = 0;
    const on = newMarkets();
    await reviewAt(on, 60003760);
    assert.equal(calls.length, 1, "the home station still lists its normal surplus ask");
    assert.equal(calls[0].tradeWarCampaignID, undefined, "but no WAR ask away from the sell point");
    calls.length = 0;
    await reviewAt(on, 60009999);
    assert.equal(calls.length, 1, "the sell point's review lists the war ask");
    assert.equal(calls[0].stationID, 60009999);
    assert.equal(calls[0].tradeWarCampaignID, campaign.id);
  } finally { sellPoints.sellStationFor = original; }
});

// ---- Coord FINAL 8 Dec (RV-markets-B R1-R5/G1): each row is RED on 443f248a5 and GREEN on the fix. ----

test("LB-8 adopt (R1): a settled premium fill whose receipt id carries ':' is counted once, not once per hourly run", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  campaign.modes = undefined; // a legacy b27 campaign: R1 hit the legacy path too
  const order = { orderID: "p9", tradeWar: { campaignID: campaign.id, basePrice: 100 },
    fillReceipts: { "market:seed-fill:ns:7:npc-settlement": { state: "settled", quantity: 4, price: 115 } } };
  assert.equal(service(root).adopt({ trades: [], orders: [order] }), 1, "the settled fill is adopted once");
  assert.equal(campaign.spentCents, 6000, "extra = (115.00 - 100.00) x 4 = 60.00 ISK");
  assert.equal(service(root).adopt({ trades: [], orders: [order] }), 0, "the next hourly adopt does not recount it");
  assert.equal(campaign.spentCents, 6000, "spent is unchanged by the replay");
});

test("LB-9 budget cap (R2/R2b): live war asks share the 2% budget; a closed ask frees it; a sale after close counts", async () => {
  const root = {};
  // Two UNDERCUT lines: the default test basket has one undercut + one premium, so the second ask needs its own line.
  const twoUndercuts = async () => [{ typeID: 34, mode: "undercut", enemyAsk: 10 },
    { typeID: 35, mode: "undercut", enemyAsk: 10 }];
  await openWith(root, { warList: [war(A.factionID, B.factionID)], pickBasket: twoUndercuts });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  campaign.budgetCents = 2_000_000;
  const tw = service(root);
  const quote = typeID => tw.undercut({ factionID: A.factionID, regionID: REGION, typeID, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  const q1 = quote(34);
  const half = Math.floor(q1.maxUnits / 2);
  assert.equal(tw.noteListing(q1.campaignID, "ask-1", q1.perUnitCents, half), 0, "still no spend at listing");
  const q2 = quote(35);
  assert.ok(q2 && q2.maxUnits > 0, "a second ask still sees room");
  assert.ok(q2.maxUnits < q1.maxUnits, "the first ask's reservation shrinks the second ask's room");
  tw.noteListing(q2.campaignID, "ask-2", q2.perUnitCents, q2.maxUnits);
  const soldRow = (tradeID, units) => ({ kind: "sell", tradeID, tradeWarCampaignID: campaign.id,
    tradeWarPerUnitCents: q1.perUnitCents, quantity: units, vol_remaining: 0 });
  tw.settleSales([soldRow("ask-1", half), soldRow("ask-2", q2.maxUnits)]);
  assert.ok(campaign.spentCents > 0, "both asks sold");
  assert.ok(campaign.spentCents <= campaign.budgetCents, `spent ${campaign.spentCents} <= budget ${campaign.budgetCents}`);
  // A sale that settles on its ask after the campaign closed is counted (the same budget undercount).
  const root2 = {};
  await openWith(root2, { warList: [war(A.factionID, B.factionID)] });
  const late = Object.values(root2.factionMarkets.tradeWars.campaigns)[0];
  const tw2 = service(root2);
  const q = tw2.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw2.noteListing(q.campaignID, "ask-late", q.perUnitCents, 10);
  late.status = "closed";
  assert.equal(tw2.settleSales([{ kind: "sell", tradeID: "ask-late", tradeWarCampaignID: late.id,
    tradeWarPerUnitCents: q.perUnitCents, quantity: 10, vol_remaining: 0 }]), 10, "a sale after the campaign closed counts");
  // R2b: a cancelled ask releases its reservation at the next adopt even while its durable row is retained
  // (seven-day retention; waiting for the row to vanish starved the war lane).
  const root3 = {};
  await openWith(root3, { warList: [war(A.factionID, B.factionID)], pickBasket: twoUndercuts });
  const cancelledCampaign = Object.values(root3.factionMarkets.tradeWars.campaigns)[0];
  cancelledCampaign.budgetCents = 2_000_000;
  const tw3 = service(root3);
  const qc = tw3.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw3.noteListing(qc.campaignID, "ask-cancel", qc.perUnitCents, qc.maxUnits);
  assert.equal(tw3.undercut({ factionID: A.factionID, regionID: REGION, typeID: 35, baseReference: 12, enemyAsk: 10, bestBid: 0 }), null,
    "the listed ask reserves the whole budget");
  service(root3).adopt({ trades: [{ kind: "sell", tradeID: "ask-cancel", status: "cancelled",
    tradeWarCampaignID: cancelledCampaign.id, tradeWarPerUnitCents: qc.perUnitCents, quantity: qc.maxUnits,
    vol_remaining: qc.maxUnits }], orders: [] });
  const freed = service(root3).undercut({ factionID: A.factionID, regionID: REGION, typeID: 35, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  assert.ok(freed && freed.maxUnits > 0, "the cancelled ask released its reservation");
});

test("LB-13 R2b reprice: the replaced ask's reservation goes with its close; the new ask keeps its own", async () => {
  const twoUndercuts = async () => [{ typeID: 34, mode: "undercut", enemyAsk: 10 },
    { typeID: 35, mode: "undercut", enemyAsk: 10 }];
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)], pickBasket: twoUndercuts });
  const repriced = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  repriced.budgetCents = 2_000_000;
  const tw = service(root);
  const qr = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(qr.campaignID, "ask-old", qr.perUnitCents, Math.floor(qr.maxUnits / 2));
  const qn = service(root).undercut({ factionID: A.factionID, regionID: REGION, typeID: 35, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(qn.campaignID, "ask-new", qn.perUnitCents, qn.maxUnits);
  // The reprice cancelled the old ask (its row is retained as "cancelled") and listed the new ask.
  service(root).adopt({ trades: [
    { kind: "sell", tradeID: "ask-old", status: "cancelled", tradeWarCampaignID: repriced.id,
      tradeWarPerUnitCents: qr.perUnitCents, quantity: Math.floor(qr.maxUnits / 2), vol_remaining: Math.floor(qr.maxUnits / 2) },
    { kind: "sell", tradeID: "ask-new", status: "open", tradeWarCampaignID: repriced.id,
      tradeWarPerUnitCents: qn.perUnitCents, quantity: qn.maxUnits, vol_remaining: qn.maxUnits }], orders: [] });
  assert.deepEqual(Object.keys(repriced.reserved || {}), ["ask-new"], "only the live ask keeps a reservation");
});

test("LB-10 war-basket bids (R3): a fresh candidate places through the placement path with the normal order cap full", async () => {
  const owner = EMPLOYERS.find(entry => entry.specialty === "industry");
  const other = EMPLOYERS.find(entry => entry.factionID !== owner.factionID);
  const nowMs = 1_800_000_000_000;
  const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { 34: 50_000_000 }, quantities: { 34: 50_000_000 } }] }] };
  const view = stationView(base, policy), tritanium = catalog.getGood(34);
  const account = { factionID: owner.factionID, cashISK: 10_000_000_000, escrowISK: 0, createdAtMs: nowMs,
    updatedAtMs: nowMs, lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: nowMs, baseline: { cashCents: 10_000_000_000 * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: nowMs, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
  const state = { metrics: {},
    factionMarkets: { tradeWars: { campaigns: { c1: { id: "c1", factionID: owner.factionID,
      enemyFactionID: other.factionID, regionID: base.regionID, status: "open", budgetCents: 1_000_000_000,
      spentCents: 0, counted: {}, sold: {}, basket: [{ typeID: 34, mode: "premium" }],
      modes: { warLanes: true, spendOnSold: true, unboundedCounted: true } } } } },
    procurement: { corporations: {}, factions: { [owner.factionID]: account }, factionInitialFundingAllowed: false,
      // One committed order at a station OUTSIDE this shard fills the normal cap without being reconciled/cancelled.
      orders: { filler: { orderID: "filler", state: "open", stationID: 60099999, typeID: 9999,
        corporationID: owner.corporationID, remainingQuantity: 10, enteredQuantity: 10, price: 1 } } } };
  const placed = [];
  const originalCall = marketDaemonClient.call;
  const originalGoods = catalog.PROCUREMENT_INPUT_GOODS;
  const originalMax = config.livingEconomyMaxProcurementOrders;
  marketDaemonClient.call = async (method, input) => {
    if (method === "GetOrders") return { buys: [{ source: "player", price: tritanium.priceAnchor * 50 }], sells: [] };
    if (method === "PlaceOrder") { placed.push(input); return { order_id: "101" }; }
    throw Error(`unexpected market call ${method}`);
  };
  catalog.PROCUREMENT_INPUT_GOODS = [tritanium];
  config.livingEconomyMaxProcurementOrders = 1; // exactly one committed order fills the cap: slots = 0
  try {
    await procurement.review(state, new Map(), () => ({ quantity: 0 }), () => {}, nowMs, {
      stations: [view], forceReview: true, checkpoint() {},
      reportFailure(_state, _item, error) { throw error; },
      priorityRequirements: [{ stationID: view.stationID, corporationID: owner.corporationID, typeID: 34,
        remainingQuantity: 1_000_000, demandCreatedAtMs: nowMs - 100 * 3_600_000 }] });
  } finally {
    marketDaemonClient.call = originalCall;
    catalog.PROCUREMENT_INPUT_GOODS = originalGoods;
    config.livingEconomyMaxProcurementOrders = originalMax;
  }
  assert.equal(placed.length, 1, "the war-basket candidate placed although the normal order cap is full");
  const warOrder = Object.values(state.procurement.orders).find(order => order.tradeWar);
  assert.ok(warOrder, "the placed bid carries the campaign tag");
  assert.equal(warOrder.tradeWar.campaignID, "c1");
});

test("LB-11 b27 basket order (R4): all switches off picks undercut by enemy ask, not by category rank", async () => {
  const { areFriendly } = require("../src/space/npc/governance/factionFriendship");
  const ENEMY = empires.find(row => row.factionID !== A.factionID && !areFriendly(A.factionID, row.factionID));
  const SYSTEM = 30000142, OWN_ST = 60003760, EN_ST = 60003761;
  const goods = { 34: { typeID: 34, name: "Ammo good", category: "ammo", priceAnchor: 12 },
    35: { typeID: 35, name: "Mineral good", category: "low_mineral", priceAnchor: 12 },
    36: { typeID: 36, name: "Drone good", category: "drone", priceAnchor: 12 } };
  // Enemy asks: mineral 7 (rank 5), drone 8 (rank 2), ammo 9 (rank 0). b27 order = 35, 36, 34; pool order = 34, 36, 35.
  const trades = [
    { tradeID: "s1", kind: "sell", status: "open", corporationID: ENEMY.corporationID, stationID: EN_ST, typeID: 35, price: 7, quantity: 100 },
    { tradeID: "s2", kind: "sell", status: "open", corporationID: ENEMY.corporationID, stationID: EN_ST, typeID: 36, price: 8, quantity: 100 },
    { tradeID: "s3", kind: "sell", status: "open", corporationID: ENEMY.corporationID, stationID: EN_ST, typeID: 34, price: 9, quantity: 100 }];
  const stations = [{ stationID: OWN_ST, factionID: A.factionID, solarSystemID: SYSTEM, regionID: REGION },
    { stationID: EN_ST, factionID: ENEMY.factionID, solarSystemID: SYSTEM, regionID: REGION }];
  const portFor = state => ({ runtimeState: state, tradeWarsEnabled: () => true, markEconomyMetaDirty: () => {},
    getStationExchange: () => ({ list: () => trades, cancel: async () => {} }),
    accountFor: () => ({ cashISK: 1_000_000_000 }),
    getCorporationStockLedger: () => ({ factionResources: { available: () => 500 } }),
    catalog: { STATIONS: stations, getStation: id => stations.find(row => Number(row.stationID) === Number(id)) || null,
      getGood: id => goods[id] } });
  const flight = (id, atMs, attackers = ["a1"], defenders = ["b1"]) => ({ [id]: {
    kind: "regional_campaign_engagement", attackerFlightIDs: attackers, defenderFlightIDs: defenders,
    targetSystemID: SYSTEM, startsAtMs: atMs - HOUR, resolvedAtMs: atMs } });
  const livingState = { encounters: { ...flight("e1", NOW - HOUR), ...flight("e2", NOW - 2 * HOUR) },
    flights: { a1: { homeCorporationID: A.corporationID }, b1: { homeCorporationID: ENEMY.corporationID } } };
  const originalSystem = worldData.getSolarSystemByID;
  worldData.getSolarSystemByID = id => Number(id) === SYSTEM ? { solarSystemID: SYSTEM, regionID: REGION } : originalSystem(id);
  const logger = require("../src/utils/logger"), originalInfo = logger.info;
  logger.info = () => {};
  try {
    const state = {};
    await stage.run({ port: portFor(state), livingState, nowMs: NOW });
    const campaign = Object.values(state.factionMarkets.tradeWars.campaigns)[0];
    assert.ok(campaign, "a war opened a campaign");
    assert.deepEqual(campaign.basket.map(row => row.typeID), [35, 36, 34],
      "b27 order: enemy ask 7, 8, 9 (the category rank would give 34, 36, 35)");
    // The widened basket keeps the owner's pool order (ammo, drone, mineral).
    const wideState = {};
    await stage.run({ port: { ...portFor(wideState), tradeWarOrderLanesEnabled: () => true }, livingState, nowMs: NOW });
    const wide = Object.values(wideState.factionMarkets.tradeWars.campaigns)[0];
    assert.deepEqual(wide.basket.map(row => row.typeID).slice(0, 3), [34, 36, 35], "pool order on the widened basket");
  } finally {
    worldData.getSolarSystemByID = originalSystem;
    logger.info = originalInfo;
  }
});

test("LB-12 diag (G1): with every lane switch off the [TradeWars] diag line is b27's; a lane adds the counters", async () => {
  const logger = require("../src/utils/logger"), originalInfo = logger.info;
  const diagOf = async extra => {
    const logs = [];
    logger.info = line => { logs.push(String(line)); };
    try {
      const state = {};
      await stage.run({ port: { runtimeState: state, tradeWarsEnabled: () => true, markEconomyMetaDirty: () => {},
        getStationExchange: () => ({ list: () => [], cancel: async () => {} }),
        accountFor: () => ({ cashISK: 1_000_000_000 }),
        getCorporationStockLedger: () => ({ factionResources: { available: () => 0 } }),
        catalog: { STATIONS: [], getStation: () => null }, ...extra },
      livingState: { encounters: {}, flights: {} }, nowMs: NOW });
    } finally { logger.info = originalInfo; }
    return logs.filter(line => line.startsWith("[TradeWars] diag")).at(-1);
  };
  try {
    const off = await diagOf({});
    assert.match(off, /skippedHighsec=\d+$/, "all switches off: the b27 line, no lane-B counters");
    const on = await diagOf({ tradeWarOrderLanesEnabled: () => true });
    assert.match(on, / economicSignals=\d+ economicWars=\d+$/, "a lane switch adds the counters");
  } finally { logger.info = originalInfo; }
});
// ---- Root fix 8 Dec (coord): ONE war-budget ledger per faction; premium holds; F3 own-reservation ----
// Each row is RED on 368f39113 (product 0e4247ceb) and GREEN on the ledger fix.

test("LB-14 ledger F1 placement: a premium bid holds its premium; with no room in the faction chest it is not placed", async () => {
  const owner = EMPLOYERS.find(entry => entry.specialty === "industry");
  const other = EMPLOYERS.find(entry => entry.factionID !== owner.factionID);
  const nowMs = 1_800_000_000_000;
  const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { 34: 50_000_000 }, quantities: { 34: 50_000_000 } }] }] };
  const view = stationView(base, policy), tritanium = catalog.getGood(34);
  const account = () => ({ factionID: owner.factionID, cashISK: 10_000_000_000, escrowISK: 0, createdAtMs: nowMs,
    updatedAtMs: nowMs, lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: nowMs, baseline: { cashCents: 10_000_000_000 * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: nowMs, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } });
  const campaign = budgetCents => ({ id: "c1", factionID: owner.factionID, enemyFactionID: other.factionID,
    regionID: base.regionID, status: "open", budgetCents, spentCents: 0, counted: {}, sold: {},
    basket: [{ typeID: 34, mode: "premium" }], modes: { warLanes: true, spendOnSold: true, unboundedCounted: true } });
  const originalCall = marketDaemonClient.call;
  const originalGoods = catalog.PROCUREMENT_INPUT_GOODS;
  const originalMax = config.livingEconomyMaxProcurementOrders;
  marketDaemonClient.call = async (method) => {
    if (method === "GetOrders") return { buys: [{ source: "player", price: tritanium.priceAnchor * 50 }], sells: [] };
    if (method === "PlaceOrder") return { order_id: "101" };
    throw Error(`unexpected market call ${method}`);
  };
  catalog.PROCUREMENT_INPUT_GOODS = [tritanium];
  config.livingEconomyMaxProcurementOrders = 1; // the normal order cap is full: only the war lane can place
  const runReview = async budgetCents => {
    const state = { metrics: {},
      factionMarkets: { tradeWars: { campaigns: { c1: campaign(budgetCents) } } },
      procurement: { corporations: {}, factions: { [owner.factionID]: account() }, factionInitialFundingAllowed: false,
        orders: { filler: { orderID: "filler", state: "open", stationID: 60099999, typeID: 9999,
          corporationID: owner.corporationID, remainingQuantity: 10, enteredQuantity: 10, price: 1 } } } };
    const placed = [];
    const inner = marketDaemonClient.call;
    marketDaemonClient.call = async (method, input) => { if (method === "PlaceOrder") placed.push(input); return inner(method, input); };
    try {
      await procurement.review(state, new Map(), () => ({ quantity: 0 }), () => {}, nowMs, {
        stations: [view], forceReview: true, checkpoint() {},
        reportFailure(_state, _item, error) { throw error; },
        priorityRequirements: [{ stationID: view.stationID, corporationID: owner.corporationID, typeID: 34,
          remainingQuantity: 1_000_000, demandCreatedAtMs: nowMs - 100 * 3_600_000 }] });
    } finally { marketDaemonClient.call = inner; }
    return { state, placed };
  };
  try {
    // A one-penny chest cannot pay the bid's premium: the premium bid is refused (on the head it still places).
    const tiny = await runReview(1);
    assert.equal(tiny.placed.length, 0, "no premium bid when the war chest has no room for its premium");
    // A full chest: the bid places and the premium is HELD against its order id.
    const wide = await runReview(1_000_000_000);
    assert.equal(wide.placed.length, 1, "the premium bid places while the chest has room");
    const war = wide.state.factionMarkets.tradeWars.campaigns.c1;
    assert.ok((war.premiumReserved?.["order:101"] || 0) > 0, "the premium (paid - base) x quantity is held in the chest");
    // The bid closes (cancelled): its hold goes back to the chest at the next adoption.
    const order = Object.values(wide.state.procurement.orders).find(row => row.tradeWar);
    service(wide.state).adopt({ orders: [{ ...order, state: "cancelled", remainingQuantity: 0 }], trades: [] });
    assert.equal(war.premiumReserved?.["order:101"], undefined, "a closed premium bid releases its hold");
  } finally {
    marketDaemonClient.call = originalCall;
    catalog.PROCUREMENT_INPUT_GOODS = originalGoods;
    config.livingEconomyMaxProcurementOrders = originalMax;
  }
});

test("LB-15 ledger F1 fills: premium fills settle their hold and never pass the faction's 2% (probe P1 90x -> <= 2%)", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw = service(root);
  for (let k = 0; k < 120; k += 1) {
    tw.premium({ factionID: A.factionID, regionID: REGION, typeID: 35, price: 100, bestAsk: 200, openBids: () => k });
  }
  // 120 fills of (115.00 - 100.00) x 1000 units, the probe's P1. Every fill is bigger than the whole chest.
  for (let k = 0; k < 120; k += 1) {
    tw.noteFill({ orderID: `po-${k}`, tradeWar: { campaignID: campaign.id, basePrice: 100 } },
      `market:seed-fill:ns:${k}:npc-settlement`, 1000, 115);
  }
  const spendableCents = 100_000_000;
  assert.ok(campaign.spentCents <= campaign.budgetCents,
    `spent ${campaign.spentCents} within the campaign share ${campaign.budgetCents}`);
  assert.ok(campaign.spentCents <= spendableCents * campaigns.TRADE_WAR.BUDGET_SHARE,
    `spent ${campaign.spentCents} within 2% of spendable (${spendableCents * campaigns.TRADE_WAR.BUDGET_SHARE})`);
});

test("LB-16 ledger F2: two wars share ONE 2% faction chest (probe P2 4.0% -> <= 2%)", async () => {
  const root = {};
  const result = await openWith(root, { warList: [war(A.factionID, B.factionID, REGION), war(A.factionID, C.factionID, REGION2)] });
  assert.equal(result.opened.length, 2, "two campaigns against two enemies");
  const budgetTotal = result.opened.reduce((sum, campaign) => sum + campaign.budgetCents, 0);
  assert.ok(budgetTotal <= 2_000_000, `the two wars' budgets ${budgetTotal} <= 2% of the 100,000,000 c spendable`);
  const ledger = root.factionMarkets.tradeWars.ledgers?.[String(A.factionID)];
  assert.ok(ledger, "the faction war chest exists");
  assert.equal(ledger.limitCents, 2_000_000, "one chest: 2% of spendable");
  // A campaign row from before the split (a b27-era 2% budget) can hold the whole chest; the other war then has
  // no room at all. The FACTION chest, not each campaign's share, is the hard cap.
  const root2 = {};
  await openWith(root2, { warList: [war(A.factionID, B.factionID, REGION), war(A.factionID, C.factionID, REGION2)] });
  const rows = Object.values(root2.factionMarkets.tradeWars.campaigns);
  const first = rows.find(row => row.regionID === REGION), second = rows.find(row => row.regionID === REGION2);
  first.budgetCents = 2_000_000; // the pre-fix row shape
  const tw = service(root2);
  const q1 = tw.undercut({ factionID: A.factionID, regionID: first.regionID, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  assert.ok(q1 && q1.maxUnits > 0, "the old campaign still reserves against the one chest");
  tw.noteListing(q1.campaignID, "big-ask", q1.perUnitCents, q1.maxUnits);
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: second.regionID, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 }),
    null, "the second war cannot spend past the one faction chest");
});

test("LB-17 ledger F3: a live war ask keeps its war price when its own reservation fills the chest", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  campaign.budgetCents = 100_000; // 1,000 ISK: one war ask reserves almost the whole share
  const rows = [], cancels = [];
  const exchange = { list: () => rows, cancel: async id => { cancels.push(id); return true; },
    sellToBid: async () => { throw Error("no bid fill"); },
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", tradeID: `station-sale:${rows.length}` };
      rows.push(row); onCreated?.(row); return row; } };
  const goods = { 34: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 12 } };
  const catalog = { CATEGORY: { ORE: "ore" }, getGood: id => goods[id], isMineralGood: good => good?.category === "low_mineral" };
  const account = { factionID: A.factionID, cashISK: 1e9, escrowISK: 0 };
  const enemyAskRow = { order_id: "e1", owner_id: B.corporationID, station_id: 60003761, price: 10, vol_remaining: 100, source: "living_station" };
  // A fresh markets index per review (the R5 lesson): the row is the state, not the instance.
  const markets = () => createFactionMarkets({ state: root, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account,
    treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [], readBook: async () => ({ sells: [enemyAskRow], buys: [] }) });
  const review = instance => instance.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: 60003760, typeID: 34, quantity: 10 },
    station: { stationID: 60003760, regionID: REGION, factionID: A.factionID }, good: goods[34], valuation: 12, available: 1000,
    mineral: { typeID: 34, sellFloor: 30 }, ready: 1000, localFloor: 10 });
  await review(markets());
  const ask = rows[0];
  assert.ok(ask && ask.tradeWarCampaignID === campaign.id, "the war ask listed at the war price");
  assert.equal(ask.price, 9.7);
  // The ask is now an existing open order, priced two days ago (past the daily reprice interval).
  Object.assign(ask, { orderID: "o-1", remainingQuantity: ask.quantity, createdAtMs: NOW - 2 * DAY, status: "open" });
  const out = await review(markets());
  assert.equal(cancels.length, 0, "the live war ask is not cancelled onto the normal price");
  assert.equal(out.changes, 0, "no reprice: the ask keeps its war price");
  assert.equal(ask.price, 9.7);
  // The engine reason: the ask's own reservation counts as room when the same line is quoted for it.
  const quote = service(root).undercut({ factionID: A.factionID, regionID: REGION, typeID: 34,
    baseReference: 12, enemyAsk: 10, bestBid: 0, ownTradeID: ask.tradeID });
  assert.ok(quote && quote.maxUnits > 0, "an existing ask sees its own reservation");
});
// ---- Owner 8 Dec 19:13: a spent, closed war releases the chest 48 h after its close; an open war never does ----

test("R48a chest release: no new war 47 h after a spent war closed, the full 2% again at 49 h (RED on 95adcfe57)", async () => {
  const root = {};
  // Legacy (one campaign per faction): the chest is the whole 2% (2,000,000 c of the 100,000,000 c spendable).
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  assert.equal(campaign.budgetCents, 2_000_000, "legacy: the whole chest is the campaign budget");
  // Spend the chest (a legacy ask counts its given-up value at listing).
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(quote.campaignID, "spent-ask", quote.perUnitCents, quote.maxUnits);
  campaign.spentCents = campaign.budgetCents; // force the BUDGET close on the next check
  const closedAt = NOW + 2 * HOUR;
  await openWith(root, { modes: null, warList: [], nowMs: closedAt });
  assert.equal(campaign.status, "closed");
  assert.equal(campaign.closeReason, "BUDGET");
  assert.equal(campaign.closedAtMs, closedAt);
  // 47 h after the close: the spent chest still holds; no new war, no war quote.
  const at47 = closedAt + 47 * HOUR;
  const noWar = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, at47 - HOUR)], nowMs: at47 });
  assert.equal(noWar.opened.length, 0, "no new war at 47 h after the close");
  assert.equal(service(root, at47).undercut({ factionID: A.factionID, regionID: REGION, typeID: 34,
    baseReference: 12, enemyAsk: 10, bestBid: 0 }), null, "the spent chest still blocks war quotes at 47 h");
  // 49 h after the close: the closed war's spend is out of the chest; a new war opens with the full 2%.
  const at49 = closedAt + 49 * HOUR;
  const fresh = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, at49 - HOUR)], nowMs: at49 });
  assert.equal(fresh.opened.length, 1, "a new war opens at 49 h after the close (RED on 95adcfe57: still blocked)");
  assert.equal(fresh.opened[0].budgetCents, 2_000_000, "the new war gets the full 2% chest again");
});

test("R48b open-war cap: a spent war cannot reopen the chest hour after hour (the b27 hole stays closed)", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(quote.campaignID, "spent-ask", quote.perUnitCents, quote.maxUnits);
  campaign.spentCents = campaign.budgetCents;
  const closedAt = NOW + 2 * HOUR;
  await openWith(root, { modes: null, warList: [], nowMs: closedAt });
  assert.equal(campaign.closeReason, "BUDGET");
  // Inside the 48 h release window the chest stays spent: no hourly reopen (one era, one 2%).
  for (const hours of [3, 24, 47]) {
    const at = closedAt + hours * HOUR;
    const again = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, at - HOUR)], nowMs: at });
    assert.equal(again.opened.length, 0, `no reopen ${hours} h after the budget close`);
  }
  const spentCents = Object.values(root.factionMarkets.tradeWars.campaigns).reduce((sum, row) => sum + row.spentCents, 0);
  assert.ok(spentCents <= 2_000_000, `era spend ${spentCents} within 2% of spendable`);
});

test("R48c two wars share the one chest, and a closed war's spend still holds it for 48 h", async () => {
  const root = {};
  await openWith(root, { warList: [war(A.factionID, B.factionID, REGION), war(A.factionID, C.factionID, REGION2)] });
  const rows = Object.values(root.factionMarkets.tradeWars.campaigns);
  const first = rows.find(row => row.regionID === REGION), second = rows.find(row => row.regionID === REGION2);
  first.budgetCents = 2_000_000; // a pre-fix row shape: its budget was the whole chest
  const tw = service(root);
  const q1 = tw.undercut({ factionID: A.factionID, regionID: first.regionID, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  assert.ok(q1 && q1.maxUnits > 0, "the old campaign still reserves against the one chest");
  tw.noteListing(q1.campaignID, "big-ask", q1.perUnitCents, q1.maxUnits);
  assert.equal(tw.undercut({ factionID: A.factionID, regionID: second.regionID, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 }),
    null, "the second war cannot spend past the one chest");
  // The first war closes with its spend; 47 h later its spend still holds the chest (no early release).
  first.status = "closed"; first.closeReason = "TIME"; first.closedAtMs = NOW;
  const at47 = NOW + 47 * HOUR;
  assert.equal(service(root, at47).undercut({ factionID: A.factionID, regionID: second.regionID, typeID: 34,
    baseReference: 12, enemyAsk: 10, bestBid: 0 }), null, "a closed war's spend still holds the chest at 47 h");
});
// ---- Coord ruling 9 Dec (H1-H4): the 48 h release starts a NEW era on today's spendable, holds live asks,
// ---- releases after the faction's LAST close, and pins the exact boundary ----

test("R48d chest re-base (H1): the war after a release gets 2% of TODAY's spendable, never the old era's limit", async () => {
  const root = {};
  await openWith(root, { modes: null, spendable: 100_000_000, warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  assert.equal(campaign.budgetCents, 2_000_000, "era one: 2% of the 100,000,000 c spendable");
  // Spend the chest (a legacy ask counts its given-up value at listing) and force the BUDGET close.
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(quote.campaignID, "spent-ask", quote.perUnitCents, quote.maxUnits);
  campaign.spentCents = campaign.budgetCents;
  const closedAt = NOW + 2 * HOUR;
  await openWith(root, { modes: null, spendable: 100_000_000, warList: [], nowMs: closedAt });
  assert.equal(campaign.closeReason, "BUDGET");
  // The faction lost 90% of its cash. At 49 h the chest releases: a new war may open on 2% of 10,000,000 c only.
  const at49 = closedAt + 49 * HOUR;
  const fresh = await openWith(root, { modes: null, spendable: 10_000_000,
    warList: [war(A.factionID, B.factionID, REGION, 2, at49 - HOUR)], nowMs: at49 });
  assert.equal(fresh.opened.length, 1, "a new war opens 49 h after the close");
  assert.equal(fresh.opened[0].budgetCents, 200_000, "2% of today's 10,000,000 c, never the old era's 2,000,000 c");
  assert.equal(root.factionMarkets.tradeWars.ledgers[String(A.factionID)].limitCents, 200_000,
    "the ledger is re-based, not re-used (RED on f5824e7ae: 2,000,000)");
});

test("R48e live asks (H2): a closed war whose asks still sell keeps its chest hold past 48 h", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw = service(root);
  const quote = tw.undercut({ factionID: A.factionID, regionID: REGION, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  tw.noteListing(quote.campaignID, "spent-ask", quote.perUnitCents, quote.maxUnits);
  campaign.spentCents = campaign.budgetCents;
  const closedAt = NOW + 2 * HOUR;
  // Close, but the exchange keeps returning live asks: the cancel path cannot clear them.
  const keeper = async () => 3;
  await openWith(root, { modes: null, warList: [], nowMs: closedAt, cancelCampaignOrders: keeper });
  assert.equal(campaign.closeReason, "BUDGET");
  assert.notEqual(campaign.ordersCleared, true, "the closed war's asks are still live");
  // 49 h after the close: the timer alone would release, but those asks can still sell, so the chest holds.
  const at49 = closedAt + 49 * HOUR;
  const again = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, at49 - HOUR)],
    nowMs: at49, cancelCampaignOrders: keeper });
  assert.equal(again.opened.length, 0, "no new war while the closed war's live asks can still sell (RED on f5824e7ae)");
  // The asks are finally cleared: the chest releases at the next hourly check.
  campaign.ordersCleared = true;
  const after = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, at49)],
    nowMs: at49 + HOUR });
  assert.equal(after.opened.length, 1, "once the asks are cleared the released chest opens a new war");
});

test("R48f last close (H3): closed wars release 48 h after the faction's LAST close, not each after its own", async () => {
  const root = {};
  const result = await openWith(root, { warList: [war(A.factionID, B.factionID, REGION), war(A.factionID, C.factionID, REGION2)] });
  assert.equal(result.opened.length, 2, "two wars share the chest");
  const rows = Object.values(root.factionMarkets.tradeWars.campaigns);
  const first = rows.find(row => row.regionID === REGION), second = rows.find(row => row.regionID === REGION2);
  // Both wars spend their half of the chest and close 10 h apart.
  const close1 = NOW + 2 * HOUR, close2 = close1 + 10 * HOUR;
  for (const campaign of [first, second]) {
    campaign.spentCents = campaign.budgetCents;
    campaign.status = "closed"; campaign.closeReason = "BUDGET"; campaign.ordersCleared = true;
  }
  first.closedAtMs = close1; second.closedAtMs = close2;
  // close1 + 48 h + 1 ms: the first war's own window has passed, but the faction's LAST war (close2) holds the
  // whole chest; a per-war release would free 1,000,000 c here.
  const between = close1 + 48 * HOUR + 1;
  const early = await openWith(root, { warList: [war(A.factionID, B.factionID, REGION, 2, between - HOUR)], nowMs: between });
  assert.equal(early.opened.length, 0, "no release until 48 h after the LAST close (RED on f5824e7ae)");
  // close2 + 48 h: the last close's window has passed; the chest releases and the next war opens.
  const later = close2 + 48 * HOUR;
  const fresh = await openWith(root, { warList: [war(A.factionID, B.factionID, REGION, 2, later - HOUR)], nowMs: later });
  assert.equal(fresh.opened.length, 1, "the chest releases 48 h after the last close");
});

test("R48g exact boundary (H4): the chest holds at closedAt+48h-1ms and releases at closedAt+48h", async () => {
  const root = {};
  await openWith(root, { modes: null, spendable: 100_000_000, warList: [war(A.factionID, B.factionID)] });
  const campaign = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  campaign.spentCents = campaign.budgetCents;
  const closedAt = NOW + 2 * HOUR;
  campaign.status = "closed"; campaign.closeReason = "BUDGET"; campaign.ordersCleared = true;
  campaign.closedAtMs = closedAt;
  // 1 ms before the 48 h mark: the closed war's spend still holds the chest.
  const justBefore = closedAt + 48 * HOUR - 1;
  const held = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, justBefore - HOUR)], nowMs: justBefore });
  assert.equal(held.opened.length, 0, "1 ms inside the 48 h window: no room, no new war");
  // Exactly at closedAt+48h: the chest releases. The hourly stamp is reset because the stage checks once an hour.
  root.factionMarkets.tradeWars.checkedAtMs = 0;
  const exact = closedAt + 48 * HOUR;
  const released = await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID, REGION, 2, exact - HOUR)], nowMs: exact });
  assert.equal(released.opened.length, 1, "exactly 48 h after the close the chest releases (RED on a 49 h mutant)");
});

// ---- Owner 9 Dec 12:09 (option A, FINAL4 V1-V3): the war chest is 2% of the faction's spendable NOW (re-checked
// ---- hourly, never above the war-start limit); every live war order counts, open or closed war; the spend of ended
// ---- wars still frees 48 h after the faction's LAST close ----

const unitCents = 230; // war ask: base 12.00 vs war price 9.70 (enemy 10 x 0.97) -> 230 c given up per unit
let capSeq = 0;
// A real quote -> listing at the engine path: returns the cents the ask now reserves (0 when the chest has no room).
function capSpend(root, nowMs, regionID, factionID = A.factionID) {
  const tw = service(root, nowMs);
  const quote = tw.undercut({ factionID, regionID, typeID: 34, baseReference: 12, enemyAsk: 10, bestBid: 0 });
  if (!quote) return 0;
  capSeq += 1;
  tw.noteListing(quote.campaignID, `cap-ask-${capSeq}`, quote.perUnitCents, quote.maxUnits);
  return quote.perUnitCents * quote.maxUnits;
}
// Every reserved ask of a campaign sells out: the hold becomes spend.
function capSellAll(root, nowMs, campaign) {
  const tw = service(root, nowMs);
  for (const [tradeID, held] of Object.entries(campaign.reserved || {})) {
    tw.noteSold({ tradeID, tradeWarCampaignID: campaign.id, tradeWarPerUnitCents: unitCents, quantity: held / unitCents, remainingQuantity: 0 });
  }
}
const exposureOf = campaign => (campaign.spentCents || 0) +
  Object.values(campaign.reserved || {}).reduce((sum, value) => sum + value, 0) +
  Object.values(campaign.premiumReserved || {}).reduce((sum, value) => sum + value, 0);
const ledgerOfA = root => root.factionMarkets.tradeWars.ledgers[String(A.factionID)];

test("CAPA-1 V1 two wars at once + falling money: new war spend after the drop stays within 2% of CURRENT spendable at every hour", async () => {
  const root = {};
  let spendable = 100_000_000;
  const checkAt = (nowMs, wars) => openWith(root, { spendable, nowMs,
    warList: wars.map(([enemy, region]) => war(A.factionID, enemy.factionID, region, 2, nowMs)) });
  // h0: two wars at once (1,000,000 c each of the 2,000,000 c chest). The war vs C keeps a small ask live for a week;
  // the war vs B spends its whole share and closes on BUDGET.
  await checkAt(NOW, [[B, REGION], [C, REGION2]]);
  const longWar = Object.values(root.factionMarkets.tradeWars.campaigns).find(row => row.regionID === REGION2);
  service(root, NOW).noteListing(longWar.id, "long-ask", 200, 50); // 10,000 c held until the war ends
  const firstB = Object.values(root.factionMarkets.tradeWars.campaigns).find(row => row.regionID === REGION);
  capSpend(root, NOW, REGION); capSellAll(root, NOW, firstB);
  assert.ok(firstB.spentCents >= 1_000_000 - unitCents, "pre-drop: the first war vs B spent its whole share (less one unit of dust)");
  firstB.spentCents = firstB.budgetCents; // the dust under one unit is what forces the BUDGET close, as a real sellout would
  spendable = 10_000_000; // h2: the faction loses 90% of its cash; 2% of today's cash = 200,000 c
  const twoPctNow = Math.floor(spendable * 0.02);
  const opened = [];
  let worst = 0;
  for (let h = 1; h <= 170; h += 1) {
    const nowMs = NOW + h * HOUR;
    const r = await checkAt(nowMs, [[B, REGION], [C, REGION2]]);
    for (const c of r.opened) opened.push({ h, budgetCents: c.budgetCents });
    for (const c of Object.values(root.factionMarkets.tradeWars.campaigns)) {
      if (c.status === "open" && c.regionID === REGION) {
        capSpend(root, nowMs, REGION); capSellAll(root, nowMs, c);
        c.spentCents = Math.max(c.spentCents, c.budgetCents); // dust under one unit: BUDGET close
      }
    }
    if (h >= 2) {
      // What the faction has on the table AT THIS HOUR from wars opened after the drop: open wars, wars closed
      // within the last 48 h, and any row still holding a live ask (the 48 h release is a rolling window).
      const onTable = Object.values(root.factionMarkets.tradeWars.campaigns).filter(c => c.openedAtMs >= NOW + 2 * HOUR &&
        (c.status === "open" || nowMs < c.closedAtMs + 48 * HOUR || Object.keys(c.reserved || {}).length))
        .reduce((sum, c) => sum + exposureOf(c), 0);
      worst = Math.max(worst, onTable);
    }
  }
  assert.ok(worst <= twoPctNow, `war spend on the table at one hour ${worst} c within 2% of current spendable ${twoPctNow} c (RED on 60c7cb0a3: 1,500,000 c = 15%)`);
  assert.ok(opened.every(row => row.budgetCents <= twoPctNow / 2), `new wars are sized from today's cash: ${JSON.stringify(opened)}`);
  assert.ok(opened.length >= 1, "the 48 h release still lets a new war open after the drop (the rule is a cap, not a ban)");
});

test("CAPA-2 V2 a closed war's live PREMIUM BID keeps counting at close+48 h; its late fill never goes outside 2%", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const w1 = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw0 = service(root, NOW);
  const hold = tw0.reservePremiumBid(w1.id, 115, 100, 1000); // (115 - 100) ISK x 1000 = 1,500,000 c
  tw0.confirmPremiumBid(hold, "o1");
  const order = { orderID: "o1", tradeWar: { campaignID: w1.id, basePrice: 100 }, price: 115, remainingQuantity: 1000, state: "open", fillReceipts: {} };
  w1.endsAtMs = NOW + HOUR; // TIME close at h1; the bid's cancel stalls, the bid stays open
  for (let h = 1; h <= 48; h += 1) {
    const nowMs = NOW + h * HOUR;
    service(root, nowMs).adopt({ trades: [], orders: [order] });
    await openWith(root, { modes: null, warList: [], nowMs });
  }
  assert.equal(w1.status, "closed");
  assert.equal(w1.ordersCleared, true, "the asks are cleared; ordersCleared does not track bids");
  assert.equal(w1.premiumReserved["order:o1"], 1_500_000, "the live bid still holds its premium");
  const at49 = w1.closedAtMs + 48 * HOUR;
  assert.equal(service(root, at49).ledgerLeft(A.factionID), 500_000,
    "48 h after the close the chest still counts the live bid hold (RED on 60c7cb0a3: 2,000,000 left)");
  const fresh = await openWith(root, { modes: null, warList: [war(A.factionID, C.factionID, REGION2, 2, at49)], nowMs: at49 });
  const w2 = fresh.opened[0];
  assert.ok(w2, "the new war opens on the room that is left");
  const spent2 = capSpend(root, at49, REGION2);
  const counted = service(root, at49 + HOUR).noteFill(order, "rcpt-1", 1000, 115);
  assert.equal(counted, 1_500_000, "the old bid fills on its own hold");
  const total = spent2 + counted;
  assert.ok(total <= 2_000_000, `real war spend in the window ${total} c within 2% of 100,000,000 c (RED on 60c7cb0a3: 3,500,000 c)`);
});

test("CAPA-3 V2b a closed row that still holds a live bid is never dropped, and its ledger stays", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const w1 = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  const tw0 = service(root, NOW);
  tw0.confirmPremiumBid(tw0.reservePremiumBid(w1.id, 115, 100, 1000), "o2");
  const order = { orderID: "o2", tradeWar: { campaignID: w1.id, basePrice: 100 }, price: 115, remainingQuantity: 1000, state: "open", fillReceipts: {} };
  w1.endsAtMs = NOW + HOUR;
  for (let h = 1; h <= 7 * 24 + 3; h += 1) {
    const nowMs = NOW + h * HOUR;
    service(root, nowMs).adopt({ trades: [], orders: [order] });
    await openWith(root, { modes: null, warList: [], nowMs });
  }
  assert.ok(root.factionMarkets.tradeWars.campaigns[w1.id], "the closed row is kept while its bid is live (RED on 60c7cb0a3: dropped at 7 d)");
  assert.ok(ledgerOfA(root), "the faction's chest stays while a row holds a live order");
  const counted = service(root, NOW + 8 * DAY).noteFill(order, "rcpt-2", 1000, 115);
  assert.equal(counted, 1_500_000, "the late fill is counted, not lost");
});

test("CAPA-4 an ASK hold keeps a closed war in the chest past 48 h even when ordersCleared says clear", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const w1 = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  w1.modes = { ...modesOn };
  service(root, NOW).noteListing(w1.id, "live-ask", 200, 5000); // 1,000,000 c held
  w1.status = "closed"; w1.closeReason = "TIME"; w1.ordersCleared = true; w1.closedAtMs = NOW;
  assert.equal(service(root, NOW + 49 * HOUR).ledgerLeft(A.factionID), 1_000_000,
    "the live ask's hold still counts at 49 h (RED when only the timer decides)");
  // The ask sells out / is cancelled: the hold goes and the chest frees.
  service(root, NOW + 50 * HOUR).adopt({ trades: [], orders: [] });
  assert.equal(service(root, NOW + 50 * HOUR).ledgerLeft(A.factionID), 2_000_000, "released with the hold");
});

test("CAPA-5 V3 money falling mid-war: the chest is re-based hourly on 2% of today's cash; rising cash never lifts it above the war-start limit", async () => {
  const root = {};
  let spendable = 100_000_000;
  const at = nowMs => openWith(root, { modes: null, spendable, nowMs, warList: [war(A.factionID, B.factionID, REGION, 2, nowMs)] });
  await at(NOW);
  assert.equal(ledgerOfA(root).limitCents, 2_000_000);
  spendable = 10_000_000;
  await at(NOW + HOUR);
  assert.equal(ledgerOfA(root).nowLimitCents, 200_000, "the hourly check reads today's cash");
  assert.equal(ledgerOfA(root).limitCents, 2_000_000, "the war-start limit is untouched while the war is open");
  const got = capSpend(root, NOW + HOUR + 1, REGION);
  assert.ok(got > 0 && got <= 200_000, `spend after the fall ${got} c within 2% of today's 10,000,000 c (RED on 60c7cb0a3: 1,999,850 c)`);
  assert.equal(service(root, NOW + HOUR + 2).ledgerLeft(A.factionID) >= 0, true);
  // Cash recovers far above the start: the chest follows it up only to the war-start limit.
  spendable = 1_000_000_000;
  await at(NOW + 2 * HOUR);
  assert.equal(ledgerOfA(root).nowLimitCents, 20_000_000);
  const left = service(root, NOW + 2 * HOUR + 1).ledgerLeft(A.factionID);
  assert.ok(left <= 2_000_000 - got, `never above the war-start limit: ${left} c left of 2,000,000 c, ${got} c already used`);
  // A ledger from a build without nowLimitCents keeps its war-start limit until the next hourly check (old save).
  const old = JSON.parse(JSON.stringify(root));
  delete old.factionMarkets.tradeWars.ledgers[String(A.factionID)].nowLimitCents;
  assert.equal(service(old, NOW + 2 * HOUR + 1).ledgerLeft(A.factionID), 2_000_000 - got, "old-save ledger reads as before");
  // Restart: the persisted ledger gives the same room after a JSON round trip.
  const copy = JSON.parse(JSON.stringify(root));
  assert.equal(service(copy, NOW + 2 * HOUR + 1).ledgerLeft(A.factionID), left, "restart keeps the re-checked chest");
});

test("CAPA-6 a closed war's cancelled ask releases its hold on its STATUS while the durable row is still retained (FINAL A3)", async () => {
  const root = {};
  await openWith(root, { modes: null, warList: [war(A.factionID, B.factionID)] });
  const w1 = Object.values(root.factionMarkets.tradeWars.campaigns)[0];
  w1.modes = { ...modesOn };
  service(root, NOW).noteListing(w1.id, "kept-ask", 200, 5000); // 1,000,000 c held
  w1.status = "closed"; w1.closeReason = "TIME"; w1.ordersCleared = true; w1.closedAtMs = NOW;
  const at = NOW + 50 * HOUR; // past the 48 h window: only the live hold keeps the row in the chest
  assert.equal(service(root, at).ledgerLeft(A.factionID), 1_000_000, "before the adopt: the live ask's hold counts");
  // The close path cancelled the ask: its durable row is RETAINED (seven days) with status "cancelled"; 1,000 of the
  // 5,000 units sold before that. The hold is released on the STATUS, not when the row vanishes.
  const retained = { kind: "sell", tradeID: "kept-ask", tradeWarCampaignID: w1.id, tradeWarPerUnitCents: 200,
    quantity: 5000, remainingQuantity: 4000, status: "cancelled" };
  service(root, at).adopt({ trades: [retained], orders: [] });
  assert.equal(w1.reserved["kept-ask"], undefined, "the cancelled ask's hold is gone although its row is still retained");
  assert.equal(w1.spentCents, 200_000, "the sold part (1,000 units x 200 c) is counted once");
  assert.equal(service(root, at).ledgerLeft(A.factionID), 2_000_000, "the closed war frees the chest at its release time");
  service(root, at).adopt({ trades: [retained], orders: [] });
  assert.equal(w1.spentCents, 200_000, "a replay counts nothing more");
});
