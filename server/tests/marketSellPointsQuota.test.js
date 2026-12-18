"use strict";
require("./helpers/testEnv")();

// MARKETS LANE D: the sell review's two new rules at a home station and at a sell point - the home-share quota
// (an over-quota home target lists nothing and gives up its open ask) and the sell-only station allowance (an ask at
// the faction's sell point survives even though the faction does not own the station). D25-D27 pin the consumer
// branches; D28-D31 pin the SELECTION itself (point counting, first-delivery guard, top-by-value ranking, share).
// Rows D25-D31.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");
const { homeQuotaFor } = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const HOME = 60000005, POINT = 60012345, TYPE = 34, REGION = 10000069;
const good = { typeID: TYPE, name: "Tritanium", category: "low_mineral", priceAnchor: 10 };
const catalog = { CATEGORY: { ORE: "ore" }, getGood: (id) => (Number(id) === TYPE ? good : null),
  isMineralGood: (row) => ["low_mineral", "high_mineral"].includes(row?.category) };
const pirate = employers.EMPLOYERS.find((row) => row.pirate);

function fixture({ rows = [], authorize = () => true, sellPoints = null, stationID = HOME } = {}) {
  const state = {}, calls = [];
  const account = { factionID: pirate.factionID, cashISK: 1e9, escrowISK: 0 };
  const list = [...rows];
  const exchange = {
    list: () => list,
    sell: async (input) => { calls.push(["sell", input]); const row = { ...input, kind: "sell", status: "open", orderID: "9" }; list.push(row); return row; },
    cancel: async (orderID) => { calls.push(["cancel", orderID]); return true; },
  };
  const station = { stationID, regionID: REGION, factionID: pirate.factionID };
  const markets = createFactionMarkets({ state, catalog, exchange, employers, nowMs: 10 * 86_400_000,
    access: { authorize: (_employer, id) => authorize(Number(id)), authorizeTransport: () => true },
    accountFor: () => account, treasuryEnabled: false, surplusEnabled: true, balances: [], stations: [station],
    brokerBudgetPercent: 1, readBook: async () => ({ sells: [] }),
    ...(sellPoints ? { sellPoints } : {}) });
  return { state, calls, markets, station,
    target: (overrides = {}) => ({ factionID: pirate.factionID, corporationID: pirate.corporationID,
      stationID, typeID: TYPE, quantity: 10, ...overrides }) };
}

const openAsk = { tradeID: "t1", kind: "sell", status: "open", orderID: "1", stationID: HOME, typeID: TYPE,
  corporationID: pirate.corporationID, remainingQuantity: 40, price: 12, createdAtMs: 0, durationDays: 30, surplusAsk: true };

test("D25 quota: an over-quota home target cancels its open ask and lists nothing", async () => {
  const f = fixture({ rows: [openAsk] });
  const outcome = await f.markets.reviewSale({ target: f.target(), station: f.station, good, valuation: 10,
    available: 100, mineral: { typeID: TYPE, sellFloor: 30 }, ready: 100, localFloor: 10, homeQuotaBlocked: true });
  assert.equal(outcome.changes, 1);
  assert.deepEqual(f.calls, [["cancel", "1"]]);
});

test("D26 quota off: the same target is reviewed normally (the old behaviour)", async () => {
  const f = fixture({ rows: [openAsk] });
  const outcome = await f.markets.reviewSale({ target: f.target(), station: f.station, good, valuation: 10,
    available: 100, mineral: { typeID: TYPE, sellFloor: 30 }, ready: 100, localFloor: 10 });
  assert.deepEqual(f.calls, [], "the ask stays: it is allowed and its price is fine");
  assert.equal(outcome.changes, 0);
});

test("D27 sell point: an open ask there survives the station check, and without the sell point it is cancelled", async () => {
  const point = { enabled: true, isSellPoint: (_factionID, stationID) => Number(stationID) === POINT };
  const ask = { ...openAsk, stationID: POINT };
  const allowed = fixture({ rows: [ask], authorize: () => false, sellPoints: point, stationID: POINT });
  const kept = await allowed.markets.reviewSale({ target: allowed.target(), station: allowed.station, good,
    valuation: 10, available: 100, mineral: { typeID: TYPE, sellFloor: 30 }, ready: 100, localFloor: 0 });
  assert.deepEqual(allowed.calls, [], "the sell-only station allowance keeps the ask");
  assert.equal(kept.changes, 0);
  const refused = fixture({ rows: [{ ...ask }], authorize: () => false, stationID: POINT });
  const cancelled = await refused.markets.reviewSale({ target: refused.target(), station: refused.station, good,
    valuation: 10, available: 100, mineral: { typeID: TYPE, sellFloor: 30 }, ready: 100, localFloor: 0 });
  assert.deepEqual(refused.calls, [["cancel", "1"]]);
  assert.equal(cancelled.changes, 1);
});

// ---- the home-share SELECTION (review F1) ----
// The stage computes one blocked-key set from its targets and open asks and hands each key to reviewSale. The
// selection is the pure homeQuotaFor, called here with the exact arguments the stage passes (21-stationTrading.js):
// the real createSellPoints supplies isSellPoint/pointsFor/homeTargetAllowance, so the rows also pin the allowance
// and the pinned-point answers the runtime uses.
const P2 = 60012346, HOME2 = 60000007, HOME_SIDE = 60000006;

function pointsApi({ homeShare } = {}) {
  return sellPoints.createSellPoints({ root: {}, nowMs: 1000, markDirty: () => {},
    config: { livingEconomyMarketSellPointsEnabled: true, livingEconomyStationTradingEnabled: true,
      ...(homeShare === undefined ? {} : { livingEconomyMarketSellPointsHomeShare: homeShare }) },
    deps: { worldData: { getStationByID: (stationID) => ({ stationID }) },
      pick: (factionID) => (Number(factionID) === pirate.factionID
        ? [{ stationID: POINT, systemID: 1, regionID: 2, security: 0.3, stationsInSystem: 1, jumps: 3 },
          { stationID: P2, systemID: 3, regionID: 4, security: 0.2, stationsInSystem: 1, jumps: 4 }] : []) } });
}

function quotaFor(api, targets = new Map(), activeAsks = [], mainIDs = [HOME]) {
  return homeQuotaFor({ targets: targets.values(), activeAsks,
    employerOf: employers.getEmployer,
    isSellPoint: (factionID, stationID) => api.isSellPoint(factionID, stationID),
    pointsFor: (factionID) => api.pointsFor(factionID),
    isMainStation: (stationID) => mainIDs.includes(Number(stationID)),
    getGood: (typeID) => ({ typeID, priceAnchor: 1 }),
    allowanceOf: ({ homeCount, pointCount }) => api.homeTargetAllowance({ homeCount, pointCount }) });
}

const targetRow = (stationID, typeID, available) => ({ factionID: pirate.factionID,
  corporationID: pirate.corporationID, stationID, typeID, quantity: 1, available });
const targetMapOf = (rows) => new Map(rows.map((row) => [`${row.factionID}:${row.stationID}:${row.typeID}`, row]));
const homeKey = (typeID, stationID = HOME) => `${pirate.factionID}:${stationID}:${typeID}`;
const sortKeys = (set) => [...set].sort();
const lowFour = (prefix) => [prefix(101), prefix(103), prefix(105), prefix(106)].sort();

test("D28 quota set: home and point targets are counted, asks dedupe, buys never count; 0.25 keeps the top two", () => {
  const api = pointsApi();
  const targets = targetMapOf([
    targetRow(HOME, 101, 10), targetRow(HOME, 102, 90), targetRow(HOME, 103, 50),
    targetRow(HOME, 104, 70), targetRow(HOME, 105, 30), targetRow(HOME, 106, 60),
    targetRow(POINT, 35, 1),
  ]);
  const asks = [
    { kind: "sell", status: "open", corporationID: pirate.corporationID, stationID: POINT, typeID: 35 },    // target already counted it
    { kind: "sell", status: "cancelling", corporationID: pirate.corporationID, stationID: P2, typeID: 36 }, // second point
    { kind: "sell", status: "open", corporationID: pirate.corporationID, stationID: P2, typeID: 36 },        // duplicate ask
    { kind: "buy", status: "open", corporationID: pirate.corporationID, stationID: P2, typeID: 37 },         // never a point
    { kind: "sell", status: "open", corporationID: pirate.corporationID, stationID: HOME, typeID: 99 },      // a home ask is no point
  ];
  // home 6 + points 2 (POINT:35, P2:36) -> ceil(0.25 x 8) = 2 kept: the two highest values (102, 104).
  const blocked = quotaFor(api, targets, asks);
  assert.deepEqual(sortKeys(blocked), lowFour(homeKey));
  assert.equal(blocked.size, 4);
});

test("D29 first delivery: no point stock or ask keeps every home target; one point ask starts the quota", () => {
  const api = pointsApi();
  const targets = targetMapOf([10, 90, 50, 70, 30, 60].map((available, index) => targetRow(HOME, 101 + index, available)));
  assert.deepEqual(sortKeys(quotaFor(api, targets)), [], "nothing at a point yet: a faction never stops selling");
  const ask = { kind: "sell", status: "open", corporationID: pirate.corporationID, stationID: POINT, typeID: 35 };
  // home 6 + points 1 -> ceil(0.25 x 7) = 2 kept, the four lowest-value home targets blocked.
  assert.deepEqual(sortKeys(quotaFor(api, targets, [ask])), lowFour(homeKey));
});

test("D30 ranking: value decides, ties by typeID then stationID; a non-main side station never competes", () => {
  const api = pointsApi();
  const targets = targetMapOf([
    targetRow(HOME, 301, 10), targetRow(HOME, 302, 50), targetRow(HOME2, 303, 50), targetRow(HOME, 304, 50),
    targetRow(HOME_SIDE, 305, 5), // a side station's surplus is carried to the main: never one of the home rows
    ...([401, 402, 403, 404].map((typeID) => targetRow(POINT, typeID, 1))),
  ]);
  // home 4 + points 4 -> ceil(0.25 x 8) = 2 kept: 302 then 303 (equal values, lower typeID first); 304 and 301 go.
  const blocked = quotaFor(api, targets, [], [HOME, HOME2]);
  assert.deepEqual(sortKeys(blocked), [homeKey(304), homeKey(301)].sort());
  assert.equal(blocked.has(homeKey(305, HOME_SIDE)), false, "a side station is never a home target");
});

test("D31 share: the default 0.25 and a changed share select different sets", () => {
  const targets = targetMapOf([
    targetRow(HOME, 101, 10), targetRow(HOME, 102, 90), targetRow(HOME, 103, 50),
    targetRow(HOME, 104, 70), targetRow(HOME, 105, 30), targetRow(HOME, 106, 60),
    targetRow(POINT, 35, 1), targetRow(P2, 36, 1),
  ]);
  assert.equal(pointsApi().homeShare, 0.25, "the xeve default");
  assert.deepEqual(sortKeys(quotaFor(pointsApi(), targets)), lowFour(homeKey));
  // home 6 + points 2: 0.5 -> ceil(4) = 4 kept (block 105, 101); 1 -> all kept; 0 -> none kept.
  assert.deepEqual(sortKeys(quotaFor(pointsApi({ homeShare: 0.5 }), targets)), [homeKey(101), homeKey(105)]);
  assert.deepEqual(sortKeys(quotaFor(pointsApi({ homeShare: 1 }), targets)), []);
  assert.deepEqual(sortKeys(quotaFor(pointsApi({ homeShare: 0 }), targets)),
    [101, 102, 103, 104, 105, 106].map((typeID) => homeKey(typeID)).sort());
});
