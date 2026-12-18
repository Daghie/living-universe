"use strict";

// b26 L6a (D16): factions build to order for a player buy order at their factory station.
// Design + review must-fix: internal-docs/reviewers/market/DESIGN-b26-L6a-build-to-order-20261117.md section 7.
// Proof rows: L6-1 (above cost: one job, one fill; below cost: none), L6-2 (own replacements first),
// L6-4 build-to-order part (restart: no double fill), L6-5 (switch OFF = today). No reference data needed.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");

const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const buildToOrder = require("../src/_secondary/factionMarkets/buildToOrder");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-industry");

const ARBALEST = 16519;  // 'Arbalest' Cruise Launcher I: permanent fabrication recipe, 1 per run
const SMARTBOMB = 9678;  // 'Vehemence' Compact Large EMP Smartbomb
const ANTIMATTER = 197;  // Depleted Uranium L: 100 per run
const GILA = 17715;      // pirate hull: finite (T2-like), never built to order
const MINERALS = [34, 35, 36, 37, 38, 39, 40];
const NOW = 1_800_000_000_000;
const empire = employers.EMPLOYERS.find(row => !row.pirate);
const station = { ...catalog.STATIONS[0], corporationID: empire.corporationID, factionID: empire.factionID,
  hubTier: "local", demand: {}, production: { combat_module: 1 }, seedBaseStock: false,
  factionResourceAccess: true };
const PLAYER = 90000001;

test.beforeEach(() => buildToOrder._resetForTest());

// Input value per launcher at a stock price of 1 ISK: 9275 + 783 + 130 Tritanium/Pyerite/Mexallon.
const ARBALEST_COST = 10188;
const bid = (extra = {}) => ({ orderId: "7001", ownerId: PLAYER, walletOwnerId: PLAYER, isCorp: false,
  escrowType: "buy", typeId: ARBALEST, stationId: station.stationID, price: 20_000, remainingQuantity: 2, ...extra });

function fixture({ bids = [bid()], stock = MINERALS.map(id => [id, 1_000_000]), slots = 2, replacement = null,
  enabled = true, production = null, log = null } = {}) {
  const site = production ? { ...station, production } : station;
  const stockMap = new Map(stock);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: { pilotID: 1, characterID: 1, name: "Builder", career: "manufacturer",
    corporationID: empire.corporationID, factionID: empire.factionID, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    scienceSlots: 1, manufacturingSlots: slots,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } } };
  state.nextIndustryPilotNumber = 10;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  // Shelves are full unless a test names the type: no stock line competes for the factory slot by default.
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID,
    quantity: stockMap.has(typeID) ? stockMap.get(typeID) : 1_000_000, price: 1 });
  const escrow = new Map(bids.map(row => [row.orderId, row]));
  const reads = { list: 0 };
  const service = nowMs => buildToOrder.createBuildToOrder({ root: state, nowMs, dailyLimit: 3, marginPercent: 15,
    factionIDs: [empire.factionID], employerOf: employers.getEmployer,
    stationOf: id => (Number(id) === station.stationID ? site : null),
    eligible: (s, typeID) => industry.isCustomerEligible(s, typeID),
    listBids: () => { reads.list++; return [...escrow.values()]; }, getBid: id => escrow.get(String(id)) || null,
    ...(log ? { log } : {}) });
  const deps = nowMs => {
    const orders = enabled ? service(nowMs) : null;
    return {
      getStockRow,
      adjustStock: async d => { stockMap.set(d.good.typeID, (stockMap.get(d.good.typeID) || 0) + d.deltaQuantity); return { success: true }; },
      addEvent: () => {}, stations: [site], allStations: [site], factionScoped: false,
      priorityRequirements: replacement ? [{ typeID: replacement, remainingQuantity: 1, requirementKind: "fitting",
        demandKind: "replacement", stationID: station.stationID, corporationID: empire.corporationID,
        preferredProducerStationID: station.stationID }] : [],
      ...(orders ? { customerOrders: { requirements: orders.intake, pays: orders.pays, unitCost: orders.unitCost,
        accept: orders.accept, refuse: orders.refuse } } : {}),
    };
  };
  const jobs = typeID => Object.values(state.industryJobs).filter(job => Number(job.productTypeID) === typeID);
  const customerJobs = () => Object.values(state.industryJobs).filter(job => job.customerOrderID);
  return { state, stockMap, escrow, reads, service, deps, jobs, customerJobs,
    run: (nowMs = NOW) => industry.process(state, new Map(), deps(nowMs), nowMs) };
}

// ---------------------------------------------------------------- L6-1: planner

test("L6-1: a bid above cost at the factory gets ONE customer build job, sized to the bid, last in line", async () => {
  const f = fixture();
  await f.run();
  const built = f.jobs(ARBALEST);
  assert.equal(built.length, 1, "one customer job");
  assert.equal(built[0].customerOrderID, "7001");
  assert.equal(built[0].activity, "manufacturing");
  assert.equal(built[0].productQuantity, 2, "runs sized to the bid's 2 units");
  const record = f.state.factionMarkets.buildToOrder.orders["7001"];
  assert.equal(record.status, "building");
  assert.equal(record.units, 2);
  assert.equal(record.jobID, built[0].jobID);
  assert.equal(record.unitCostISK, ARBALEST_COST);
  assert.equal(f.state.factionMarkets.buildToOrder.days[empire.factionID].accepted, 1);
  // A second pulse (the scan is throttled, and the bid already has a record) starts nothing more.
  await f.run(NOW + 60_000);
  await f.run(NOW + 11 * 60_000);
  assert.equal(f.customerJobs().length, 1, "no second customer job for the same bid");
});

test("L6-1: below cost x 1.15 -> no job, no record; the bid is backed off", async () => {
  const f = fixture({ bids: [bid({ price: Math.floor(ARBALEST_COST * 1.15) - 1 })] });
  await f.run();
  assert.equal(f.jobs(ARBALEST).length, 0);
  assert.deepEqual(f.state.factionMarkets.buildToOrder.orders, {});
  assert.equal(f.state.factionMarkets.buildToOrder.days[empire.factionID], undefined, "no day slot spent");
});

test("only T1 items with a permanent recipe at a modeled faction station; own corps and no-input lines refused", async () => {
  for (const [label, rows, stock] of [
    ["a pirate hull (finite)", [bid({ typeId: GILA, price: 1e9 })], undefined],
    ["another station", [bid({ stationId: station.stationID + 1 })], undefined],
    ["a faction corporation's own order", [bid({ walletOwnerId: empire.corporationID, ownerId: empire.corporationID })], undefined],
    ["inputs not at the factory", [bid()], [[34, 5]]],
    ["a sell escrow", [bid({ escrowType: "sell" })], undefined],
  ]) {
    const f = fixture({ bids: rows, stock });
    await f.run();
    assert.equal(Object.values(f.state.industryJobs).filter(job => job.customerOrderID).length, 0, label);
    assert.deepEqual(f.state.factionMarkets.buildToOrder.orders, {}, label);
  }
  // No stock-input request and no idle reason is raised for a customer probe (must-fix 3).
  const f = fixture({ stock: [[34, 5]] });
  await f.run();
  assert.equal(Object.values(f.state.stockInputWatch || {}).length, 0);
});

test("must-fix 4: static filters run before the top-8 cut; a refused bid backs off and frees its place", async () => {
  // Nine expensive bids that can never qualify (pirate hull) and one good bid: the good one still gets built.
  const junk = Array.from({ length: 9 }, (_, i) => bid({ orderId: `9${i}`, typeId: GILA, price: 5e9 }));
  const f = fixture({ bids: [...junk, bid({ orderId: "7001" })] });
  await f.run();
  assert.equal(f.jobs(ARBALEST).length, 1);
  // Below-cost bids that rank higher fill the faction's 3 places; after their refusal they wait an hour and the
  // next bid gets its turn.
  const cheap = Array.from({ length: 3 }, (_, i) => bid({ orderId: `8${i}`, price: 11_000 + i }));
  const g = fixture({ bids: [...cheap, bid({ orderId: "7002", price: 10_000 })] });
  const before = g.service(NOW).intake().map(row => row.orderID);
  assert.equal(before.includes("7002"), false, "price order: the higher bids take the faction's places first");
  await g.run(NOW + 11 * 60_000);       // they are refused (below cost) and backed off
  const after = g.service(NOW + 22 * 60_000).intake().map(row => row.orderID);
  assert.deepEqual(after, ["7002"], "next scan: only the bid not backed off");
});

test("must-fix 5: record units = min(job output, bid remaining) - smaller and larger output", async () => {
  // Larger: Depleted Uranium L builds 100 per run; a 30-unit bid records 30, the other 70 are ordinary stock.
  // Only the ammo's own production category, so no stock line of another item takes the slots first.
  const f = fixture({ bids: [bid({ typeId: ANTIMATTER, remainingQuantity: 30, price: 1e6 })], production: { ammo: 1 } });
  await f.run();
  const ammo = f.jobs(ANTIMATTER)[0];
  assert.ok(ammo && ammo.productQuantity >= 100);
  assert.equal(f.state.factionMarkets.buildToOrder.orders["7001"].units, 30);
  // Smaller: the batch cap (production batch x multiplier) limits a 500-launcher bid.
  const g = fixture({ bids: [bid({ remainingQuantity: 500 })] });
  await g.run();
  const job = g.jobs(ARBALEST)[0];
  assert.ok(job.productQuantity < 500);
  assert.equal(g.state.factionMarkets.buildToOrder.orders["7001"].units, job.productQuantity);
});

test("daily limit N: a faction takes at most N bids per day", async () => {
  const bids = Array.from({ length: 5 }, (_, i) => bid({ orderId: `70${i}`, typeId: [ARBALEST, SMARTBOMB, ANTIMATTER, 9734, ARBALEST][i], price: 1e7 }));
  const f = fixture({ bids, slots: 10 });
  const picked = f.service(NOW).intake();
  assert.equal(picked.length, 3, "room for 3");
});

// ---------------------------------------------------------------- L6-2

test("L6-2: own replacements first - one free slot goes to the replacement, the customer waits", async () => {
  const f = fixture({ slots: 1, replacement: SMARTBOMB, stock: [...MINERALS.map(id => [id, 1_000_000]), [SMARTBOMB, 0]] });
  await f.run();
  assert.equal(f.jobs(SMARTBOMB).length, 1, "the replacement line installs");
  assert.equal(f.jobs(ARBALEST).length, 0, "the customer line gets no slot");
  assert.deepEqual(f.state.factionMarkets.buildToOrder.orders, {});
  // Inputs held for priority demand are not available to a customer line.
  const g = fixture({ slots: 2, replacement: SMARTBOMB, stock: [[34, 9275 * 2], [35, 783 * 2], [36, 130 * 2], [37, 0], [ARBALEST, 0]] });
  const candidates = await industry._testing.buildCustomerCandidates(g.state, new Map(),
    { ...g.deps(NOW), priorityRequirements: [{ typeID: ARBALEST, remainingQuantity: 2, requirementKind: "fitting",
      demandKind: "replacement", stationID: station.stationID, corporationID: empire.corporationID,
      preferredProducerStationID: station.stationID }] }, NOW, { hasWorker: () => true });
  assert.equal(candidates.length, 0, "the reserved minerals are out of reach");
});

test("must-fix 3: a customer line never starts science (copy, research, invention)", async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) await f.run(NOW + i * 11 * 60_000);
  assert.ok(f.customerJobs().length >= 1);
  assert.ok(f.customerJobs().every(job => job.activity === "manufacturing"));
  const science = Object.values(f.state.industryJobs).filter(job => job.activity !== "manufacturing");
  assert.equal(science.filter(job => Number(job.productTypeID) === ARBALEST).length, 0);
});

// ---------------------------------------------------------------- settle (fill) + L6-4

const STATION = station.stationID;
function exchangeFixture({ bidSale, units = 10 }) {
  const state = { stationTrades: {}, funds: { factionID: empire.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const stock = new Map();
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush() {} });
  pool.credit({ corporationID: empire.corporationID, stationID: STATION, token: "opening", items: [{ typeID: ARBALEST, quantity: units }] });
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market: async () => { throw Error("no ask"); },
    purchase: async () => { throw Error("no purchase"); }, bidSale, accountFor: () => state.funds,
    canUseStation: () => true, saleCosts: row => ({ broker: 0, tax: row.price * row.quantity * 0.05 }), now: () => NOW });
  return { state, pool, exchange };
}
function settleFixture({ bids = [bid()], job = { status: "completed", endsAtMs: NOW - 1 }, bidSale, units = 10 } = {}) {
  const ex = exchangeFixture({ units, bidSale: bidSale || (async row => ({ quantity: row.quantity, price: row.price })) });
  const escrow = new Map(bids.map(row => [row.orderId, row]));
  const root = {};
  const jobs = { "LEI-1": { jobID: "LEI-1", ...job } };
  const svc = (nowMs = NOW) => buildToOrder.createBuildToOrder({ root, nowMs, factionIDs: [empire.factionID],
    employerOf: employers.getEmployer, getBid: id => escrow.get(String(id)) || null });
  svc().accept({ orderID: "7001", factionID: empire.factionID, corporationID: empire.corporationID, stationID: STATION,
    typeID: ARBALEST, units: 2, price: 20_000 }, { outputQuantity: 2, inputs: [{ valueISK: 2 * ARBALEST_COST }] },
  { jobID: "LEI-1", corporationID: empire.corporationID, productQuantity: 2 });
  const settle = (nowMs = NOW) => svc(nowMs).settle({ exchange: ex.exchange, getJob: id => jobs[id] || null,
    tradeRow: id => ex.state.stationTrades[id] || null,
    available: (factionID, typeID, stationID) => ex.pool.available(factionID, typeID, stationID) });
  return { ...ex, escrow, root, jobs, settle, record: () => root.factionMarkets.buildToOrder.orders["7001"] };
}

test("L6-1: a finished job's units are sold into the bid ONCE; proceeds once; replays pay nothing", async () => {
  let fills = 0;
  const f = settleFixture({ bidSale: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  await f.settle();
  assert.equal(f.record().status, "filled");
  assert.equal(f.record().filledUnits, 2);
  assert.equal(fills, 1);
  assert.equal(f.pool.available(empire.factionID, ARBALEST, STATION), 8, "only the built 2 left custody");
  assert.equal(f.state.funds.cashISK, 1000 + 40_000 - 2000, "40,000 gross less 5% tax");
  await f.settle(NOW + 1000);
  await f.exchange.recover();
  assert.equal(fills, 1, "no second fill");
  assert.equal(f.state.funds.cashISK, 39_000);
});

test("must-fix 1: the fill uses the bid's CURRENT price; below cost x margin at fill time -> lapsed", async () => {
  const f = settleFixture();
  f.escrow.get("7001").price = 25_000; // the player raised the bid
  const prices = [];
  f.exchange.sellToBid = (orig => (input, cb) => { prices.push(input.price); return orig(input, cb); })(f.exchange.sellToBid);
  await f.settle();
  assert.deepEqual(prices, [25_000]);
  assert.equal(f.record().status, "filled");
  const g = settleFixture();
  g.escrow.get("7001").price = 11_000; // lowered below 10,188 x 1.15
  await g.settle();
  assert.equal(g.record().status, "lapsed");
  assert.equal(g.record().reason, "BELOW_COST");
  assert.equal(g.pool.available(empire.factionID, ARBALEST, STATION), 10, "units stay as stock");
});

test("must-fix 2: every record reaches a terminal state (bid gone, job failed/missing/overdue, age, rejected row)", async () => {
  const cases = [
    ["BID_GONE", settleFixture({ bids: [] }), NOW],
    ["JOB_FAILED", settleFixture({ job: { status: "failed" } }), NOW],
    ["JOB_OVERDUE", settleFixture({ job: { status: "running", endsAtMs: NOW - 7 * 3_600_000 } }), NOW],
    ["AGE_LIMIT", settleFixture({ job: { status: "running", endsAtMs: NOW + 9 * 86_400_000 } }), NOW + 2 * 86_400_000 + 1],
    ["TRADING_QUOTE_CHANGED", settleFixture({ bidSale: async () => { throw Error("TRADING_QUOTE_CHANGED"); } }), NOW],
  ];
  for (const [reason, f, at] of cases) {
    await f.settle(at);
    assert.equal(f.record().status, "lapsed", reason);
    assert.equal(f.record().reason, reason);
  }
  const missing = settleFixture();
  delete missing.jobs["LEI-1"];
  await missing.settle();
  assert.equal(missing.record().reason, "JOB_MISSING");
  // A running job within its time just waits; a lapsed record frees the faction's open place.
  const waiting = settleFixture({ job: { status: "running", endsAtMs: NOW + 60_000 } });
  await waiting.settle();
  assert.equal(waiting.record().status, "building");
  const svc = buildToOrder.createBuildToOrder({ root: cases[0][1].root, nowMs: NOW, factionIDs: [empire.factionID] });
  assert.equal(svc.room(empire.factionID), 2, "a lapsed record no longer counts as open (3 - 1 accepted today)");
  // Closed rows are pruned after a day.
  await cases[0][1].settle(NOW + 86_400_000 + 1);
  assert.equal(cases[0][1].root.factionMarkets.buildToOrder.orders["7001"], undefined);
});

test("L6-4: a crash after the exchange checkpoint (meta not saved) adopts the row - no second sellToBid", async () => {
  let fills = 0;
  // The daemon call fails after the row was checkpointed in `placing` (custody reserved).
  const f = settleFixture({ bidSale: async () => { fills++; throw Error("MARKET_DAEMON_UNAVAILABLE"); } });
  await f.settle();
  assert.equal(f.record().status, "filling", "the row exists; the record waits on it");
  const tradeID = f.record().tradeID;
  assert.equal(f.state.stationTrades[tradeID].status, "placing");
  assert.equal(f.state.stationTrades[tradeID].buildOrderID, "7001");
  // Restart: the meta row was not saved, so the record still says building and has no tradeID.
  const record = f.record();
  record.status = "building"; delete record.tradeID;
  let calls = 0;
  const original = f.exchange.sellToBid;
  f.exchange.sellToBid = (...args) => { calls++; return original(...args); };
  await f.settle(NOW + 1000);
  assert.equal(calls, 0, "never a second sellToBid");
  assert.equal(f.record().tradeID, tradeID, "the existing row is adopted by buildOrderID");
  assert.equal(f.record().status, "filling");
  // recover() finishes it once the daemon is back; the next settle mirrors the row.
  const fixed = createStationExchange({ state: f.state, checkpoint: () => {}, pool: f.pool, market: async () => { throw Error("no ask"); },
    purchase: async () => { throw Error("no purchase"); }, bidSale: async row => { fills++; return { quantity: row.quantity, price: row.price }; },
    accountFor: () => f.state.funds, canUseStation: () => true, saleCosts: row => ({ broker: 0, tax: row.price * row.quantity * 0.05 }),
    now: () => NOW });
  await fixed.recover();
  await f.settle(NOW + 2000);
  assert.equal(f.record().status, "filled");
  assert.equal(fills, 2, "one failed daemon attempt + one fill, never two fills");
  assert.equal(f.state.funds.cashISK, 39_000, "paid once");
});

test("L6-4: restart mid-job - the record and job survive; one completion, one fill", async () => {
  const f = settleFixture({ job: { status: "running", endsAtMs: NOW + 60_000 } });
  await f.settle();
  const saved = JSON.parse(JSON.stringify(f.root));
  // A restart: the same records come back from the meta row; the job completes later.
  f.root.factionMarkets = saved.factionMarkets;
  f.jobs["LEI-1"].status = "completed";
  await f.settle(NOW + 120_000);
  await f.settle(NOW + 180_000);
  assert.equal(f.record().status, "filled");
  assert.equal(f.state.funds.cashISK, 39_000, "paid once");
});

test("a job whose record was lost (meta) finishes into ordinary stock: no fill", async () => {
  const f = settleFixture();
  delete f.root.factionMarkets.buildToOrder.orders["7001"];
  const result = await f.settle();
  assert.equal(result.filled, 0);
  assert.equal(f.pool.available(empire.factionID, ARBALEST, STATION), 10);
  assert.equal(Object.keys(f.state.stationTrades).length, 0);
});

test("advisory B: at most 4 fills per pass", async () => {
  const f = settleFixture({ units: 100 });
  const svc = buildToOrder.createBuildToOrder({ root: f.root, nowMs: NOW, dailyLimit: 20, factionIDs: [empire.factionID] });
  for (let i = 0; i < 5; i++) {
    f.escrow.set(`75${i}`, bid({ orderId: `75${i}` }));
    f.jobs[`LEI-x${i}`] = { status: "completed" };
    svc.accept({ orderID: `75${i}`, factionID: empire.factionID, corporationID: empire.corporationID, stationID: STATION,
      typeID: ARBALEST, units: 2, price: 20_000 }, { outputQuantity: 2, inputs: [{ valueISK: 2 * ARBALEST_COST }] },
    { jobID: `LEI-x${i}`, corporationID: empire.corporationID, productQuantity: 2 });
  }
  const result = await f.settle();
  assert.equal(result.filled, 4);
  assert.equal(result.waiting, 2);
});

// ---------------------------------------------------------------- L6-5 switch OFF

test("L6-5: switch OFF = today: no customer pass, no escrow read, state dropped once; the stage only reads the flag", async () => {
  const off = fixture({ enabled: false });
  await off.run();
  assert.equal(off.reads.list, 0, "escrow never read");
  assert.equal(off.jobs(ARBALEST).length, 0);
  assert.equal(off.state.factionMarkets?.buildToOrder, undefined);
  // Same plan with or without the feature when no player bid exists.
  const a = fixture({ bids: [], replacement: SMARTBOMB }), b = fixture({ bids: [], replacement: SMARTBOMB, enabled: false });
  await a.run(); await b.run();
  const shape = f => Object.values(f.state.industryJobs).map(job => [job.productTypeID, job.productQuantity, job.activity]);
  assert.deepEqual(shape(a), shape(b));
  // Stage: OFF drops the state and never settles or places a test bid.
  const calls = [];
  const root = { factionMarkets: { buildToOrder: { orders: {} } } };
  const port = { buildToOrderEnabled: () => false, dropBuildOrders: () => { calls.push("drop"); buildToOrder.drop(root); },
    settleBuildOrders: async () => calls.push("settle"), placeBuildToOrderTestBid: async () => calls.push("test"),
    runProduction: async () => { calls.push("production"); return 7; } };
  const pass = { get: () => null };
  assert.equal(await stage.run({ port, pass, nowMs: NOW }), 7);
  assert.deepEqual(calls, ["drop", "production"]);
  assert.equal(root.factionMarkets.buildToOrder, undefined);
  calls.length = 0;
  port.buildToOrderEnabled = () => true;
  await stage.run({ port, pass, nowMs: NOW });
  assert.deepEqual(calls, ["test", "production", "settle"]);
});

test("advisory A: no faction with room -> the escrow list is not read", () => {
  const root = {};
  let reads = 0;
  const svc = buildToOrder.createBuildToOrder({ root, nowMs: NOW, dailyLimit: 0, factionIDs: [empire.factionID],
    listBids: () => { reads++; return []; } });
  assert.deepEqual(svc.intake(), []);
  assert.equal(reads, 0);
});

test("L6-1 hook (must-fix 6): test-only, refused outside a source checkout, places one real buy order once per world", async () => {
  const warnings = [];
  const spec = buildToOrder.readTestBid({ env: { EVEJS_TEST_BUILD_TO_ORDER_BID: `${PLAYER}:${STATION}:${ARBALEST}:2:20000` },
    exists: () => false, warn: message => warnings.push(message) });
  assert.equal(spec, null, "an install refuses it");
  assert.match(warnings[0], /test-only/);
  const honoured = buildToOrder.readTestBid({ env: { EVEJS_TEST_BUILD_TO_ORDER_BID: `${PLAYER}:${STATION}:${ARBALEST}:2:20000` },
    exists: () => true, warn: () => {} });
  assert.deepEqual(honoured, { characterID: PLAYER, stationID: STATION, typeID: ARBALEST, quantity: 2, price: 20000 });
  assert.equal(buildToOrder.readTestBid({ env: { EVEJS_TEST_BUILD_TO_ORDER_BID: "1:2:3" }, exists: () => true, warn: () => {} }), null);
  const root = {}, buys = [];
  const executeBuy = async request => { buys.push(request); return { ok: true }; };
  const sessionFor = spec => ({ charid: spec.characterID, characterID: spec.characterID, stationid: spec.stationID,
    regionid: 10000002, solarsystemid2: 30000142, corpid: 1000001, sendNotification() {} });
  await buildToOrder.placeTestBid({ root, executeBuy, sessionFor, spec: honoured });
  // Review (f59f090a): switch OFF drops the buildToOrder state; the flag is kept beside it, so OFF -> ON places no 2nd.
  buildToOrder.drop(root);
  await buildToOrder.placeTestBid({ root, executeBuy, sessionFor, spec: honoured });
  assert.equal(buys.length, 1, "once per world, also across OFF -> ON");
  assert.equal(buys[0].characterID, PLAYER);
  assert.equal(buys[0].session.stationid, STATION, "a docked character session for the stock buy path");
  assert.equal(buys[0].regionID, 10000002);
  assert.equal(buys[0].durationDays, 30, "a standing order, not an immediate buy");
  assert.equal(await buildToOrder.placeTestBid({ root: {}, executeBuy, sessionFor, spec: null }), null, "unset: nothing");
});

// b28 lane A item 4 (diag): a refused bid says why, once per refusal (the 1 h backoff bounds it), and the test hook's
// line says what the buy did (standing order or filled at once).
test("b28: a refused bid logs one '[BuildToOrder] refused' line with its reason and the cost it missed", async () => {
  const lines = [];
  const below = Math.floor(ARBALEST_COST * 1.15) - 1;
  const f = fixture({ bids: [bid({ price: below })], log: line => lines.push(line) });
  await f.run();
  assert.deepEqual(lines, [`[BuildToOrder] refused order=7001 faction=${empire.factionID} station=${station.stationID} ` +
    `type=${ARBALEST} reason=BELOW_COST price=${below} unit_cost=${ARBALEST_COST} margin=1.15`]);
  await f.run(NOW + 11 * 60_000);
  assert.equal(lines.length, 1, "backed off: no second line within the hour");
});

test("b28: the test hook's line reports what the buy did", async () => {
  const lines = [];
  const root = {};
  await buildToOrder.placeTestBid({ root, spec: { characterID: 1, stationID: 2, typeID: 3, quantity: 2, price: 5 },
    sessionFor: () => ({ regionid: 1 }), log: line => lines.push(line),
    executeBuy: async () => ({ boughtQuantity: 0, remainingQuantity: 2, createdOrder: { order_id: "77" } }) });
  assert.match(lines[0], /placed a player buy order .* bought=0 remaining=2 standing_order=77$/);
});

test("#595 (b29): at the global job cap's last free slot, a waiting customer line gets it before an ordinary line", async () => {
  const config = require("../src/config");
  const before = config.livingEconomyMaxActiveIndustryJobs;
  config.livingEconomyMaxActiveIndustryJobs = 1;   // one free global slot: the busy-world case (run8 316-320 / 320)
  try {
    const f = fixture({ slots: 2, replacement: SMARTBOMB, stock: [...MINERALS.map(id => [id, 1_000_000]), [SMARTBOMB, 0]] });
    await f.run();
    assert.equal(f.customerJobs().length, 1, "the customer line takes the last slot");
    assert.equal(f.jobs(SMARTBOMB).length, 0, "the ordinary line waits for the next free slot");
  } finally { config.livingEconomyMaxActiveIndustryJobs = before; }
});
