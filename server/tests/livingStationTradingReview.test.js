"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(e => e.specialty === "industry");
function fixture(quantity, input = true, employer = owner, goodOverride = {}) {
  const state = { jobs: {} }, funds = { cashISK: 1e6 }; // b21.x: a faction wallet big enough for the sell-branch broker-fee cap (1 % >= 100 ISK)
  const station = { ...employer, stationID: 60003760, regionID: 10000002 };
  const good = { typeID: 34, name: "Tritanium", priceAnchor: 10, volume: 0.01, targetQuantity: 10, ...goodOverride };
  const rows = [], calls = [], balance = { value: quantity };
  const exchange = { list: () => rows, recover: async () => {},
    sell: async row => { calls.push(["sell", row]); rows.push({ ...row, kind: "sell", status: "open" }); },
    buy: async row => { calls.push(["buy", row]);
      if (row.treasuryBudget || row.budgetRegionID !== undefined) {
        const treasury = require("../src/_secondary/factionMarkets/treasury"), account = port.accountFor(row.corporationID);
        const paid = row.price * row.quantity;
        treasury.spend(account, row.budgetRegionID, Math.round(paid * 100));
        treasury.notePayment(account, Math.round(paid * 100), 1);
        account.cashISK -= paid;
      }
      rows.push({ ...row, kind: "buy", status: "settled" }); },
    cancel: async id => calls.push(["cancel", id]) };
  const pool = { listBalances: () => [{ factionID: employer.factionID, stationID: station.stationID, typeID: good.typeID, available: quantity }],
    available: () => balance.value };
  const access = { active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true };
  let commits = 0;
  const port = { runtimeState: state, stationTradingEnabled: () => true, getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: access }),
    getStockRow: () => ({ quantity: 0 }),
    computePrice: good => good.priceAnchor, // explicit quote seam; existing fixture prices stay fixed
    catalog: { CATEGORY: { ORE: "ore" }, STATIONS: [station], GOODS: [good], PROCUREMENT_INPUT_GOODS: input ? [good] : [],
      getGood: () => good, isMineralGood: g => ["low_mineral", "high_mineral"].includes(g?.category), getFactionIndustryStation: s => ({ ...s, factionResourceAccess: true }), getTargetQuantity: s => s.mineralReserveTargets?.[good.typeID] ?? 10 },
    reportFailure: error => { throw error; },
    listReplacementRequirements: () => [], procurement: { ensureCorporation: () => funds, listOpenOrders: () => [] },
    stationCollection: { reserve: () => null }, commitFactionSource: () => commits++,
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false, factionLegacySurplusSalesEnabled: () => true, accountFor: () => funds,
    createFactionSupply: () => require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
      ledger: port.getCorporationStockLedger(), catalog: port.catalog, commitFactionSource: port.commitFactionSource,
      mineralPolicy: port.mineralPolicy }) };
  return { port, calls, balance, station, get commits() { return commits; },
    pass: new Map([["planningShard", { regionID: station.regionID, stations: [station] }]]), livingState: { actors: {} }, nowMs: 1 };
}
test("review buys a local paid shortage and checkpoints metadata once", async () => {
  const f = fixture(0), original = marketDaemonClient.call;
  marketDaemonClient.call = async () => ({ sells: [{ order_id: "101", source: "seed", station_id: 60003760, price: 10, vol_remaining: 3 }] });
  try {
    await stage.run(f);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], "buy");
    assert.equal(f.calls[0][1].quantity, 3); assert.equal(f.commits, 1);
  } finally { marketDaemonClient.call = original; }
});
test("finished product surplus is offered even without an input or replacement target", async () => {
  const f = fixture(100, false);
  await stage.run(f);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], "sell");
  assert.equal(f.calls[0][1].quantity, 83); assert.equal(f.calls[0][1].protectedQuantity, 17);
});

test("pirates decline offered shortages and list only real surplus above the mineral floor", async () => {
  // #254/#264 owner, 3 Oct 2026: surplus sales use real market orders.
  // #263 owner, same date: market imports come later with #255.
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  assert.ok(pirate);
  const original = marketDaemonClient.call;
  let marketReads = 0;
  marketDaemonClient.call = async () => { marketReads++; return { sells: [{ order_id: "pirate-buy-probe",
    source: "player", station_id: 60003760, price: 10, vol_remaining: 3 }] }; };
  try { for (const quantity of [0, 100]) {
    const f = fixture(quantity, true, pirate);
    f.port.runtimeState.mineralReservePolicy = { revision: 2, factions: [{ factionID: pirate.factionID,
      minerals: [{ typeID: 34, sellFloor: 30 }], bases: [{ ...f.station, working: { 34: 10 }, quantities: { 34: 30 } }] }] };
    f.port.mineralPolicy = f.port.runtimeState.mineralReservePolicy;
    await stage.run(f);
    if (!quantity) { assert.deepEqual(f.calls, []); assert.equal(marketReads, 0, "pirate shortages do not read a buy book"); }
    else {
      assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], "sell");
      assert.equal(f.calls[0][1].quantity, 50); assert.equal(f.calls[0][1].protectedQuantity, 50);
      f.balance.value = 45; // listing kept 50; a small factory reservation uses 5.
      await stage.run(f);
      assert.equal(f.calls.length, 1, "the sale band prevents immediate cancel/relist churn");
      f.balance.value = 29;
      await stage.run(f);
      assert.equal(f.calls.length, 2);
      assert.equal(f.calls[1][0], "cancel", "the strategic floor still blocks an existing sale below 30");
    }
  } } finally { marketDaemonClient.call = original; }
});
test("pirates leave non-mineral surplus for the deferred faction-markets work", async () => {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const f = fixture(100, false, pirate, { typeID: 2454, name: "Hobgoblin I", volume: 5 });
  await stage.run(f);
  assert.deepEqual(f.calls, [], "#254/#264 permits mineral surplus sales, not other pirate station trading");
});
test("station trading buys working supply without buying the strategic placement share", async () => {
  const f = fixture(0), original = marketDaemonClient.call;
  f.port.runtimeState.mineralReservePolicy = { revision: 2, factions: [{ factionID: owner.factionID,
    minerals: [{ typeID: 34, sellFloor: 500000000 }], bases: [{ ...f.station, working: { 34: 10 }, quantities: { 34: 500000000 } }] }] };
  f.port.mineralPolicy = f.port.runtimeState.mineralReservePolicy;
  marketDaemonClient.call = async () => ({ sells: [{ order_id: "101", source: "player", station_id: 60003760, price: 10, vol_remaining: 1000000 }] });
  try { await stage.run(f); assert.equal(f.calls[0][0], "buy"); assert.equal(f.calls[0][1].quantity, 10); }
  finally { marketDaemonClient.call = original; }
});
test("turning trading off recovers existing commitments without new purchases or sales", async () => {
  const f = fixture(100); let recovered = 0;
  f.port.stationTradingEnabled = () => false;
  f.port.getStationExchange().recover = async () => recovered++;
  await stage.run(f);
  assert.equal(recovered, 1); assert.equal(f.calls.length, 0);
});

// #255 Phase 0: the review and the exchange's sale ceiling count the same ready
// stock, so a base that lost transport rights cannot produce a refused proposal.
test("a reserve base that lost transport rights adds nothing to a proposed mineral sale", async () => {
  const f = fixture(200);
  const reachable = { ...f.station, stationID: 60003762 }, lost = { ...f.station, stationID: 60003761 };
  const stock = { [f.station.stationID]: 200, [reachable.stationID]: 20, [lost.stationID]: 1000 };
  f.port.runtimeState.mineralReservePolicy = { revision: 2, factions: [{ factionID: owner.factionID,
    minerals: [{ typeID: 34, sellFloor: 30 }], bases: [reachable, lost].map(base =>
      ({ ...base, working: { 34: 10 }, quantities: { 34: 30 } })) }] };
  const ledger = f.port.getCorporationStockLedger();
  ledger.factionResources.available = (_faction, _type, stationID) => stock[stationID] || 0;
  ledger.factionAccess.authorizeTransport = (_faction, stationID) => stationID !== lost.stationID;
  await stage.run(f);
  // Only the reachable base's 20 is ready, below the 30 floor: the exchange
  // would refuse any sale, so the review proposes none. Summing the lost base's
  // 1,000 used to propose one every review.
  assert.deepEqual(f.calls, []);
});

test("the review skips its own faction's offers before spending its purchase attempts", async () => {
  const f = fixture(0), original = marketDaemonClient.call;
  const sister = EMPLOYERS.find(e => e.factionID === owner.factionID && e.corporationID !== owner.corporationID) || owner;
  marketDaemonClient.call = async () => ({ sells: [
    ...Array.from({ length: 8 }, (_, index) => ({ order_id: String(200 + index), source: "living_station",
      owner_id: sister.corporationID, station_id: 60003760, price: 5, vol_remaining: 3 })),
    { order_id: "300", source: "player", owner_id: 90000001, station_id: 60003760, price: 9, vol_remaining: 3 }] });
  try {
    await stage.run(f);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], "buy");
    assert.equal(f.calls[0][1].orderID, "300", "eight own-faction rows did not use up the eight attempts");
  } finally { marketDaemonClient.call = original; }
});

// #255 Phase 1 with its flags on: one rule for all nine factions.
test("with surplus sales on, a pirate lists finished-goods surplus but still never buys", async () => {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const original = marketDaemonClient.call;
  let reads = 0;
  marketDaemonClient.call = async () => { reads++; return { sells: [{ order_id: "77", source: "player", owner_id: 90000001,
    station_id: 60003760, price: 2000, vol_remaining: 5 }] }; };
  try {
    const f = fixture(100, false, pirate, { typeID: 2454, name: "Hobgoblin I", volume: 5, category: "drone", priceAnchor: 3000 });
    f.port.factionSurplusSalesEnabled = () => true;
    f.port.accountFor = () => ({ factionID: pirate.factionID, cashISK: 1e9, escrowISK: 0 });
    await stage.run(f);
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0][0], "sell");
    assert.equal(f.calls[0][1].quantity, 83);
    assert.ok(f.calls[0][1].price >= 3000 * 0.95, "the faction's reference, not the cheaper player ask");
    const short = fixture(0, true, pirate, { category: "low_mineral" });
    short.port.factionSurplusSalesEnabled = () => true;
    reads = 0;
    await stage.run(short);
    assert.deepEqual(short.calls, []); assert.equal(reads, 0, "pirate shortages still read no buy book");
  } finally { marketDaemonClient.call = original; }
});

test("with the treasury on, a purchase draws the faction wallet while protecting its emergency budget", async () => {
  const f = fixture(0, true, owner, { category: "low_mineral" }), original = marketDaemonClient.call;
  const account = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  f.port.procurement.ensureCorporation = () => account;
  f.port.accountFor = () => account;
  f.port.factionTreasuryEnabled = () => true;
  marketDaemonClient.call = async () => ({ sells: [{ order_id: "101", source: "seed", station_id: 60003760, price: 1, vol_remaining: 1000 }] });
  try {
    await stage.run(f);
    // 100 ISK cash: 5% emergency; every region may use the other 95 ISK.
    assert.equal(f.calls[0][0], "buy");
    assert.equal(f.calls[0][1].quantity, 10, "the real shortfall");
    const shares = account.ledger.treasury;
    assert.equal(shares.emergencyCents, 500);
    assert.equal(account.cashISK, 90);
    assert.equal(require("../src/_secondary/factionMarkets/treasury").spendable(account, f.station.regionID), 8500);
    assert.equal(shares.allocations, undefined); assert.equal(shares.centralCents, undefined);
  } finally { marketDaemonClient.call = original; }
});

test("a paid purchase may use saved regional allocations anywhere, preserving cash, emergency and ledger through restart", async () => {
  const f = fixture(0, true, owner, { category: "low_mineral" }), original = marketDaemonClient.call;
  const treasury = require("../src/_secondary/factionMarkets/treasury");
  const account = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  const regions = [{ regionID: f.station.regionID, weight: 1 }, { regionID: 10000043, weight: 1 }];
  treasury.rebalance(account, regions, f.nowMs);
  account.ledger.treasury = { rebalancedAtMs: f.nowMs, profitMarkCents: 0, emergencyCents: 500,
    centralCents: 2000, allocations: { [f.station.regionID]: 3750, 10000043: 3750 }, weights: { [f.station.regionID]: 1, 10000043: 1 } };
  f.port.catalog.getTargetQuantity = () => 90;
  f.port.procurement.ensureCorporation = () => account;
  f.port.accountFor = () => account;
  f.port.factionTreasuryEnabled = () => true;
  f.port.getStationExchange().buy = async row => {
    f.calls.push(["buy", row]);
    treasury.spend(account, row.budgetRegionID, treasury.cents(row.price * row.quantity));
    treasury.notePayment(account, treasury.cents(row.price * row.quantity), f.nowMs);
    account.cashISK -= row.price * row.quantity;
  };
  marketDaemonClient.call = async () => ({ sells: [{ order_id: "101", source: "seed", station_id: 60003760, price: 1, vol_remaining: 1000 }] });
  try {
    await stage.run(f);
    assert.equal(f.calls[0][1].quantity, 90, "old local and central claims do not cap the faction purchase");
    assert.equal(f.calls[0][1].treasuryBudget, true);
    assert.equal(account.cashISK, 10);
    assert.equal(account.ledger.treasury.emergencyCents, 500);
    assert.equal(account.ledger.treasury.allocations, undefined);
    const restored = JSON.parse(JSON.stringify(account));
    for (const regionID of [f.station.regionID, 10000043, 12345678]) assert.equal(treasury.spendable(restored, regionID), 500);
    assert.equal(treasury.balance(restored).balanced, true);
  } finally { marketDaemonClient.call = original; }
});

// RV5 F1 (one station per solar system): the sale review trades only at a system's main station. Before the fix a
// side-station surplus target reached exchange.sell, which refuses it TRADING_STATION_NOT_MAIN, and the stage recorded
// a STALLED stationTrading failure and spent one of the 16 inspect slots every pass.
test("RV5 F1: a side-station surplus target is not sold and reports no STALLED failure", async () => {
  const SIDE = 10;
  const f = fixture(100, true, owner, { category: "low_mineral" });
  f.station.stationID = SIDE;
  f.port.factionSurplusSalesEnabled = () => true;
  f.port.factionSurplusCategories = () => ["mineral"];
  f.port.runtimeState.mineralReservePolicy = { revision: 2, factions: [{ factionID: owner.factionID,
    minerals: [{ typeID: 34, sellFloor: 10 }],
    bases: [{ ...f.station, working: { 34: 10 }, quantities: { 34: 10 } }] }] };
  f.port.mineralPolicy = f.port.runtimeState.mineralReservePolicy;
  const failures = [], sells = [];
  f.port.reportFailure = (stageName, item, error) => { failures.push({ stageName, item, error: error.message }); };
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const exchange = createStationExchange({ state: f.port.runtimeState, checkpoint: () => {},
    pool: f.port.getCorporationStockLedger().factionResources, accountFor: () => ({ factionID: owner.factionID, cashISK: 1e6 }),
    canUseStation: () => true, isMainStation: id => Number(id) !== SIDE, market: async () => ({}), purchase: async () => ({}) });
  const sell = exchange.sell;
  exchange.sell = (...args) => { sells.push(args[0]); return sell(...args); };
  f.port.getStationExchange = () => exchange;
  const mainStation = require("../src/_secondary/factionMarkets/mainStation");
  const original = mainStation.isMainStation;
  mainStation.isMainStation = id => Number(id) !== SIDE;
  try { await stage.run(f); } finally { mainStation.isMainStation = original; }
  assert.equal(sells.length, 0, "no sell call at a side station");
  assert.deepEqual(failures, [], "no STALLED stationTrading failure");
});
