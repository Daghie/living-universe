"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { summarizeFactionMarkets } = require("../src/_secondary/factionMarkets/projection");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const owner = employers.EMPLOYERS.find(row => row.specialty === "industry");

function withConfig(values, run) {
  const config = require("../src/config");
  const old = Object.fromEntries(Object.keys(values).map(key => [key, config[key]]));
  Object.assign(config, values);
  try { return run(); } finally { Object.assign(config, old); }
}

// #255 owner Q15: no new seed stock at start-up and no new legacy seed intake.
test("with the treasury on, start-up creates no seed stock and sends the market nothing", async () => {
  const calls = [];
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false,
      livingEconomyStationTradingEnabled: true, livingEconomyFactionTreasuryEnabled: true },
    marketDaemonClient: { call: async (method, request) => { calls.push(method); return []; } },
  });
  const status = await economy._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(status.skipped, "FACTION_TREASURY_NO_NEW_SEED");
  assert.equal(status.createdRows, 0);
  assert.deepEqual(calls, []);
});

test("with the treasury on, the legacy intake takes no new withdrawal but saved ones still drain", () => {
  const cache = new Map();
  const pool = createFactionResources({ read: id => {
    if (cache.has(id)) return structuredClone(cache.get(id));
    const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
    return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
  }, write: (id, value) => { cache.set(id, structuredClone(value)); return true; },
  remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
  const details = { corporationID: owner.corporationID, stationID: 20, items: [{ typeID: 34, quantity: 7 }] };
  const saved = withConfig({ livingEconomyStationTradingEnabled: true, livingEconomyFactionTreasuryEnabled: false },
    () => pool.prepareIntake(details));
  withConfig({ livingEconomyStationTradingEnabled: true, livingEconomyFactionTreasuryEnabled: true }, () => {
    assert.throws(() => pool.prepareIntake(details), /FACTION_MARKET_INTAKE_RETIRED/);
    assert.ok(pool.pendingIntakes()[saved.token], "the intent saved before the switch is still pending recovery");
    assert.equal(pool.creditIntake(saved).success, true);
  });
  assert.equal(pool.available(owner.factionID, 34, 20), 7);
});

// #255 Phase 1 §2.8 and owner Q16: the operator view.
test("the projection shows each treasury, its sources, old balances, open asks and blockers", () => {
  const account = { factionID: owner.factionID, cashISK: 20_000_000_000, escrowISK: 100 };
  treasury.grantOpening(account, 10_000_000_000, 5, { existingWorld: true });
  treasury.rebalance(account, [{ regionID: 10000002, weight: 1 }], 5);
  const state = { procurement: { corporations: {}, factions: { [owner.factionID]: account } },
    stationTrades: { a: { kind: "sell", status: "open", corporationID: owner.corporationID, createdAtMs: 1_000 },
      b: { kind: "sell", status: "cancelled", corporationID: owner.corporationID, holdReason: "unsettled-fill", createdAtMs: 0 } },
    factionMarkets: { blockers: { [owner.factionID]: { OUT_OF_ALLOCATION: { count: 2, lastAtMs: 9, key: "k" } } } },
    estateDispatchBlocker: { reason: "ESTATE_DISPATCH_SUSPENDED_BY_STATION_TRADING", requirements: 1, observedAtMs: 1 } };
  const view = summarizeFactionMarkets(state, 11_000, { employerOf: employers.getEmployer });
  const row = view.factions[0];
  assert.equal(row.cashISK, 30_000_000_000);
  assert.equal(row.ledgerBalanced, true);
  assert.equal(row.sourcesISK.opening, 10_000_000_000);
  assert.equal(row.legacyBalance.cashISK, 20_000_000_000);
  assert.equal(row.legacyBalance.large, true, "an outsized old balance is flagged, never capped");
  assert.deepEqual(row.openAsks, { count: 1, oldestAgeMs: 10_000 });
  assert.equal(row.heldTrades, 1);
  assert.equal(row.blockers.OUT_OF_ALLOCATION.count, 2);
  assert.equal(row.treasury.emergencyISK, 1_500_000_000);
  assert.equal(view.estateDispatchBlocker.requirements, 1);
  account.cashISK += 1;
  assert.equal(summarizeFactionMarkets(state, 11_000, { employerOf: employers.getEmployer }).factions[0].ledgerBalanced, false,
    "money from nowhere shows up");
});


test("runtime exposes buying counters only through the Market snapshot", () => {
  const create = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime;
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  state.stationTradingBuyingSkips = { [owner.factionID]: { shopReserve: 2, buyLimit: 3, busyStationCap: 4 } };
  state.stationTrades = { bought: { tradeID: "bought", corporationID: owner.corporationID,
    kind: "buy", status: "settled", typeID: 34, stationID: 60003760, quantity: 2, price: 5, settledAtMs: 1 } };
  const economy = create({ config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } });
  economy._testing.setRuntimeStateForTest(state, 1);
  const result = economy.getMarketSnapshot({ nowMs: 1, stationID: 60003760,
    limits: { maxStations: 0, maxTotalRows: 0, topItems: 0 } });
  assert.equal(result.snapshot.schemaVersion, 3);
  const faction = result.snapshot.buyingGuards.factions.find(row => row.factionID === owner.factionID);
  assert.deepEqual(faction.purchases, { count: 1, valueISK: 10 });
  assert.deepEqual(faction.skipped, { shopReserve: 2, seedReserve: 0, buyLimit: 3, busyStationCap: 4 });
  const status = JSON.stringify(economy.getStatus());
  assert.equal(status.includes('"buyingGuards"'), false);
  assert.equal(status.includes('"stationTradingBuyingSkips"'), false);
});


// #578 (TickGap): the world snapshot, finished in time slices, is the snapshot the one-piece call gives.
test("getMarketSnapshotSliced gives the same world snapshot as getMarketSnapshot, plus what slicing cost", async () => {
  const create = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime;
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const economy = create({ config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } });
  economy._testing.setRuntimeStateForTest(state, 1);
  const options = { nowMs: 1, limits: { maxStations: 5_000, maxRowsPerStation: 0, topItems: 30 } };
  const whole = economy.getMarketSnapshot(options);
  const sliced = await economy.getMarketSnapshotSliced(options);
  const { slices, stockUnsettled, ...rest } = sliced;
  assert.equal(stockUnsettled, true, "this runtime's stock cache is not ready, so the sliced answer says its stock is unsettled");
  assert.ok(slices && slices.turns >= 1 && Number.isFinite(slices.maxTurnMs));
  assert.deepEqual(JSON.parse(JSON.stringify(rest)), JSON.parse(JSON.stringify(whole)));
  const one = await economy.getMarketSnapshotSliced({ nowMs: 1, stationID: 1, limits: { maxStations: 1 } });
  assert.equal(one.running, true, "an unknown station is still a plain answer");
});

// #578: the pulse hands back the stock map every time; only a map that really changed makes a sliced build "unsettled".
test("the stock generation moves only when the stock map is really replaced, not on every pulse", async () => {
  const create = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime;
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const economy = create({ config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } });
  economy._testing.setRuntimeStateForTest(state, 1);
  economy._testing.setStockCacheForTest([], { ready: true });
  const held = economy._testing.getStockMapForTest();
  const before = economy._testing.getStockCacheGenerationForTest();
  economy._testing.adoptStockSnapshotForTest(held);
  economy._testing.adoptStockSnapshotForTest(null);
  assert.equal(economy._testing.getStockCacheGenerationForTest(), before, "the same map handed back every pulse is not a change");
  const options = { nowMs: 1, limits: { maxStations: 5_000, maxRowsPerStation: 0, topItems: 30 } };
  const settled = await economy.getMarketSnapshotSliced(options);
  assert.ok(!("stockUnsettled" in settled), "a ready cache and an unchanged generation: the answer is settled");
  economy._testing.adoptStockSnapshotForTest(new Map());
  assert.equal(economy._testing.getStockCacheGenerationForTest(), before + 1, "a different map is a change");
});
