"use strict";
// b21 collection stall (Job3 rerun 7 Nov 2026, Logistics DIAG-job3-collection-stall-20261107):
//  BUG 1  station_collection haulers dropped out of both flight schedule queues and never moved again.
//  BUG 2  a collection could be reserved on a route runFlight then refuses (faction territory), so the hauler held forever.
// Real population, real routes, real economy pulses and the real scheduler pass.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

const root = "../src/space/npc/ambientTraffic/";
const START_MS = 1700000000000;

function world() {
  // Deterministic scheduler throughput (#wl2-r2): the due loop is bounded both by wall clock
  // (livingUniverseSchedulerBudgetMs, 8 ms) and by count (livingUniverseMaxDueFlightsPerTick, 64),
  // so a loaded/throttled box serves fewer due flights per 10 s sim step, the queue backs up, and
  // an innocent collection crosses the 300 s bound. Pin the pass budget to the declared maximum
  // for this file; the 300 s assertions and their scenarios stay as they are.
  const config = require("../src/config");
  config.livingUniverseSchedulerBudgetMs = 50;
  config.livingUniverseFlightBudgetPerThousandMs = 200;
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, START_MS);
  universe._testing.setRuntimeStateForTest(population, START_MS);
  // The world's own finite hull stock: every pilot has the ship it flies, as after a normal boot.
  universe.machines.ensureCorporationStockGenesis(population, START_MS);
  const economy = require(root + "livingEconomyRuntime");
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, START_MS);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort(), ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  return { universe, population, economy, state, port, ledger,
    catalog: require(root + "livingEconomyCatalog"), planner: require(root + "livingEconomyRoutePlanner"),
    territories: require(root + "livingTerritories"), population_: require(root + "livingTerritorialPopulation"),
    worldData: require("../src/space/worldData") };
}

// Every (hauler, foreign market) pair on a public highsec route of at most 13 jumps, with the hauler docked at home.
function* candidates(w, ore) {
  for (const flight of Object.values(w.population.flights)) {
    if (!["hauler", "convoy"].includes(flight.family)) continue;
    const home = w.catalog.getStation(flight.operationalBaseStationID);
    const employer = home && w.ledger.factionAccess.atStation(home.stationID, "industry");
    if (!employer) continue;
    for (const foreign of w.catalog.STATIONS) {
      if (foreign.stationID === home.stationID) continue;
      const route = w.planner.buildRouteSpec(home, foreign);
      if (!route || route.riskBand !== "highsec" || route.systemIDs.length > 13) continue;
      yield { flight, home, foreign, employer, route, input: { corporationID: employer.corporationID,
        stationID: foreign.stationID, destinationStationID: home.stationID, typeID: ore.typeID, typeName: ore.name,
        volume: ore.volume, quantity: 10, price: 1, orderID: "701" } };
    }
  }
}
const SAVED = ["phase", "materialized", "currentSystemID", "currentNodeIndex", "direction", "freightJobID",
  "freightReposition", "dynamicRouteSpec", "routeID"];
function prime(flight, home, route) {
  flight.__saved ||= Object.fromEntries(SAVED.map(key => [key, flight[key]]));
  Object.assign(flight, { phase: "docked", materialized: false, currentSystemID: home.systemID, currentNodeIndex: 0,
    direction: 1, freightJobID: null, freightReposition: null, dynamicRouteSpec: route, routeID: route.routeID });
}
function unprime(flight) {
  if (flight.__saved) { Object.assign(flight, flight.__saved); delete flight.__saved; }
}
// What runFlight does for this flight standing in `systemID`: "run" or "hold".
function runFlightVerdict(w, flight, spec, systemID) {
  const probe = { ...flight, currentSystemID: systemID, dynamicRouteSpec: spec, routeID: spec.routeID };
  let verdict = null;
  w.population_.runFlight(w.population, probe, spec, w.worldData, START_MS,
    () => { verdict = "run"; }, () => { verdict = "hold"; });
  return verdict;
}
const flyable = (w, flight, spec) => spec.systemIDs.every(id => runFlightVerdict(w, flight, spec, id) === "run");

// Load-hardening (#457): reserve() writes the job and then fences it through the economy checkpoint, a resumable
// caller with the shared 250 ms sync-wait budget. Under IO pressure (a world lane next to a server boot) the worker
// acks late and reserve() throws the designed FLUSH_PENDING (pending/busy/timedOut) AFTER it accepted the route and
// wrote the job. Production resumes that: stationTrading's failItem skips a pending error (the offer is skipped this
// pass) and the next reconcile releases the trade-less "reserving" job. These rows test route policy, not save
// latency, so a pending save is read as what it is: { pendingJob } = the job reserve() accepted and wrote. Anything
// that is not pending still fails at once.
const { isPending } = require("../src/_secondary/persistencePending");
function reserveOrPending(w, input, living, nowMs, notes) {
  const before = new Set(Object.keys(w.state.jobs || {}));
  try { return { reservation: w.port.stationCollection.reserve(input, living, nowMs, notes) }; }
  catch (error) {
    if (!isPending(error)) throw error;
    const added = Object.keys(w.state.jobs || {}).filter(jobID => !before.has(jobID));
    assert.equal(added.length, 1, "a pending save comes after reserve() wrote exactly one job");
    return { reservation: null, pendingJob: w.state.jobs[added[0]] };
  }
}

test("reservation and runFlight agree: a collection is reserved exactly on routes its hauler may fly", { skip }, () => {
  const w = world();
  const ore = w.catalog.PROCUREMENT_INPUT_GOODS.find(good => good.name === "Veldspar");
  assert.ok(ore);
  const seen = new Set(), tally = { reserved: 0, refused: 0, pendingSaves: 0 };
  for (const c of candidates(w, ore)) {
    const key = `${c.flight.homeCorporationID}:${c.home.stationID}:${c.foreign.stationID}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > 120) break;
    prime(c.flight, c.home, c.route);
    const living = { ...w.population, flights: { [c.flight.flightID]: c.flight } };
    const { reservation, pendingJob } = reserveOrPending(w, c.input, living, START_MS);
    if (reservation || pendingJob) {
      tally.reserved++; if (pendingJob) tally.pendingSaves++;
      const job = pendingJob || w.state.jobs[reservation.jobID];
      for (const spec of [job.routeSpec, job.returnRouteSpec]) {
        const flight = { ...c.flight, freightJobID: job.jobID };
        for (const id of spec.systemIDs) {
          assert.equal(runFlightVerdict(w, flight, spec, id), "run",
            `reserved route (${key}) refused by runFlight in system ${id}`);
        }
      }
      delete w.state.jobs[job.jobID];
    } else {
      tally.refused++;
      const outbound = c.route, inbound = w.planner.buildRouteSpec(c.foreign, c.home);
      const probeFlight = { ...c.flight, freightJobID: "probe" };
      // #605: runFlight's own-high-sec exception is off on pick-up routes (the collectionJobID mark), so
      // reserve being stricter than runFlight is no longer possible: a route refused here must also be one
      // runFlight would refuse -- strict agreement is asserted in both directions again.
      const legal = [outbound, inbound].every(spec => spec && flyable(w, probeFlight,
        { ...spec, collectionJobID: "probe", routeID: `station_collection_probe_${spec.systemIDs[0]}` }));
      assert.equal(legal, false, `route refused at reservation (${key}) though runFlight would fly it`);
    }
    unprime(c.flight);
  }
  console.log(`# collection agreement ${JSON.stringify(tally)}`);
  assert.ok(tally.refused > 0, "the real map has routes through other factions' space (otherwise this test proves nothing)");
});

// Starts `count` paid collections on distinct haulers, each on a route its hauler may fly (reservation + purchase order).
async function startCollections(t, w, count) {
  const ore = w.catalog.PROCUREMENT_INPUT_GOODS.find(good => good.name === "Veldspar");
  const orders = new Map(), started = [], usedFlights = new Set(), usedHomes = new Set();
  const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async (method, args) => {
    if (method === "GetOrder") { const o = orders.get(String(args?.order_id)); return o ? { source: "seed", state: "open", owner_id: 0, row: o } : { state: "gone" }; }
    if (method === "FillOrder") return { price: 1, filled_quantity: 10, vol_remaining: 0, state: "filled" };
    return { buys: [], sells: [] };
  };
  t.after(() => {
    marketDaemonClient.call = original;
    require("../src/services/market/marketProxyService").__testHooks.stopMarketExpiryPollerForTests();
  });
  const exchange = w.port.getStationExchange();
  for (const c of candidates(w, ore)) {
    if (started.length >= count) { unprime(c.flight); break; }
    if (usedFlights.has(c.flight.flightID) || usedHomes.has(c.home.stationID)) continue;
    prime(c.flight, c.home, c.route);
    const inbound = w.planner.buildRouteSpec(c.foreign, c.home);
    const route = { ...c.route, collectionJobID: "x" };
    if (!inbound || !flyable(w, { ...c.flight, freightJobID: "x" }, route)) { unprime(c.flight); continue; }
    const orderID = `70${started.length}`;
    const input = { ...c.input, orderID };
    const living = { ...w.population, flights: { [c.flight.flightID]: c.flight } };
    const { reservation, pendingJob } = reserveOrPending(w, input, living, START_MS);
    // A pending save skips this offer, as the stationTrading stage does; its trade-less job is dropped (reconcile would).
    if (pendingJob) delete w.state.jobs[pendingJob.jobID];
    if (!reservation) { unprime(c.flight); continue; }
    c.flight.routeID = c.flight.__saved.routeID; c.flight.dynamicRouteSpec = c.flight.__saved.dynamicRouteSpec;
    delete c.flight.__saved;
    usedFlights.add(c.flight.flightID); usedHomes.add(c.home.stationID);
    require(root + "livingFactionAccounts").ensureAccount(w.state.procurement, c.employer.corporationID, 1000, START_MS);
    orders.set(orderID, { order_id: orderID, station_id: c.foreign.stationID, type_id: ore.typeID, price: 1, vol_remaining: 10, bid: false });
    const trade = await exchange.buy({ ...input, quantity: reservation.quantity, collection: { jobID: reservation.jobID } });
    started.push({ flight: c.flight, job: w.state.jobs[reservation.jobID], trade });
  }
  return { started, exchange };
}

// Runs passes until every collection settles (or the budget runs out); reports the worst time any collection flight sat
// past its own transition deadline, which is how a flight that fell out of the scheduler shows.
async function drive(w, { started, exchange }, { fullPulse, steps, stepMs }) {
  w.universe.machines.rebuildFlightSchedule(START_MS, "collection-stall-test");
  let nowMs = START_MS, worstOverdueMs = 0, worst = null;
  const runtime = {};
  for (let step = 0; step < steps && !started.every(row => row.trade.status === "settled"); step++) {
    nowMs += stepMs;
    if (!fullPulse) w.state.lastPulseAtMs = nowMs;      // only the stage under test runs below
    w.universe.runPass(runtime, nowMs);
    if (!fullPulse) w.port.stationCollection.reconcile(w.population, nowMs);
    else await new Promise(resolve => setImmediate(resolve));
    await exchange.recover();
    for (const row of started) {
      const { flight, job } = row;
      if (job.status === "in_transit" && flight.freightJobID === job.jobID && !flight.materialized) {
        const overdue = nowMs - Number(flight.nextTransitionAtMs || nowMs);
        if (overdue > worstOverdueMs) { worstOverdueMs = overdue; worst = `${flight.flightID} ${flight.phase} ${flight.lastTransitionReason}`; }
      }
    }
  }
  if (fullPulse) await w.economy.getPulsePromise();
  return { nowMs, worstOverdueMs, worst, scheduler: w.universe.getSchedulerStatus(nowMs) };
}
const describe = (started, run) => `worst overdue ${Math.round(run.worstOverdueMs / 1000)} s (${run.worst}); ` +
  started.map(({ flight, job, trade }) => `${flight.flightID}:${job.status}/${trade.status}/${flight.phase}`).join(" ") +
  `; scheduler ${JSON.stringify({ q: run.scheduler.queueSize, general: run.scheduler.generalQueueSize,
    replacement: run.scheduler.replacementPriorityQueueSize })}`;

test("a collection hauler keeps flying: its flight never drops out of the scheduler across collection reconciles", {
  skip, timeout: 280_000 }, async t => {
  const w = world();
  const set = await startCollections(t, w, 1);
  assert.equal(set.started.length, 1, "a hauler can collect from a public market it is allowed to fly to");
  const run = await drive(w, set, { fullPulse: false, steps: 1000, stepMs: 10_000 });
  assert.ok(run.worstOverdueMs < 5 * 60_000, describe(set.started, run));
  assert.ok(set.started.every(row => row.trade.status === "settled"), describe(set.started, run));
});

test("eight collections at once (the cap) under real economy pulses all keep flying and settle", {
  skip, timeout: 290_000 }, async t => {
  const w = world();
  const set = await startCollections(t, w, 8);
  assert.equal(set.started.length, 8, "eight distinct haulers can each collect from a market they may fly to");
  const run = await drive(w, set, { fullPulse: true, steps: 700, stepMs: 10_000 });
  assert.ok(run.worstOverdueMs < 5 * 60_000, describe(set.started, run));
  assert.ok(set.started.every(row => row.trade.status === "settled"), describe(set.started, run));
});

test("a cross-faction market is refused at reservation before any escrow, with the faction's cash untouched", { skip }, async t => {
  const w = world();
  const ore = w.catalog.PROCUREMENT_INPUT_GOODS.find(good => good.name === "Veldspar");
  const accounts = require(root + "livingFactionAccounts");
  let checked = 0;
  for (const c of candidates(w, ore)) {
    if (c.foreign.factionID === c.employer.factionID) continue;
    const inbound = w.planner.buildRouteSpec(c.foreign, c.home);
    // A public highsec route the OLD rule accepted, through another faction's space.
    if (!inbound || inbound.riskBand !== "highsec") continue;
    prime(c.flight, c.home, c.route);
    const living = { ...w.population, flights: { [c.flight.flightID]: c.flight } };
    accounts.ensureAccount(w.state.procurement, c.employer.corporationID, 1000, START_MS);
    const account = accounts.accountFor(w.state.procurement, c.employer.corporationID);
    const before = { cash: account.cashISK, escrow: account.escrowISK || 0 };
    const notes = {};
    const { reservation } = reserveOrPending(w, c.input, living, START_MS, notes);
    assert.equal(reservation, null, "a cross-faction route its hauler may not fly is not reserved");
    assert.equal(notes.blocker, "TRADING_ROUTE_UNAVAILABLE");
    assert.deepEqual(w.state.jobs, {}, "no job");
    assert.deepEqual(w.state.stationTrades || {}, {}, "no trade");
    assert.equal(c.flight.freightJobID, null, "the hauler is not claimed");
    assert.equal(account.cashISK, before.cash, "cash exactly as before");
    assert.equal(account.escrowISK || 0, before.escrow, "nothing in escrow");
    unprime(c.flight);
    if (++checked >= 15) break;
  }
  assert.ok(checked > 0, "the real map has cross-faction highsec routes (otherwise this test proves nothing)");
});

test("a hauler frozen mid-route is cancelled with the money back, then flies its own route out, docks and returns to normal duty", {
  skip, timeout: 290_000 }, async t => {
  const w = world();
  const set = await startCollections(t, w, 1);
  assert.equal(set.started.length, 1);
  const { flight, job, trade } = set.started[0];
  const accounts = require(root + "livingFactionAccounts");
  const account = accounts.accountFor(w.state.procurement, job.corporationID);
  w.universe.machines.rebuildFlightSchedule(START_MS, "collection-stall-test");
  const { COLLECTION_STALL_MS } = require(root + "livingStationCollection");
  let nowMs = START_MS, frozen = false, unfrozenAt = null;
  const runtime = {};
  const step = async () => {
    nowMs += 10_000;
    w.state.lastPulseAtMs = nowMs;
    w.universe.runPass(runtime, nowMs);
    w.port.stationCollection.reconcile(w.population, nowMs);
    await set.exchange.recover();
  };
  // Fly until the hauler is away from its dock, then freeze it (hand-set: the hung state the Job3 rerun produced).
  for (let i = 0; i < 400 && !(job.status === "in_transit" && flight.phase !== "docked"); i++) await step();
  assert.notEqual(flight.phase, "docked", "the hauler left on its collection trip");
  frozen = true;
  for (let i = 0; i < 400 && job.collectionError !== "COLLECTION_STALLED"; i++) {
    flight.nextTransitionAtMs = nowMs + 3_600_000;
    await step();
  }
  assert.equal(job.collectionError, "COLLECTION_STALLED", "the frozen collection is cancelled at the deadline");
  assert.ok(nowMs - START_MS >= COLLECTION_STALL_MS);
  assert.equal(trade.status, "rejected");
  assert.equal(account.cashISK, 1000, "the money is back exactly");
  assert.equal(account.escrowISK || 0, 0);
  assert.equal(flight.freightJobID, job.jobID, "the hauler still owns its route while it is away");
  // Unfreeze: it flies its own route out, docks, and the job lets go of it.
  flight.nextTransitionAtMs = nowMs; w.universe.machines.rescheduleChangedFlight(flight, nowMs);
  for (let i = 0; i < 1500 && !job.collectionClosed; i++) await step();
  assert.equal(job.collectionClosed, true, `closed (flight ${flight.phase}/${flight.currentSystemID} err ${flight.lastError})`);
  assert.equal(flight.freightJobID, null);
  assert.equal(flight.phase, "docked", "it ended docked, in normal duty");
  assert.equal(account.cashISK, 1000);
});

// BUG 1 (Logistics 2bfb6f4a hypothesis): STARVATION, not a drop. The collection reconcile re-marks every live collection
// flight on every economy pulse, and rescheduleChangedFlight turns an overdue wake into now + 1 s. Each pulse therefore
// sends an overdue collection flight to the BACK of the due queue. While the queue holds a standing backlog (a warp
// pass faces the 64-flight limit, "what falls behind is reported as backlog"), a flight that is re-aged every pulse is
// never reached, while every flight that is not re-marked keeps its place and is.
test("a collection flight that the economy re-marks every pulse is not starved behind a standing backlog", {
  skip, timeout: 290_000 }, async t => {
  const w = world();
  const set = await startCollections(t, w, 1);
  assert.equal(set.started.length, 1);
  const { flight, job } = set.started[0];
  w.universe.machines.rebuildFlightSchedule(START_MS, "collection-stall-test");
  let nowMs = START_MS;
  const runtime = {};
  const step = async () => {
    nowMs += 2_000;                                   // a warp pass: 2 s steps
    w.state.lastPulseAtMs = nowMs;
    w.universe.runPass(runtime, nowMs);
    await set.exchange.recover();
  };
  for (let i = 0; i < 400 && !(job.status === "in_transit" && flight.phase !== "docked"); i++) {
    await step();
    w.port.stationCollection.reconcile(w.population, nowMs);
  }
  assert.notEqual(flight.phase, "docked", "the hauler left on its collection trip");
  // A standing backlog: other virtual flights overdue by 30 s, refilled every pass (more than one pass can serve).
  const pool = Object.values(w.population.flights).filter(f => f !== flight && !f.materialized && !f.freightJobID &&
    !f.missionJourney).slice(0, 220);
  assert.ok(pool.length >= 80, "the real population has enough off-grid flights to build a backlog");
  const fresh = () => `${flight.phase}|${flight.currentSystemID}|${flight.currentNodeIndex}|${flight.virtualTravel?.startedAtMs}`;
  const before = fresh();
  // The collection flight is itself overdue (its leg ended a minute ago), in its natural place in the queue.
  flight.nextTransitionAtMs = nowMs - 60_000;
  w.universe.machines.rebuildFlightSchedule(nowMs, "collection-stall-test");
  let advancedAt = null;
  for (let i = 0; i < 120 && advancedAt === null; i++) {
    nowMs += 2_000;
    for (const other of pool) {                       // refill the backlog with flights overdue since 30 s
      other.nextTransitionAtMs = nowMs - 30_000;
      w.universe.machines.rescheduleChangedFlight(other, nowMs - 30_001);
    }
    w.state.lastPulseAtMs = nowMs;
    if (i % 4 === 0) w.port.stationCollection.reconcile(w.population, nowMs);   // the pulse re-marks the collection flight
    w.universe.runPass(runtime, nowMs);
    if (fresh() !== before) advancedAt = i;
  }
  assert.notEqual(advancedAt, null,
    `the overdue collection flight never advanced in 120 passes behind a backlog (still ${fresh()}, due ${Math.round((nowMs - Number(flight.nextTransitionAtMs)) / 1000)} s ago)`);
});
