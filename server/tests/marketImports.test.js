"use strict";
require("./helpers/testEnv")();
// b25 L1 (market later phase A): imports by real haulers after a lasting shortage (#255 D09/D15).
// Design: internal-docs/reviewers/market/DESIGN-b25-L1-hauler-imports-20261115.md. Red-first: every ON case fails on the
// code before L1 (no switch, no clock, other-faction regions read at once); the OFF cases pin today's behaviour.
const test = require("node:test"), assert = require("node:assert/strict");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-stationTrading");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const imports = require("../src/_secondary/factionMarkets/imports");
const { createLocalPricer } = require("../src/_secondary/factionMarkets/localPricing");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");

const owner = employers.EMPLOYERS.find(row => !row.pirate && row.specialty === "industry");
const other = employers.EMPLOYERS.find(row => !row.pirate && row.factionID !== owner.factionID);
const pirate = employers.EMPLOYERS.find(row => row.pirate);
const HOUR = 3_600_000;
const HOME = 10000002, NEAR = 10000033, MID = 10000016, FAR = 10000020, OTHER_BASE = 10000043;
// The faction's own high-sec territory around the short station: system -> jumps, system -> region.
const REACH = new Map([[30000142, 0], [30000144, 1], [30002000, 3], [30003000, 6], [30004000, 9]]);
const REGION = { 30000142: HOME, 30000144: HOME, 30002000: NEAR, 30003000: MID, 30004000: FAR };

function fixture({ employer = owner, importsOn = true, history = [], haulers = 10, otherHaulers = 0, reach = REACH,
  bids = 0 } = {}) {
  imports.resetForTests();
  const station = { ...employer, stationID: 60003760, systemID: 30000142, regionID: HOME, security: 0.9 };
  const otherBase = { ...other, stationID: 60008494, systemID: 30005000, regionID: OTHER_BASE, security: 0.9 };
  const good = { typeID: 34, name: "Fixture good", priceAnchor: 100, volume: 0.01, category: "low_mineral" };
  const state = { jobs: {}, metrics: {}, stationTrades: Object.fromEntries(history.map((row, index) => ["h" + index, row])) };
  const buys = [], reads = [];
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
      // A remote buy waits for its hauler, as the real collection saga does.
      row.status = input.collection ? "awaiting_collection" : "settled";
      buys.push(row); return row;
    }, sell: async () => { throw Error("Unexpected sale"); } };
  const flights = {}, actors = {};
  const addHaulers = (count, corporationID, prefix) => {
    for (let i = 0; i < count; i++) {
      flights[prefix + i] = { flightID: prefix + i, family: "hauler", actorIDs: [prefix + "a" + i], homeCorporationID: corporationID };
      actors[prefix + "a" + i] = { role: "hauler" };
    }
  };
  addHaulers(haulers, employer.corporationID, "own");
  addHaulers(otherHaulers, other.corporationID, "other");
  const clock = { online: 0 };
  const port = { runtimeState: state, catalog, stationTradingEnabled: () => true,
    marketImportsEnabled: () => importsOn, getOnlineMs: () => clock.online,
    marketImportReach: () => reach, marketImportRegionOf: system => REGION[system] || 0,
    marketImportStationSystemOf: () => 0,
    getStationExchange: () => exchange,
    getCorporationStockLedger: () => ({ factionResources: pool, factionAccess: {
      active: () => true, stations: () => [station], authorize: () => true, authorizeTransport: () => true } }),
    getStockRow: () => ({ quantity: 0 }),
    computePrice: (item, destination, quantity) => Math.round(pricer.price(item, destination, quantity) * 100) / 100,
    createFactionSupply: () => ({ stations: subset => subset || [station, otherBase] }),
    listReplacementRequirements: () => [],
    procurement: { ensureCorporation: () => ({ cashISK: 1e9 }),
      listOpenOrders: () => bids ? [{ stationID: station.stationID, typeID: 34, remainingQuantity: bids }] : [] },
    stationCollection: { reserve: input => ({ jobID: "collection:" + input.orderID, quantity: input.quantity }) },
    factionTreasuryEnabled: () => false, factionSurplusSalesEnabled: () => false,
    accountFor: () => ({ cashISK: 1e9 }), commitFactionSource: () => {},
    reportFailure: (_stage, _id, error) => { throw error; } };
  async function run(books, nowMs = 1) {
    const original = marketDaemonClient.call;
    marketDaemonClient.call = async (method, input) => {
      reads.push(input.region_id);
      return { sells: (books[input.region_id] || []).map(row => ({ ...row })) };
    };
    try {
      await stage.run({ port, pass: new Map([["planningShard", { regionID: HOME, stations: [station] }], ["stockMap", new Map()]]),
        livingState: { actors, flights }, nowMs });
    } finally { marketDaemonClient.call = original; }
  }
  return { port, state, station, buys, reads, run, clock };
}
const offer = (id, system, price = 100, quantity = 50, source = "player") => ({
  order_id: id, station_id: 60000000 + system % 100000, solar_system_id: system, source, price, vol_remaining: quantity });
const skips = f => f.state.stationTradingBuyingSkips?.[owner.factionID] || {};
const importRow = (status, corporationID = owner.corporationID) => ({ kind: "buy", status, corporationID,
  stationID: 60000001, destinationStationID: 60009999, typeID: 99, quantity: 1, price: 1, marketImport: { fromRegionID: NEAR } });

test("OFF: unchanged - home plus other-faction base regions read, remote buy at once, no clock, no mark", async () => {
  const f = fixture({ importsOn: false });
  await f.run({ [OTHER_BASE]: [offer("o1", 30005000)] });
  assert.deepEqual(f.reads, [HOME, OTHER_BASE]);
  assert.equal(f.buys.length, 1);
  assert.equal(f.buys[0].marketImport, undefined);
  assert.equal(f.state.factionMarkets?.importShortages, undefined, "no state written while off");
  assert.equal(f.state.metrics.marketImportsStarted, undefined);
});

test("OFF: a port without the switch (older runtime or fixture) behaves as OFF", async () => {
  const f = fixture({ importsOn: false });
  delete f.port.marketImportsEnabled;
  await f.run({ [OTHER_BASE]: [offer("o1", 30005000)] });
  assert.deepEqual(f.reads, [HOME, OTHER_BASE]);
  assert.equal(f.state.factionMarkets?.importShortages, undefined);
});

test("ON, young shortage: only the home book is read, nothing remote is bought, the clock starts", async () => {
  const f = fixture();
  f.clock.online = 5 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.deepEqual(f.reads, [HOME]);
  assert.equal(f.buys.length, 0);
  const key = `${owner.factionID}:60003760:34`;
  assert.deepEqual(f.state.factionMarkets.importShortages[key], { since: 5 * HOUR, seen: 5 * HOUR });
  assert.equal(skips(f).importShortageYoung, 1);
});

test("ON, lasting 24 online hours: buys from the nearest own-territory region with a hauler, marked as an import", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)], [MID]: [offer("m1", 30003000, 90)], [FAR]: [offer("f1", 30004000, 80)] });
  assert.deepEqual(f.reads.slice(1), [HOME, NEAR, MID], "nearest two remote regions only");
  assert.equal(f.buys.length, 1);
  const buy = f.buys[0];
  // Delivered: n1 100 x 1.03 = 103, m1 90 x 1.06 = 95.4 -> the cheaper delivered price wins.
  assert.equal(buy.orderID, "m1");
  assert.deepEqual(buy.marketImport, { fromRegionID: MID, jumps: 6, shortageOnlineMs: 24 * HOUR });
  assert.ok(buy.collection, "carried home by a hauler (collection saga)");
  assert.equal(buy.destinationStationID, 60003760);
  assert.equal(f.state.metrics.marketImportsStarted, 1);
});

test("world time does not count: 48 h of real time with 1 online hour is still a young shortage", async () => {
  const f = fixture();
  await f.run({}, 1);
  f.clock.online = 1 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] }, 1 + 48 * HOUR);
  assert.equal(f.buys.length, 0);
});

test("a local offer always wins over a cheaper import (D09)", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 25 * HOUR;
  await f.run({ [HOME]: [offer("h1", 30000144, 120)], [NEAR]: [offer("n1", 30002000, 50)] });
  assert.equal(f.buys.length, 1);
  assert.equal(f.buys[0].orderID, "h1");
  assert.equal(f.buys[0].marketImport, undefined);
});

test("the shortage ending clears the clock; a new shortage starts again from zero", async () => {
  const f = fixture();
  await f.run({});
  const key = `${owner.factionID}:60003760:34`;
  assert.ok(f.state.factionMarkets.importShortages[key]);
  f.port.procurement.listOpenOrders = () => [{ stationID: 60003760, typeID: 34, remainingQuantity: 1000 }];
  f.clock.online = 30 * HOUR;
  await f.run({});
  assert.equal(f.state.factionMarkets.importShortages[key], undefined);
  f.port.procurement.listOpenOrders = () => [];
  f.clock.online = 31 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(f.buys.length, 0);
  assert.equal(f.state.factionMarkets.importShortages[key].since, 31 * HOUR);
});

test("an offer outside the faction's own high-sec territory (or beyond 12 jumps) is never bought", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({ [NEAR]: [offer("x1", 30009999)] });
  assert.equal(f.buys.length, 0);
  assert.equal(skips(f).importRoute, 1);
});

test("the delivered price (ask + 1% per jump) must fit the buy limit", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 24 * HOUR;
  // Limit = local price at zero stock, 135. 133 x 1.09 = 144.97 at 9 jumps: refused, though 133 alone fits.
  await f.run({ [NEAR]: [offer("f1", 30004000, 133)] });
  assert.equal(f.buys.length, 0);
  assert.ok(skips(f).buyLimit >= 1);
  f.clock.online = 25 * HOUR;
  await f.run({ [NEAR]: [offer("n2", 30002000, 131)] }); // 131 x 1.03 = 134.93
  assert.equal(f.buys.length, 1);
});

test("hauler share: at most 20% of the faction's haulers carry imports", async () => {
  for (const [haulers, open, expected] of [[4, 0, 0], [5, 0, 1], [5, 1, 0], [10, 1, 1], [10, 2, 0]]) {
    const f = fixture({ haulers, history: Array.from({ length: open }, () => importRow("awaiting_collection")) });
    await f.run({});
    f.clock.online = 24 * HOUR;
    await f.run({ [NEAR]: [offer("n1", 30002000)] });
    assert.equal(f.buys.length, expected, `${haulers} haulers, ${open} open imports`);
    if (!expected) assert.equal(skips(f).importHaulerShare, 1);
  }
});

test("finished or rejected imports do not hold hauler share", async () => {
  const f = fixture({ haulers: 5, history: [importRow("settled"), importRow("rejected"), importRow("lost")] });
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(f.buys.length, 1);
});

test("at most 4 open imports across the world", async () => {
  const f = fixture({ haulers: 100, otherHaulers: 100,
    history: Array.from({ length: 4 }, () => importRow("purchasing", other.corporationID)) });
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(f.buys.length, 0);
  assert.equal(skips(f).importHaulerShare, 1);
});

test("one purchase per shortage at a time: an open import for the key blocks a second", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  f.clock.online = 25 * HOUR;
  await f.run({ [NEAR]: [offer("n2", 30002000)] });
  assert.equal(f.buys.length, 1);
});

test("restart: the clock is persisted state and survives a JSON round trip", async () => {
  const f = fixture();
  f.clock.online = 2 * HOUR;
  await f.run({});
  const saved = JSON.parse(JSON.stringify(f.state));
  const g = fixture();
  Object.assign(g.state, saved);
  g.clock.online = 26 * HOUR;
  await g.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(g.buys.length, 1);
  assert.equal(g.buys[0].marketImport.shortageOnlineMs, 24 * HOUR);
});

test("switch OFF drops the clocks: OFF -> ON starts every shortage at zero (no instant import)", async () => {
  const f = fixture();
  await f.run({});
  f.port.marketImportsEnabled = () => false;
  f.clock.online = 30 * HOUR;
  await f.run({});
  assert.equal(f.state.factionMarkets.importShortages, undefined);
  f.port.marketImportsEnabled = () => true;
  f.clock.online = 31 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(f.buys.length, 0, "an old clock did not survive the OFF period");
  assert.equal(f.state.factionMarkets.importShortages[`${owner.factionID}:60003760:34`].since, 31 * HOUR);
});

test("station trading OFF also drops the import clocks, durably: meta marked once, absent after a round trip", async () => {
  const f = fixture();
  await f.run({});
  let marks = 0;
  f.port.markEconomyMetaDirty = () => { marks++; };
  f.port.stationTradingEnabled = () => false;
  f.port.marketImportsEnabled = () => false; // the gate chain: imports need station trading
  await f.run({});
  assert.equal(f.state.factionMarkets.importShortages, undefined);
  assert.equal(marks, 1, "the delete is written even though the stage returns before its checkpoint");
  await f.run({});
  assert.equal(marks, 1, "nothing left to delete: no further write");
  const reloaded = JSON.parse(JSON.stringify(f.state));
  assert.equal(reloaded.factionMarkets.importShortages, undefined);
});

test("OFF on a world that never had L1: no meta mark, no L1 key, every review", async () => {
  const f = fixture({ importsOn: false });
  let marks = 0;
  f.port.markEconomyMetaDirty = () => { marks++; };
  await f.run({}); await f.run({});
  f.port.stationTradingEnabled = () => false;
  await f.run({});
  assert.equal(marks, 0);
  assert.equal(f.state.factionMarkets?.importShortages, undefined);
  assert.equal(f.state.factionMarkets?.markdowns, undefined);
});

test("markdown switch off: the stage drops the markdown levels too (OFF -> ON starts at zero)", async () => {
  const f = fixture({ importsOn: false });
  f.state.factionMarkets = { markdowns: { k: { level: 2 } }, relistDurations: { x: 90 } };
  await f.run({});
  assert.equal(f.state.factionMarkets.markdowns, undefined);
  assert.deepEqual(f.state.factionMarkets.relistDurations, { x: 90 }, "only L1's own keys are touched");
});

test("pirates never import (no clock, no remote read)", async () => {
  const f = fixture({ employer: pirate });
  await f.run({});
  f.clock.online = 48 * HOUR;
  await f.run({ [NEAR]: [offer("n1", 30002000)] });
  assert.equal(f.buys.length, 0);
  assert.deepEqual(f.state.factionMarkets?.importShortages || {}, {});
});

test("bounded state: stale clocks are pruned at most 32 per run, the map is capped", async () => {
  const f = fixture();
  f.state.factionMarkets = { importShortages: Object.fromEntries(Array.from({ length: 100 },
    (_, i) => ["9:1:" + i, { since: 0, seen: 0 }])) };
  f.clock.online = 100 * HOUR;
  await f.run({});
  assert.equal(Object.keys(f.state.factionMarkets.importShortages).length, 100 - 32 + 1);
  const m = imports.createMarketImports({ state: { factionMarkets: { importShortages: Object.fromEntries(
    Array.from({ length: imports.MAX_SHORTAGES }, (_, i) => ["k" + i, { since: 0, seen: 0 }])) } }, onlineMs: 1,
  getFactionID: () => 1, reach: () => new Map(), regionOf: () => 0, stationSystemOf: () => 0 });
  assert.equal(m.noteTarget("new", true).full, true);
});

test("territory reach is computed once per faction and system (cached static map data)", async () => {
  let calls = 0;
  const f = fixture();
  f.port.marketImportReach = (...args) => { calls++; return REACH; };
  await f.run({});
  f.clock.online = 24 * HOUR;
  await f.run({});
  f.clock.online = 25 * HOUR;
  await f.run({});
  assert.equal(calls, 1);
});

test("test-only shortage minutes are honoured only in a source checkout", () => {
  imports.resetForTests();
  const warns = [];
  const env = { [imports.TEST_ENV]: "30" };
  assert.equal(imports.shortageMs({ env, exists: () => false, warn: m => warns.push(m) }), imports.SHORTAGE_ONLINE_MS);
  imports.resetForTests();
  assert.equal(imports.shortageMs({ env, exists: () => true, warn: m => warns.push(m) }), 30 * 60_000);
  imports.resetForTests();
  assert.equal(imports.shortageMs({ env: {}, warn: m => warns.push(m) }), imports.SHORTAGE_ONLINE_MS);
  imports.resetForTests();
  assert.equal(warns.length, 2);
});

// Money: an import is the existing collection purchase. Escrow at buy, refund ONCE when the hauler is lost before
// the purchase; the import mark rides on the trade row and changes nothing in the money path.
test("money: import escrow moves cash once and a hauler lost before the purchase refunds it once", async () => {
  const account = { factionID: owner.factionID, cashISK: 10_000, escrowISK: 0 };
  const state = { jobs: { j1: { jobID: "j1", status: "reserving", sourceStationID: 60003760, destinationStationID: 60002000,
    quantity: 10, corporationID: owner.corporationID } } };
  let purchases = 0;
  const exchange = createStationExchange({ state, checkpoint: () => true, accountFor: () => account,
    pool: { available: () => 0 }, market: async () => ({}), purchase: async () => { purchases++; return null; },
    canUseStation: () => true, now: () => 1 });
  const row = await exchange.buy({ corporationID: owner.corporationID, stationID: 60002000, destinationStationID: 60003760,
    typeID: 34, quantity: 10, price: 100, orderID: "n1", collection: { jobID: "j1", ready: false, returning: false },
    marketImport: { fromRegionID: NEAR, jumps: 3, shortageOnlineMs: 24 * HOUR } });
  assert.equal(row.status, "purchasing");
  assert.deepEqual(row.marketImport, { fromRegionID: NEAR, jumps: 3, shortageOnlineMs: 24 * HOUR });
  assert.deepEqual([account.cashISK, account.escrowISK], [9_000, 1_000], "cash + escrow unchanged in total");
  assert.equal(purchases, 0, "nothing bought before the hauler is at the market");
  state.jobs.j1.status = "lost";
  exchange.cancelCollectionPurchase(row.tradeID);
  assert.deepEqual([account.cashISK, account.escrowISK], [10_000, 0]);
  assert.throws(() => exchange.cancelCollectionPurchase(row.tradeID), /TRADING_PURCHASE_UNCERTAIN/, "no second refund");
  assert.deepEqual([account.cashISK, account.escrowISK], [10_000, 0]);
});

// b25 L1 staged-run evidence (coordinator 15 Nov, option b): the Monitor market answer shows the import skip
// counters and the open import collections per faction, read in the snapshot's existing trade pass, and only once
// they exist, so an OFF world's answer is unchanged.
test("Monitor snapshot: import skips and open imports per faction appear only once they exist", () => {
  const { buildMarketSnapshot } = require("../src/_secondary/factionMarkets/snapshot");
  const station = { stationID: 1, name: "Dock 1", regionID: 1, regionName: "R", hubTier: "local", security: 0.7, factionID: 9 };
  const base = () => ({ catalog: { STATIONS: [station], TRADE_GOODS: [], getTargetQuantity: () => 0 },
    stockMap: new Map(), factionBalances: [], procurementOrders: {}, factionAccounts: { 9: { factionID: 9 } },
    employerOf: id => id === 90 ? { factionID: 9 } : null, nowMs: 1_000 });
  const tagged = status => ({ kind: "buy", status, corporationID: 90, stationID: 2, destinationStationID: 1, typeID: 34,
    quantity: 5, price: 10, marketImport: { fromRegionID: 2, jumps: 3, shortageOnlineMs: 1 } });
  const off = buildMarketSnapshot({ ...base(), stationTrades: { a: { ...tagged("purchasing"), marketImport: undefined } },
    buyingSkips: { 9: { shopReserve: 1, seedReserve: 0, buyLimit: 0, busyStationCap: 0 } } }, { maxStations: 0 });
  assert.deepEqual(off.buyingGuards.factions[0].skipped, { shopReserve: 1, seedReserve: 0, buyLimit: 0, busyStationCap: 0 });
  assert.equal("openImports" in off.buyingGuards.factions[0], false);
  const on = buildMarketSnapshot({ ...base(), stationTrades: { a: tagged("purchasing"), b: tagged("awaiting_collection"),
    c: tagged("settled"), d: tagged("lost") },
  buyingSkips: { 9: { shopReserve: 0, seedReserve: 0, buyLimit: 0, busyStationCap: 0, importShortageYoung: 7, importRoute: 2 } } },
  { maxStations: 0 });
  const row = on.buyingGuards.factions.find(r => r.factionID === 9);
  assert.equal(row.openImports, 2, "purchasing + awaiting_collection; settled and lost are closed");
  assert.equal(row.skipped.importShortageYoung, 7);
  assert.equal(row.skipped.importRoute, 2);
  assert.equal("importHaulerShare" in row.skipped, false, "a counter never counted stays absent");
});

test("Monitor market answer: L1 flags always, the L1 counters only while a switch is on", () => {
  const base = require("../src/config");
  const catalog = Object.create(require("../src/space/npc/ambientTraffic/livingEconomyCatalog"), {
    STATIONS: { value: [] }, TRADE_GOODS: { value: [] }, getTargetQuantity: { value: () => 0 } });
  const answer = values => {
    const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime")
      .createLivingEconomyRuntime({ catalog, config: { ...base, livingEconomyEnabled: true, ...values } });
    const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
    state.procurement = { orders: {}, factions: {} }; state.stationTrades = {};
    state.metrics = { ...(state.metrics || {}), marketImportsStarted: 3 };
    state.factionMarkets = { markdownSteps: 4 };
    economy._testing.setRuntimeStateForTest(state, 1_000);
    return economy.getMarketSnapshot({ nowMs: 1_000 });
  };
  // b27: imports ship ON by default; the off case names both switches off explicitly. b30: escorted routes ship ON and
  // add their own counter to the block, so both cases pin them off (this row is about imports and markdown).
  const off = answer({ livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: true,
    livingEconomyMarketImportsEnabled: false, livingEconomyDeadStockMarkdownEnabled: false,
    livingEconomyMarketEscortedRoutesEnabled: false });
  assert.equal(off.flags.marketImports, false);
  assert.equal(off.flags.deadStockMarkdown, false);
  assert.equal(off.marketL1, undefined, "both off: no counters block");
  const on = answer({ livingEconomyStationTradingEnabled: true, livingEconomyFactionSurplusSalesEnabled: true,
    livingEconomyMarketImportsEnabled: true, livingEconomyDeadStockMarkdownEnabled: true,
    livingEconomyMarketEscortedRoutesEnabled: false });
  assert.equal(on.flags.marketImports, true);
  assert.equal(on.flags.deadStockMarkdown, true);
  assert.deepEqual(on.marketL1, { importsStarted: 3, markdownSteps: 4 });
  const noParent = answer({ livingEconomyStationTradingEnabled: false, livingEconomyMarketImportsEnabled: true });
  assert.equal(noParent.flags.marketImports, false, "imports need station trading");
});

// b28 lane A item 5: the import line names its collection job and trade; the arrival (collect delivered) of an import
// row logs one '[MarketImports] arrived' line with the same trade, once; any other collection logs nothing.
function captureInfo() {
  const logger = require("../src/utils/logger");
  const original = logger.info, lines = [];
  logger.info = (message, ...rest) => { lines.push(String(message)); return original.call(logger, message, ...rest); };
  return { lines, restore: () => { logger.info = original; } };
}

test("b28: the import line carries job= and trade=", async () => {
  const f = fixture();
  await f.run({});
  f.clock.online = 24 * HOUR;
  const log = captureInfo();
  try {
    await f.run({ [MID]: [offer("m1", 30003000, 90)] });
  } finally { log.restore(); }
  const line = log.lines.find(row => row.startsWith("[MarketImports] import"));
  assert.ok(line, "an import line");
  assert.match(line, / job=collection:m1 trade=b0$/);
});

test("b28: an import's arrival logs one '[MarketImports] arrived' line; a re-collect or a plain collection logs none", () => {
  const account = { factionID: owner.factionID, cashISK: 0, escrowISK: 0 };
  const row = (tradeID, jobID, extra = {}) => ({ tradeID, kind: "buy", status: "awaiting_collection", corporationID: owner.corporationID,
    stationID: 60002000, destinationStationID: 60003760, typeID: 34, quantity: 10, price: 100, orderID: tradeID,
    collection: { jobID, ready: true, returning: true }, ...extra });
  const state = { jobs: { j1: { jobID: "j1", status: "delivery_pending" }, j2: { jobID: "j2", status: "delivery_pending" } },
    stationTrades: { t1: row("t1", "j1", { marketImport: { fromRegionID: NEAR, jumps: 3, shortageOnlineMs: 24 * HOUR } }),
      t2: row("t2", "j2") } };
  const exchange = createStationExchange({ state, checkpoint: () => true, accountFor: () => account,
    pool: { available: () => 0, credit: () => ({ success: true }) }, market: async () => ({}), purchase: async () => null,
    canUseStation: () => true, now: () => 1 });
  const log = captureInfo();
  try {
    exchange.collect("t1", true);
    exchange.collect("t1", true);
    exchange.collect("t2", true);
  } finally { log.restore(); }
  const arrived = log.lines.filter(line => line.startsWith("[MarketImports] arrived"));
  assert.deepEqual(arrived, [`[MarketImports] arrived faction=${owner.factionID} station=60003760 type=34 quantity=10 trade=t1`]);
  assert.equal(state.stationTrades.t1.status, "settled");
  assert.equal(state.stationTrades.t2.status, "settled");
});

// b29 (imports check 20 Nov): the #594 reserve/review refusals and the #593-B cross-faction skips were counted but
// never reached the Monitor answer (the snapshot copies only listed names).
test("Monitor snapshot: #594 refusal and #593-B cross-faction skip counters appear once counted", () => {
  const { buildMarketSnapshot } = require("../src/_secondary/factionMarkets/snapshot");
  const station = { stationID: 1, name: "Dock 1", regionID: 1, regionName: "R", hubTier: "local", security: 0.7, factionID: 9 };
  const names = ["routeUnavailable", "needCoveredByBid", "noBudget", "offerBudget", "collectionNotAuthorized", "collectionCap",
    "noDockedHauler", "haulerCargo", "routeProfile", "routeNotPublic", "collectionOther", "crossFactionNoHub",
    "crossFactionOwnSurplus", "crossFactionCap", "crossFactionDayCap", "crossFactionRoute", "crossFactionTradeWar", "importNoReach"];
  const skips = { shopReserve: 0, seedReserve: 0, buyLimit: 0, busyStationCap: 0 };
  names.forEach((name, i) => { skips[name] = i + 1; });
  const snap = buildMarketSnapshot({ catalog: { STATIONS: [station], TRADE_GOODS: [], getTargetQuantity: () => 0 },
    stockMap: new Map(), factionBalances: [], procurementOrders: {}, factionAccounts: { 9: { factionID: 9 } },
    employerOf: id => id === 90 ? { factionID: 9 } : null, nowMs: 1_000, stationTrades: {},
    buyingSkips: { 9: skips } }, { maxStations: 0 });
  const row = snap.buyingGuards.factions.find(r => r.factionID === 9);
  assert.ok(row, "the faction row exists");
  names.forEach((name, i) => assert.equal(row.skipped[name], i + 1, name));
});
