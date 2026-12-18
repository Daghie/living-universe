"use strict";

// b29 T2 item D follow-up. deep10k (asm1 + item D step 1): factionFreightPlanning.opportunities
// held the game thread 49-56 ms in one slice every pulse at 10k, after the targets walk. The
// opportunity build now pauses before each balance row, each target and each destination whose
// offers are drawn (the route search), and the faction delivery queue passes those pauses up.
//
// Rows: the per-slice bound through the pulse's own stage wrapper (RED on 6c44bf067), one-shot
// vs sliced (same offers in the same order, same route calls in the same order) across two
// factions and both lanes, the delivery queue unchanged with or without pauses, and stock that
// changes between slices.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createWorkBudget } = require("../src/space/npc/ambientTraffic/livingEconomyWorkBudget");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const freightStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/24-factionFreightPlanning");
const deliveryQueue = require("../src/_secondary/factionDeliveryQueue");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, , defence] = EMPLOYERS;
const other = EMPLOYERS.find(row => row.factionID !== mining.factionID && !row.pirate);
const nowMs = 100 * 3600000;
const BUDGET_MS = 4, ROUTE_MS = 0.5;
const SOURCE = 10;

function pulseHost(budget) {
  return (name, operation) => budget.runStage(name, async () => {
    const result = await operation();
    await budget.checkpoint();
    return result;
  });
}

// N destinations short of type 1 (and, for the second faction, type 2), each needing one
// route search from the source station; every route search costs ROUTE_MS on the clock.
function world(clock, { destinations = 600, log = null } = {}) {
  const rows = new Map();
  const stations = new Set([SOURCE, 11, ...Array.from({ length: destinations }, (_, i) => 100 + i)]);
  const factions = new Set([mining.factionID, other.factionID]);
  const allowed = (employer, stationID) => factions.has(employer.factionID) && stations.has(Number(stationID));
  const access = { active: () => true, stations: () => [], authorize: allowed, authorizeTransport: allowed };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  pool.credit({ corporationID: mining.corporationID, stationID: SOURCE, token: "seed-a", items: [{ typeID: 1, quantity: 1e6 }] });
  pool.credit({ corporationID: other.corporationID, stationID: 11, token: "seed-b", items: [{ typeID: 2, quantity: 1e6 }] });
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 0,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => {
      clock.ms += ROUTE_MS;
      log?.push(`${source.stationID}>${destination.stationID}`);
      return { routeID: `${source.stationID}-${destination.stationID}`,
        endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] };
    },
    getEstimatedTravelMinutes: () => 5, chooseForFlight: () => null, chooseRepositionForFlight: () => null,
  };
  // Replacement rows for faction A (ordinary lane), stock rows for faction B (stock lane).
  const requirements = Array.from({ length: destinations }, (_, i) => i % 3
    ? { corporationID: defence.corporationID, stationID: 100 + i, typeID: 1, remainingQuantity: 5 + (i % 7) }
    : { corporationID: other.corporationID, stationID: 100 + i, typeID: 2, remainingQuantity: 3, demandClass: "stock" });
  const state = { jobs: {}, metrics: {} };
  return { pool, access, catalog, routePlanner, requirements, state, nowMs };
}

function targetsOf(w) {
  return logistics.buildTargets({ state: w.state, livingState: { actors: {}, flights: {} }, pool: w.pool, access: w.access,
    catalog: w.catalog, requirements: w.requirements, nowMs });
}
const options = (w, targets) => ({ targets, pool: w.pool, access: w.access, catalog: w.catalog, routePlanner: w.routePlanner,
  nowMs, state: w.state, report: {} });

test("RED: the opportunity build's longest unbroken slice is one budget plus one destination, through the pulse host", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const w = world(clock);
  const services = { catalog: w.catalog, routePlanner: w.routePlanner,
    getLedger: () => ({ factionResources: w.pool, factionAccess: w.access }), getState: () => w.state,
    persist: () => true, markJob: () => {}, markFlight: () => {}, getDockedStationID: flight => flight.stationID,
    getFlightLogisticsProfile: () => ({}), assignRoute: () => true, startReposition: () => false, completeJob: () => {},
    allocateJobID: () => "job", getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2, requirements: () => w.requirements };
  const budget = createWorkBudget({ budgetMs: BUDGET_MS });
  await pulseHost(budget)("factionFreightPlanning", () => freightStage.run({
    port: { factionLogistics: logistics.createFactionLogistics(services) }, pass: new Map(),
    livingState: { actors: {}, flights: {} }, nowMs, workBudget: budget }));
  const { stages } = budget.finish();
  // The lanes are capped (256 ordinary + 32 stock offers), and offers are drawn lazily, so the
  // walk stops after ~290 route searches: still a 145 ms single slice on 6c44bf067.
  assert.ok(clock.ms >= 256 * ROUTE_MS, `the lanes drew their capped offers (${clock.ms} ms of route search)`);
  for (const name of ["factionFreightPlanning", "factionFreightPlanning.opportunities"]) {
    assert.ok(stages[name].maximumSliceMs <= BUDGET_MS + ROUTE_MS,
      `${name} held the thread ${stages[name].maximumSliceMs} ms in one slice (base: one 300 ms slice)`);
  }
});

test("one-shot and sliced draw the same offers in the same order, with the same route searches", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const oneShotLog = [], slicedLog = [];
  const a = world(clock, { destinations: 300, log: oneShotLog });
  const oneShot = logistics.buildOpportunities(options(a, targetsOf(a)));
  const b = world(clock, { destinations: 300, log: slicedLog });
  const targets = targetsOf(b);
  const budget = createWorkBudget({ budgetMs: 0.25 });
  const sliced = await logistics.buildOpportunitiesAsync(options(b, targets), budget);
  const { yields } = budget.finish();
  assert.ok(yields >= 200, `the sliced build yielded after nearly every route search (${yields}, lanes capped at 288 offers)`);
  assert.ok(oneShot.length > 50 && oneShot.some(row => row.stockOnly) && oneShot.some(row => !row.stockOnly),
    "the fixture fills both lanes");
  assert.ok(new Set(oneShot.map(row => row.factionID)).size === 2, "and both factions");
  assert.equal(JSON.stringify(sliced), JSON.stringify(oneShot));
  assert.deepEqual(slicedLog, oneShotLog);
});

test("the delivery queue takes the same offers with or without pauses between them", () => {
  const compare = (x, y) => x.order - y.order;
  const select = deliveryQueue.createFactionDeliveryQueue({ compare });
  const lanes = () => new Map([
    ["a", [1, 4, 6, 9, 11].map(order => ({ faction: "a", order }))],
    ["b", [2, 3, 5].map(order => ({ faction: "b", order }))],
    ["c", [7, 8, 10, 12, 13, 14].map(order => ({ faction: "c", order }))],
  ]);
  function* withPauses(rows) { for (const row of rows) { yield deliveryQueue.PAUSE; yield row; } yield deliveryQueue.PAUSE; }
  for (const limit of [0, 1, 4, 7, 20]) {
    const plain = select(lanes(), limit);
    const paused = new Map([...lanes()].map(([id, rows]) => [id, withPauses(rows)]));
    assert.deepEqual(select(paused, limit), plain, `select, limit ${limit}`);
    const run = select.steps(new Map([...lanes()].map(([id, rows]) => [id, withPauses(rows)])), limit);
    let step = run.next(), pauses = 0;
    while (!step.done) { assert.equal(step.value, deliveryQueue.PAUSE); pauses++; step = run.next(); }
    assert.deepEqual(step.value, plain, `steps, limit ${limit}`);
    if (limit > 0) assert.ok(pauses > 0, "the pauses reach the caller");
  }
});

test("stock that changes between slices: no throw, offers come from the balances read at the start", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const w = world(clock, { destinations: 120 });
  const targets = targetsOf(w);
  const expected = JSON.stringify(logistics.buildOpportunities(options(world({ ms: 0 }, { destinations: 120 }), targetsOf(world({ ms: 0 }, { destinations: 120 })))));
  let changed = false;
  const budget = createWorkBudget({ budgetMs: 0.25, onYield: ({ yields }) => {
    if (changed || yields < 40) return;
    changed = true;
    // Mid-walk, a delivery lands at a destination and the source ships some stock away.
    w.pool.credit({ corporationID: mining.corporationID, stationID: 101, token: "late", items: [{ typeID: 1, quantity: 50 }] });
  } });
  const sliced = await logistics.buildOpportunitiesAsync(options(w, targets), budget);
  assert.equal(changed, true);
  assert.equal(JSON.stringify(sliced), expected,
    "the pass offers what the balances held when it started; reserveStock re-checks the source at use");
});

// b29 T2 item D step 3 (a)+(b), deep10k: the freight stage's slice reached 751 ms though its named
// steps were ~330. The rest was the dispatch loop, which paused only for a flight that had offers.
// A budget that is always due counts every pause: one per step boundary, one per class, one per
// flight considered. On 6c44bf067 a pass whose flights have no offers took no checkpoint at all.
function freightServices(w) {
  return { catalog: w.catalog, routePlanner: w.routePlanner,
    getLedger: () => ({ factionResources: w.pool, factionAccess: w.access }), getState: () => w.state,
    persist: () => true, markJob: () => {}, markFlight: () => {}, getDockedStationID: flight => flight.stationID,
    getFlightLogisticsProfile: () => ({}), assignRoute: () => true, startReposition: () => false, completeJob: () => {},
    allocateJobID: () => "job", getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2, requirements: () => w.requirements,
    resolveFit: () => null };
}
// Counts checkpoints by the named step they ran in ("-" = outside every step: the dispatch loop
// and the step boundaries).
const alwaysDue = () => {
  let current = "-";
  const budget = { checkpoints: 0, byStep: {}, due: () => true,
    async checkpoint() { budget.checkpoints++; budget.byStep[current] = (budget.byStep[current] || 0) + 1; return true; },
    async runStage(name, run) { const outer = current; current = name; try { return await run(); } finally { current = outer; } } };
  return budget;
};

test("RED (step 3 a+b): the dispatch loop pauses per flight even when no flight has offers, and at each step boundary", async () => {
  const w = world({ ms: 0 }, { destinations: 0 });
  const actors = {}, flights = {};
  for (let i = 0; i < 200; i++) {
    actors[`h${i}`] = { actorID: `h${i}`, role: "hauler", corporationID: mining.corporationID, stockDrawn: true };
    flights[`f${i}`] = { flightID: `f${i}`, family: "hauler", phase: "docked", stationID: SOURCE,
      homeCorporationID: mining.corporationID, actorIDs: [`h${i}`] };
  }
  const budget = alwaysDue();
  await logistics.createFactionLogistics(freightServices(w)).plan({ actors, flights }, nowMs, budget);
  const outside = budget.byStep["-"] || 0;
  assert.ok(outside >= 200 + 6, `pauses outside the named steps: ${outside} (base 6c44bf067: 0 when no flight has offers)`);
});

// Step 3 (d): factionFreightRecovery (and freightSettlement) reconcile every job of the economy in one
// go and got no work budget (deep10k max 113 ms). The reconcile now pauses before each job.
test("RED (step 3 d): the freight reconcile pauses per job on the pulse budget", async () => {
  const w = world({ ms: 0 }, { destinations: 0 });
  for (let i = 0; i < 150; i++) {
    w.state.jobs[`j${i}`] = { jobID: `j${i}`, factionLogistics: true, factionSettledAtMs: 1, status: "delivered" };
  }
  const budget = alwaysDue();
  await logistics.createFactionLogistics(freightServices(w)).reconcileStaged({ actors: {}, flights: {} }, nowMs, { workBudget: budget });
  assert.ok(budget.checkpoints >= 150, `checkpoints ${budget.checkpoints} (base: 0, no budget reached the reconcile)`);
});

test("step 3 (d): jobs removed or replaced during a pause do not stop the reconcile", async () => {
  const w = world({ ms: 0 }, { destinations: 0 });
  for (let i = 0; i < 5; i++) w.state.jobs[`j${i}`] = { jobID: `j${i}`, factionLogistics: true, factionSettledAtMs: 1, status: "delivered" };
  let turns = 0;
  const budget = { due: () => true, runStage: (_n, run) => run(), async checkpoint() {
    if (++turns === 2) { delete w.state.jobs.j3; w.state.jobs.j4 = { ...w.state.jobs.j4 }; }
    return true;
  } };
  await logistics.createFactionLogistics(freightServices(w)).reconcileStaged({ actors: {}, flights: {} }, nowMs, { workBudget: budget });
  assert.equal(turns, 5, "one pause per job of the snapshot");
  assert.deepEqual(Object.keys(w.state.jobs).sort(), ["j0", "j1", "j2", "j4"]);
});

// ---- R9's step-3 MUSTs ----------------------------------------------------------------------
// A dispatch world: haulers docked at the source, destinations short of type 1, a planner that
// takes the first offer from its dock. Plain reconstructible state for one-shot vs sliced compares.
function dispatchWorld({ flightsCount = 4, destinations = 6 } = {}) {
  const w = world({ ms: 0 }, { destinations });
  w.requirements = w.requirements.filter(row => row.typeID === 1);
  let serial = 0;
  w.routePlanner.chooseForFlight = (_flight, stationID, rows) => {
    const best = rows.find(row => row.sourceStation.stationID === stationID);
    return best ? { ...best, quantity: Math.min(5, best.sourceAvailable, best.destinationNeeded), cargoVolume: 5,
      capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
  };
  const actors = {}, flights = {};
  for (let i = 0; i < flightsCount; i++) {
    actors[`h${i}`] = { actorID: `h${i}`, role: "hauler", corporationID: mining.corporationID, stockDrawn: true };
    flights[`f${i}`] = { flightID: `f${i}`, family: "hauler", phase: "docked", stationID: SOURCE,
      homeCorporationID: mining.corporationID, actorIDs: [`h${i}`] };
  }
  const services = { ...freightServices(w), allocateJobID: () => `job-${++serial}`, getMaxJobsPerPulse: () => 10,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; } };
  return { w, livingState: { actors, flights }, services };
}
const dispatched = d => JSON.stringify({ jobs: d.w.state.jobs,
  flights: Object.fromEntries(Object.entries(d.livingState.flights).map(([id, f]) => [id, f.freightJobID || null])) });

test("MUST 3: freight planning with a pause at every boundary, flight and row equals the plain run", async () => {
  const plain = dispatchWorld();
  await logistics.createFactionLogistics(plain.services).plan(plain.livingState, nowMs);
  const sliced = dispatchWorld();
  const budget = alwaysDue();
  await logistics.createFactionLogistics(sliced.services).plan(sliced.livingState, nowMs, budget);
  assert.ok(Object.keys(plain.w.state.jobs).length >= 3, "the fixture dispatches jobs");
  assert.ok(budget.checkpoints > 20, "and the sliced run paused throughout");
  assert.equal(dispatched(sliced), dispatched(plain));
});

test("MUST 1: a flight removed or dispatched elsewhere during a dispatch pause is skipped (== one-shot on that state)", async () => {
  const sliced = dispatchWorld();
  let mutated = false, inDispatch = false;
  const budget = alwaysDue();
  const runStage = budget.runStage;
  budget.runStage = async (name, run) => { const result = await runStage(name, run); if (name.endsWith("pickupLoads")) inDispatch = true; return result; };
  const checkpoint = budget.checkpoint;
  budget.checkpoint = async () => {
    if (inDispatch && !mutated) {
      mutated = true;
      delete sliced.livingState.flights.f1;                          // retired during the pause
      sliced.livingState.flights.f2.freightJobID = "elsewhere";      // took other work during the pause
    }
    return checkpoint();
  };
  await logistics.createFactionLogistics(sliced.services).plan(sliced.livingState, nowMs, budget);
  assert.equal(mutated, true);
  const expected = dispatchWorld();
  delete expected.livingState.flights.f1;
  expected.livingState.flights.f2.freightJobID = "elsewhere";
  await logistics.createFactionLogistics(expected.services).plan(expected.livingState, nowMs);
  assert.equal(dispatched(sliced), dispatched(expected));
  assert.ok(!Object.values(sliced.w.state.jobs).some(job => ["f1", "f2"].includes(job.assignedFlightID)), "nothing promised to f1 or f2");
});

// MUST 2: reconcile resumes at the next job; a job settled elsewhere during the pause is not touched,
// and no job's side effects repeat. Each "reserving" job here marks itself once, then fails its
// reservation (no stock was reserved for it) and stays for the next pass.
function reconcileWorld(count = 5) {
  const w = world({ ms: 0 }, { destinations: 0 });
  const marks = {};
  for (let i = 0; i < count; i++) {
    w.state.jobs[`j${i}`] = { jobID: `j${i}`, factionLogistics: true, status: "reserving", factionID: mining.factionID,
      corporationID: mining.corporationID, sourceStationID: SOURCE, destinationStationID: 100, typeID: 1, quantity: 1e9,
      assignedFlightID: `x${i}` };
  }
  const services = { ...freightServices(w), markJob: job => { marks[job.jobID] = (marks[job.jobID] || 0) + 1; } };
  return { w, marks, services };
}

test("MUST 2: a job settled during a reconcile pause is never recovered, the rest exactly once (== one-shot)", async () => {
  const sliced = reconcileWorld();
  let turns = 0;
  const budget = { due: () => true, runStage: (_n, run) => run(), async checkpoint() {
    if (++turns === 3) sliced.w.state.jobs.j3.factionSettledAtMs = 1;   // recovered by another path meanwhile
    return true;
  } };
  await logistics.createFactionLogistics(sliced.services).reconcileStaged({ actors: {}, flights: {} }, nowMs, { workBudget: budget });
  const expected = reconcileWorld();
  expected.w.state.jobs.j3.factionSettledAtMs = 1;
  await logistics.createFactionLogistics(expected.services).reconcileStaged({ actors: {}, flights: {} }, nowMs);
  assert.equal(sliced.marks.j3, undefined, "j3 untouched");
  assert.deepEqual(sliced.marks, expected.marks);
  assert.ok(Object.values(sliced.marks).every(count => count === expected.marks.j0), "no job's effects ran twice");
});

test("RED (MUST 2): the freight recovery stage's longest slice is one budget plus one job, through the pulse host", async (t) => {
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  const r = reconcileWorld(400);
  const seen = new Set();
  // One job's own work costs 0.5 ms (charged on its first read of its flight).
  const flights = new Proxy({}, { get(_target, key) { if (!seen.has(key)) { seen.add(key); clock.ms += 0.5; } return undefined; } });
  const budget = createWorkBudget({ budgetMs: BUDGET_MS });
  const recoveryStage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/01-factionFreightRecovery");
  await pulseHost(budget)("factionFreightRecovery", () => recoveryStage.run({
    port: { factionLogistics: logistics.createFactionLogistics(r.services) }, livingState: { actors: {}, flights }, nowMs, workBudget: budget }));
  const { stages } = budget.finish();
  assert.ok(clock.ms >= 400 * 0.5, `every job was reconciled (${clock.ms} ms)`);
  assert.ok(stages.factionFreightRecovery.maximumSliceMs <= BUDGET_MS + 0.5,
    `factionFreightRecovery held the thread ${stages.factionFreightRecovery.maximumSliceMs} ms (base 6c44bf067: 200 ms, no budget)`);
});
