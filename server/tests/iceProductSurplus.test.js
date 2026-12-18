"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { buildPolicy, stationView } = require("../src/_secondary/mineralReservePolicy");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const { readyMineralStock } = require("../src/_secondary/factionMarkets/eligibility");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const owner = employers.EMPLOYERS.find(row => row.specialty === "industry");
const products = [
  { typeID: 16272, name: "Heavy Water", category: "ice_product", targetQuantity: 10, priceAnchor: 95 },
  { typeID: 17888, name: "Nitrogen Isotopes", category: "ice_product", targetQuantity: 20, priceAnchor: 620 },
];
const catalog = { CATEGORY: { ORE: "ore", ICE_PRODUCT: "ice_product" }, TRADE_GOODS: products,
  getGood: id => products.find(g => g.typeID === id), isMineralGood: () => false };

test("each refined ice product has its own three-day use target and bootstrap shelf without granting goods", () => {
  const stations = [10, 20].map(stationID => ({ stationID, name: `Base ${stationID}`, systemID: stationID + 100, corporationID: owner.corporationID,
    factionID: owner.factionID, factionResourceAccess: true }));
  const balances = [{ factionID: owner.factionID, stationID: 10, typeID: 16272, available: 1000 }];
  const deps = { stations, balances, livingState: {}, catalog, employer: employers.getEmployer,
    usage: { clock: { onlineMs: 86400000 }, rows: [
      { factionID: owner.factionID, stationID: 10, typeID: 16272, buckets: { 0: { used: 100 } } },
      { factionID: owner.factionID, stationID: 20, typeID: 16272, buckets: { 0: { used: 50 } } },
    ] }, fit: () => null, recipe: () => null, portion: () => null, family: () => null };
  const before = structuredClone(balances), policy = buildPolicy({}, deps, 1);
  const faction = policy.factions.find(row => row.factionID === owner.factionID);
  const heavy = faction.materials.find(row => row.typeID === 16272);
  const nitrogen = faction.materials.find(row => row.typeID === 17888);
  assert.equal(heavy.working, 450); assert.equal(heavy.sellFloor, 450); assert.equal(heavy.ready, 1000);
  assert.equal(nitrogen.working, 40); assert.equal(nitrogen.sellFloor, 40); assert.equal(nitrogen.ready, 0);
  assert.equal(stationView(stations[0], policy).mineralReserveTargets[16272], 300);
  assert.equal(stationView(stations[1], policy).mineralReserveTargets[16272], 150);
  assert.deepEqual(balances, before);
  assert.deepEqual(JSON.parse(JSON.stringify(policy)), policy);
});

test("ice surplus sells independently with mineral reserve bands and actual custody through restart and expiry", async () => {
  const rows = new Map();
  const read = id => {
    if (rows.has(id)) return structuredClone(rows.get(id));
    const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
    return children.length ? Object.fromEntries(children.map(([key, row]) =>
      [key.slice(id.length + 1), structuredClone(row)])) : null;
  };
  const makePool = () => createFactionResources({ read,
    write: (id, row) => { rows.set(id, structuredClone(row)); return true; },
    remove: id => rows.delete(id), authorize: () => true, authorizeTransport: () => true, flush: () => {} });
  let pool = makePool(), state = {}, account = { factionID: owner.factionID, cashISK: 100000, escrowISK: 0 }, disk;
  pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "ice-refined",
    items: [{ typeID: 16272, quantity: 1000 }] });
  const faction = { factionID: owner.factionID, bases: [{ stationID: 10 }, { stationID: 20 }] };
  const access = { authorize: () => true, authorizeTransport: (_owner, stationID) => stationID !== 30 };
  const remote = new Map(); let ambiguous = true;
  const makeExchange = () => createStationExchange({ state, pool, now: () => 1,
    accountFor: () => account, canUseStation: () => true,
    checkpoint: () => { disk = structuredClone({ state, account }); }, saleCosts: () => ({ broker: 100, tax: 0 }),
    saleLimit: input => readyMineralStock({ pool, access, faction, typeID: input.typeID }) - 300,
    market: async (method, request) => {
      if (method === "PlaceOrder") {
        remote.set("77", { state: "open", vol_remaining: request.quantity });
        if (ambiguous) throw Error("placement reply lost");
        return { order_id: "77" };
      }
      return remote.get(request.order_id);
    } });
  const makeMarkets = () => createFactionMarkets({ state, pool, access, catalog, exchange: makeExchange(), employers,
    accountFor: () => account, nowMs: 1, treasuryEnabled: false, surplusEnabled: true, brokerBudgetPercent: 1, // b22 C3: budget = per-listing cap here
    stations: [], readBook: async () => ({ sells: [] }) });
  const target = { factionID: owner.factionID, corporationID: owner.corporationID, stationID: 10, typeID: 16272, quantity: 100 };
  const input = { target, station: { stationID: 10, regionID: 1 }, good: products[0],
    valuation: 95, available: 1000, mineral: { typeID: 16272, sellFloor: 300 }, ready: 1000, localFloor: 100 };
  await assert.rejects(makeMarkets().reviewSale(input), /placement reply lost/);
  assert.equal(pool.available(owner.factionID, 16272, 10), 500, "five thirds of the faction floor remains");
  assert.equal(account.cashISK, 99900);
  ({ state, account } = structuredClone(disk)); pool = makePool(); ambiguous = false;
  await makeExchange().recover(); await makeExchange().recover();
  assert.equal(account.cashISK, 99900); assert.equal(pool.available(owner.factionID, 16272, 10), 500);
  assert.equal(Object.values(state.stationTrades).filter(row => row.status === "open").length, 1);
  remote.set("77", { state: "expired", vol_remaining: 500 });
  await makeExchange().recover();
  ({ state, account } = structuredClone(disk)); pool = makePool();
  await makeExchange().recover();
  assert.equal(pool.available(owner.factionID, 16272, 10), 1000, "expiry returns the unsold ice once");
  assert.equal(pool.available(owner.factionID, 17888, 10), 0, "another ice product's shortage does not block this surplus");
  assert.equal(account.cashISK, 99900);
});

test("missing ice policy, below-floor stock and revoked bases cannot authorize a sale", async () => {
  for (const [material, ready] of [[null, 1000], [{ sellFloor: 300 }, 299]]) {
    const calls = [], markets = createFactionMarkets({ state: {}, catalog, employers, nowMs: 1,
      exchange: { list: () => [], sell: async input => calls.push(input) }, accountFor: () => ({ cashISK: 1e9 }),
      access: { authorize: () => true }, stations: [], treasuryEnabled: false, surplusEnabled: true,
      readBook: async () => ({ sells: [] }) });
    await markets.reviewSale({ target: { factionID: owner.factionID, corporationID: owner.corporationID, stationID: 10, typeID: 16272 },
      station: { regionID: 1 }, good: products[0], valuation: 95, available: 1000, mineral: material, ready, localFloor: 100 });
    assert.deepEqual(calls, []);
  }
  assert.equal(readyMineralStock({ pool: { available: () => 1000 }, faction: {
    factionID: owner.factionID, bases: [{ stationID: 10 }] }, typeID: 16272,
    access: { authorizeTransport: () => false } }), 0);
});
