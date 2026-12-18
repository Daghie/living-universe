"use strict";

// Refining for a factory request. The minerals are credited at the ore dock (the
// run's own idempotent adjustment), the run records an earmark for the factory
// station that asked, and faction freight lends exactly those units from the dock
// to that factory even though the dock's reserve would hold them. Nothing moves
// without a real hauler, nothing is credited twice, and a restart keeps the earmark.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const root = "../src/space/npc/ambientTraffic/";
const reprocessing = require(root + "livingEconomyReprocessing");
const stateStore = require(root + "livingEconomyState");
const earmarks = require(root + "livingRefineEarmarks");
const lendable = require(root + "livingLendableStock");
const { createFactionResources } = require(root + "livingFactionResources");
const { createFactionLogistics } = require(root + "livingFactionLogistics");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const planning = require(root + "livingFactionPlanning");
const [mining] = EMPLOYERS;

const VELDSPAR = 1230;
const TRIT = 34;
const DOCK = 60000004;
const FACTORY = 60000010;
const NOW = 100 * 3600000;
const REPROCESSING = {
  getReprocessingProfile: (typeID) => (Number(typeID) === VELDSPAR ? { portionSize: 100 } : null),
  getTypeMaterials: (typeID) => (Number(typeID) === VELDSPAR ? [{ materialTypeID: TRIT, quantity: 415 }] : []),
};
const STATIONS = { [DOCK]: { stationID: DOCK, name: "Dock", systemID: 30000001, corporationID: mining.corporationID },
  [FACTORY]: { stationID: FACTORY, name: "Factory", systemID: 30000002, corporationID: mining.corporationID } };
const getStation = (id) => STATIONS[Number(id)] || null;

// A stock table plus the two seams refining uses: read a row, apply a batch of adjustments.
function world(ore = 1_000) {
  const table = { [`${DOCK}:${VELDSPAR}`]: ore, [`${DOCK}:${TRIT}`]: 0 };
  const applied = new Set();
  let failCredits = 0;
  const getStockRow = (_map, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: table[`${stationID}:${typeID}`] || 0, price: 1 });
  const adjustStocks = async (adjustments) => adjustments.map((a) => {
    if (a.deltaQuantity > 0 && failCredits > 0) { failCredits -= 1; return { success: false }; }
    if (!applied.has(a.adjustmentID)) { applied.add(a.adjustmentID); table[`${a.station.stationID}:${a.good.typeID}`] = (table[`${a.station.stationID}:${a.good.typeID}`] || 0) + a.deltaQuantity; }
    return { success: true };
  });
  return { table, getStockRow, adjustStocks, failNextCredits: (n) => { failCredits = n; } };
}

function demandState() {
  const state = stateStore.buildDefaultState();
  // A replacement plan drawn up for the FACTORY station, blocked on Tritanium.
  state.replacementDemands.D = { demandID: "D", status: "pending", corporationID: mining.corporationID, stationID: FACTORY,
    fulfilledQuantities: {}, requirements: [{ typeID: 587, quantity: 1, supply: { supplyStatus: "blocked_inputs",
      producerStationID: FACTORY, inputRequirements: [{ typeID: TRIT, requiredQuantity: 4_150, regionalAvailableQuantity: 0 }] } }] };
  return state;
}
const deps = (w) => ({ getStockRow: w.getStockRow, getStation, reprocessing: REPROCESSING, stations: [STATIONS[DOCK], STATIONS[FACTORY]],
  resolveEfficiency: () => 1, maxRunsPerPulse: 8, factionScoped: true, adjustStocks: w.adjustStocks });

test("dock ore and a factory shortfall: the run is earmarked for the factory and credited once at the dock", async () => {
  const w = world();
  const state = demandState();
  await reprocessing.process(state, new Map(), deps(w), NOW);
  const run = Object.values(state.reprocessingRuns)[0];
  assert.equal(run.stationID, DOCK);
  assert.deepEqual(run.earmarks, [{ stationID: FACTORY, typeID: TRIT, quantity: 4_150 }]);
  // Debit happens first, then credit on the next pulse; both idempotent.
  await reprocessing.process(state, new Map(), deps(w), NOW + 1);
  assert.equal(w.table[`${DOCK}:${TRIT}`], 4_150, "credited once, at the dock");
  assert.equal(w.table[`${DOCK}:${VELDSPAR}`], 0);
  assert.equal(earmarks.list(state).length, 1);
  assert.equal(earmarks.list(state)[0].quantity, 4_150);
  // Replays change nothing: no second credit, no second earmark, no second run.
  await reprocessing.process(state, new Map(), deps(w), NOW + 2);
  await reprocessing.process(state, new Map(), deps(w), NOW + 3);
  assert.equal(w.table[`${DOCK}:${TRIT}`], 4_150);
  assert.equal(earmarks.list(state)[0].quantity, 4_150);
  assert.equal(Object.keys(state.reprocessingRuns).length, 1);
});

test("an interrupted credit and a restart conserve: one credit, one earmark", async () => {
  const w = world();
  let state = demandState();
  await reprocessing.process(state, new Map(), deps(w), NOW);
  w.failNextCredits(1);
  await reprocessing.process(state, new Map(), deps(w), NOW + 1);          // credit fails
  assert.equal(w.table[`${DOCK}:${TRIT}`], 0);
  assert.equal(earmarks.list(state).length, 0, "no earmark before the credit exists");
  state = stateStore.normalizeState ? JSON.parse(JSON.stringify(state)) : JSON.parse(JSON.stringify(state)); // restart
  await reprocessing.process(state, new Map(), deps(w), NOW + 2);
  assert.equal(w.table[`${DOCK}:${TRIT}`], 4_150);
  assert.equal(earmarks.list(state)[0].quantity, 4_150);
  const restarted = JSON.parse(JSON.stringify(state));
  assert.deepEqual(earmarks.normalize(restarted.refineEarmarks), state.refineEarmarks, "earmarks survive a restart unchanged");
  await reprocessing.process(restarted, new Map(), deps(w), NOW + 3);
  assert.equal(w.table[`${DOCK}:${TRIT}`], 4_150);
  assert.equal(earmarks.list(restarted)[0].quantity, 4_150);
});

test("a run at the factory itself needs no earmark, and other refining is unchanged", async () => {
  const w = world();
  w.table[`${FACTORY}:${VELDSPAR}`] = 1_000;
  w.table[`${DOCK}:${VELDSPAR}`] = 0;
  const state = demandState();
  await reprocessing.process(state, new Map(), deps(w), NOW);
  const run = Object.values(state.reprocessingRuns)[0];
  assert.equal(run.stationID, FACTORY);
  assert.deepEqual(run.earmarks, []);
  // A shortfall with no stationed producer earmarks nothing either.
  const other = demandState();
  other.replacementDemands.D.requirements[0].supply.producerStationID = 0;
  const w2 = world();
  await reprocessing.process(other, new Map(), deps(w2), NOW);
  assert.deepEqual(Object.values(other.reprocessingRuns)[0].earmarks, []);
});

test("ore on both the factory's dock and another dock: the factory refines its own, no earmark", async () => {
  const w = world();
  w.table[`${FACTORY}:${VELDSPAR}`] = 1_000;   // ore at the factory AND at the dock
  const state = demandState();
  await reprocessing.process(state, new Map(), deps(w), NOW);
  const runs = Object.values(state.reprocessingRuns);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].stationID, FACTORY);
  assert.deepEqual(runs[0].earmarks, []);
});

test("the planners count earmarked units as routable, so the request is not refined for twice", async () => {
  const pool = lendable.createPool();
  lendable.addStation(pool, DOCK, 4_150, 200_000);          // the dock holds 4,150 under a 200,000 reserve
  assert.equal(lendable.routableTo(pool, FACTORY), 0);
  const mark = { dockStationID: DOCK, destStationID: FACTORY, typeID: TRIT, quantity: 4_150 };
  assert.equal(lendable.routableTo(pool, FACTORY, [mark]), 4_150);
  const big = lendable.createPool();
  lendable.addStation(big, DOCK, 300_000, 200_000);         // 100,000 already counts as surplus
  assert.equal(lendable.routableTo(big, FACTORY, [mark]), 100_000, "never counted twice");
  // Pending runs already promise their earmark, so a second pulse plans nothing more.
  const w = world();
  const state = demandState();
  await reprocessing.process(state, new Map(), deps(w), NOW);
  await reprocessing.process(state, new Map(), deps(w), NOW + 1);
  assert.equal(Object.keys(state.reprocessingRuns).length, 1);
});

function freightFixture(state, employer = mining) {
  const rows = new Map();
  const allowed = (e, id) => e.factionID === employer.factionID && [DOCK, FACTORY].includes(id);
  const bases = [DOCK, FACTORY].map((stationID) => ({ corporationID: employer.corporationID, stationID }));
  const access = { active: () => true, stations: () => bases, authorize: allowed, authorizeTransport: allowed };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  const good = { typeID: TRIT, name: "Tritanium", priceAnchor: 1, volume: 1, shipmentQuantity: 100000, targetQuantity: 200_000 };
  const catalog = { PROCUREMENT_INPUT_GOODS: [good], getTargetQuantity: () => 200_000, getStation, getFactionIndustryStation: b => ({ ...b, factionResourceAccess: true }), getGood: () => good };
  const routePlanner = {
    buildRouteSpec: (s, d) => ({ routeID: `${s.stationID}-${d.stationID}`, endpointStationIDs: [s.stationID, d.stationID], systemIDs: [s.systemID, d.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_f, stationID, opps) => { const best = opps.find(r => r.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(100000, best.sourceAvailable, best.destinationNeeded), cargoVolume: 1, capacityM3: 1e9, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null; },
    chooseRepositionForFlight: () => null,
  };
  const livingState = { actors: { h1: { actorID: "h1", role: "hauler", corporationID: employer.corporationID } },
    flights: { haul: { flightID: "haul", family: "hauler", actorIDs: ["h1"], homeCorporationID: employer.corporationID, phase: "docked", stationID: DOCK } } };
  let serial = 0;
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: f => f.stationID, getFlightLogisticsProfile: () => ({}), assignRoute: () => true, startReposition: () => false,
    completeJob: job => { job.status = "delivered"; }, allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 50, getMaxJobsPerPulse: () => 50,
    requirements: () => [{ corporationID: employer.corporationID, stationID: FACTORY, typeID: TRIT, remainingQuantity: 4_150, demandKind: "production_input", demandClass: "stock" }],
    resolveFit: () => null };
  return { pool, services, livingState };
}

// DECISIONS-queue-20261002.md, #254/#264 item 5 (3 Oct 2026): factories
// may spend strategic minerals freely. An earmark is no longer required.
for (const marked of [false, true]) test(`freight carries finite factory minerals below reserve on a real hauler, earmarked=${marked}`, async () => {
  const state = { jobs: {}, metrics: {}, refineEarmarks: {} };
  const f = freightFixture(state);
  // The dock holds 10,000 plus 4,150 just refined, below its 200,000 sale reserve.
  f.pool.credit({ corporationID: mining.corporationID, stationID: DOCK, token: "own", items: [{ typeID: TRIT, quantity: 10_000 }] });
  f.pool.credit({ corporationID: mining.corporationID, stationID: DOCK, token: "refined", items: [{ typeID: TRIT, quantity: 4_150 }] });
  if (marked) state.refineEarmarks = earmarks.normalize({ a: { dockStationID: DOCK, destStationID: FACTORY, typeID: TRIT, quantity: 4_150, atMs: NOW } });
  await createFactionLogistics(f.services).plan(f.livingState, NOW + 1);
  const jobs = Object.values(state.jobs);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].quantity, 4_150, "exactly what was refined for the request");
  assert.equal(jobs[0].sourceStationID, DOCK);
  assert.equal(jobs[0].destinationStationID, FACTORY);
  assert.equal(jobs[0].assignedFlightID, "haul", "a real hauler carries it");
  assert.equal(earmarks.list(state).length, 0, "the earmark is spent once");
  assert.equal(f.pool.available(mining.factionID, TRIT, DOCK), 14_150 - 4_150, "only the actual shipment is debited from the dock");
  // A second pulse creates no second job.
  f.livingState.flights.haul2 = { ...f.livingState.flights.haul, flightID: "haul2" };
  await createFactionLogistics(f.services).plan(f.livingState, NOW + 2);
  assert.equal(Object.keys(state.jobs).length, 1);
  assert.ok(planning);
});

test("earmarks expire when nobody asks and a fresh state carries none", () => {
  const state = stateStore.buildDefaultState();
  assert.deepEqual(state.refineEarmarks, {});
  state.refineEarmarks = earmarks.normalize({ a: { dockStationID: DOCK, destStationID: FACTORY, typeID: TRIT, quantity: 5, atMs: NOW } });
  earmarks.prune(state, NOW + earmarks.EARMARK_TTL_MS + 1);
  assert.deepEqual(state.refineEarmarks, {});
  assert.ok(path);
});


test("a pirate deposit kept at a remote ore dock is refined, earmarked and delivered by a hauler with replay-safe custody", async () => {
  const pirate = require(root + "factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  let state = demandState();
  state.replacementDemands.D.corporationID = pirate.corporationID;
  const f = freightFixture(state, pirate);
  const account = { cashISK: 0 };
  const deposit = { depositID: "pirate-remote", status: "pending", destinationStationID: DOCK, ore: [{ typeID: VELDSPAR, quantity: 2000 }] };
  const pirateEconomy = require("../src/_secondary/pirateEconomy");
  const request = { corporationID: pirate.corporationID, stationID: FACTORY, typeID: TRIT, remainingQuantity: 4150, demandKind: "production_input" };
  const stations = Object.values(STATIONS).map(s => ({ ...s, corporationID: pirate.corporationID, factionResourceAccess: true }));
  const catalog = require(root + "livingEconomyCatalog");
  const { createMaterialAllocator } = require("../src/_secondary/pirateFactoryMaterials");
  const d = { employer: id => id === pirate.corporationID ? pirate : null, catalog, reprocessing: REPROCESSING, efficiency: () => 1,
    requirements: () => [request], stations, oreGoods: [{ typeID: VELDSPAR }],
    available: (faction, type, station) => f.pool.available(faction, type, station), receipt: p => f.pool.getOperation(p.corporationID, p.token),
    account: () => account, good: () => ({ priceAnchor: 5 }), credit: receipt => f.pool.credit(receipt), checkpoint: () => {},
    canRetain: f.pool.canCreditAt };
  d.keep = createMaterialAllocator(state, d);
  pirateEconomy.settleDeposit(deposit, pirate.corporationID, NOW, d);
  assert.equal(f.pool.available(pirate.factionID, VELDSPAR, DOCK), 2000, "the revised stock-target rule retains this below-target deposit");
  assert.equal(f.pool.available(pirate.factionID, VELDSPAR, FACTORY), 0);
  assert.equal(account.cashISK, 0);
  const adjustStocks = async adjustments => adjustments.map(a => {
    const request = { corporationID: pirate.corporationID, stationID: a.station.stationID, token: a.adjustmentID, items: [{ typeID: a.good.typeID, quantity: Math.abs(a.deltaQuantity) }] };
    return a.deltaQuantity > 0 ? f.pool.credit(request) : f.pool.transaction(() => { f.pool.reserve(request); return f.pool.consume(request); });
  });
  const refineDeps = { stations, getStation, reprocessing: REPROCESSING, factionScoped: true, resolveEfficiency: () => 1, adjustStocks,
    getStockRow: (_map, station, type) => ({ quantity: f.pool.available(pirate.factionID, type, station) }) };
  await reprocessing.process(state, new Map(), refineDeps, NOW + 1);
  await reprocessing.process(state, new Map(), refineDeps, NOW + 2);
  assert.equal(f.pool.available(pirate.factionID, VELDSPAR, DOCK), 1000, "the factory used its finite portion and the remaining ore stays in reserve");
  assert.equal(f.pool.available(pirate.factionID, TRIT, DOCK), 4150);
  assert.equal(earmarks.list(state)[0].quantity, 4150);
  const inputPlan = require(root + "livingStockProductionInputs").buildPlan(state, {
    needs: [{ station: stations.find(s => s.stationID === FACTORY), good: { typeID: 587 }, score: 1,
      inputs: [{ typeID: TRIT, quantity: 4150, availableForCandidate: 0 }] }],
    stations, getStockRow: refineDeps.getStockRow, stockMap: new Map(), maxRows: 24, keepTarget: () => 200000,
  }, NOW + 3);
  assert.equal(inputPlan.rows[0].routableQuantity, 4150, "the ore dock earmark prevents a second mineral shortfall");
  assert.equal(inputPlan.rows[0].supplyStatus, "awaiting_inputs");
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, NOW + 3);
  const job = Object.values(state.jobs)[0];
  assert.equal(job.assignedFlightID, "haul"); assert.equal(job.quantity, 4150);
  assert.equal(f.pool.available(pirate.factionID, TRIT, DOCK), 0);
  assert.equal(f.pool.available(pirate.factionID, TRIT, FACTORY), 0, "in flight is not local stock");
  // Restart the economy record while its transfer receipt stays in durable custody.
  state.jobs[job.jobID] = JSON.parse(JSON.stringify(job));
  state.jobs[job.jobID].status = "delivery_pending";
  logistics.reconcile(f.livingState, NOW + 4);
  logistics.reconcile(f.livingState, NOW + 5);
  assert.equal(f.pool.available(pirate.factionID, TRIT, FACTORY), 4150);
  assert.equal(f.pool.available(pirate.factionID, TRIT, DOCK), 0);
  assert.equal(account.cashISK, 0);
});

test("pirate reserve ore refines and hauls without a factory request, keeps its raw target, and replays once", async () => {
  const pirate = require(root + "factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const state = stateStore.buildDefaultState();
  const f = freightFixture(state, pirate);
  const catalog = require(root + "livingEconomyCatalog");
  const stations = Object.values(STATIONS).map(s => ({ ...s, corporationID: pirate.corporationID, factionResourceAccess: true }));
  const ORE = 19, rawTarget = 2000;
  f.pool.credit({ corporationID: pirate.corporationID, stationID: DOCK, token: "real-ore", items: [{ typeID: ORE, quantity: rawTarget + 1000 }] });
  const plan = require("../src/_secondary/pirateReserveInputs").addReserveInputs({ rows: [] }, state, {
    stations: stations.slice(1), catalog, nowMs: NOW, requirements: [],
    employer: id => id === pirate.corporationID ? pirate : null,
    available: (faction, type, station) => f.pool.available(faction, type, station),
  });
  const refine = { ...deps(world()), stations, reserveShortfallsByScope: plan.reserveShortfallsByScope,
    keepTarget: (_station, typeID) => typeID === ORE ? rawTarget : 0,
    reprocessing: { getReprocessingProfile: typeID => typeID === ORE ? { portionSize: 100 } : null,
      getTypeMaterials: typeID => typeID === ORE ? [{ materialTypeID: TRIT, quantity: 415 }] : [] },
    getStockRow: (_map, station, type) => ({ quantity: f.pool.available(pirate.factionID, type, station) }),
    adjustStocks: async adjustments => adjustments.map(a => {
      const request = { corporationID: pirate.corporationID, stationID: a.station.stationID, token: a.adjustmentID,
        items: [{ typeID: a.good.typeID, quantity: Math.abs(a.deltaQuantity) }] };
      return a.deltaQuantity > 0 ? f.pool.credit(request) : f.pool.transaction(() => { f.pool.reserve(request); return f.pool.consume(request); });
    }) };
  await reprocessing.process(state, new Map(), refine, NOW);
  await reprocessing.process(state, new Map(), refine, NOW + 1);
  assert.equal(f.pool.available(pirate.factionID, ORE, DOCK), rawTarget);
  assert.equal(f.pool.available(pirate.factionID, TRIT, DOCK), 4150);
  assert.equal(earmarks.list(state)[0].destStationID, FACTORY);
  f.services.requirements = () => plan.rows;
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, NOW + 2);
  const job = Object.values(state.jobs)[0];
  assert.equal(job.assignedFlightID, "haul"); assert.equal(job.quantity, 4150);
  state.jobs[job.jobID] = { ...JSON.parse(JSON.stringify(job)), status: "delivery_pending" };
  logistics.reconcile(f.livingState, NOW + 3);
  logistics.reconcile(f.livingState, NOW + 4);
  await reprocessing.process(state, new Map(), refine, NOW + 5);
  assert.equal(f.pool.available(pirate.factionID, TRIT, FACTORY), 4150);
  assert.equal(f.pool.available(pirate.factionID, TRIT, DOCK), 0);
  assert.equal(f.pool.available(pirate.factionID, ORE, DOCK), rawTarget);
  assert.equal(Object.keys(state.reprocessingRuns).length, 1);
  assert.equal(Object.keys(state.jobs).length, 1);
});

test("another faction's factory demand gets the refining budget before pirate reserves", async () => {
  const pirate = require(root + "factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const w = world();
  const state = demandState();
  const pirateDock = { ...STATIONS[DOCK], stationID: DOCK + 1000, corporationID: pirate.corporationID, factionResourceAccess: true };
  w.table[`${pirateDock.stationID}:${VELDSPAR}`] = 100000;
  const reserve = new Map([[TRIT, 4150]]);
  reserve.stationShortfalls = new Map([[TRIT, new Map([[pirateDock.stationID, 4150]])]]);
  await reprocessing.process(state, new Map(), { ...deps(w), stations: [pirateDock, ...Object.values(STATIONS)],
    maxRunsPerPulse: 1, reserveShortfallsByScope: new Map([[`faction:${pirate.factionID}`, reserve]]) }, NOW);
  const runs = Object.values(state.reprocessingRuns);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].corporationID, mining.corporationID, "the earlier pirate reserve group cannot consume the only slot");
});

test("a reservation that fails leaves the earmark, because the refined units stay at the dock", async () => {
  const state = { jobs: {}, metrics: {}, refineEarmarks: {} };
  const f = freightFixture(state);
  f.pool.credit({ corporationID: mining.corporationID, stationID: DOCK, token: "refined", items: [{ typeID: TRIT, quantity: 4_150 }] });
  state.refineEarmarks = earmarks.normalize({ a: { dockStationID: DOCK, destStationID: FACTORY, typeID: TRIT, quantity: 4_150, atMs: NOW } });
  const transfer = f.pool.transfer;
  f.pool.transfer = () => { throw new Error("FACTION_STOCK_UNAVAILABLE"); };
  f.services.completeJob = (settled, _flight, status) => { settled.status = status; };
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, NOW);
  const [job] = Object.values(state.jobs);
  assert.equal(job.status, "reserving", "the job exists but nothing left the dock");
  assert.equal(earmarks.list(state)[0]?.quantity, 4_150, "the earmark is still there");
  logistics.reconcile(f.livingState, NOW + 1);
  assert.equal(job.status, "cancelled");
  assert.equal(earmarks.list(state)[0]?.quantity, 4_150, "and a cancelled reservation does not spend it");
  f.pool.transfer = transfer;
  assert.equal(f.pool.available(mining.factionID, TRIT, DOCK), 4_150);
});

test("a dock's own open request holds back its stock from an earmark too", async () => {
  const state = { jobs: {}, metrics: {}, refineEarmarks: {} };
  const f = freightFixture(state);
  f.pool.credit({ corporationID: mining.corporationID, stationID: DOCK, token: "refined", items: [{ typeID: TRIT, quantity: 4_150 }] });
  state.refineEarmarks = earmarks.normalize({ a: { dockStationID: DOCK, destStationID: FACTORY, typeID: TRIT, quantity: 4_150, atMs: NOW } });
  const request = (stationID, remainingQuantity) => ({ corporationID: mining.corporationID, stationID, typeID: TRIT,
    remainingQuantity, demandKind: "production_input", demandClass: "stock" });
  f.services.requirements = () => [request(FACTORY, 4_150), request(DOCK, 4_000)];
  await createFactionLogistics(f.services).plan(f.livingState, NOW);
  const [job] = Object.values(state.jobs);
  assert.equal(job.quantity, 150, "only what the dock's own 4,000 request leaves");
  assert.equal(f.pool.available(mining.factionID, TRIT, DOCK), 4_000);
  assert.equal(earmarks.list(state)[0].quantity, 4_000, "the unmoved part of the earmark remains");
});
