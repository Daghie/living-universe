"use strict";

// Market lane B shipped with ALL widening switches ON (owner order 50, 9 Dec 2026). The pool order says a war basket
// reaches gas (rank 3), PI (planetary, rank 6) and salvage (rank 7); until now nothing proved that a war ASK is really
// placed for those kinds on the shipped defaults. These rows drive the real path end to end:
//   shipped schema defaults -> the 21-marketCampaigns stage opens a campaign (real basket pick, real catalog goods) ->
//   createFactionMarkets.reviewSale lists the war ask for each kind (real classify, real surplus-kind gates, real undercut
//   price and chest) -> the ask carries the campaign id and its given-up value stays inside the 2% chest.
// The exchange only RECORDS what the placement path hands it (the same recorder as tradeWarsLaneB LB-6); it decides nothing.
// Bites: each kind's own switch OFF -> that kind gets NO war ask; every basket-widening switch OFF -> the b27 3+2 basket
// leaves the expensive kinds out -> no war ask for them.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const gates = require("../src/config/subsystemGates");
const schema = require("../src/config/schema/xeve.js");
const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const proof = require("../src/_secondary/factionMarkets/tradeWarProof");
const { createFactionMarkets, surplusCategories } = require("../src/_secondary/factionMarkets");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");
const realCatalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const worldData = require("../src/space/worldData");
const { areFriendly } = require("../src/space/npc/governance/factionFriendship");

const FRESH = Object.fromEntries(schema.map((entry) => [entry.key, entry.defaultValue]));
const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 100 * DAY;
const REGION = 10000099, SYSTEM = 30009999, OWN_STATION = 60099001, ENEMY_STATION = 60099002;
const CASH_ISK = 1_000_000_000;
const empires = employers.EMPLOYERS.filter((row) => !row.pirate);
const sorted = empires.slice().sort((x, y) => x.factionID - y.factionID);
const A = sorted[0];
const B = sorted.find((row) => !areFriendly(A.factionID, row.factionID));

// The widening basket/lane switches of the shipped set (lane B) and the two lane-A kind switches that let gas / salvage /
// PI list at all. Names from the schema, not typed from memory: a rename makes a row below fail loudly.
const BASKET_SWITCHES = ["livingEconomyTradeWarBasketGrowthEnabled", "livingEconomyTradeWarTwoCampaignsEnabled",
  "livingEconomyTradeWarOrderLanesEnabled", "livingEconomyTradeWarShipsEnabled"];
const KIND_SWITCH = { raw_gas: "livingEconomyMarketGasSurplusEnabled", salvage: "livingEconomyMarketPiSalvageSurplusEnabled",
  planetary: "livingEconomyMarketPiSalvageSurplusEnabled" };

// Real catalog goods of the three widened kinds (the same rows the pulse sells and buys).
const firstGood = (category) => realCatalog.TRADE_GOODS.find((good) => good.category === category);
const KINDS = ["raw_gas", "salvage", "planetary"];
const GOOD = {
  raw_gas: realCatalog.getGood([...require("../src/_secondary/gasSiteCatalog").BY_TYPE.keys()][0]),
  salvage: firstGood("salvage"), planetary: firstGood("planetary"),
};
// Cheap filler goods (enemy asks 0.01..0.03, below any kind ask): in the b27 3+2 basket these take every undercut slot, ahead of the three kinds.
const FILLER = [{ typeID: 34, ask: 0.01 }, { typeID: 35, ask: 0.02 }, { typeID: 36, ask: 0.03 }];
const enemyAskOf = (kind) => Math.round(GOOD[kind].priceAnchor * 0.9 * 100) / 100; // 10% under the reference, dearer than every filler (b27 order puts them last)

test("kinds: the three widened kinds are real catalog goods of the categories the pool order names", () => {
  for (const kind of KINDS) {
    assert.ok(GOOD[kind], `a real ${kind} good exists in the catalog`);
    assert.equal(GOOD[kind].category, kind);
    assert.equal(campaigns.categoryRank(kind) < campaigns.categoryRank("ship"), true, `${kind} is in the owner's pool order before ships`);
  }
  assert.equal(realCatalog.getGood(34).category, "low_mineral");
  for (const key of [...Object.values(KIND_SWITCH), ...BASKET_SWITCHES]) {
    assert.ok(schema.some((entry) => entry.key === key), `${key} is a schema key`);
  }
});

// The real pulse reads each switch from config with these exact expressions (livingEconomyRuntime port); a test cannot
// call that closure, so a source row pins that the mirror below is the shipped wiring.
test("kinds: the port wiring this file mirrors is the one the runtime ships", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");
  for (const [method, key] of [["tradeWarBasketGrowthEnabled", "livingEconomyTradeWarBasketGrowthEnabled"],
    ["tradeWarTwoCampaignsEnabled", "livingEconomyTradeWarTwoCampaignsEnabled"], ["tradeWarOrderLanesEnabled", "livingEconomyTradeWarOrderLanesEnabled"],
    ["tradeWarShipsEnabled", "livingEconomyTradeWarShipsEnabled"]]) {
    assert.match(source, new RegExp(`${method}: \\(\\) => gates\\.isEnabled\\("livingEconomy\\.tradeWars", config\\) &&\\s+config\\.${key} === true`),
      `${method} reads ${key} === true`);
  }
  assert.match(source, /return require\("\.\.\/\.\.\/\.\.\/_secondary\/factionMarkets"\)\.surplusCategories\(config\.livingEconomyFactionSurplusCategories,\s+id => gates\.isEnabled\(id, config\)\)/,
    "the surplus kinds a faction may list come from surplusCategories(config list, gates)");
});

// ---- harness: same world as b33MarketSwitchesOn (one empire pair, one region, two stations) -------------------------------------
const originalSystemByID = worldData.getSolarSystemByID;
const originalStationByID = worldData.getStationByID;
test.after(() => { worldData.getSolarSystemByID = originalSystemByID; worldData.getStationByID = originalStationByID; });
worldData.getSolarSystemByID = (id) => (Number(id) === SYSTEM ? { solarSystemID: SYSTEM, regionID: REGION } : originalSystemByID(id));
worldData.getStationByID = (id) => ([OWN_STATION, ENEMY_STATION].includes(Number(id))
  ? { stationID: Number(id), solarSystemID: SYSTEM, regionID: REGION } : originalStationByID(id));

const STATIONS = [{ stationID: OWN_STATION, factionID: A.factionID, solarSystemID: SYSTEM, regionID: REGION },
  { stationID: ENEMY_STATION, factionID: B.factionID, solarSystemID: SYSTEM, regionID: REGION }];
const enemyAsks = () => [...FILLER, ...KINDS.map((kind) => ({ typeID: GOOD[kind].typeID, ask: enemyAskOf(kind) }))];
const catalog = { ...realCatalog, STATIONS, getStation: (id) => STATIONS.find((row) => row.stationID === Number(id)) || null };

function portFor(state, config) {
  const trades = enemyAsks().map((row, index) => ({ tradeID: `e${index}`, kind: "sell", status: "open",
    corporationID: B.corporationID, stationID: ENEMY_STATION, typeID: row.typeID, price: row.ask, quantity: 1000 }));
  const on = (key) => gates.isEnabled("livingEconomy.tradeWars", config) && config[key] === true;
  return { runtimeState: state, tradeWarsEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config), markEconomyMetaDirty: () => {},
    getStationExchange: () => ({ list: () => trades, cancel: async () => {} }),
    accountFor: () => ({ cashISK: CASH_ISK }),
    getCorporationStockLedger: () => ({ factionResources: { available: (factionID, typeID, stationID) =>
      factionID === A.factionID && stationID === OWN_STATION ? 5000 : 0 } }),
    catalog,
    tradeWarEconomicTriggerEnabled: () => on("livingEconomyTradeWarEconomicTriggerEnabled"),
    tradeWarColdStartEnabled: () => on("livingEconomyTradeWarColdStartEnabled"),
    tradeWarBasketGrowthEnabled: () => on("livingEconomyTradeWarBasketGrowthEnabled"),
    tradeWarTwoCampaignsEnabled: () => on("livingEconomyTradeWarTwoCampaignsEnabled"),
    tradeWarOrderLanesEnabled: () => on("livingEconomyTradeWarOrderLanesEnabled"),
    tradeWarShipsEnabled: () => on("livingEconomyTradeWarShipsEnabled"),
    tradeWarPhantomBidFloorEnabled: () => on("livingEconomyTradeWarPhantomBidFloorEnabled") };
}

async function openWar(config) {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  process.env.EVEJS_TEST_TRADE_WAR = "auto";
  const logger = require("../src/utils/logger"), info = logger.info;
  logger.info = () => {};
  try {
    const state = {};
    await stage.run({ port: portFor(state, config), livingState: { encounters: {}, flights: {} }, nowMs: NOW });
    return state;
  } finally {
    logger.info = info;
    if (saved === undefined) delete process.env.EVEJS_TEST_TRADE_WAR; else process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
}

// One review per kind through the REAL placement path; the recorder only remembers what the path asks it to list.
async function reviewKinds(state, config) {
  const rows = [], listed = [];
  const exchange = { list: () => rows, cancel: async () => true, sellToBid: async () => { throw Error("no bid fill"); },
    sell: async (input, onCreated) => { const row = { ...input, kind: "sell", status: "open", tradeID: `station-sale:${rows.length}` };
      rows.push(row); listed.push(input); onCreated?.(row); return row; } };
  const allowed = surplusCategories(config.livingEconomyFactionSurplusCategories, (id) => gates.isEnabled(id, config));
  const markets = createFactionMarkets({ state, catalog, exchange, employers, nowMs: NOW,
    access: { authorize: () => true, authorizeTransport: () => true }, accountFor: () => ({ factionID: A.factionID, cashISK: CASH_ISK, escrowISK: 0 }),
    treasuryEnabled: false, surplusEnabled: gates.isEnabled("livingEconomy.factionSurplusSales", config),
    surplusCategories: allowed, balances: [], stations: [],
    readBook: async () => ({ sells: enemyAsks().map((row, index) => ({ order_id: `b${index}`, type_id: row.typeID, owner_id: B.corporationID,
      station_id: ENEMY_STATION, price: row.ask, vol_remaining: 1000, source: "living_station" })), buys: [] }) });
  const result = {};
  for (const kind of KINDS) {
    const good = GOOD[kind];
    const before = listed.length;
    await markets.reviewSale({ target: { factionID: A.factionID, corporationID: A.corporationID, stationID: OWN_STATION, typeID: good.typeID, quantity: 10 },
      station: { stationID: OWN_STATION, regionID: REGION, factionID: A.factionID }, good, valuation: good.priceAnchor,
      available: 5000, ready: 5000, localFloor: 10, ownUseNeed: 0, batchUseNeed: 0 });
    result[kind] = listed.slice(before);
  }
  return { result, allowed, listed };
}

const campaignOf = (state) => Object.values(state.factionMarkets?.tradeWars?.campaigns || {})[0];
const warAsks = (list) => list.filter((input) => input.tradeWarCampaignID);
const without = (config, keys) => ({ ...config, ...Object.fromEntries(keys.map((key) => [key, false])) });

test("kinds ON (shipped defaults): the war basket carries a gas, a salvage and a PI good", async () => {
  const state = await openWar(FRESH);
  const campaign = campaignOf(state);
  assert.ok(campaign, "a war opened a campaign on a fresh server");
  assert.equal(campaign.modes.wideBasket, true, "widened basket on the shipped defaults");
  const types = new Set(campaign.basket.map((row) => row.typeID));
  for (const kind of KINDS) assert.ok(types.has(GOOD[kind].typeID), `${kind} good ${GOOD[kind].typeID} is in the war basket`);
  const order = campaign.basket.map((row) => campaigns.categoryRank(realCatalog.getGood(row.typeID)?.category));
  assert.deepEqual(order, order.slice().sort((x, y) => x - y), "the basket keeps the owner's pool order");
});

test("kinds ON (shipped defaults): a war ask is really placed for gas, salvage and PI, inside the 2% chest", async () => {
  const state = await openWar(FRESH);
  const campaign = campaignOf(state);
  const { result, allowed } = await reviewKinds(state, FRESH);
  for (const kind of KINDS) assert.ok(allowed.includes(kind === "raw_gas" ? "gas" : kind), `${kind} is a listable surplus kind on the defaults`);
  let givenUpCents = 0;
  for (const kind of KINDS) {
    const asks = warAsks(result[kind]);
    assert.equal(asks.length, 1, `${kind}: one war ask placed (all listings: ${JSON.stringify(result[kind].map((i) => i.tradeWarCampaignID || "plain"))})`);
    const ask = asks[0];
    assert.equal(ask.typeID, GOOD[kind].typeID);
    assert.equal(ask.tradeWarCampaignID, campaign.id);
    assert.ok(ask.price < enemyAskOf(kind), `${kind}: the war ask (${ask.price}) undercuts the enemy ask ${enemyAskOf(kind)}`);
    assert.ok(ask.tradeWarPerUnitCents >= 0);
    givenUpCents += ask.tradeWarPerUnitCents * ask.quantity;
  }
  const chest = Math.floor(CASH_ISK * 100 * campaigns.TRADE_WAR.BUDGET_SHARE);
  assert.ok(chest > 0 && givenUpCents <= chest, `given-up value of all three war asks ${givenUpCents} stays within the 2% chest ${chest}`);
  assert.ok(givenUpCents <= campaign.budgetCents, "and within the campaign's own share");
  const reserved = Object.values(campaign.counted || {}).reduce((sum, cents) => sum + cents, 0);
  assert.ok(reserved + campaign.spentCents <= campaign.budgetCents, "the campaign books the listings against its budget");
});

for (const kind of KINDS) {
  test(`kinds BITE: ${kind} kind switch OFF -> no ${kind} war ask, the other kinds keep theirs`, async () => {
    const config = without(FRESH, [KIND_SWITCH[kind]]);
    const state = await openWar(config);
    assert.ok(campaignOf(state), "the war still opens");
    const { result } = await reviewKinds(state, config);
    assert.equal(warAsks(result[kind]).length, 0, `${kind} lists no war ask with ${KIND_SWITCH[kind]} off`);
    assert.equal(result[kind].length, 0, `${kind} lists nothing at all with its switch off`);
    const siblings = KINDS.filter((other) => KIND_SWITCH[other] !== KIND_SWITCH[kind]);
    for (const other of siblings) assert.equal(warAsks(result[other]).length, 1, `${other} is unaffected`);
  });
}

test("kinds BITE: every basket-widening switch OFF -> the b27 3+2 basket leaves gas, salvage and PI out: no war ask for them", async () => {
  const config = without(FRESH, BASKET_SWITCHES);
  const state = await openWar(config);
  const campaign = campaignOf(state);
  assert.ok(campaign, "the war still opens (the trade-war switch itself is on)");
  assert.notEqual(campaign.modes.wideBasket, true, "legacy basket");
  assert.equal(campaign.basket.length <= campaigns.TRADE_WAR.UNDERCUT_TYPES + campaigns.TRADE_WAR.PREMIUM_TYPES, true, "b27 size");
  const { result } = await reviewKinds(state, config);
  for (const kind of KINDS) assert.equal(warAsks(result[kind]).length, 0, `${kind}: no war ask on the legacy basket`);
});

test("kinds BITE: trade wars switched off -> no campaign, so no kind gets a war ask", async () => {
  const config = { ...FRESH, livingEconomyTradeWarsEnabled: false };
  const state = await openWar(config);
  assert.equal(campaignOf(state), undefined);
  const { result } = await reviewKinds(state, config);
  for (const kind of KINDS) assert.equal(warAsks(result[kind]).length, 0, `${kind}: no war ask without a war`);
});
