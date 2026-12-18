"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPlanetaryOperators } = require("../src/_secondary/planetaryOperators");
const runtime = require("../src/_secondary/planetaryOperators/runtime");
const freight = require("../src/_secondary/planetaryOperators/freight");
const monitor = require("../src/_secondary/planetaryOperators/monitor");
const { defaultCatalog } = require("../src/_secondary/planetaryOperators/catalog");
const { HOUR_MS } = require("../src/_secondary/planetaryOperators/accrual");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry, defence] = EMPLOYERS;
const F = mining.factionID;
const catalog = defaultCatalog();
const WATER = catalog.byName("Water"), NANITES = catalog.byName("Nanites");
const MIN = 60_000;

function store(authorize = (employer, station) => employer.factionID === F && [10, 20, 30].includes(station)) {
  const cache = new Map(); let disk = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  const options = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; },
    flush: () => { disk = new Map([...cache].map(([k, v]) => [k, copy(v)])); },
    authorize,
  };
  const h = { pool: createFactionResources(options), cache,
    restart() { cache.clear(); for (const [id, row] of disk) cache.set(id, copy(row)); h.pool = createFactionResources(options); return h.pool; } };
  return h;
}

// Three standalone shuttle packs, the industry network wing's shuttle, a miner.
function population({ hold = null } = {}) {
  const flights = {}, actors = {};
  for (const [id, key] of [["s0", "shuttle:0"], ["s1", "shuttle:1"], ["s2", "shuttle:2"], ["net", "shuttle:mixed:0"], ["mine", "miner:0"]]) {
    flights[id] = { flightID: id, homeFactionID: F, homeCorporationID: industry.corporationID,
      coverageRole: key.startsWith("miner") ? "miner" : "shuttle", coverage: { key: `allocation:${F}:${key}` }, actorIDs: [`${id}-pilot`] };
    actors[`${id}-pilot`] = { actorID: `${id}-pilot` };
  }
  if (hold) flights[hold].capsuleerTaskHold = { until: 1 };
  return { flights, actors };
}

// Territory 1-2, nearby 3 (one jump out); every planet type the needs require.
const PLANETS = [
  { planetID: 1, typeID: 11, systemID: 1, berthStationID: 77 }, { planetID: 2, typeID: 2016, systemID: 1, berthStationID: 77 },
  { planetID: 3, typeID: 12, systemID: 2, berthStationID: 78 }, { planetID: 4, typeID: 2063, systemID: 2, berthStationID: 78 },
  { planetID: 5, typeID: 13, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
  { planetID: 6, typeID: 2017, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
  { planetID: 7, typeID: 30889, systemID: 1, berthStationID: 77 },
  { planetID: 8, typeID: 2015, systemID: 3, berthStationID: 79, outsideTerritory: true, jumps: 1 },
];

function service(h, overrides = {}) {
  const calls = { upsert: 0, retire: 0, accrue: 0 };
  const holdings = () => {
    const api = h.pool.planetary;
    return { ...api,
      upsertLane: (...args) => { calls.upsert++; return api.upsertLane(...args); },
      retireLane: (...args) => { calls.retire++; return api.retireLane(...args); },
      accrue: (...args) => { calls.accrue++; return api.accrue(...args); } };
  };
  const svc = createPlanetaryOperators({ catalog, holdings, factions: () => [F],
    candidates: () => ({ planets: PLANETS, hubStationID: 20 }), staffing: runtime.staffing,
    employer: owners.getEmployer, ...overrides });
  return { svc, calls };
}

test("a pass plans the faction's operators from courier slots and caps every lane", () => {
  const h = store(), { svc } = service(h), living = population();
  const result = svc.pass({ livingState: living, nowMs: 0 });
  assert.equal(result.plannedFactionID, F);
  const { plan } = svc.report(F);
  assert.deepEqual(plan.operators.map(row => row.flightID), ["s0", "s1"]);
  assert.ok(plan.operators.every(row => row.staffed));
  assert.deepEqual(plan.missingNames, []);
  assert.ok(plan.planets.length <= 10 && plan.planets.length > 0);
  assert.ok(!plan.planets.some(row => row.planetID === 7), "a shattered planet is never used");
  const lanes = h.pool.planetary.listLanes();
  assert.equal(lanes.length, plan.lanes.length);
  for (const planet of plan.planets) assert.ok(lanes.filter(row => row.planetID === planet.planetID).length <= 2);
  assert.ok(lanes.every(row => row.capUnits > 0 && plan.operators.some(op => op.operatorKey === row.operatorKey)));
  // At most five planets per operator.
  for (const op of plan.operators) {
    const count = plan.planets.filter(row => row.operatorKey === op.operatorKey).length;
    assert.ok(count >= 1 && count <= 5, `${op.operatorKey} works ${count} planets`);
  }
  assert.ok(plan.planets.some(row => row.outsideTerritory), "nearby planets fill missing types (P6)");
});

test("re-planning a stable world writes no lane", () => {
  const h = store(), { svc, calls } = service(h), living = population();
  svc.pass({ livingState: living, nowMs: 0 });
  const after = calls.upsert;
  assert.ok(after > 0);
  svc.pass({ livingState: living, nowMs: MIN });
  svc.pass({ livingState: living, nowMs: 2 * MIN });
  assert.equal(calls.upsert, after);
  assert.equal(calls.retire, 0);
});

test("at most sixteen lanes accrue per pass and the backlog drains in order", () => {
  const h = store();
  for (let planetID = 1; planetID <= 20; planetID++) for (const lane of [0, 1]) {
    h.pool.planetary.upsertLane({ factionID: F, planetID, lane, planetTypeID: 11, systemID: 1, berthStationID: 77,
      typeID: WATER.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  }
  const { svc, calls } = service(h, { factions: () => [] });
  const first = svc.pass({ livingState: population(), nowMs: HOUR_MS });
  assert.equal(first.visited, 16); assert.equal(calls.accrue, 16);
  assert.equal(first.offline, 16, "lanes left before boot are credited as offline time");
  assert.equal(first.dueBacklog, 24);
  assert.equal(svc.pass({ livingState: population(), nowMs: HOUR_MS }).visited, 16);
  assert.equal(svc.pass({ livingState: population(), nowMs: HOUR_MS }).visited, 8);
  assert.equal(svc.pass({ livingState: population(), nowMs: HOUR_MS }).visited, 0);
  assert.ok(h.pool.planetary.listLanes().every(row => row.available === 40));
  // Next due ten minutes later, not before.
  assert.equal(svc.pass({ livingState: population(), nowMs: HOUR_MS + 9 * MIN }).visited, 0);
  assert.equal(svc.pass({ livingState: population(), nowMs: HOUR_MS + 10 * MIN }).visited, 16);
});

test("an operator on a one-hour task hold makes nothing until released", () => {
  const h = store(), { svc } = service(h);
  svc.pass({ livingState: population(), nowMs: 0 });
  const held = population({ hold: "s0" });
  svc.pass({ livingState: held, nowMs: 10 * MIN });
  assert.equal(svc.report(F).plan.operators[0].blocker, "PI_OPERATOR_TASK_HOLD");
  const before = new Map(h.pool.planetary.listLanes().map(row => [row.laneID, row.produced]));
  // Ten hours: long enough for a staffed lane to finish even a P3 product.
  svc.pass({ livingState: held, nowMs: 10 * MIN + 10 * HOUR_MS });
  const lanes = h.pool.planetary.listLanes();
  const s0 = svc.report(F).plan.operators[0].operatorKey;
  assert.ok(lanes.filter(row => row.operatorKey === s0).every(row => row.produced === before.get(row.laneID)));
  assert.ok(lanes.filter(row => row.operatorKey === s0).every(row => row.lastBlocker === "PI_OPERATOR_UNSTAFFED"));
  assert.ok(lanes.filter(row => row.operatorKey !== s0).some(row => row.produced > before.get(row.laneID)));
});

test("a restart credits the offline gap once, within each lane's planned cap, with receipts", () => {
  const h = store();
  service(h).svc.pass({ livingState: population(), nowMs: 0 });
  const boot = 25 * HOUR_MS;
  h.restart();
  const { svc } = service(h);
  const first = svc.pass({ livingState: population(), nowMs: boot });
  assert.ok(first.offline > 0 && first.offline <= 16);
  for (const lane of h.pool.planetary.listLanes()) assert.ok(lane.available <= lane.capUnits);
  const credited = h.pool.planetary.listLanes().reduce((sum, row) => sum + row.available, 0);
  assert.equal(service(h).svc.pass({ livingState: population(), nowMs: boot }).produced, 0);
  h.restart();
  assert.equal(service(h).svc.pass({ livingState: population(), nowMs: boot }).produced, 0);
  assert.equal(h.pool.planetary.listLanes().reduce((sum, row) => sum + row.available, 0), credited);
  const receipts = h.pool.planetary.listReceipts(F).filter(row => row.kind === "planetary-offline-accrual");
  assert.equal(new Set(receipts.map(row => row.laneID)).size, receipts.length, "one offline receipt per lane");
});

test("an unloaded population changes nothing; losing every courier slot retires lanes but keeps their goods", () => {
  const h = store(), { svc } = service(h);
  svc.pass({ livingState: population(), nowMs: 0 });
  svc.pass({ livingState: population(), nowMs: 2 * HOUR_MS });
  const stock = h.pool.planetary.listLanes().reduce((sum, row) => sum + row.available, 0);
  assert.ok(stock > 0);
  assert.equal(svc.pass({ livingState: { flights: {}, actors: {} }, nowMs: 3 * HOUR_MS }).plannedFactionID, null);
  assert.ok(h.pool.planetary.listLanes().every(row => !row.retired));
  const { flights, actors } = population();
  for (const id of ["s0", "s1", "s2"]) delete flights[id];
  svc.pass({ livingState: { flights, actors }, nowMs: 4 * HOUR_MS });
  assert.equal(svc.report(F).plan.blocker, "PI_OPERATOR_TRAVEL_SLOTS_EXHAUSTED");
  const lanes = h.pool.planetary.listLanes();
  assert.ok(lanes.every(row => row.retired && row.available > 0));
  assert.ok(lanes.reduce((sum, row) => sum + row.available, 0) >= stock);
  assert.equal(svc.pass({ livingState: { flights, actors }, nowMs: 6 * HOUR_MS }).produced, 0);
});

function pickupFixture(h, product = WATER, hours = 1) {
  const { laneID } = h.pool.planetary.upsertLane({ factionID: F, planetID: 4001, lane: 0, planetTypeID: 11, systemID: 3001,
    berthStationID: 77, typeID: product.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  h.pool.planetary.accrue(laneID, hours * HOUR_MS, { unitsPerHour: 6000, p0Cost: product.p0Cost, maxWindowMs: 30 * 24 * HOUR_MS, staffed: true });
  const catalogStub = { getStation: stationID => ({ stationID, systemID: stationID }),
    getGood: typeID => ({ typeID, name: `good-${typeID}`, priceAnchor: 1, volume: 1 }) };
  const routes = { buildRouteSpec: (a, b) => ({ routeID: `${a.stationID}-${b.stationID}`, systemIDs: [a.systemID, b.systemID] }),
    getEstimatedTravelMinutes: () => 5 };
  const access = { authorize: (employer, stationID) => employer.factionID === F && [10, 20, 30].includes(stationID) };
  return { laneID, catalogStub, routes, access };
}

test("planet stock is offered to the factory that asked first, net of what it holds and what is inbound", () => {
  // Ten hours of one Nanites lane: 25 Nanites on the planet.
  const h = store(), f = pickupFixture(h, NANITES, 10), state = { jobs: {}, metrics: {} };
  h.pool.credit({ corporationID: defence.corporationID, stationID: 30, token: "held", items: [{ typeID: NANITES.typeID, quantity: 4 }] });
  const requirements = [{ demandKind: "production_input", corporationID: defence.corporationID, stationID: 30,
    typeID: NANITES.typeID, remainingQuantity: 14 }];
  const args = { pool: h.pool, access: f.access, catalog: f.catalogStub, routePlanner: f.routes, requirements, state,
    hubOf: () => ({ corporationID: industry.corporationID, stationID: 20 }) };
  const [row] = freight.opportunities(args);
  assert.equal(row.planetaryPickup, true); assert.equal(row.planetID, 4001);
  assert.equal(row.destinationStation.stationID, 30); assert.equal(row.destinationNeeded, 10);
  assert.equal(row.corporationID, defence.corporationID); assert.equal(row.sourceStation.stationID, 77);
  // Ten already flying there: the hub takes the planet's goods, up to its
  // reserve target (40 recipe need + half again), but only what the planet has.
  state.jobs.j = { factionLogistics: true, status: "in_transit", destinationStationID: 30, typeID: NANITES.typeID, quantity: 10 };
  const [hub] = freight.opportunities(args);
  assert.equal(hub.destinationStation.stationID, 20); assert.equal(hub.corporationID, industry.corporationID);
  assert.equal(hub.destinationNeeded, 25);
  // Water is no reserve good: with no factory asking, nobody is sent for it.
  const water = store(); pickupFixture(water);
  assert.deepEqual(freight.opportunities({ ...args, pool: water.pool, requirements: [] }), []);
  assert.equal(state.metrics.planetaryPickupNoDestination, 1);
  // No route anywhere: nothing offered, and it is counted.
  assert.deepEqual(freight.opportunities({ ...args, routePlanner: { ...f.routes, buildRouteSpec: () => null } }), []);
  assert.equal(state.metrics.planetaryPickupNoRoute, 1);
  // The active cap stops new offers.
  for (let i = 0; i < 24; i++) state.jobs[`p${i}`] = { factionLogistics: true, planetaryPickup: true, status: "in_transit", destinationStationID: 99, typeID: 1, quantity: 1 };
  assert.deepEqual(freight.opportunities(args), []);
});

test("a real hauler docked at the berth collects planet goods and delivery credits the factory once", async () => {
  const h = store(), f = pickupFixture(h);
  const state = { jobs: {}, metrics: {} };
  const livingState = { actors: { "haul-pilot": { actorID: "haul-pilot", role: "hauler" } }, flights: {
    haul: { flightID: "haul", homeCorporationID: industry.corporationID, family: "hauler", phase: "docked", stationID: 77, actorIDs: ["haul-pilot"] } } };
  let serial = 0;
  const routePlanner = { ...f.routes,
    chooseForFlight: (_flight, stationID, rows) => {
      const best = rows.find(row => row.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(30, best.sourceAvailable, best.destinationNeeded),
        cargoVolume: 5, capacityM3: 50, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null };
  const access = { ...f.access, active: () => true, stations: () => [] };
  const logistics = createFactionLogistics({ catalog: { ...f.catalogStub, PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 0,
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }) }, routePlanner,
    getLedger: () => ({ factionResources: h.pool, factionAccess: access }), getState: () => state, persist: () => true,
    markJob: () => {}, markFlight: () => {}, getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2,
    requirements: () => [{ demandKind: "production_input", corporationID: defence.corporationID, stationID: 30,
      typeID: WATER.typeID, remainingQuantity: 30 }] });
  await logistics.plan(livingState, HOUR_MS);
  const job = Object.values(state.jobs).find(row => row.planetaryPickup);
  assert.ok(job, "a planetary pickup job was created");
  assert.equal(job.status, "in_transit"); assert.equal(job.planetID, 4001); assert.equal(job.sourceStationID, 77);
  assert.equal(h.pool.planetary.getLane(f.laneID).available, 40 - job.quantity);
  assert.equal(h.pool.available(F, WATER.typeID, 30), 0);
  job.status = "delivery_pending";
  logistics.reconcile(livingState, HOUR_MS + 1);
  logistics.reconcile(livingState, HOUR_MS + 2);
  assert.equal(job.status, "delivered");
  assert.equal(h.pool.available(F, WATER.typeID, 30), job.quantity);
  assert.equal(h.pool.planetary.getLane(f.laneID).available + h.pool.available(F, WATER.typeID, 30), 40);
});

test("default staffing names why a capsuleer operator is not working", () => {
  const living = { actors: { a: {}, b: { capsuleerRecovery: { phase: "travelling" } } } };
  assert.equal(runtime.staffing(null, living), "PI_OPERATOR_MISSING");
  assert.equal(runtime.staffing({ actorIDs: ["a"], retirementOperationID: "r" }, living), "PI_OPERATOR_RETIRING");
  assert.equal(runtime.staffing({ actorIDs: ["a"], capsuleerTaskHold: {} }, living), "PI_OPERATOR_TASK_HOLD");
  assert.equal(runtime.staffing({ actorIDs: ["b"] }, living), "PI_OPERATOR_RECOVERING");
  assert.equal(runtime.staffing({ actorIDs: ["z"] }, living), "PI_OPERATOR_MISSING");
  assert.equal(runtime.staffing({ actorIDs: ["a", "b"] }, living), null);
});

test("world candidates come from operating territory plus routable systems a few jumps out", () => {
  // 1 -- 2 -- 3 -- 4 -- 5 ; 6 hangs off 2 but the faction may not route there.
  const graph = new Map([[1, [2]], [2, [1, 3, 6]], [3, [2, 4]], [4, [3, 5]], [5, [4]], [6, [2]]]);
  const world = {
    getStationsForSystem: id => id === 4 ? [] : [{ stationID: 900 + id }, { stationID: 800 + id }],
    getCelestialsForSystem: id => [{ itemID: id * 10, typeID: 11, groupID: 7 }, { itemID: id * 10 + 1, typeID: 8, groupID: 8, kind: "moon" },
      { itemID: id * 10 + 2, typeID: 2016, kind: "planet" }],
  };
  const candidates = runtime.createWorldCandidates({ world, config: { nearbyJumps: 2 },
    authority: () => ({ graph, permits: (_f, id) => id !== 6 }) });
  const living = { corporateTerritories: { corporations: [{ corporationID: industry.corporationID, factionID: F,
    operationalHQStationID: 901, bases: [{ systemID: 1, operatingSystemIDs: [1, 2] }] }] } };
  const result = candidates(F, living);
  assert.equal(result.hubStationID, 901);
  const systems = [...new Set(result.planets.map(row => row.systemID))];
  assert.deepEqual(systems, [1, 2, 3], "system 4 has no pickup station; 5 is three jumps out; 6 is not routable");
  assert.equal(result.planets.length, 6, "moons are not planets");
  assert.ok(result.planets.every(row => row.berthStationID === 800 + row.systemID));
  assert.deepEqual(result.planets.filter(row => row.outsideTerritory).map(row => row.jumps), [1, 1]);
  assert.equal(candidates(F, {}).blocker, "PI_NO_TERRITORY");
});

test("the Monitor section groups lanes by planet with blockers, and never breaks the Requests view", () => {
  const h = store(), { svc } = service(h);
  svc.pass({ livingState: population({ hold: "s1" }), nowMs: 0 });
  const section = monitor.section({ report: svc.report(F), lanes: h.pool.planetary.listLanes(), factionID: F, nowMs: MIN, catalog,
    names: { stationName: id => `Station ${id}`, planetName: () => { throw Error("names down"); } } });
  assert.equal(section.available, true);
  assert.equal(section.operators.length, 2);
  assert.equal(section.operators[1].blocker, "PI_OPERATOR_TASK_HOLD");
  assert.equal(section.totals.lanes, h.pool.planetary.listLanes().length);
  assert.ok(section.planets.every(row => row.lanes.length <= 2 && row.berthName === `Station ${row.berthStationID}` && row.planetName === null));
  assert.ok(section.planets.flatMap(row => row.lanes).every(lane => lane.typeName));
  const block = { rows: [] };
  monitor.attach(block, { factionID: F, source: { lanes: () => null, report: () => ({}) } });
  assert.equal(block.planetaryOperators.available, false);
  monitor.attach(block, { factionID: F, source: { lanes: () => { throw Error("ledger gone"); } } });
  assert.deepEqual(block.planetaryOperators, { available: false, reason: "ledger gone" });
  assert.equal(monitor.attach(null, { factionID: F }), null);
});

test("the pulse stage runs after the disabled trickle and skips while faction access is off", () => {
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/08-planetaryOperators");
  const trickle = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/08-factionPassiveSupply");
  assert.ok(stage.order > trickle.order);
  assert.deepEqual(stage.run({ port: { getCorporationStockLedger: () => ({ factionAccess: { active: () => false } }) }, nowMs: 0 }),
    { success: true, skipped: "FACTION_ACCESS_INACTIVE" });
  const fresh = runtime.createDefault({ factions: () => [], candidates: () => ({ planets: [] }) });
  assert.equal(fresh.pass({ ledger: {}, nowMs: 0 }).skipped, "PI_LEDGER_UNAVAILABLE");
  assert.equal(fresh.lanes(F), null);
});

// b31 save-fence P3b F10 (R19): accrue commits in the cache and THEN the fence is pending. The lane must be retried in a second
// (no failure count, no report) and the retry must accrue only the delta - never produce the same hours twice.
test("F10: a pending fence after the accrual commit is retried in a second, without a failure, and does not double the production", () => {
  const h = store();
  h.pool.planetary.upsertLane({ factionID: F, planetID: 1, lane: 0, planetTypeID: 11, systemID: 1, berthStationID: 77,
    typeID: WATER.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  const failures = [];
  let armed = true, accrues = 0;
  const holdings = () => {
    const api = h.pool.planetary;
    return { ...api, accrue: (...args) => {
      accrues += 1;
      const outcome = api.accrue(...args);
      if (armed) { armed = false; throw require("../src/_secondary/persistencePending").pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING"); }
      return outcome;
    } };
  };
  const { svc } = service(h, { factions: () => [], holdings, reportFailure: (...row) => failures.push(row) });
  svc.pass({ livingState: population(), nowMs: HOUR_MS });
  assert.equal(accrues, 1);
  assert.equal(failures.length, 0, "a pending fence is not a lane failure");
  const afterFirst = h.pool.planetary.listLanes()[0].available;
  assert.ok(afterFirst > 0, "the first accrual is committed in the cache");
  svc.pass({ livingState: population(), nowMs: HOUR_MS + 500 });
  assert.equal(accrues, 1, "not due before the one-second retry");
  svc.pass({ livingState: population(), nowMs: HOUR_MS + 1100 });
  assert.equal(accrues, 2, "retried after a second (a failing lane would wait a whole accrual interval)");
  assert.equal(failures.length, 0);
  const afterRetry = h.pool.planetary.listLanes()[0].available;
  assert.ok(afterRetry >= afterFirst && afterRetry < afterFirst * 1.5, `only the delta accrued (${afterFirst} -> ${afterRetry})`);
});

// b31 P3c caller #2 (R19 order): lane accruals run inside the bounded stock stage.
test("P3c#2: every lane accrual runs inside d.boundedStage; without it the plain call is unchanged", () => {
  const withStage = store(), without = store();
  const upsert = h => h.pool.planetary.upsertLane({ factionID: F, planetID: 1, lane: 0, planetTypeID: 11, systemID: 1, berthStationID: 77,
    typeID: WATER.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  upsert(withStage); upsert(without);
  let staged = 0, inside = false, accruedInside = 0;
  const holdingsOf = (h, count) => () => { const api = h.pool.planetary; return { ...api, accrue: (...args) => { if (count) accruedInside += inside ? 1 : 0; return api.accrue(...args); } }; };
  const a = service(withStage, { factions: () => [], holdings: holdingsOf(withStage, true),
    boundedStage: run => { staged += 1; inside = true; try { return run(); } finally { inside = false; } } });
  const b = service(without, { factions: () => [], holdings: holdingsOf(without, false) });
  a.svc.pass({ livingState: population(), nowMs: HOUR_MS });
  b.svc.pass({ livingState: population(), nowMs: HOUR_MS });
  assert.equal(staged, 1, "one lane, one staged accrual");
  assert.equal(accruedInside, 1, "the accrual ran INSIDE the stage");
  assert.equal(withStage.pool.planetary.listLanes()[0].available, without.pool.planetary.listLanes()[0].available, "same production with or without the stage");
});

test("P3c#2: a refusal at the stage start (D-1) retries the lane in a second - no failure, no accrual", () => {
  const h = store();
  h.pool.planetary.upsertLane({ factionID: F, planetID: 1, lane: 0, planetTypeID: 11, systemID: 1, berthStationID: 77,
    typeID: WATER.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 1000 }, 0);
  const failures = []; let refuse = true, accrues = 0;
  const holdings = () => { const api = h.pool.planetary; return { ...api, accrue: (...args) => { accrues += 1; return api.accrue(...args); } }; };
  const { svc } = service(h, { factions: () => [], holdings, reportFailure: (...row) => failures.push(row),
    boundedStage: run => { if (refuse) throw require("../src/_secondary/persistencePending").refusedError(); return run(); } });
  svc.pass({ livingState: population(), nowMs: HOUR_MS });
  assert.equal(accrues, 0, "refused before the accrual ran: nothing committed");
  assert.equal(failures.length, 0, "a refusal is not a lane failure");
  refuse = false;
  svc.pass({ livingState: population(), nowMs: HOUR_MS + 500 });
  assert.equal(accrues, 0, "not due before the one-second retry");
  svc.pass({ livingState: population(), nowMs: HOUR_MS + 1100 });
  assert.equal(accrues, 1, "retried after a second");
  assert.ok(h.pool.planetary.listLanes()[0].available > 0);
});

test("P3c#2 (source pin): the runtime hands the planetary service the 'stock.planetary' stage", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "src", "_secondary", "planetaryOperators", "runtime.js"), "utf8");
  assert.match(source, /ledger\.boundedStage\("stock\.planetary", run\)/);
});
