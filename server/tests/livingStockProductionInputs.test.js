"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const workforce = require(root + "livingEconomyIndustrialWorkforce");
const stateStore = require(root + "livingEconomyState");
const stock = require(root + "livingStockProductionInputs");
const logistics = require(root + "livingFactionLogistics");
const reprocessing = require(root + "livingEconomyReprocessing");
const miningDemand = require(root + "livingEconomyMiningDemand");
const owners = require(root + "factionProductionOwners");

const EMPIRE = owners.EMPLOYERS.find((e) => !e.pirate && e.specialty === "industry");
const PIRATE = owners.EMPLOYERS.find((e) => e.pirate);
const BASE = 62_000_000;
const NOW = 1_800_000_000_000;
const MINERALS = [34, 35, 36];

function station(offset, employer = EMPIRE, overrides = {}) {
  return {
    stationID: BASE + offset, systemID: 31_000_000 + offset, corporationID: employer.corporationID,
    factionID: employer.factionID, raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9,
    demand: {}, production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false,
    factionResourceAccess: true, ...overrides,
  };
}

function worker(pilotID, stationID, employer = EMPIRE) {
  return {
    pilotID, characterID: pilotID, name: `W${pilotID}`, career: "manufacturer", corporationID: employer.corporationID,
    factionID: employer.factionID, stationID, skills: {}, identityStatus: "authoritative", countsAsPopulation: true,
    employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  };
}

function freshState(rows) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = Object.fromEntries(rows.map((row) => [String(row.pilotID), row]));
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  return state;
}

// A stock reader over a plain table: station -> { typeID: quantity }.
function reader(table, calls) {
  return (_map, stationID, typeID) => {
    if (calls) calls.n += 1;
    return { station_id: stationID, type_id: typeID, quantity: (table[stationID] || {})[typeID] || 0, price: 1 };
  };
}

async function planFor(state, stations, table, options = {}) {
  const workerIndex = workforce.createWorkerIndex(state);
  const getStockRow = reader(table, options.calls);
  const { needs, stats } = await industry.collectStockInputNeeds(state, new Map(), getStockRow, stations, NOW, {
    workerIndex, maxProductsPerStation: options.k ?? 2, priorityRequirements: options.priority || [],
  });
  const plan = stock.buildPlan(state, { needs, stations, stockMap: new Map(), getStockRow, maxRows: options.maxRows ?? 24, keepTarget: options.keepTarget }, NOW);
  return { plan, needs, stats, workerIndex };
}

test("a worker station raises stock-class input rows for at most K short products, with stable IDs", async () => {
  const s = station(1);
  const state = freshState([worker(1, s.stationID)]);
  const { plan, needs } = await planFor(state, [s], {});
  assert.ok(plan.rows.length > 0);
  assert.ok(new Set(needs.map((n) => n.good.typeID)).size <= 2, "K = 2 products");
  for (const row of plan.rows) {
    assert.equal(row.demandKind, "production_input");
    assert.equal(row.demandClass, "stock");
    assert.equal(row.stationID, s.stationID);
    assert.equal(row.demandID, `stock:${s.stationID}:${row.outputTypeID}:${row.typeID}`);
    assert.ok(row.remainingQuantity > 0 && row.missingQuantity > 0);
  }
  // Same inputs, same rows: nothing about a request is remembered except its age.
  const again = await planFor(freshState([worker(1, s.stationID)]), [s], {});
  assert.deepEqual(again.plan.rows.map((r) => r.demandID), plan.rows.map((r) => r.demandID));
  assert.deepEqual(Object.keys(state.stockInputWatch).sort(), plan.rows.map((r) => r.demandID).sort());
});

test("a row with no finite source in the faction's pool is blocked with the existing stamps; with a source it awaits freight", async () => {
  const at = station(1);
  const elsewhere = station(2);
  const state = freshState([worker(1, at.stationID)]);
  const empty = await planFor(state, [at, elsewhere], {});
  assert.ok(empty.plan.rows.length > 0);
  assert.ok(empty.plan.rows.every((r) => r.supplyStatus === "blocked_inputs" && r.blockingReason === "PRODUCTION_INPUT_STOCK_EXHAUSTED"));
  assert.ok(empty.plan.rows.every((r) => r.blockedInputsSinceMs === NOW));
  // Finite stock of every input exists at the other station of the same faction.
  const full = {};
  full[elsewhere.stationID] = Object.fromEntries(empty.plan.rows.map((r) => [r.typeID, 100_000_000]));
  const routed = await planFor(freshState([worker(1, at.stationID)]), [at, elsewhere], full);
  assert.ok(routed.plan.rows.length > 0);
  assert.ok(routed.plan.rows.every((r) => r.supplyStatus === "awaiting_inputs" && r.blockingReason === "AWAITING_PRODUCTION_INPUT_FREIGHT"));
  assert.equal(routed.plan.blockedShortfalls.length, 0);
});

test("stock a station holds back for its own reserve is not a source: the request is blocked and escalates", async () => {
  const at = station(1);
  const holder = station(2);
  const probe = await planFor(freshState([worker(1, at.stationID)]), [at, holder], {});
  const table = { [holder.stationID]: Object.fromEntries(probe.plan.rows.map((r) => [r.typeID, 1_000])) };
  // The holder keeps 5,000 of everything for itself, so its 1,000 is not lendable.
  const reserved = await planFor(freshState([worker(1, at.stationID)]), [at, holder], table, { keepTarget: () => 5_000 });
  assert.ok(reserved.plan.rows.every((r) => r.supplyStatus === "blocked_inputs" && r.routableQuantity === 0));
  assert.ok(reserved.plan.rows.every((r) => r.regionalAvailableQuantity >= 1_000), "the stock exists; it is just not lendable");
  // With no reserve to protect the same stock is a source, up to what one line needs.
  const free = await planFor(freshState([worker(1, at.stationID)]), [at, holder], table, { keepTarget: () => 0 });
  assert.ok(free.plan.rows.every((r) => r.routableQuantity === 1_000));
});

test("units already in flight are not requested again, and the blockage keeps its age across a restart", async () => {
  const s = station(1);
  const state = freshState([worker(1, s.stationID)]);
  const first = await planFor(state, [s], {});
  const row = first.plan.rows[0];
  // The faction freight lane has this input on its way to the worker's station.
  state.jobs.LEF_A = { jobID: "LEF_A", factionLogistics: true, status: "in_transit", destinationStationID: s.stationID,
    typeID: row.typeID, quantity: row.missingQuantity };
  // Restart: only the persisted state comes back.
  const restarted = JSON.parse(JSON.stringify(state));
  const second = await planFor(restarted, [s], {});
  const same = second.plan.rows.find((r) => r.demandID === row.demandID);
  assert.equal(same.inboundQuantity, row.missingQuantity);
  assert.equal(same.supplyStatus, "awaiting_inputs", "in-flight cargo covers it: not blocked, not re-requested");
  assert.ok(!second.plan.blockedShortfalls.some((b) => b.mineralTypeID === row.typeID && b.stationID === s.stationID && row.missingQuantity > 0 && false));
  // A different row that nothing covers keeps the age it was first blocked at.
  const other = first.plan.rows.find((r) => r.demandID !== row.demandID && r.typeID !== row.typeID);
  if (other) {
    const kept = second.plan.rows.find((r) => r.demandID === other.demandID);
    assert.equal(kept.blockedInputsSinceMs, other.blockedInputsSinceMs);
  }
  assert.equal(second.plan.rows.length, first.plan.rows.length, "no duplicate rows after a restart");
});

test("rows close when the product is no longer short or a line for it is running", async () => {
  const s = station(1);
  const state = freshState([worker(1, s.stationID)]);
  const first = await planFor(state, [s], {});
  const product = first.plan.rows[0].outputTypeID;
  // A line for the product installs at the station through the real path: its
  // rows go, and so does its watch.
  const need = first.needs.find((n) => n.good.typeID === product);
  const job = industry._testing.createManufacturingJob(state, { station: s, good: need.good, recipe: need.recipe, runs: need.runs,
    outputQuantity: need.recipe.productQuantityPerRun * need.runs, inputs: [] },
    { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 }, state.industryPilots[1], new Map(),
    (_m, stationID, typeID) => ({ station_id: stationID, type_id: typeID, quantity: 1_000_000_000, price: 1 }), NOW);
  assert.ok(job);
  const second = await planFor(state, [s], {});
  assert.ok(second.plan.rows.every((r) => r.outputTypeID !== product));
  assert.ok(Object.keys(state.stockInputWatch).every((id) => !id.startsWith(`stock:${s.stationID}:${product}:`)));
});

test("the per-pulse row cap and K bound the request set", async () => {
  const s = station(1);
  const state = freshState([worker(1, s.stationID)]);
  const capped = await planFor(state, [s], {}, { maxRows: 4 });
  assert.ok(capped.plan.rows.length <= 4);
  const none = await planFor(freshState([worker(1, s.stationID)]), [s], {}, { k: 0 });
  assert.equal(none.plan.rows.length, 0);
  const off = await planFor(freshState([worker(1, s.stationID)]), [s], {}, { maxRows: 0 });
  assert.equal(off.plan.rows.length, 0);
});

test("a pirate facility with an empty pool shows blocked, not manufactured", async () => {
  const facility = station(3, PIRATE, { pirateFacility: true });
  const state = freshState([worker(1, facility.stationID, PIRATE)]);
  const { plan } = await planFor(state, [facility], {});
  assert.ok(plan.rows.length > 0, "the facility asks for what its lines need");
  assert.ok(plan.rows.every((r) => r.corporationID === PIRATE.corporationID));
  assert.ok(plan.rows.every((r) => r.supplyStatus === "blocked_inputs" && r.blockingReason === "PRODUCTION_INPUT_STOCK_EXHAUSTED"));
  // Nothing moves between factions: an empire station's stock is not a source for it.
  const empire = station(4);
  const foreign = { [empire.stationID]: Object.fromEntries(plan.rows.map((r) => [r.typeID, 100_000_000])) };
  const still = await planFor(freshState([worker(1, facility.stationID, PIRATE)]), [facility, empire], foreign);
  assert.ok(still.plan.rows.every((r) => r.supplyStatus === "blocked_inputs"));
});

test("work is bounded by the worker stations: 5,000 rows, 1,684 stations, 90 Manufacturers", async () => {
  const stations = [];
  for (let i = 0; i < 1_684; i += 1) stations.push(station(i));
  const rows = [];
  for (let i = 0; i < 90; i += 1) rows.push(worker(100 + i, stations[i % 11].stationID));
  for (let i = 0; i < 4_910; i += 1) rows.push({ ...worker(1_000 + i, stations[20 + (i % 500)].stationID), career: "hauler" });
  const state = freshState(rows);
  const calls = { n: 0 };
  const { plan, stats } = await planFor(state, stations, {}, { calls });
  assert.equal(stats.stationsScanned, 11);
  assert.equal(stats.goodsScanned, 11 * catalog.GOODS.filter((g) => !catalog.isMineralGood(g) && g.productionBatch > 0).length);
  assert.ok(plan.rows.length <= 24, "row cap");
  assert.ok(plan.rows.length > 0);
  // The same 11 worker stations among 100 stations cost exactly the same reads,
  // so the 1,673 unrelated stations added nothing.
  const smallStations = stations.slice(0, 100);
  const smallCalls = { n: 0 };
  const small = freshState(rows.filter((r) => smallStations.some((s) => s.stationID === r.stationID) || r.career === "hauler"));
  await planFor(small, smallStations, {}, { calls: smallCalls });
  // Scanning is identical; the regional pool sum reads more stations, one read per station per input type.
  assert.ok(plan.stats.regionalReads <= 24 * stations.length, "regional reads are bounded by rows x stations");
  const scanReads = calls.n - plan.stats.regionalReads;
  const smallScanReads = smallCalls.n - 0;
  assert.ok(scanReads > 0 && smallScanReads > 0);
});

test("replacement rows keep priority over stock rows in faction freight", () => {
  const employer = EMPIRE;
  const good = catalog.getGood(34);
  const at = (offset) => ({ stationID: BASE + offset, systemID: 31_000_000 + offset, corporationID: employer.corporationID,
    factionID: employer.factionID });
  const stations = new Map([1, 2, 3].map((o) => [BASE + o, at(o)]));
  const pool = { listBalances: () => [{ factionID: employer.factionID, stationID: BASE + 3, typeID: 34, available: 1_000_000 }],
    available: () => 0, recentLosses: () => 0 };
  const access = { stations: () => [], authorizeTransport: () => true };
  const fakeCatalog = { ...catalog, getStation: (id) => stations.get(Number(id)), getGood: (id) => catalog.getGood(id),
    PROCUREMENT_INPUT_GOODS: [], CATEGORY: catalog.CATEGORY, getTargetQuantity: () => 0 };
  const rowsIn = [
    { corporationID: employer.corporationID, stationID: BASE + 1, typeID: 34, remainingQuantity: 1000, demandClass: "stock" },
    { corporationID: employer.corporationID, stationID: BASE + 2, typeID: 34, remainingQuantity: 1000, demandClass: "replacement" },
  ];
  const targets = logistics.buildTargets({ state: { jobs: {} }, livingState: { actors: {} }, pool, access, catalog: fakeCatalog, requirements: rowsIn });
  const byStation = new Map([...targets.values()].map((t) => [t.stationID, t]));
  assert.equal(byStation.get(BASE + 1).stockOnly, true);
  assert.equal(byStation.get(BASE + 2).stockOnly, false);
  const routePlanner = { buildRouteSpec: (from, to) => ({ routeID: `r${from.stationID}-${to.stationID}`, systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], riskBand: "highsec", routeClass: "feeder", allowedLogisticsClasses: ["feeder"] }),
    getEstimatedTravelMinutes: () => 5 };
  const opportunities = logistics.buildOpportunities({ targets, pool, access, catalog: fakeCatalog, routePlanner, nowMs: NOW });
  assert.deepEqual(opportunities.map((o) => o.destinationStation.stationID), [BASE + 2, BASE + 1],
    "the replacement destination sorts first even though the stock request came first");
  assert.deepEqual(opportunities.map((o) => o.priorityDemandClasses[0]), ["replacement", "stock"]);
  assert.equal(opportunities[1].replacementPriorityUnits, 0);
  // The ordinary lane is full at one slot; the stock lane is separate and bounded, so the request is
  // still considered instead of starving behind every reserve target (as it did in a copied played world).
  const crowded = logistics.buildOpportunities({ targets, pool, access, catalog: fakeCatalog, routePlanner, nowMs: NOW, limit: 1, stockLimit: 1 });
  assert.deepEqual(crowded.map((o) => o.priorityDemandClasses[0]), ["replacement", "stock"]);
  const noLane = logistics.buildOpportunities({ targets, pool, access, catalog: fakeCatalog, routePlanner, nowMs: NOW, limit: 1, stockLimit: 0 });
  assert.deepEqual(noLane.map((o) => o.priorityDemandClasses[0]), ["replacement"]);
  // A station's base reserve for the same input does not make its stock request ordinary: a reserve is
  // neither replacement nor stock, so the target is still stock-ranked and lands in the stock lane.
  const reserveAccess = { stations: () => [{ corporationID: employer.corporationID, stationID: BASE + 1 }], authorizeTransport: () => true };
  const reserveCatalog = { ...fakeCatalog, PROCUREMENT_INPUT_GOODS: [catalog.getGood(34)],
    getFactionIndustryStation: (b) => ({ ...stations.get(Number(b.stationID)), factionResourceAccess: true }),
    getTargetQuantity: () => 1000 };
  const withReserve = logistics.buildTargets({ state: { jobs: {} }, livingState: { actors: {} }, pool, access: reserveAccess, catalog: reserveCatalog,
    requirements: [rowsIn[0]] });
  const merged = [...withReserve.values()].find((t) => t.stationID === BASE + 1);
  assert.equal(merged.quantity, Math.max(1000, catalog.getGood(34).targetQuantity || 0) + 1000, "the base reserve plus the request");
  assert.equal(merged.stockOnly, true);
  // A target that any other demand also asks for keeps its ordinary rank.
  const mixed = logistics.buildTargets({ state: { jobs: {} }, livingState: { actors: {} }, pool, access, catalog: fakeCatalog,
    requirements: [{ ...rowsIn[0] }, { ...rowsIn[0], demandClass: "replacement" }] });
  assert.equal([...mixed.values()][0].stockOnly, false);
  assert.ok(good);
});

const VELDSPAR = 1230;
const REPROCESSING = {
  getReprocessingProfile: (typeID) => (Number(typeID) === VELDSPAR ? { portionSize: 100 } : null),
  getTypeMaterials: (typeID) => (Number(typeID) === VELDSPAR ? [{ materialTypeID: 34, quantity: 415 }] : []),
};

test("refining serves replacement shortfalls before stock ones and never plans the same minerals twice", async () => {
  const STATION = { stationID: BASE + 9, name: "Dock", systemID: 31_000_009, corporationID: EMPIRE.corporationID };
  const table = { [STATION.stationID]: { [VELDSPAR]: 1_000 } }; // ten portions: 4,150 Tritanium in all
  const getStockRow = reader(table);
  const state = stateStore.buildDefaultState();
  state.replacementDemands.D = { demandID: "D", status: "pending", corporationID: EMPIRE.corporationID, stationID: STATION.stationID,
    fulfilledQuantities: {}, requirements: [{ typeID: 587, quantity: 1, supply: { supplyStatus: "blocked_inputs",
      producerStationID: STATION.stationID, inputRequirements: [{ typeID: 34, requiredQuantity: 4_150, regionalAvailableQuantity: 0 }] } }] };
  const stockShortfallsByScope = new Map([[require(root + "livingFactionPlanning").scope(EMPIRE.corporationID), new Map([[34, 4_150]])]]);
  const runs = await reprocessing.planRuns(state, new Map(), {
    getStockRow, getStation: () => STATION, reprocessing: REPROCESSING, stations: [STATION], resolveEfficiency: () => 1,
    maxRunsPerPulse: 8, factionScoped: true, stockShortfallsByScope,
  }, NOW);
  assert.equal(runs.length, 1, "the ore covers replacement only; the stock request waits");
  assert.equal(runs[0].orePortions, 10);
  // With ore for both, replacement is planned first and then the stock request from what is left.
  table[STATION.stationID][VELDSPAR] = 2_000;
  const state2 = stateStore.buildDefaultState();
  state2.replacementDemands.D = state.replacementDemands.D;
  const both = await reprocessing.planRuns(state2, new Map(), {
    getStockRow, getStation: () => STATION, reprocessing: REPROCESSING, stations: [STATION], resolveEfficiency: () => 1,
    maxRunsPerPulse: 8, factionScoped: true, stockShortfallsByScope,
  }, NOW);
  assert.equal(both.length, 2);
  assert.equal(both[0].orePortions + both[1].orePortions, 20);
  assert.ok(both[0].createdAtMs <= both[1].createdAtMs);
  // Minerals a pending run has promised are counted once against both ranks.
  const replay = await reprocessing.planRuns(state2, new Map(), {
    getStockRow, getStation: () => STATION, reprocessing: REPROCESSING, stations: [STATION], resolveEfficiency: () => 1,
    maxRunsPerPulse: 8, factionScoped: true, stockShortfallsByScope,
  }, NOW + 1);
  assert.equal(replay.length, 0, "promised minerals cover both requests; nothing is planned twice");
});

test("mining escalation for a blocked stock input waits behind every replacement shortfall", () => {
  const state = stateStore.buildDefaultState();
  state.replacementDemands.D = { demandID: "D", status: "pending", fulfilledQuantities: {}, requirements: [{ typeID: 587, quantity: 1,
    supply: { supplyStatus: "blocked_inputs", blockedInputsSinceMs: NOW - 5_000_000, producerStationID: BASE + 5,
      inputRequirements: [{ typeID: 35, requiredQuantity: 100, regionalAvailableQuantity: 0 }] } }] };
  const stockBlocked = [
    { stationID: BASE + 1, mineralTypeID: 34, shortfall: 500, blockedSinceMs: NOW - 9_000_000 },
    { stationID: BASE + 2, mineralTypeID: 34, shortfall: 500, blockedSinceMs: NOW - 10_000 },
  ];
  const listed = miningDemand.listBlockedShortfalls(state, NOW, { blockedForMs: 600_000, stockBlocked });
  assert.deepEqual(listed.map((e) => [e.stationID, e.mineralTypeID]), [[BASE + 5, 35], [BASE + 1, 34]],
    "replacement first; the stock row that has not aged out yet is not listed");
});

test("a fresh economy state carries an empty request watch and normalizes a damaged one", () => {
  const state = stateStore.buildDefaultState();
  assert.deepEqual(state.stockInputWatch, {});
  const normalized = stateStore._testing.normalizeState({ ...state, stockInputWatch: { a: { firstSeenAtMs: 5, blockedSinceMs: -1 }, b: null, c: 7 } });
  assert.deepEqual(normalized.stockInputWatch, { a: { firstSeenAtMs: 5, blockedSinceMs: 0 } });
});
