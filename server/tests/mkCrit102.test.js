"use strict";

// 1.0.2 MK-CRIT. MK-3: a trade-war switch OFF then ON keeps the running wars (campaigns, war chests, spend).
// MK-15: phantom bids that show quantity still buy after a restart between a sale that exhausted a cap and the next tick.
// Each row asserts conservation (no ISK created: chest limits, spent, paid counters and sold counts never move by the toggle/restart).
// RED on LU 1.0.1: the OFF stage deletes the state (fresh 2 % chest on ON); the restart loses pendingZero/pendingWorldHold.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");

const HOUR = 3_600_000, DAY = 24 * HOUR;
const empires = employers.EMPLOYERS.filter(row => !row.pirate);
const A = empires[0], B = empires.find(row => row.factionID !== A.factionID);
const REGION = 10000002, SYSTEM = 30000142;
const NOW = 100 * DAY;
const flights = { a1: { homeCorporationID: A.corporationID }, b1: { homeCorporationID: B.corporationID } };
const factionOf = flight => employers.getEmployer(flight?.homeCorporationID)?.factionID || 0;
const isEmpire = id => empires.some(row => row.factionID === Number(id));
const fight = (id, atMs) => ({ [id]: { kind: "regional_campaign_engagement", attackerFlightIDs: ["a1"], defenderFlightIDs: ["b1"],
  targetSystemID: SYSTEM, startsAtMs: atMs - HOUR, resolvedAtMs: atMs } });

async function openWar(root) {
  const encounters = { ...fight("e1", NOW - HOUR), ...fight("e2", NOW - 2 * HOUR) };
  const found = campaigns.detectWars({ encounters, flights, factionOf, friendly: () => false, isEmpire,
    regionOfSystem: () => REGION, nowMs: NOW });
  await campaigns.createTradeWars({ root, nowMs: NOW }).check({ wars: found, spendableCents: () => 1_000_000_00,
    pickBasket: async () => [{ typeID: 34, mode: "undercut", enemyAsk: 10 }, { typeID: 35, mode: "premium" }] });
}
const portFor = (state, enabled, dirty) => ({ runtimeState: state, tradeWarsEnabled: () => enabled, markEconomyMetaDirty: () => { dirty.n++; },
  getStationExchange: () => ({ list: () => [], cancel: async () => {} }),
  accountFor: () => ({ cashISK: 5 }), // a poor treasury: a FRESH 2 % chest would be tiny; the kept chest is the old one
  getCorporationStockLedger: () => ({ factionResources: { available: () => 0 } }),
  catalog: { STATIONS: [], getStation: () => null } });
const quiet = async fn => {
  const logger = require("../src/utils/logger"), original = logger.info;
  logger.info = () => {};
  try { return await fn(); } finally { logger.info = original; }
};

test("MK-3 OFF then ON: the running war, its spend and the war chest survive; no fresh chest is minted", async () => {
  const root = {}, dirty = { n: 0 };
  await openWar(root);
  const state = root.factionMarkets.tradeWars;
  const [campaign] = Object.values(state.campaigns);
  assert.ok(campaign, "a war is open");
  campaign.spentCents = 123_456;
  const ledgerBefore = JSON.parse(JSON.stringify(state.ledgers));
  const spentBefore = campaign.spentCents, idBefore = campaign.id;
  assert.ok(Object.keys(ledgerBefore).length > 0, "a chest exists");
  // OFF for a while (two stage runs): the hooks see nothing, but nothing is forgotten.
  await quiet(async () => {
    await stage.run({ port: portFor(root, false, dirty), livingState: {}, nowMs: NOW + HOUR });
    await stage.run({ port: portFor(root, false, dirty), livingState: {}, nowMs: NOW + 2 * HOUR });
  });
  assert.equal(campaigns.forState(root, NOW + 2 * HOUR), null, "while OFF the price/bid hooks see no war");
  assert.ok(root.factionMarkets.tradeWars?.campaigns?.[idBefore], "the campaign row is kept while OFF");
  // ON again.
  await quiet(() => stage.run({ port: portFor(root, true, dirty), livingState: { encounters: {}, flights: {} }, nowMs: NOW + 3 * HOUR }));
  assert.ok(campaigns.forState(root, NOW + 3 * HOUR), "ON: hooks see the wars again");
  const after = root.factionMarkets.tradeWars;
  assert.equal(after.campaigns[idBefore]?.spentCents, spentBefore, "war spend kept (not reset)");
  for (const [key, before] of Object.entries(ledgerBefore)) {
    // limit + era start are the chest; nowLimit is the hourly re-check against today's cash (it may only go down here: cash 5).
    assert.equal(after.ledgers[key].limitCents, before.limitCents, "the war chest is the same chest (no fresh 2 % chest, no ISK created)");
    assert.equal(after.ledgers[key].openedAtMs, before.openedAtMs, "same war era");
    assert.ok(after.ledgers[key].nowLimitCents <= before.nowLimitCents, "no ISK created by the toggle");
  }
});

test("MK-3 OFF: the stage reads only the switch while parked, and the park is written once", async () => {
  const root = {}, dirty = { n: 0 };
  await openWar(root);
  const touched = [];
  const port = portFor(root, false, dirty);
  const proxy = new Proxy(port, { get: (target, name) => { touched.push(name); return target[name]; } });
  await stage.run({ port: proxy, livingState: {}, nowMs: NOW + HOUR });
  await stage.run({ port: proxy, livingState: {}, nowMs: NOW + 2 * HOUR });
  assert.equal(dirty.n, 1, "marked dirty once");
  assert.ok(touched.every(name => ["tradeWarsEnabled", "runtimeState", "markEconomyMetaDirty"].includes(name)));
});

test("MK-3 parked: Monitor list, war status rows and the market-line war goods see nothing; resumed they are back", async () => {
  const warStatus = require("../src/_secondary/factionMarkets/warStatus");
  const fs = require("fs");
  const root = {}, dirty = { n: 0 };
  await openWar(root);
  const state = root.factionMarkets.tradeWars;
  const [campaign] = Object.values(state.campaigns);
  const spentBefore = campaign.spentCents, ledgerBefore = JSON.stringify(state.ledgers);
  assert.equal(campaigns.listCampaigns(root).length, 1, "running: the Monitor list shows the war");
  assert.equal(warStatus.summarizeTradeWars(root, NOW).length, 1, "running: war rows shown");
  assert.equal(warStatus.campaignStatuses(root).size, 1, "running: statuses shown");
  assert.ok(campaigns.warGoodsOf(root, campaign.factionID, campaign.regionID).has(34), "running: the undercut good steers the market line");
  assert.ok(!campaigns.warGoodsOf(root, campaign.factionID, campaign.regionID).has(35), "premium lines never steer it");
  await quiet(() => stage.run({ port: portFor(root, false, dirty), livingState: {}, nowMs: NOW + HOUR }));
  assert.equal(state.paused, true, "parked");
  assert.deepEqual(campaigns.listCampaigns(root), [], "parked: the Monitor list is empty");
  assert.deepEqual(warStatus.summarizeTradeWars(root, NOW), [], "parked: no war rows");
  assert.equal(warStatus.campaignStatuses(root).size, 0, "parked: no statuses");
  assert.equal(warStatus.summarizeCampaign(root, campaign.id, NOW), null, "parked: no single-war row");
  assert.equal(campaigns.warGoodsOf(root, campaign.factionID, campaign.regionID).size, 0, "parked: an open war must not steer the market line");
  assert.equal(state.campaigns[campaign.id].spentCents, spentBefore, "conservation: spend untouched while parked");
  assert.equal(JSON.stringify(state.ledgers), ledgerBefore, "conservation: chests untouched while parked");
  const dirtyParked = dirty.n;
  await quiet(() => stage.run({ port: portFor(root, true, dirty), livingState: { encounters: {}, flights: {} }, nowMs: NOW + 2 * HOUR }));
  assert.ok(dirty.n > dirtyParked, "ON marks the state dirty (the lift is saved)");
  assert.equal(campaigns.listCampaigns(root).length, 1, "resumed: the Monitor list shows the war again");
  assert.equal(warStatus.summarizeTradeWars(root, NOW).length, 1, "resumed: war rows back");
  assert.ok(campaigns.warGoodsOf(root, campaign.factionID, campaign.regionID).has(34), "resumed: war goods back");
  // The runtime's marketWarGoods must go through the park-gated reader, never read the raw campaigns again.
  const src = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");
  const body = src.slice(src.indexOf("function marketWarGoods("), src.indexOf("function createBuildToOrderService("));
  assert.ok(body.includes(".warGoodsOf(") && !body.includes("tradeWars?.campaigns"), "marketWarGoods uses the park-gated reader");
});

// ---- MK-15 ----
const { DAY: PDAY, HOUR: PHOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");
const base = path.join(__dirname, "../src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const T0 = 100 * PDAY;
const silent = { info() {}, warn() {}, err() {}, debug() {} };
function build({ repo = makeMemoryRepo(), daemon = makeDaemon(), stationCount = 1, overrides = {} } = {}) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 5, cohortStaggerMs: 60_000, ...overrides });
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const stations = makeStations(stationCount);
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(), localRangeIDsFor: () => new Set() });
  return { policy, state, ledger, daemon, scheduler, repo, stations };
}

test("MK-15 world ceiling: restart between the exhausting sale and the next tick still hides every bid", async () => {
  const ov = { pActive: { high: 1, low: 1, null: 1 }, worldDailyCapIsk: 1_000, playerDailyCapIsk: 1e12 };
  const env = build({ stationCount: 12, overrides: ov });
  await env.scheduler.initialize(T0);
  for (let t = T0; t <= T0 + 3 * PHOUR; t += 30_000) await env.scheduler.tick(t);
  assert.ok(env.daemon.visibleRowCount() > 0);
  const back = T0 + 3 * PHOUR + 600_000;
  const hold = env.ledger.reserve({ characterID: 9, stationID: env.stations[0].stationID, typeID: 1000, price: 10, quantity: 100, nowMs: back });
  const settled = env.ledger.settle(hold.token, hold.allowedQuantity, back);
  assert.equal(settled.worldExhausted, true);
  env.scheduler.noteSale({ stationID: env.stations[0].stationID, typeID: 1000, quantity: 100, nowMs: back, worldExhausted: true });
  const paidBefore = env.state.getDaily().worldPaid;
  // The process dies here: pendingWorldHold (memory) is lost, the counters were saved.
  const restarted = build({ repo: env.repo, daemon: env.daemon, stationCount: 12, overrides: ov });
  await restarted.scheduler.initialize(back + 5_000);
  await restarted.scheduler.tick(back + 10_000);
  assert.equal(env.daemon.visibleRowCount(), 0, "no bid shows quantity while the world cap refuses every sale");
  assert.equal(restarted.state.getMeta().worldHalted, true);
  assert.equal(restarted.state.getDaily().worldPaid, paidBefore, "no ISK moved by the restart");
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").filter(c => c.params.hold === true).length, 1, "held once");
});

test("MK-15 station budget: a restart before the zeroing tick still zeroes the spent lane (rare lane keeps trading)", async () => {
  const ov = { pActive: { high: 1, low: 1, null: 1 }, playerDailyCapIsk: 1e12, rareStationShare: 1, rangesPerStation: [12, 12] };
  const env = build({ overrides: ov });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + PHOUR);
  const record = env.state.listStations()[0];
  const rolled = env.daemon.callsOf("ReplaceSeedBuyOrders")[0].params;
  const universe = createUniverse(makeUniverse());
  const special = rolled.rows.filter(r => universe.gradeOf(r.type_id) === "special");
  const normal = rolled.rows.filter(r => universe.gradeOf(r.type_id) !== "special");
  assert.ok(special.length > 0 && normal.length > 0);
  const row = normal[0];
  const hold = env.ledger.reserve({ characterID: 9, stationID: record.stationID, typeID: row.type_id, price: row.price,
    quantity: row.quantity, nowMs: T0 + PHOUR });
  env.state.saveStation({ ...env.state.getStation(record.stationID), spentIsk: record.budgetIsk });
  const settled = env.ledger.settle(hold.token, Math.max(1, hold.allowedQuantity), T0 + PHOUR);
  assert.equal(settled.stationExhausted, true);
  env.scheduler.noteSale({ stationID: record.stationID, typeID: row.type_id, quantity: 1, nowMs: T0 + PHOUR, lane: "normal", stationExhausted: true });
  const spentBefore = env.state.getStation(record.stationID).spentIsk, paidBefore = env.state.getDaily().worldPaid;
  const restarted = build({ repo: env.repo, daemon: env.daemon, overrides: ov });
  await restarted.scheduler.initialize(T0 + PHOUR + 1_000);
  await restarted.scheduler.tick(T0 + PHOUR + 5_000);
  assert.equal(env.daemon.visibleRowCount(), special.length, "the normal rows are zeroed, the rare lane keeps trading");
  assert.equal(restarted.state.getStation(record.stationID).haltedLanes.normal, true);
  assert.equal(restarted.state.getStation(record.stationID).spentIsk, spentBefore, "station spend unchanged by the restart");
  assert.equal(restarted.state.getDaily().worldPaid, paidBefore, "no ISK moved by the restart");
});

test("MK-15 rare lane: a restart after a rare sale still zeroes the rare rows", async () => {
  const ov = { pActive: { high: 1, low: 1, null: 1 }, rareStationShare: 1, rangesPerStation: [12, 12] };
  const env = build({ overrides: ov });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + PHOUR);
  const record = env.state.listStations()[0];
  const rolled = env.daemon.callsOf("ReplaceSeedBuyOrders")[0].params;
  const universe = createUniverse(makeUniverse());
  const special = rolled.rows.filter(r => universe.gradeOf(r.type_id) === "special");
  const normal = rolled.rows.filter(r => universe.gradeOf(r.type_id) !== "special");
  const hold = env.ledger.reserve({ characterID: 9, stationID: record.stationID, typeID: special[0].type_id, price: special[0].price,
    quantity: 1, nowMs: T0 + PHOUR, lane: "rare" });
  assert.equal(env.ledger.settle(hold.token, 1, T0 + PHOUR).stationExhausted, true);
  env.scheduler.noteSale({ stationID: record.stationID, typeID: special[0].type_id, quantity: 1, nowMs: T0 + PHOUR, lane: "rare", stationExhausted: true });
  const restarted = build({ repo: env.repo, daemon: env.daemon, overrides: ov });
  await restarted.scheduler.initialize(T0 + PHOUR + 1_000);
  await restarted.scheduler.tick(T0 + PHOUR + 5_000);
  assert.equal(env.daemon.visibleRowCount(), normal.length, "only the rare rows went to quantity 0");
  assert.equal(restarted.state.getStation(record.stationID).haltedLanes.rare, true);
});

test("MK-15 control: a restart with budget left changes nothing (no zeroing, no hold)", async () => {
  const ov = { pActive: { high: 1, low: 1, null: 1 }, playerDailyCapIsk: 1e12, rangesPerStation: [12, 12] };
  const env = build({ overrides: ov });
  await env.scheduler.initialize(T0);
  await env.scheduler.tick(T0 + PHOUR);
  const before = env.daemon.visibleRowCount();
  const restarted = build({ repo: env.repo, daemon: env.daemon, overrides: ov });
  await restarted.scheduler.initialize(T0 + PHOUR + 1_000);
  await restarted.scheduler.tick(T0 + PHOUR + 5_000);
  assert.equal(env.daemon.visibleRowCount(), before);
  assert.equal(env.daemon.callsOf("AdjustSeedBuyOrders").filter(c => c.params.adjustments.some(a => a.reason === "budget_spent")).length, 0);
  assert.equal(env.daemon.callsOf("HoldSeedBuyOrders").length, 0);
});
