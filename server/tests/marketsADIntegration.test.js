"use strict";

// LU markets AD integration (lane A's surplus kinds x lane D's pirate sell points). Coord ruling (9 Dec):
// the surplus kinds must keep selling when lane D is on - hauled to the sell point, need kept, no mint.
// Rows:
// AD1 (F1): with lane D on, a home station's salvage surplus ABOVE the factory need is offered to the sell point;
//     sellable keeps the lane-A need (twice it for gas); the custody trip moves the offered units once (no mint).
// AD2 (F2): lane D's home-share quota never cancels a gas/salvage/planetary home ask (the old kinds still cancel).
// AD3 (F3): a pirate faction that has a sell point builds its market line at the industry station.
// RED on the plain merge commit cece5eb2b; green after F1/F2/F3.

// AD3 reads the runtime's module config, so the lane D switch must be on before the first product require
// loads the config manager: set through the preamble (its own process), never by hand.
require("./helpers/testEnv")({ marketSellPointsEnabled: "true" });

const test = require("node:test");
const assert = require("node:assert/strict");
const side = require("../src/_secondary/factionMarkets/sideSurplusFreight");
const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");
const markets = require("../src/_secondary/factionMarkets");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { fixture, employer: freightEmployer, NOW } = require("./helpers/factoryFreight");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");

const MAIN = 20, POINT = 50, SALVAGE = 25595, GAS = 25268;
const fakeMain = { isMainStation: id => Number(id) !== 10, mainStationIDOf: id => (Number(id) === 10 ? MAIN : Number(id)) };
const goodFor = typeID => ({ typeID, name: `fx-${typeID}`,
  category: typeID === SALVAGE ? "salvage" : typeID === GAS ? "raw_gas" : "combat_module",
  priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });

function pointApi() {
  return sellPoints.createSellPoints({ root: {},
    config: { livingEconomyMarketSellPointsEnabled: true, livingEconomyStationTradingEnabled: true },
    deps: { worldData: { getStationByID: stationID => ({ stationID }) },
      pick: factionID => (Number(factionID) === freightEmployer.factionID
        ? [{ stationID: POINT, systemID: 9, regionID: 8, security: 0.3, stationsInSystem: 3, jumps: 5 }] : []) },
    nowMs: NOW, markDirty: () => {} });
}

function world() {
  const f = fixture(1);
  f.catalog.isMineralGood = good => good?.category === "mineral";
  f.catalog.getGood = goodFor;
  f.services.sideSurplus = { enabled: () => true, categories: () => ["salvage"], mainStation: fakeMain,
    sellPoints: () => pointApi() };
  return f;
}

function offers(f, { categories = ["salvage"], requirements = [], targets = new Map() } = {}) {
  return side.opportunities({ state: f.state, pool: f.pool, access: f.access, catalog: f.catalog,
    routePlanner: f.routePlanner, balances: f.pool.listBalances(), targets, requirements,
    factoryBatches: [], categories,
    employers, mainStation: fakeMain, sellPoints: f.services.sideSurplus.sellPoints,
    isStationTransferSpec: () => false, classify: markets.classify,
    readyMineralStock: require("../src/_secondary/factionMarkets/eligibility").readyMineralStock,
    createBatchProtection: require("../src/_secondary/factoryBatchProtection").createFactoryBatchProtection,
    reportFailure: (_stage, _item, error) => { throw error; }, nowMs: NOW, deferMs: 0 });
}

test("AD1 with lane D on, salvage surplus at a home station is hauled to the sell point with the need kept", () => {
  // sellable: keep = band ceil(10 x 5/3) + the lane-A need; gas keeps twice the need.
  assert.equal(side.sellable({ kind: "salvage", available: 100, own: { quantity: 10 }, laneNeed: 30 }), 53,
    "100 under a band of 17 and a need of 30: 53 surplus");
  assert.equal(side.sellable({ kind: "gas", available: 100, own: { quantity: 10 }, laneNeed: 30 }), 23,
    "gas keeps twice the need");
  const f = world(); f.credit(MAIN, SALVAGE, 100);
  const target = new Map([[`${freightEmployer.factionID}:${MAIN}:${SALVAGE}`, { quantity: 10 }]]);
  const rows = offers(f, { requirements: [f.request(MAIN, SALVAGE, 30)], targets: target });
  assert.equal(rows.length, 1, "the salvage surplus is offered while lane D is on");
  assert.equal(rows[0].destinationStation.stationID, POINT, "the offer rides to the sell point");
  assert.equal(rows[0].sourceAvailable, 53, "the factory need stays home");
  // No mint: the offered units leave custody at the source and arrive once at the point.
  f.pool.setSellPointDestination((_corporationID, stationID) => Number(stationID) === POINT);
  const details = { corporationID: freightEmployer.corporationID, stationID: MAIN, destinationStationID: POINT,
    token: "ad-seed:1", items: [{ typeID: SALVAGE, quantity: rows[0].sourceAvailable }], authority: "outpost-logistics" };
  assert.equal(f.pool.transfer(details).status, "in-transit");
  assert.equal(f.pool.settleTransfer({ ...details, delivered: true }).success, true);
  assert.equal(f.pool.available(freightEmployer.factionID, SALVAGE, MAIN), 47, "the need stays at home");
  assert.equal(f.pool.available(freightEmployer.factionID, SALVAGE, POINT), 53, "the sold units arrive once");
});

const HOME = 60000005, REGION = 10000069;
const pirate = employers.EMPLOYERS.find(row => row.pirate);
const kinds = {
  gas: { typeID: GAS, name: "Cytoserocin", category: "raw_gas", priceAnchor: 40_000 },
  salvage: { typeID: SALVAGE, name: "Alloyed Bar", category: "salvage", priceAnchor: 1_000 },
  planetary: { typeID: 2268, name: "Aqueous Liquids", category: "planetary", priceAnchor: 3 },
  mineral: { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 10 },
};
const quotaCatalog = { CATEGORY: { ORE: "ore" }, getGood: id => Object.values(kinds).find(good => good.typeID === Number(id)) || null,
  isMineralGood: good => ["low_mineral", "high_mineral"].includes(good?.category) };

function quotaFixture(typeID, rows = []) {
  const calls = [], account = { factionID: pirate.factionID, cashISK: 1e9, escrowISK: 0 };
  const station = { stationID: HOME, regionID: REGION, factionID: pirate.factionID };
  const list = [...rows];
  const exchange = { list: () => list,
    sell: async (input) => { calls.push(["sell", input]); const row = { ...input, kind: "sell", status: "open", orderID: "9" };
      list.push(row); return row; },
    cancel: async (orderID) => { calls.push(["cancel", orderID]); const row = list.find(r => r.orderID === orderID);
      if (row) row.status = "cancelled"; return true; } };
  const api = markets.createFactionMarkets({ state: {}, catalog: quotaCatalog, exchange, employers, nowMs: 10 * 86_400_000,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => account, treasuryEnabled: false,
    surplusEnabled: true, balances: [], stations: [station], brokerBudgetPercent: 1,
    readBook: async () => ({ sells: [] }),
    surplusCategories: ["mineral", "gas", "salvage", "planetary"] });
  return { calls, api, station,
    review: extra => api.reviewSale({ target: { factionID: pirate.factionID, corporationID: pirate.corporationID,
      stationID: HOME, typeID, quantity: 10 }, station, good: quotaCatalog.getGood(typeID), valuation: 0,
      available: 100, mineral: null, ready: 0, localFloor: 10, ...extra }) };
}

const openAskOf = typeID => ({ kind: "sell", status: "open", orderID: "1", stationID: HOME, typeID,
  corporationID: pirate.corporationID, remainingQuantity: 40, price: 1_000, createdAtMs: 0, durationDays: 30, surplusAsk: true });

test("AD2 the home-share quota does not cancel a gas/salvage/planetary home ask", async () => {
  for (const kind of ["gas", "salvage", "planetary"]) {
    const f = quotaFixture(kinds[kind].typeID, [openAskOf(kinds[kind].typeID)]);
    const outcome = await f.review({ homeQuotaBlocked: true });
    assert.deepEqual(f.calls, [], `${kind}: the lane-A home ask survives the quota`);
    assert.equal(outcome.handled, true);
  }
  // Control: the quota's old-kind rule still bites - a blocked home mineral ask is cancelled.
  const mineral = quotaFixture(kinds.mineral.typeID, [openAskOf(kinds.mineral.typeID)]);
  const outcome = await mineral.review({ homeQuotaBlocked: true, valuation: 10, mineral: { typeID: 34, sellFloor: 30 } });
  assert.deepEqual(mineral.calls, [["cancel", "1"]], "the old kinds still obey the home share");
  assert.equal(outcome.changes, 1);
});

const ARBALEST = 16519; // the A market-line fixture's war good: permanent T1 fabrication recipe, 5 per batch
const MINERALS = [34, 35, 36, 37, 38, 39, 40];

test("AD3 a pirate faction with a sell point builds the market line at its industry station", async () => {
  const station = { ...catalog.STATIONS[0], corporationID: pirate.corporationID, factionID: pirate.factionID,
    hubTier: "local", demand: { combat_module: 1, ammo: 1, drone: 1 },
    production: { combat_module: 1, ammo: 1, drone: 1 }, seedBaseStock: false, factionResourceAccess: true };
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  // The pin lane D writes on first use; sellStationFor answers it for this faction.
  state.factionMarkets = { sellPoints: { [String(pirate.factionID)]: { revision: 1, pickedAtMs: 0,
    points: [{ stationID: POINT, systemID: 9, regionID: 8, security: 0.3, jumps: 5 }] } } };
  // sellPoints validates a pin against worldData; the fast lane has no world, so answer the station lookups only.
  const worldPath = require.resolve("../src/space/worldData");
  const realWorld = require.cache[worldPath];
  require.cache[worldPath] = { id: worldPath, filename: worldPath, loaded: true,
    exports: { getStationByID: stationID => ({ stationID: Number(stationID) }) } };
  try {
    const stockMap = new Map(MINERALS.map(id => [id, 1_000_000]));
    const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: 1_000_000, price: 1 });
    const deps = { marketLine: { warGoods: () => new Set([ARBALEST]) }, allStations: [station], stations: [station],
      priorityRequirements: [], factoryBatches: [], getStockRow };
    const candidates = await industry._testing.buildMarketCandidates(state, stockMap, deps, NOW,
      { hasWorker: stationID => Number(stationID) === Number(station.stationID) }, new Set());
    assert.equal(candidates.length, 1, "the pirate's market line builds with its sell point on");
    assert.equal(candidates[0].marketLine, true, "and it is tagged as a market line");
  } finally {
    if (realWorld) require.cache[worldPath] = realWorld;
    else delete require.cache[worldPath];
  }
});
