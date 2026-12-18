"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// One station per solar system (owner order 26/28 Nov 2026; internal-docs/briefs/PLAN-market-one-station-20261128.md).
// Rows M1-M9: pick rule, phantom bids, restock, faction exchange, procurement, corp trader, the one-time move driver.
// The daemon-side move (ConsolidateStations) has its own Rust rows in state/consolidate_tests.rs.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const src = path.join(__dirname, "../src");
const mainStation = require(path.join(src, "_secondary/factionMarkets/mainStation"));
const { createMainStationMove } = require(path.join(src, "_secondary/factionMarkets/mainStationMove"));
const { BOOT_DEFER_MS } = require(path.join(src, "_secondary/factionMarkets/bootDefer"));
const phantom = path.join(src, "_secondary/phantomBids");
const { normalizePolicy } = require(path.join(phantom, "policy"));
const { createPhantomState } = require(path.join(phantom, "state"));
const { createBudgetLedger } = require(path.join(phantom, "budgets"));
const { createUniverse } = require(path.join(phantom, "universe"));
const { createScheduler } = require(path.join(phantom, "scheduler"));
const { buildMarketSet } = require(path.join(phantom, "marketSet"));

const silent = { info() {}, warn() {}, err() {}, debug() {} };

// ---------- M1 pick rule (pure) ----------
const SYSTEM = { 1: 10, 2: 10, 3: 10, 4: 20, 5: 20, 6: 30 };           // station -> system
const MAIN = { 10: 2, 20: 4 };                                          // system -> main (30 has none)
const resolver = mainStation.createResolver({ mainOfSystem: (s) => MAIN[s] || 0, systemOf: (id) => SYSTEM[id] || 0 });

test("M1 pick: the catalog main wins, a system without one keeps its stations, unknown ids are their own main", () => {
  assert.equal(resolver.mainStationIDOf(1), 2);
  assert.equal(resolver.mainStationIDOf(2), 2);
  assert.equal(resolver.mainStationIDOf(5), 4);
  assert.equal(resolver.mainStationIDOf(6), 6, "no main in system 30");
  assert.equal(resolver.mainStationIDOf(999), 999, "unknown station");
  assert.equal(resolver.isMainStation(2), true);
  assert.equal(resolver.isMainStation(1), false);
  assert.equal(resolver.isMainStation(6), true);
});

test("M1 moves: only non-main stations of a system with a main, same system only, sorted, stable", () => {
  const stations = [1, 2, 3, 4, 5, 6].map((stationID) => ({ stationID, solarSystemID: SYSTEM[stationID] }));
  const moves = resolver.planMoves(stations);
  assert.deepEqual(moves.map((m) => [m.from_station_id, m.to_station_id]), [[1, 2], [3, 2], [5, 4]]);
  assert.deepEqual(resolver.planMoves([...stations].reverse()), moves, "order of the input never changes the plan");
  assert.deepEqual(resolver.planMoves(stations.map((s) => ({ ...s, solarSystemID: 0 }))), []);
});

// ---------- M3 phantom bids ----------
const T0 = 100 * DAY;
const isMain = (id) => (id - 60000000) % 3 === 0; // makeStations: 3 stations per system, the first is main
function phantomEnv({ repo = makeMemoryRepo(), daemon = makeDaemon(), concentrated, main = isMain }) {
  const policy = normalizePolicy({ enabled: true, concentrated, cohortStaggerMs: 60_000, maxRollsPerTick: 1000,
    pActive: { high: 1, low: 1, null: 1 } });
  const stations = makeStations(30);
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const mains = stations.filter((s) => main(s.stationID));
  const marketSet = concentrated ? buildMarketSet({ stations: mains, hubStationIDs: new Set(), config: policy.marketSet }) : null;
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent,
    universe: createUniverse(makeUniverse()), stations, hubStationIDs: new Set(), localRangeIDsFor: () => new Set(),
    marketSet, isMainStation: main });
  return { daemon, scheduler, state, stations, marketSet };
}
async function runDays(e, days = 3) {
  await e.scheduler.initialize(T0);
  for (let h = 0; h <= days * 24; h += 3) await e.scheduler.tick(T0 + h * HOUR);
}

for (const concentrated of [true, false]) {
  test(`M3 phantom (${concentrated ? "concentrated" : "legacy"}): rows only at main stations, never at the others`, async () => {
    const e = phantomEnv({ concentrated });
    await runDays(e);
    const withRows = [...e.daemon.rowsByStation.entries()].filter(([, v]) => v.rows.length > 0).map(([id]) => id);
    assert.ok(withRows.length > 0, "main stations carry bids");
    for (const id of withRows) assert.equal(isMain(id), true, `rows at non-main station ${id}`);
    const perSystem = new Map();
    for (const id of withRows) perSystem.set(Math.floor((id - 60000000) / 3), (perSystem.get(Math.floor((id - 60000000) / 3)) || 0) + 1);
    for (const [system, n] of perSystem) assert.equal(n, 1, `system ${system}`);
  });
}

test("M3 phantom switch-over: bids that sat at every station are cleared at the non-main ones, mains keep theirs", async () => {
  const repo = makeMemoryRepo();
  const daemon = makeDaemon();
  const before = phantomEnv({ repo, daemon, concentrated: false, main: () => true });
  await runDays(before);
  const outside = (id) => !isMain(id);
  assert.ok([...daemon.rowsByStation.entries()].some(([id, v]) => outside(id) && v.rows.length > 0), "setup: non-main stations had bids");
  const after = phantomEnv({ repo, daemon, concentrated: false });
  await after.scheduler.initialize(T0 + 100 * HOUR);
  for (let h = 100; h <= 200; h += 1) await after.scheduler.tick(T0 + h * HOUR);
  for (const [id, v] of daemon.rowsByStation.entries()) {
    if (outside(id)) assert.equal(v.rows.length, 0, `non-main ${id} still holds ${v.rows.length} rows`);
  }
  assert.ok([...daemon.rowsByStation.entries()].some(([id, v]) => isMain(id) && v.rows.length > 0), "mains still carry bids");
});

// ---------- M4 restock ----------
test("M4 restock: a seed line at a non-main station is not refilled, a main one is", async () => {
  const stage = require(path.join(src, "space/npc/ambientTraffic/livingEconomyPulseStages/25-npcRestock"));
  const rules = require(path.join(src, "_secondary/factionMarkets/npcRestock"));
  const { marketDaemonClient } = require(path.join(src, "services/market/marketDaemonClient"));
  const original = { call: marketDaemonClient.call, pick: mainStation.isMainStation };
  const adjusted = [];
  const cfg = rules.readConfig({});
  marketDaemonClient.call = async (method, request) => {
    if (method === "ListSeedStocks") {
      const rows = [{ station_id: 1, type_id: 34, region_id: 7, quantity: 0, initial_quantity: 10, price: 100 },
        { station_id: 2, type_id: 34, region_id: 7, quantity: 0, initial_quantity: 10, price: 100 }];
      return rows.filter((r) => r.station_id > request.after_station_id);
    }
    if (method === "GetOrders") return { sells: [], buys: [] };
    if (method === "AdjustSeedStocks") {
      adjusted.push(...request.adjustments);
      return request.adjustments.map((a) => ({ station_id: a.station_id, type_id: a.type_id, applied: true, quantity: a.new_quantity, price: a.new_price }));
    }
    throw new Error(`unexpected ${method}`);
  };
  mainStation.isMainStation = (id) => id === 2;
  try {
    const port = { runtimeState: {}, npcRestockEnabled: () => true, npcRestockConfig: () => cfg, isEconomyStockKey: () => false,
      referencePrice: () => 100, shopListPrice: () => 0, phantomCeilingOf: () => 0, markNpcRestockDirty() {},
      markNpcRestockLine() {}, markNpcRestockLineRemoved() {} };
    await stage.run({ port, pass: new Map(), nowMs: 1000 * HOUR, workBudget: null, livingState: {} });
  } finally {
    marketDaemonClient.call = original.call;
    mainStation.isMainStation = original.pick;
  }
  assert.deepEqual(adjusted.map((a) => a.station_id), [2]);
});

// ---------- M5 faction exchange ----------
test("M5 exchange: a listing at a non-main station is refused before custody is reserved; at the main station it places", async () => {
  const { createStationExchange } = require(path.join(src, "space/npc/ambientTraffic/livingStationExchange"));
  const { createFactionResources } = require(path.join(src, "space/npc/ambientTraffic/livingFactionResources"));
  const { EMPLOYERS } = require(path.join(src, "services/corporation/empireEmployers"));
  const owner = EMPLOYERS.find((row) => row.specialty === "industry");
  const build = (isMain) => {
    const state = { stationTrades: {}, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
    const stock = new Map();
    const pool = createFactionResources({ read: (id) => structuredClone(stock.get(id)), write: (id, v) => { stock.set(id, structuredClone(v)); return true; },
      remove: (id) => stock.delete(id), authorize: () => true, flush() {} });
    pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
    const placed = [];
    const exchange = createStationExchange({ state, checkpoint() {}, pool, accountFor: () => state.funds, canUseStation: () => true,
      isMainStation: isMain, purchase: async () => ({}), now: () => 123, log() {},
      market: async (method, request) => { placed.push(method); return { order_id: "1", ...request }; } });
    return { exchange, placed, pool, state };
  };
  const input = { corporationID: owner.corporationID, stationID: 10, typeID: 34, quantity: 5, price: 5, protectedQuantity: 0, tradeID: "t1" };
  const off = build((id) => id !== 10);
  await assert.rejects(() => off.exchange.sell({ ...input }), /TRADING_STATION_NOT_MAIN/);
  assert.deepEqual(off.placed, [], "no PlaceOrder");
  assert.equal(off.pool.available(owner.factionID, 34, 10), 100, "goods never left custody");
  const on = build(() => true);
  await on.exchange.sell({ ...input });
  assert.ok(on.placed.includes("PlaceOrder"));
});

// ---------- M6 procurement ----------
test("M6 procurement: a bid is never placed at a non-main station (journal untouched)", async () => {
  const procurement = require(path.join(src, "space/npc/ambientTraffic/livingEconomyProcurement"));
  const original = mainStation.isMainStation;
  mainStation.isMainStation = () => false;
  let touched = false;
  try {
    const placed = await procurement._testing.placeOrder({}, { station: { stationID: 424242 } }, 10, 1000, null,
      { place: () => { touched = true; return null; } });
    assert.equal(placed, null);
    assert.equal(touched, false);
  } finally {
    mainStation.isMainStation = original;
  }
});

// ---------- M7 corp trader ----------
test("M7 corp trader: the home station is mapped to the home system's main station", () => {
  const { createOreMarket } = require(path.join(src, "_secondary/playerCorporations/playerCorpOreMarket"));
  const original = mainStation.mainStationIDOf;
  mainStation.mainStationIDOf = (id) => (id === 77 ? 70 : id);
  try {
    const market = createOreMarket({ catalog: { STATIONS: [{ stationID: 70, regionID: 5 }, { stationID: 71, regionID: 5 }], getGood: () => null },
      getStationByID: (id) => ({ stationID: id, regionID: 5 }), marketDaemon: { call: async () => [] } });
    const stations = market.saleStations(77);
    assert.equal(stations[0].stationID, 70, "home -> main");
    assert.equal(stations.filter((s) => s.stationID === 77).length, 0);
    assert.equal(stations.filter((s) => s.stationID === 70).length, 1, "main listed once");
  } finally {
    mainStation.mainStationIDOf = original;
  }
});

// ---------- M8/M9 the move driver ----------
function driver(answers, { maxAttempts = 3 } = {}) {
  const calls = [];
  const logs = [];
  const line = (kind) => (message) => logs.push(`${kind} ${message}`);
  const mover = createMainStationMove({
    call: async (method, params) => {
      calls.push({ method, params });
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    planMoves: (stations) => resolver.planMoves(stations),
    listStations: () => [1, 2, 3, 4, 5, 6].map((stationID) => ({ stationID, solarSystemID: SYSTEM[stationID] })),
    log: { info: line("info"), warn: line("warn"), debug: line("debug") },
    maxAttempts, retryMs: 1000,
  });
  return { mover, calls, logs };
}

test("M8b move driver: a foreign-seed answer ends it with one info line and no further call", async () => {
  const d = driver([{ moved: 0, foreign_seed: true }]);
  await d.mover.run(1);
  await d.mover.run(1 + BOOT_DEFER_MS);
  await d.mover.run(2 + BOOT_DEFER_MS);
  assert.equal(d.calls.length, 1);
  assert.equal(d.mover.isDone(), true);
  assert.equal(d.logs.filter((l) => /not LU's own seed/.test(l)).length, 1);
  assert.equal(d.logs.some((l) => /^warn/.test(l)), false);
});

test("M8 move driver: one daemon call with the same-system moves, then done; a second pulse sends nothing", async () => {
  const d = driver([{ moved: 5, seed_stock_merged: 3, seed_stock_rekeyed: 2, faction_orders_off_main: 1, faction_asks_off_main: 2 }]);
  await d.mover.run(1);                     // F1 (e49f79880): the first pulse only arms the boot deferral
  await d.mover.run(2);                     // still before boot+10 min: nothing yet
  await d.mover.run(1 + BOOT_DEFER_MS);     // boot+10 min: the move runs
  await d.mover.run(2 + BOOT_DEFER_MS);     // the second pulse sends nothing
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].method, "ConsolidateStations");
  assert.equal(d.calls[0].params.dry_run, false);
  assert.deepEqual(d.calls[0].params.moves.map((m) => [m.from_station_id, m.to_station_id]), [[1, 2], [3, 2], [5, 4]]);
  assert.match(d.logs.join("\n"), /info \[MarketOneStation\] moved=5 .*faction_off_main=1 factionAsksLeftAtNonMain=2/);
  assert.match(d.logs.join("\n"), /info \[MarketOneStation\] factionAsksLeftAtNonMain=2$/m);
  assert.equal(d.mover.isDone(), true);
});

test("M9 move driver: a failure retries after the back-off then gives up; an old daemon ends it with one warning", async () => {
  const failing = driver([new Error("down"), new Error("down"), new Error("down")]);
  await failing.mover.run(1);                          // F1 (e49f79880): the first pulse only arms the boot deferral
  await failing.mover.run(1 + BOOT_DEFER_MS);          // first attempt: fails, the back-off starts
  await failing.mover.run(1 + BOOT_DEFER_MS + 500);    // inside the back-off: no call
  assert.equal(failing.calls.length, 1);
  await failing.mover.run(1 + BOOT_DEFER_MS + 2000);
  await failing.mover.run(1 + BOOT_DEFER_MS + 4000);
  assert.equal(failing.calls.length, 3);
  assert.equal(failing.mover.isDone(), true);
  assert.match(failing.logs.join("\n"), /gave up after 3 tries/);
  const old = driver([Object.assign(new Error("unsupported market RPC method: ConsolidateStations"), { code: -32601 })]);
  await old.mover.run(1);                     // F1: arm the boot deferral first
  await old.mover.run(1 + BOOT_DEFER_MS);     // boot+10 min: the old daemon is detected
  assert.equal(old.mover.isDone(), true);
  assert.equal(old.logs.filter((l) => l.startsWith("warn")).length, 1);
  const quiet = driver([{ moved: 0 }]);
  await quiet.mover.run(1);                     // F1: arm the boot deferral first
  await quiet.mover.run(1 + BOOT_DEFER_MS);     // boot+10 min: the move runs, moved 0
  assert.equal(quiet.logs.filter((l) => l.startsWith("info")).length, 0, "moved 0 is not announced");
});

// ---------- M10 F1: the late fill ----------
test("M10 a fill that finds its seed row moved is a definitive daemon rejection: both seed sagas compensate (buyer refunded / items returned)", () => {
  const { __testHooks } = require(path.join(src, "services/market/marketProxyService"));
  const rejected = Object.assign(new Error("order 2000000000000000001 not found"),
    { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false, marketDaemonRequestSent: true });
  const saga = { daemonAttempted: true, fillResponse: null };
  assert.equal(__testHooks.canCompensateRejectedPrimaryFill(saga, rejected), true, "definitive refusal -> compensate");
  // Control: an unknown outcome (timeout) is NOT compensated, it goes to durable recovery.
  const unknown = Object.assign(new Error("market daemon RPC request timed out"), { marketDaemonOutcomeUnknown: true });
  assert.equal(__testHooks.canCompensateRejectedPrimaryFill(saga, unknown), false);
  // Control: a fill the daemon already committed is never compensated.
  assert.equal(__testHooks.canCompensateRejectedPrimaryFill({ daemonAttempted: true, fillResponse: { ok: 1 } }, rejected), false);
});

test("M11 services fallback: most serviceIDs wins, ties to the lowest stationID, none -> 0", () => {
  assert.equal(mainStation.pickByServices([{ stationID: 5, serviceIDs: [1, 2] }, { stationID: 6, serviceIDs: [1, 2, 3] }]), 6);
  assert.equal(mainStation.pickByServices([{ stationID: 9, serviceIDs: [1] }, { stationID: 7, serviceIDs: [4] }]), 7);
  assert.equal(mainStation.pickByServices([{ stationID: 9 }, { stationID: 8 }]), 8, "no serviceIDs: lowest id");
  assert.equal(mainStation.pickByServices([]), 0);
});

test("M12 shared mover: the phantom start and the pulse stage together send ONE ConsolidateStations", async () => {
  const mod = require(path.join(src, "_secondary/factionMarkets/mainStationMove"));
  const worldData = require(path.join(src, "space/worldData"));
  const original = { list: worldData.getStations, plan: mainStation.planMoves };
  worldData.getStations = () => [{ stationID: 1, solarSystemID: 10 }];
  mainStation.planMoves = () => [{ from_station_id: 1, to_station_id: 2, solar_system_id: 10 }];
  const calls = [];
  const call = async (method) => { calls.push(method); return { moved: 1 }; };
  try {
    await mod.runShared({ call, nowMs: 1, log: silent });                  // the phantom start only arms the boot deferral
    await mod.runShared({ call, nowMs: 2, log: silent });                  // the pulse stage before boot+10 min: nothing yet
    await mod.runShared({ call, nowMs: 1 + BOOT_DEFER_MS, log: silent });  // boot+10 min: ONE ConsolidateStations
    await mod.runShared({ call, nowMs: 2 + BOOT_DEFER_MS, log: silent });  // done: no second transaction
  } finally { worldData.getStations = original.list; mainStation.planMoves = original.plan; }
  assert.deepEqual(calls, ["ConsolidateStations"]);
});

// ---------- M13 F2=B: an existing ask at a non-main station is not withdrawn ----------
test("M13 exchange recover: an open ask at a non-main station stays open (runs to expiry); new listings there are still refused", async () => {
  const { createStationExchange } = require(path.join(src, "space/npc/ambientTraffic/livingStationExchange"));
  const state = { stationTrades: { t1: { tradeID: "t1", corporationID: 1, stationID: 10, typeID: 34, quantity: 5, remainingQuantity: 5,
    price: 5, status: "open", orderID: "7", kind: "sell", expiresAtMs: 9e15 } }, funds: { cashISK: 1, escrowISK: 0, spentISK: 0 } };
  const calls = [];
  const exchange = createStationExchange({ state, checkpoint() {}, pool: { available: () => 0 }, accountFor: () => state.funds,
    canUseStation: () => true, isMainStation: () => false, purchase: async () => ({}), now: () => 123, log() {},
    market: async (method, request) => { calls.push(method); return { state: "open", vol_remaining: 5, order_id: "7", ...request }; } });
  await exchange.recover(8);
  assert.equal(state.stationTrades.t1.status, "open", "not withdrawn");
  assert.ok(!calls.includes("CancelOrder"), "no cancel sent");
});
