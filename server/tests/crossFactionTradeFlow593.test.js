"use strict";
require("./helpers/testEnv")();
// b29 #593-B (DESIGN-b29-593-cross-faction-surplus-20261120 option E + R6 verdict MUST 2 checklist; coordinator ruling:
// friendly pairs in the core): an empire short for the lasting time buys a FRIENDLY empire's surplus ask at that
// empire's base and fetches it with its own hauler through its own or the seller's high-sec.
//   - station trading: the hub region is read only with the switch on and a lasting shortage; only the partner's own
//     surplus ask at the hub is a cross-faction offer; caps (open pick-ups, half an ask, day cash), own-surplus guard;
//   - reserve: trade mark, refused route = TRADING_TRADE_ROUTE (no other route kind tried);
//   - route admission + runFlight: the trade mark may stand in the seller's high-sec, never a third empire's;
//   - danger detour rule, delivered line, the surplus-listing ping-pong guard, the switch (schema + gate).
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const imports = require("../src/_secondary/factionMarkets/imports");
const trade = require("../src/_secondary/factionMarkets/crossFactionTrade");
const { createLocalPricer } = require("../src/_secondary/factionMarkets/localPricing");
const logger = require("../src/utils/logger");

const CALDARI = 500001, AMARR = 500003, GALLENTE = 500004;
const owner = employers.EMPLOYERS.find(row => row.factionID === CALDARI && row.specialty === "industry");
const partner = employers.EMPLOYERS.find(row => row.factionID === AMARR && row.specialty === "industry");
const hostile = employers.EMPLOYERS.find(row => row.factionID === GALLENTE && row.specialty === "industry");
const HOUR = 3_600_000;
const HOME = 10000002, HUB_REGION = 10000043, HOSTILE_REGION = 10000064;
const HUB = 60008494, HOSTILE_HUB = 60011866;

function captureInfo() {
  const original = logger.info, lines = [];
  logger.info = line => { lines.push(String(line)); };
  return { lines, restore: () => { logger.info = original; } };
}

function fixture({ crossOn = true, hubJumps = 5 } = {}) {
  imports.resetForTests();
  trade.resetForTests();
  const station = { ...owner, stationID: 60003760, systemID: 30000142, regionID: HOME, security: 0.9 };
  const hub = { ...partner, stationID: HUB, systemID: 30005000, regionID: HUB_REGION, security: 0.9, factionResourceAccess: true };
  const hostileHub = { ...hostile, stationID: HOSTILE_HUB, systemID: 30006000, regionID: HOSTILE_REGION, security: 0.9,
    factionResourceAccess: true };
  const good = { typeID: 34, name: "Fixture good", priceAnchor: 100, volume: 0.01, category: "low_mineral" };
  const state = { jobs: {}, metrics: {}, stationTrades: {} };
  const buys = [], reads = [], reserves = [];
  const pool = { listBalances: () => [], available: () => 0 };
  const catalog = { CATEGORY: { ORE: "ore", LOW_MINERAL: "low_mineral" }, STATIONS: [station],
    GOODS: [good], PROCUREMENT_INPUT_GOODS: [good], getGood: () => good,
    getTargetQuantity: () => 1000, getProductionMultiplier: () => 1,
    getFactionIndustryStation: row => row, isMineralGood: () => true };
  const pricer = createLocalPricer({ catalog, classify: status => status >= 0.45 ? "highsec" : status > 0 ? "lowsec" : "nullsec" });
  const exchange = { recover: async () => {}, list: () => Object.values(state.stationTrades),
    buy: async (input, onCreated) => {
      const row = { ...input, tradeID: "b" + buys.length, kind: "buy", status: "purchasing" };
      state.stationTrades["new:" + buys.length] = row;
      onCreated?.(row);
      row.status = input.collection ? "awaiting_collection" : "settled";
      buys.push(row); return row;
    }, sell: async () => { throw Error("Unexpected sale"); } };
  const flights = {}, actors = {};
  for (let i = 0; i < 10; i++) {
    flights["own" + i] = { flightID: "own" + i, family: "hauler", actorIDs: ["a" + i], homeCorporationID: owner.corporationID };
    actors["a" + i] = { role: "hauler" };
  }
  const clock = { online: 0 };
  let reserveAnswer = input => ({ jobID: input.crossFactionTrade ? trade.newJobID(input.crossFactionTrade.sellerFactionID)
    : "collection:" + input.orderID, quantity: input.quantity });
  const port = { runtimeState: state, catalog, stationTradingEnabled: () => true,
    marketImportsEnabled: () => true, crossFactionTradeEnabled: () => crossOn, getOnlineMs: () => clock.online,
    // Own territory: only the home system (no import region), so every remote buy here is a cross-faction one.
    marketImportReach: () => new Map([[30000142, 0]]), marketImportRegionOf: () => HOME, marketImportStationSystemOf: () => 0,
    crossFactionTradeReach: (_buyer, seller) => (seller === AMARR ? new Map([[30005000, hubJumps]]) : new Map([[30006000, 2]])),
    getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: {
      active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true } }),
    getStockRow: () => ({ quantity: 0 }),
    computePrice: (item, destination, quantity) => Math.round(pricer.price(item, destination, quantity) * 100) / 100,
    createFactionSupply: () => ({ stations: subset => subset || [station, hub, hostileHub] }),
    listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => ({ cashISK: 1e9 }), listOpenOrders: () => [] },
    stationCollection: { reserve: (input, _living, _now, notes) => { reserves.push({ ...input }); return reserveAnswer(input, notes); } },
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false,
    accountFor: () => ({ cashISK: 1e9 }), commitFactionSource: () => {},
    reportFailure: (_stage, _id, error) => { throw error; } };
  async function run(books, nowMs = 1) {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async (_method, input) => {
      reads.push(input.region_id);
      return { sells: (books[input.region_id] || []).map(row => ({ ...row })) };
    };
    try {
      await stage.run({ port, pass: new Map([["planningShard", { regionID: HOME, stations: [station] }], ["stockMap", new Map()]]),
        livingState: { actors, flights }, nowMs });
    } finally { marketDaemonClient.call = original; }
  }
  // Two runs: the first starts the shortage clock, the second (24 online hours later) is lasting.
  async function lasting(books) {
    await run({});
    clock.online = 24 * HOUR;
    reads.length = 0;
    await run(books);
  }
  return { port, state, station, buys, reads, reserves, run, lasting, clock,
    setReserve: fn => { reserveAnswer = fn; } };
}
const ask = (id, { stationID = HUB, ownerID = partner.corporationID, price = 90, quantity = 50, source = "living_station" } = {}) =>
  ({ order_id: id, station_id: stationID, owner_id: ownerID, source, price, vol_remaining: quantity });
const skips = f => f.state.stationTradingBuyingSkips?.[CALDARI] || {};

test("lasting shortage: buys a FRIENDLY empire's surplus ask at its hub, marked trade + import; line, counter, day row, guard", async () => {
  const f = fixture();
  const log = captureInfo();
  try { await f.lasting({ [HUB_REGION]: [ask("s1")] }); } finally { log.restore(); }
  assert.deepEqual(f.reads, [HOME, HUB_REGION], "the hub region joins the read; the hostile base region does not");
  assert.equal(f.buys.length, 1);
  const buy = f.buys[0];
  assert.equal(buy.orderID, "s1");
  assert.deepEqual(buy.crossFactionTrade, { sellerFactionID: AMARR, jumps: 5 });
  assert.equal(buy.marketImport.jumps, 5, "it shares the import slots");
  assert.equal(buy.quantity, 25, "half of the ask per world day");
  assert.ok(trade.isTradeJobID(buy.collection.jobID));
  assert.equal(f.state.metrics.crossFactionTradesStarted, 1);
  const day = f.state.factionMarkets.crossFactionTrade.days[CALDARI];
  assert.equal(day.spentISK, 25 * 90);
  assert.equal(day.byAsk.s1, 25);
  assert.equal(trade.recentlyBought(f.state, CALDARI, 60003760, 34, 1), true, "ping-pong guard row written");
  const line = log.lines.find(row => row.startsWith("[MarketTrade] cross-faction pickup"));
  assert.match(line, new RegExp(`buyer=${CALDARI} seller=${AMARR} hub_station=${HUB} target_station=60003760 type=34 quantity=25 price=90 jumps=5`));
});

test("switch OFF or shortage young: the hub region is never read, nothing bought, no trade state", async () => {
  const off = fixture({ crossOn: false });
  await off.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.deepEqual(off.reads, [HOME]);
  assert.equal(off.buys.length, 0);
  assert.equal(off.state.factionMarkets?.crossFactionTrade, undefined);
  const young = fixture();
  young.clock.online = 5 * HOUR;
  await young.run({ [HUB_REGION]: [ask("s1")] });
  assert.deepEqual(young.reads, [HOME]);
  assert.equal(young.buys.length, 0);
});

test("only the partner's own surplus ask at the hub counts; a hostile empire's base is no hub (core = friendly pairs)", async () => {
  const f = fixture();
  await f.lasting({ [HUB_REGION]: [ask("player", { ownerID: 90000001, source: "player", price: 50 }),
    ask("seed", { source: "seed", price: 50 }), ask("third", { ownerID: hostile.corporationID, price: 50 })],
  [HOSTILE_REGION]: [ask("g1", { stationID: HOSTILE_HUB, ownerID: hostile.corporationID, price: 10 })] });
  assert.equal(trade.HOSTILE_PAIRS, false);
  assert.deepEqual(f.reads, [HOME, HUB_REGION]);
  assert.equal(f.buys.length, 0, "no cross-faction offer: player, seed and third-faction rows stay ordinary remote rows");
  assert.ok(skips(f).importRoute >= 3, "outside own territory -> never quoted (the imports rule)");
});

test("caps: two open trade pick-ups -> none more; own surplus ask of the type -> none; day budget limits units", async () => {
  const capped = fixture();
  for (const i of [1, 2]) {
    const jobID = trade.newJobID(AMARR);
    capped.state.jobs[jobID] = { jobID, factionID: CALDARI, status: "in_transit" };
  }
  await capped.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.equal(capped.buys.length, 0);
  assert.equal(skips(capped).crossFactionCap, 1);

  const own = fixture();
  own.state.stationTrades.mine = { kind: "sell", status: "open", corporationID: owner.corporationID, typeID: 34,
    stationID: 60009999, orderID: "mine", price: 200, remainingQuantity: 5 };
  await own.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.equal(own.buys.length, 0, "never buys cross-faction a type it lists for sale itself");
  assert.equal(skips(own).crossFactionOwnSurplus, 1);

  const poor = fixture();
  poor.port.procurement.ensureCorporation = () => ({ cashISK: 1e9 });
  const book = trade.createTradeBook(poor.state, 1);
  book.spend(CALDARI, "earlier", 1, 90 * 1000, 1_000_000);         // 90,000 of the 100,000 day budget spent
  await poor.lasting({ [HUB_REGION]: [ask("s1", { quantity: 1000 })] });
  assert.equal(poor.buys.length, 1);
  assert.equal(poor.buys[0].quantity, 111, "10,000 ISK left of the day / 90");
});

test("reserve refuses the trade route -> crossFactionRoute counted, nothing bought", async () => {
  const f = fixture();
  f.setReserve((_input, notes) => { notes.blocker = "TRADING_TRADE_ROUTE"; return null; });
  await f.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.equal(f.buys.length, 0);
  assert.equal(skips(f).crossFactionRoute, 1);
  assert.equal(f.state.factionMarkets.crossFactionTrade?.days?.[CALDARI], undefined, "no day spend without a pick-up");
});

test("switch OFF drops the day rows once (open pick-ups keep their mark; guard rows stay)", async () => {
  const f = fixture();
  await f.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.ok(f.state.factionMarkets.crossFactionTrade.days[CALDARI]);
  let dirty = 0;
  f.port.markEconomyMetaDirty = () => dirty++;
  f.port.crossFactionTradeEnabled = () => false;
  await f.run({});
  assert.deepEqual(f.state.factionMarkets.crossFactionTrade.days, {});
  assert.equal(Object.keys(f.state.factionMarkets.crossFactionTrade.bought).length, 1);
  assert.equal(dirty, 1);
  await f.run({});
  assert.equal(dirty, 1, "nothing more to drop");
});

// ---- route admission with the real empire territory (authored systems) -------------------------------------------

function territoryWorld() {
  const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
  const pick = (factionID, n) => data.systems.filter(r => r[1] === factionID).slice(0, n);
  const own = pick(CALDARI, 2), sell = pick(AMARR, 1), third = pick(GALLENTE, 1);
  const [c1, c2] = own.map(r => r[0]), [a1] = sell.map(r => r[0]), [g1] = third.map(r => r[0]);
  const LOW = 30099001;
  const systems = [...[...own, ...sell, ...third].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 })), { solarSystemID: LOW, regionID: 1, security: 0.3 }];
  const stations = [{ stationID: 60000100, solarSystemID: c1, corporationID: owner.corporationID },
    { stationID: 60000200, solarSystemID: a1, corporationID: partner.corporationID },
    { stationID: 60000300, solarSystemID: g1, corporationID: hostile.corporationID },
    { stationID: 60000400, solarSystemID: LOW, corporationID: 1000045 }];
  const links = [[c1, c2], [c2, a1], [c2, g1], [g1, a1], [c2, LOW], [LOW, a1]];
  const world = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => CALDARI,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting: [] };
  const base = { stationID: 60000100, systemID: c1, operatingSystemIDs: [c1, c2] };
  const state = { corporateTerritories: { rules: policy, corporations: [{ corporationID: owner.corporationID, factionID: CALDARI,
    specialty: "industry", families: ["hauler", "convoy"], bases: [base] }] } };
  return { world, state, c1, c2, a1, g1, LOW };
}

test("route admission + runFlight: a trade-marked hauler stands in the seller's high-sec; never a third empire or low-sec", () => {
  const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const { publicRouteAllowed } = require("../src/space/npc/ambientTraffic/livingStationCollection");
  const t = territoryWorld();
  const id = trade.newJobID(AMARR);
  const hauler = extra => ({ flightID: "h", family: "hauler", actorIDs: ["c"], homeCorporationID: owner.corporationID,
    operationalBaseStationID: 60000100, ...extra });
  const via = (jobID, systemIDs, to = 60000200) => ({ collectionJobID: jobID, systemIDs, endpointStationIDs: [60000100, to] });
  const run = (flight, route) => {
    let ran = 0, held = 0;
    population.runFlight(t.state, flight, route, t.world, 100, () => ran++, () => held++);
    return ran ? "ran" : held ? "held" : "none";
  };
  const good = via(id, [t.c1, t.c2, t.a1]);
  assert.equal(publicRouteAllowed({ world: t.world, flight: hauler({ freightJobID: id }), route: good, atWar: () => false }), true);
  assert.equal(population.collectionRouteFlyable(t.state, hauler({ freightJobID: id }), good, t.world), true);
  assert.equal(run(hauler({ currentSystemID: t.a1, freightJobID: id }), good), "ran", "abroad, on its own trade route");
  assert.equal(run(hauler({ currentSystemID: t.a1, freightJobID: null }), good), "held", "job over: normal rules again");
  const plain = "station-collection:p";
  assert.equal(run(hauler({ currentSystemID: t.a1, freightJobID: plain }), via(plain, [t.c1, t.c2, t.a1])), "held",
    "an unmarked collection never stands in another empire's space");
  const third = via(id, [t.c1, t.c2, t.g1, t.a1]);
  assert.equal(publicRouteAllowed({ world: t.world, flight: hauler({ freightJobID: id }), route: third, atWar: () => false }), false,
    "through a third empire");
  assert.equal(population.collectionRouteFlyable(t.state, hauler({ freightJobID: id }), third, t.world), false);
  assert.equal(publicRouteAllowed({ world: t.world, flight: hauler({ freightJobID: id }),
    route: via(id, [t.c1, t.c2, t.LOW, t.a1]), atWar: () => false }), false, "through low-sec");
  const wrongSeller = trade.newJobID(GALLENTE);
  assert.equal(publicRouteAllowed({ world: t.world, flight: hauler({ freightJobID: wrongSeller }),
    route: via(wrongSeller, [t.c1, t.c2, t.a1]), atWar: () => false }), false, "the mark names another seller (and a hostile pair)");
});

test("reserve: a trade input flies under the trade mark; a refused trade route says TRADING_TRADE_ROUTE, no other kind tried", () => {
  const { createStationCollection } = require("../src/space/npc/ambientTraffic/livingStationCollection");
  const t = territoryWorld();
  const make = systemIDs => {
    const state = { jobs: {}, stationTrades: {} };
    const living = { actors: { c: { role: "hauler" } }, flights: { h: { flightID: "h", family: "hauler", actorIDs: ["c"],
      phase: "docked", stationID: 60000100, currentSystemID: t.c1, homeCorporationID: owner.corporationID,
      operationalBaseStationID: 60000100 } } };
    let escortAsked = 0;
    const collection = createStationCollection({ state, world: t.world,
      routePlanner: { buildRouteSpec: (from, to) => ({ systemIDs: from.systemID === t.c1 ? systemIDs : systemIDs.slice().reverse(),
        endpointStationIDs: [from.stationID, to.stationID] }), routeSupportsProfile: () => true },
      ledger: { factionAccess: { authorize: () => true } }, getDockedStationID: f => f.stationID,
      getFlightLogisticsProfile: () => ({ capacityM3: 1000, maximumCargoValueISK: 1e9 }), markFlight: () => {},
      checkpoint: () => {}, completeJob: () => {}, exchange: () => null, routeFlyable: () => true,
      escortedRoutes: () => { escortAsked++; return null; }, log: () => {} });
    return { state, living, collection, get escortAsked() { return escortAsked; } };
  };
  const input = { corporationID: owner.corporationID, stationID: 60000200, destinationStationID: 60000100, quantity: 10,
    typeID: 34, typeName: "x", volume: 1, price: 90, orderID: "s1", crossFactionTrade: { sellerFactionID: AMARR, jumps: 2 } };
  const ok = make([t.c1, t.c2, t.a1]);
  const reserved = ok.collection.reserve(input, ok.living, 1, {});
  assert.ok(reserved && trade.isTradeJobID(reserved.jobID));
  assert.equal(trade.sellerOf(reserved.jobID), AMARR);
  assert.equal(ok.living.flights.h.freightJobID, reserved.jobID);
  const bad = make([t.c1, t.c2, t.g1, t.a1]);
  const notes = {};
  assert.equal(bad.collection.reserve(input, bad.living, 1, notes), null);
  assert.equal(notes.blocker, "TRADING_TRADE_ROUTE");
  assert.equal(bad.escortAsked, 0, "no escorted route is tried for a trade input");
  assert.deepEqual(bad.state.jobs, {});
});

test("danger detour rule: routeAllowed accepts a detour through the seller's high-sec, refuses a third empire", () => {
  const t = territoryWorld();
  const permits = trade.worldPermits(t.world);
  const allowed = systemIDs => trade.routeAllowed({ systemIDs, buyerFactionID: CALDARI, sellerFactionID: AMARR, permits });
  assert.equal(allowed([t.c1, t.c2, t.a1]), true);
  assert.equal(allowed([t.c1, t.c2, t.g1, t.a1]), false);
  assert.equal(allowed([t.c1, t.c2, t.LOW, t.a1]), false);
});

test("exchange: the arrival of a cross-faction pick-up logs one '[MarketTrade] cross-faction delivered' line", () => {
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const jobID = trade.newJobID(AMARR);
  const state = { jobs: { [jobID]: { jobID, status: "delivery_pending" } }, stationTrades: {} };
  const funds = { factionID: CALDARI, cashISK: 0, escrowISK: 0 };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool: { credit: () => ({ success: true }) }, market: async () => {}, canUseStation: () => true, purchase: async () => ({}) });
  state.stationTrades.t1 = { tradeID: "t1", kind: "buy", status: "awaiting_collection", corporationID: owner.corporationID,
    stationID: 60000200, destinationStationID: 60000100, typeID: 34, quantity: 5, price: 90,
    collection: { jobID, returning: true }, crossFactionTrade: { sellerFactionID: AMARR, jumps: 2 } };
  const log = captureInfo();
  try {
    exchange.collect("t1", true);
    exchange.collect("t1", true);
  } finally { log.restore(); }
  const lines = log.lines.filter(row => row.startsWith("[MarketTrade] cross-faction delivered"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`buyer=${CALDARI} seller=${AMARR} station=60000100 type=34 quantity=5 trade=t1 job=${jobID}`));
});

test("switch: livingEconomyCrossFactionTradeEnabled default false, needs market imports", () => {
  const gates = require("../src/config/subsystemGates");
  const schema = require("../src/config/schema/xeve");
  const rows = Array.isArray(schema) ? schema : schema.settings || schema.SETTINGS || Object.values(schema).flat();
  const row = rows.find(r => r?.key === "livingEconomyCrossFactionTradeEnabled");
  assert.equal(row?.defaultValue, false);
  const base = { livingEconomyStationTradingEnabled: true, livingEconomyMarketImportsEnabled: true };
  assert.equal(gates.isEnabled("livingEconomy.crossFactionTrade", base), false, "default off");
  assert.equal(gates.isEnabled("livingEconomy.crossFactionTrade", { ...base, livingEconomyCrossFactionTradeEnabled: true }), true);
  assert.equal(gates.isEnabled("livingEconomy.crossFactionTrade", { ...base, livingEconomyMarketImportsEnabled: false,
    livingEconomyCrossFactionTradeEnabled: true }), false, "imports off -> off");
});

// ---- R7 review (R6 MUST 2 checklist): detour rule, import share, restart abroad, hauler lost abroad ------------------

test("danger detour rule (runtime detourAtGate): outbound and return legs keep to buyer/seller high-sec, never a third empire", () => {
  const t = territoryWorld();
  const permits = trade.worldPermits(t.world);
  const jobID = trade.newJobID(AMARR);
  const ids = [t.c1, t.c2, t.a1];
  // Outbound at c2 (index 1): the candidate replaces the way ahead from c2.
  const out = trade.detourRule({ jobID, ids, at: 1, dir: 1, buyerFactionID: CALDARI, permits });
  assert.equal(out([t.c2, t.a1]), true);
  assert.equal(out([t.c2, t.g1, t.a1]), false, "detour through Gallente refused -> the route is kept");
  assert.equal(out([t.c2, t.LOW, t.a1]), false, "through low-sec refused");
  // Return leg (dir -1) at c2: the candidate runs c2 -> c1 and is reversed onto the tail of the list.
  const back = trade.detourRule({ jobID, ids, at: 1, dir: -1, buyerFactionID: CALDARI, permits });
  assert.equal(back([t.c2, t.c1]), true);
  assert.equal(back([t.c2, t.g1, t.c1]), false);
  assert.equal(trade.detourRule({ jobID: "station-collection:x", ids, at: 1, dir: 1, buyerFactionID: CALDARI, permits }), null,
    "not a trade route: the caller keeps its own rule");
  const twelve = trade.detourRule({ jobID, ids: Array(12).fill(t.c1).concat(t.a1), at: 11, dir: 1, buyerFactionID: CALDARI, permits });
  assert.equal(twelve([t.c1, t.c2, t.a1]), false, "the whole route may not grow past 12 jumps");
});

test("import share under load: four open imports world-wide -> no cross-faction pick-up (it shares the import slots)", async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) {
    f.state.stationTrades["imp" + i] = { kind: "buy", status: "awaiting_collection", corporationID: partner.corporationID,
      stationID: 60000001, destinationStationID: 60009999, typeID: 99, quantity: 1, price: 1, marketImport: { fromRegionID: 1 } };
  }
  await f.lasting({ [HUB_REGION]: [ask("s1")] });
  assert.equal(f.buys.length, 0);
  assert.equal(skips(f).importHaulerShare, 1);
});

function tradeCollection() {
  const { createStationCollection } = require("../src/space/npc/ambientTraffic/livingStationCollection");
  const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  const t = territoryWorld();
  const state = { jobs: {}, stationTrades: {} };
  const living = { actors: { c: { role: "hauler" } }, flights: { h: { flightID: "h", family: "hauler", actorIDs: ["c"],
    phase: "docked", stationID: 60000100, currentSystemID: t.c1, currentNodeIndex: 0, homeCorporationID: owner.corporationID,
    operationalBaseStationID: 60000100 } } };
  const funds = { factionID: CALDARI, cashISK: 10_000, escrowISK: 0 };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool: { credit: () => ({ success: true }) }, market: async () => {}, canUseStation: (_, id) => id === 60000100,
    purchase: async row => ({ quantity: row.quantity, price: row.price }) });
  const closed = [];
  const make = () => createStationCollection({ state, world: t.world,
    routePlanner: { buildRouteSpec: (from, to) => ({ systemIDs: from.systemID === t.c1 ? [t.c1, t.c2, t.a1] : [t.a1, t.c2, t.c1],
      endpointStationIDs: [from.stationID, to.stationID] }), routeSupportsProfile: () => true },
    ledger: { factionAccess: { authorize: (_, id) => id === 60000100 } }, getDockedStationID: f => f.phase === "docked" ? f.stationID : 0,
    getFlightLogisticsProfile: () => ({ capacityM3: 1000, maximumCargoValueISK: 1e9 }), markFlight: () => {},
    assignRoute: (f, route) => { f.route = route; f.routeID = route.routeID; return true; }, checkpoint: () => {},
    completeJob: (job, f, status) => { closed.push(status); job.status = status; if (f) f.freightJobID = null; },
    exchange: () => exchange, routeFlyable: () => true, escortedRoutes: () => null, log: () => {} });
  const input = { corporationID: owner.corporationID, stationID: 60000200, destinationStationID: 60000100, quantity: 10,
    typeID: 34, typeName: "x", volume: 1, price: 90, orderID: "s1", crossFactionTrade: { sellerFactionID: AMARR, jumps: 2 } };
  return { t, state, living, funds, exchange, make, input, closed };
}

test("restart abroad: the saved job and its route specs keep the trade mark; runFlight still lets the hauler fly in seller space", async () => {
  const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const c = tradeCollection();
  const collection = c.make();
  const reserved = collection.reserve(c.input, c.living, 1_000, {});
  assert.ok(reserved);
  const { crossFactionTrade, ...buy } = c.input;
  await c.exchange.buy({ ...buy, crossFactionTrade, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  collection.reconcile(c.living, 2_000);
  // Restart: everything reloads from JSON; the hauler stands in Amarr high-sec on its saved route.
  c.state.jobs = JSON.parse(JSON.stringify(c.state.jobs));
  const saved = c.state.jobs[reserved.jobID];
  for (const spec of [saved.routeSpec, saved.returnRouteSpec]) {
    assert.equal(spec.collectionJobID, reserved.jobID);
    assert.ok(trade.isTradeRoute(spec));
  }
  const flight = { ...JSON.parse(JSON.stringify(c.living.flights.h)), phase: "warping", currentSystemID: c.t.a1 };
  let ran = 0, held = 0;
  population.runFlight(c.t.state, flight, saved.returnRouteSpec, c.t.world, 100, () => ran++, () => held++);
  assert.deepEqual([ran, held], [1, 0], "the reloaded mark admits the hauler abroad");
  const restarted = c.make();
  restarted.reconcile(c.living, 3_000);
  assert.equal(c.state.jobs[reserved.jobID].status !== "cancelled", true, "the restarted saga keeps the job");
});

test("hauler retired or lost mid-trip abroad (actor gone): the purchase is refunded once, the job closes", async () => {
  const c = tradeCollection();
  const collection = c.make();
  const reserved = collection.reserve(c.input, c.living, 1_000, {});
  const { crossFactionTrade, ...buy } = c.input;
  const row = await c.exchange.buy({ ...buy, crossFactionTrade, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  collection.reconcile(c.living, 2_000);
  c.living.flights.h.phase = "warping";
  c.living.flights.h.currentSystemID = c.t.a1;
  collection.reconcile(c.living, 3_000);
  c.living.actors.c.role = "casualty";
  collection.reconcile(c.living, 4_000);
  collection.reconcile(c.living, 5_000);
  assert.equal(row.status, "rejected");
  assert.equal(c.funds.cashISK, 10_000, "refunded once");
  assert.equal(c.funds.escrowISK, 0);
});
