"use strict";
require("./helpers/testEnv")();

// One station per solar system, part 3 (B2, owner order 29 Nov 2026): sale-eligible faction stock at a side station
// travels to the main station on a REAL faction hauler job (outpost_freight). Rows B1-B17.
// Scope: internal-docs/briefs/SCOPE-market-b2-haulers-20261129.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const side = require("../src/_secondary/factionMarkets/sideSurplusFreight");
const { BOOT_DEFER_MS } = require("../src/_secondary/factionMarkets/bootDefer");
const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
const { dispatchClass, createFreightDispatchOrder } = require("../src/_secondary/freightDispatchOrder");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");

const SIDE = 10, MAIN = 20, TYPE = 34;
const fakeMain = { isMainStation: (id) => id !== SIDE, mainStationIDOf: (id) => (id === SIDE ? MAIN : id) };

function world({ crews = 1, category = "combat_module", categories = ["finished"], enabled = true } = {}) {
  const f = fixture(crews);
  f.catalog.isMineralGood = (good) => good.category === "mineral";
  f.catalog.getGood = (typeID) => ({ typeID, name: `fx-${typeID}`, category, priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });
  f.services.sideSurplus = { enabled: () => enabled, categories: () => categories, mainStation: fakeMain };
  f.available = (station, typeID = TYPE) => f.pool.available(employer.factionID, typeID, station);
  f.sideJobs = () => Object.values(f.state.jobs).filter((job) => job.sideSurplus);
  f.plan = (nowMs = NOW) => logistics.createFactionLogistics(f.services).plan(f.livingState, nowMs);
  // F1 (e49f79880): the first plan only arms the 10-minute side-surplus deferral; a row drives one arming pass at NOW,
  // then the same plan at boot+10 min, so the offers it asserts are the ones it asserted before the defer.
  f.planAfterBoot = async () => { await f.plan(); return f.plan(NOW + BOOT_DEFER_MS); };
  return f;
}
// the module called directly (bounds, ring-fence, shape)
function offers(f, extra = {}) {
  return side.opportunities({ state: f.state, pool: f.pool, access: f.access, catalog: f.catalog, routePlanner: f.routePlanner,
    balances: f.pool.listBalances(), targets: new Map(), requirements: [], factoryBatches: [], categories: ["finished"],
    employers: require("../src/space/npc/ambientTraffic/factionProductionOwners"), mainStation: fakeMain,
    isStationTransferSpec: () => false, classify: require("../src/_secondary/factionMarkets").classify,
    readyMineralStock: require("../src/_secondary/factionMarkets/eligibility").readyMineralStock,
    createBatchProtection: require("../src/_secondary/factoryBatchProtection").createFactoryBatchProtection,
    reportFailure: (_s, _i, error) => { throw error; }, ...extra });
}

test("B1 a hauler job carries side-station stock to the main station: debit at pickup, no instant move, delivered credit, units conserved", async () => {
  const f = world({ crews: 2 }); f.credit(SIDE, TYPE, 100);
  assert.equal(await f.planAfterBoot(), 2);
  const jobs = f.sideJobs();
  assert.equal(jobs.length, 2);
  for (const job of jobs) { assert.equal(job.sourceStationID, SIDE); assert.equal(job.destinationStationID, MAIN); assert.equal(job.kind, "outpost_freight"); }
  const moved = jobs.reduce((sum, job) => sum + job.quantity, 0);
  assert.equal(f.available(SIDE), 100 - moved, "debited at the source by the job's reservation");
  assert.equal(f.available(MAIN), 0, "nothing arrives before the hauler does");
  for (const job of jobs) {
    f.pool.settleTransfer({ corporationID: job.corporationID, stationID: SIDE, destinationStationID: MAIN, token: job.jobID,
      items: [{ typeID: TYPE, quantity: job.quantity }], delivered: true });
  }
  assert.equal(f.available(MAIN), moved);
  assert.equal(f.available(SIDE) + f.available(MAIN), 100, "conservation per faction/type");
});

test("B2 never moved: stock a target/request or a factory batch keeps, ore, moon, datacore, a mineral with no reserve policy row", async () => {
  const kept = world(); kept.credit(SIDE, TYPE, 100); kept.services.requirements = () => [kept.request(SIDE, TYPE, 1000)];
  await kept.planAfterBoot(); assert.equal(kept.sideJobs().length, 0, "a request at the side station keeps its stock");
  const batch = world(); batch.credit(SIDE, TYPE, 100); batch.services.factoryBatches = () => [batch.batch(SIDE, 99, [[TYPE, 100]])];
  await batch.planAfterBoot(); assert.equal(batch.sideJobs().length, 0, "a factory batch keeps its inputs");
  for (const category of ["ore", "moon_material", "exotic"]) {
    const w = world({ category, categories: ["datacore", "mineral", "ice", "moon", "finished"] }); w.credit(SIDE, TYPE, 100);
    w.catalog.CATEGORY = { ORE: "ore" };
    await w.planAfterBoot(); assert.equal(w.sideJobs().length, 0, category);
  }
  const mineral = world({ category: "mineral", categories: ["mineral"] }); mineral.credit(SIDE, TYPE, 100);
  await mineral.planAfterBoot(); assert.equal(mineral.sideJobs().length, 0, "no mineral reserve policy row = nothing the sale review could list");
  assert.equal(side.sellable({ kind: "datacore", available: 100, own: null }), 0);
  assert.equal(side.sellable({ kind: "finished", available: 100, own: { quantity: 30, spareFitQuantity: 40 }, batch: 5 }), 100 - Math.max(50, 80) - 5);
});

test("B3 units an option-A marker has fenced off are not offered", () => {
  const f = world(); f.credit(SIDE, TYPE, 100);
  f.state.stationTrades = { t1: { tradeID: "t1", kind: "sell", corporationID: employer.corporationID, stationID: SIDE, typeID: TYPE,
    status: "cancelled", remainingQuantity: 60, oneStation: { phase: "moving", quantity: 60 } } };
  assert.equal(offers(f)[0].sourceAvailable, 40);
  f.state.stationTrades.t1.oneStation.phase = "moved";
  assert.equal(offers(f)[0].sourceAvailable, 100);
  f.state.stationTrades.t1.oneStation = { phase: "cancel" };
  assert.equal(offers(f)[0].sourceAvailable, 40, "closed, returned, move not yet done");
});

test("B4 both ends must be usable by the faction (authorizeTransport)", async () => {
  for (const blocked of [SIDE, MAIN]) {
    const f = world(); f.credit(SIDE, TYPE, 100);
    const real = f.access.authorizeTransport;
    f.access.authorizeTransport = (owner, stationID) => stationID !== blocked && real(owner, stationID);
    await f.planAfterBoot(); assert.equal(f.sideJobs().length, 0, `blocked ${blocked}`);
  }
});

test("B5 bounded: at most 8 offers a pass, a rotating cursor reaches every row, 8 jobs in flight stop new offers", () => {
  const f = world();
  for (let type = 1000; type < 1030; type++) f.credit(SIDE, type, 100);
  const seen = new Set();
  const first = offers(f);
  assert.equal(first.length, 8);
  for (const offer of first) seen.add(offer.good.typeID);
  for (let pass = 0; pass < 6; pass++) for (const offer of offers(f)) seen.add(offer.good.typeID);
  assert.equal(seen.size, 30, "no row waits forever behind the first eight");
  for (let i = 0; i < 8; i++) f.state.jobs[`s${i}`] = { sideSurplus: true, status: "in_transit" };
  assert.deepEqual(offers(f), []);
});

test("B6 switch: default ON in the gate, the schema and config/xeve.json; needs station trading; off = no job", async () => {
  const gates = require("../src/config/subsystemGates");
  assert.equal(gates.isEnabled("livingEconomy.marketSideSurplusHaul", {}), true);
  assert.equal(gates.isEnabled("livingEconomy.marketSideSurplusHaul", { livingEconomyStationTradingEnabled: false }), false);
  assert.equal(gates.isEnabled("livingEconomy.marketSideSurplusHaul", { livingEconomyMarketSideSurplusHaulEnabled: false }), false);
  const xeve = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal(Object.values(xeve).find((s) => s && typeof s === "object" && "livingEconomyMarketSideSurplusHaulEnabled" in s)
    .livingEconomyMarketSideSurplusHaulEnabled, true);
  const entry = require("../src/config/schema/xeve").find((row) => row.key === "livingEconomyMarketSideSurplusHaulEnabled");
  assert.ok(entry, "schema entry"); assert.equal(entry.defaultValue, true); assert.match(entry.description, /Requires station trading/);
  const off = world({ enabled: false }); off.credit(SIDE, TYPE, 100);
  await off.planAfterBoot(); assert.equal(off.sideJobs().length, 0);
  const none = world({ categories: [] }); none.credit(SIDE, TYPE, 100);
  await none.planAfterBoot(); assert.equal(none.sideJobs().length, 0, "no surplus category enabled = nothing the sale review could list");
});

test("B7 existing freight first: with one crew and both an ordinary request and side surplus, the ordinary job goes", async () => {
  const f = world(); f.credit(SIDE, TYPE, 100);
  let requirements = []; f.services.requirements = () => requirements;
  await f.plan();                                   // F1: a freight-free pass arms the boot deferral
  requirements = [f.request(30, TYPE, 1000)];
  const logger = require("../src/utils/logger");
  const lines = [], real = logger.info;
  logger.info = (line) => { lines.push(String(line)); };
  try { assert.equal(await f.plan(NOW + BOOT_DEFER_MS), 1); } finally { logger.info = real; }
  const [job] = Object.values(f.state.jobs);
  assert.equal(job.sideSurplus, undefined); assert.equal(job.destinationStationID, 30);
  assert.equal(lines.filter((line) => line.startsWith("[MarketSideSurplus] offers=1 ")).length, 1,
    "the side-surplus offer is produced by the same plan that carries the ordinary request");
  const [offer] = offers(f);
  assert.equal(dispatchClass(offer), "reserve", "lowest regular class");
  const order = createFreightDispatchOrder({ opportunities: [offer] });
  assert.equal(order.offers(offer.factionID, "resupply").length, 0); assert.equal(order.offers(offer.factionID, "reserve").length, 1);
});

test("B8 no double count: stock already debited by a side job is not offered again; offers never exceed what is left", async () => {
  const f = world({ crews: 1 }); f.credit(SIDE, TYPE, 12);
  f.catalog.getGood = (typeID) => ({ typeID, name: "x", category: "combat_module", priceAnchor: 1e6, volume: 1, shipmentQuantity: 1000 });
  await f.planAfterBoot(); const first = f.sideJobs()[0].quantity;
  assert.equal(first, 5);
  assert.equal(offers(f)[0].sourceAvailable, 12 - first);
  f.pool.reserve({ corporationID: employer.corporationID, stationID: SIDE, token: "use", items: [{ typeID: TYPE, quantity: 7 }] });
  assert.deepEqual(offers(f), [], "nothing left");
});

test("B9 the offer is shaped for the dispatcher: a hauler can pick it, reserve top-up rules (no replacement exception)", () => {
  const f = world(); f.credit(SIDE, TYPE, 100);
  const routePlanner = { ...f.routePlanner, buildRouteSpec: () => ({ routeID: "r", systemIDs: [1, 1], endpointStationIDs: [SIDE, MAIN],
    allowedLogisticsClasses: ["feeder"], riskBand: "highsec", routeClass: "feeder" }), getEstimatedTravelMinutes: () => 1 };
  const [offer] = offers(f, { routePlanner });
  assert.equal(offer.reserveTopup, true); assert.equal(offer.stockOnly, true); assert.equal(offer.sideSurplus, true);
  const load = planner.chooseForFlight({}, SIDE, [offer], { logisticsClass: "feeder", capacityM3: 4680, maximumCargoValueISK: 1e9 });
  assert.ok(load && load.quantity > 0 && load.quantity <= offer.sourceAvailable);
  assert.equal(load.sideSurplus, true);
});

test("B10 cost bound: a cargo worth under the minimum value is not worth a trip", () => {
  const f = world(); f.credit(SIDE, TYPE, 5);   // 5 x 100,000 ISK = 500,000 < 1,000,000
  assert.deepEqual(offers(f), []);
});

test("B11 log lines: one '[MarketSideSurplus] job=' line per job and one offers line while the offered set is unchanged", async () => {
  const logger = require("../src/utils/logger");
  const lines = [], real = logger.info;
  logger.info = (line) => { lines.push(String(line)); };
  try {
    const f = world({ crews: 2 }); f.credit(SIDE, TYPE, 100);
    await f.planAfterBoot();
    const jobLines = lines.filter((line) => line.startsWith("[MarketSideSurplus] job="));
    assert.equal(jobLines.length, f.sideJobs().length); assert.equal(jobLines.length, 2);
    for (const job of f.sideJobs()) {
      assert.ok(jobLines.some((line) => line.includes(`job=${job.jobID} `) && line.includes(`from=${SIDE} to=${MAIN}`) && line.includes(`quantity=${job.quantity}`)));
    }
    assert.equal(lines.filter((line) => line.startsWith("[MarketSideSurplus] offers=")).length, 1);
  } finally { logger.info = real; }
});

test("B12 faction-wide mineral reserve floor: ready stock at the bases must exceed ceil(5/3 x sell floor); only the excess is offered", () => {
  for (const [ready, expected] of [[100, 0], [99, 0], [130, 30], [1000, 100]]) {
    const f = world({ category: "mineral", categories: ["mineral"] });
    f.credit(SIDE, TYPE, 100); f.credit(40, TYPE, ready);
    f.state.mineralReservePolicy = { factions: [{ factionID: employer.factionID, bases: [{ stationID: 40 }],
      minerals: [{ typeID: TYPE, sellFloor: 60 }] }] };
    const got = offers(f, { categories: ["mineral"] });
    assert.equal(got.length ? got[0].sourceAvailable : 0, expected, `ready ${ready}`);
  }
});

// RV5 F2: B2 keeps the same local floor as the sale review, which also carries the mineral reserve policy's PLACEMENT
// target for the base and type (stationView base.quantities). A strategic mineral above its working figure but below
// 5/3 x placement must not be hauled away.
test("RV5 F2: a strategic mineral above working but below 5/3 x placement is not hauled", () => {
  const f = world({ category: "mineral", categories: ["mineral"] });
  f.credit(SIDE, TYPE, 200);
  f.state.mineralReservePolicy = { factions: [{ factionID: employer.factionID,
    bases: [{ stationID: SIDE, working: { [TYPE]: 100 }, quantities: { [TYPE]: 300 } }],
    minerals: [{ typeID: TYPE, sellFloor: 0 }] }] };
  const own = new Map([[`${employer.factionID}:${SIDE}:${TYPE}`, { quantity: 100 }]]);
  assert.deepEqual(offers(f, { categories: ["mineral"], targets: own }), [],
    "200 is above working 100 but below 5/3 x placement 500");
  f.credit(SIDE, TYPE, 400);
  const got = offers(f, { categories: ["mineral"], targets: own });
  assert.equal(got.length ? got[0].sourceAvailable : 0, 100, "only the excess above 5/3 x placement is offered");
});

test("B13 the enable needs surplus selling too: B2's own switch alone is not enough", () => {
  const gates = require("../src/config/subsystemGates");
  assert.equal(side.enabled(gates, {}), true);
  assert.equal(side.enabled(gates, { livingEconomyFactionSurplusSalesEnabled: false }), false);
  assert.equal(side.enabled(gates, { livingEconomyMarketSideSurplusHaulEnabled: false }), false);
  const runtime = require("fs").readFileSync(require("path").join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");
  assert.ok(runtime.includes('require("../../../_secondary/factionMarkets/sideSurplusFreight").enabled(gates, config)'), "the runtime wiring uses it");
});

test("B14 minerals refined for a factory request (earmarks) are not offered", () => {
  const f = world(); f.credit(SIDE, TYPE, 100);
  assert.equal(offers(f, { earmarks: [{ dockStationID: SIDE, destStationID: 30, typeID: TYPE, quantity: 60 }] })[0].sourceAvailable, 40);
  assert.deepEqual(offers(f, { earmarks: [{ dockStationID: SIDE, destStationID: 30, typeID: TYPE, quantity: 100 }] }), []);
  assert.equal(offers(f, { earmarks: [{ dockStationID: 99, destStationID: 30, typeID: TYPE, quantity: 100 }] })[0].sourceAvailable, 100);
});

test("B15 moon materials: only the faction-wide stock above the tier quota is offered (Hydrocarbons quota 10,000)", () => {
  for (const [stock, expected] of [[10030, 30], [10000, 0], [9000, 0]]) {
    const f = world({ category: "moon_material", categories: ["moon"] });
    f.catalog.getGood = (typeID) => ({ typeID, name: "Hydrocarbons", category: "moon_material", priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });
    f.credit(SIDE, TYPE, stock);
    const got = offers(f, { categories: ["moon"] });
    assert.equal(got.length ? got[0].sourceAvailable : 0, expected, `stock ${stock}`);
  }
  const split = world({ category: "moon_material", categories: ["moon"] });
  split.catalog.getGood = (typeID) => ({ typeID, name: "Hydrocarbons", category: "moon_material", priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });
  split.credit(SIDE, TYPE, 100); split.credit(40, TYPE, 10000);   // the quota is faction-wide: stock at the main counts
  assert.equal(offers(split, { categories: ["moon"] })[0].sourceAvailable, 100);
});

test("B16 plan() passes the refinery earmarks to B2: earmarked stock at a dock gets no side job, unearmarked stock does", async () => {
  const marked = world(); marked.credit(SIDE, TYPE, 100);
  marked.state.refineEarmarks = { k: { dockStationID: SIDE, destStationID: 30, typeID: TYPE, quantity: 100, atMs: NOW } };
  await marked.planAfterBoot(); assert.equal(marked.sideJobs().length, 0);
  const free = world(); free.credit(SIDE, TYPE, 100);
  await free.planAfterBoot(); assert.equal(free.sideJobs().length, 1);
});

test("B17 moon materials: stock at a station the faction cannot use does not count toward the faction-wide quota", () => {
  const f = world({ category: "moon_material", categories: ["moon"] });
  f.catalog.getGood = (typeID) => ({ typeID, name: "Hydrocarbons", category: "moon_material", priceAnchor: 1e5, volume: 1, shipmentQuantity: 1000 });
  f.credit(SIDE, TYPE, 30); f.credit(40, TYPE, 10000);   // 10,000 units sit at station 40, which the faction cannot use
  const real = f.access.authorizeTransport;
  f.access.authorizeTransport = (owner, stationID) => Number(stationID) !== 40 && real(owner, stationID);
  assert.deepEqual(offers(f, { categories: ["moon"] }), [], "only the 30 usable units count: below the 10,000 quota");
});
