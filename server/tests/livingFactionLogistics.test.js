"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics, buildTargets, buildOpportunities, prepareMiningDeposits } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry, defence] = EMPLOYERS;
const nowMs = 100 * 3600000;

function fixture() {
  const rows = new Map();
  const access = { active: () => true, stations: () => [],
    authorize: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID),
    authorizeTransport: (employer, stationID) => employer.factionID === mining.factionID && [10, 20, 30, 40].includes(stationID) };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 100,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, stationID, opportunities) => {
      const best = opportunities.find(row => row.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(5, best.sourceAvailable, best.destinationNeeded),
        cargoVolume: 5, capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null,
  };
  const state = { jobs: {}, metrics: {} }, livingState = { actors: { "haul-pilot": { actorID: "haul-pilot", role: "hauler" } }, flights: {
    haul: { flightID: "haul", homeCorporationID: industry.corporationID, family: "hauler", phase: "docked", stationID: 10, actorIDs: ["haul-pilot"] },
  } };
  let serial = 0, failPersist = false, checkpoints = 0;
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => { checkpoints++; return !failPersist; }, markJob: () => {}, markFlight: () => {},
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2,
    requirements: () => [{ corporationID: defence.corporationID, stationID: 30, typeID: 1, remainingQuantity: 5 }],
  };
  return { pool, rows, access, catalog, routePlanner, state, livingState, services,
    failPersist: value => { failPersist = value; }, checkpoints: () => checkpoints };
}
const deposit = { corporationID: mining.corporationID, stationID: 10, token: "deposit", items: [{ typeID: 1, quantity: 10 }] };

test("a loaded replacement job freezes its waiting pilot identities in the existing target pass", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const pilot = { actorID: "grounded-fetch", flightID: "waiting-wing", factionID: mining.factionID,
    corporationID: defence.corporationID, homeStationID: 30, stockDrawn: false,
    stockGeneration: 2, awaitingStockSinceMs: nowMs - 1000, fitItems: [{ typeID: 1, quantity: 1 }] };
  f.livingState.actors[pilot.actorID] = pilot;
  f.services.resolveFit = actor => actor.fitItems ? { items: actor.fitItems } : null;
  f.services.requirements = () => [];
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0]; assert.ok(job);
  assert.deepEqual(job.fetchWaitingPilots, [{ actorID: pilot.actorID, generation: 2, waitingSinceMs: nowMs - 1000 }]);
  assert.equal(job.destinationStationID, 30);
  assert.equal(job.typeID, 1);
  assert.equal(job.status, "in_transit");
  assert.equal(f.pool.available(mining.factionID, 1, 10), 10 - job.quantity);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
});

test("the empty escorted return cannot reserve another cargo before its trip ends", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const haul = f.livingState.flights.haul;
  haul.shipmentEscort = { returning: true };
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  assert.equal(Object.keys(f.state.jobs).length, 0);
  assert.equal(f.pool.available(mining.factionID, 1, 10), 10);
  delete haul.shipmentEscort;
  await logistics.plan(f.livingState, nowMs + 60000);
  assert.equal(Object.keys(f.state.jobs).length, 1);
  assert.equal(f.pool.available(mining.factionID, 1, 10), 5);
});

test("freight reserve targets use the injected catalog and retain both sides of the keep rule", () => {
  const f = fixture();
  const goods = [
    { typeID: 1, category: "mineral", targetQuantity: 40 },
    { typeID: 2, category: "ore", targetQuantity: 200 },
  ];
  f.catalog.CATEGORY = { ORE: "ore" };
  f.catalog.PROCUREMENT_INPUT_GOODS = [goods[0]];
  f.catalog.getGood = typeID => goods.find(good => good.typeID === typeID);
  f.access.stations = () => [{ corporationID: industry.corporationID, stationID: 20 }];
  f.pool.listBalances = () => [{ factionID: mining.factionID, stationID: 10, typeID: 2, available: 300 }];
  const targets = buildTargets({ ...f, requirements: [] });
  assert.equal(targets.size, 2);
  assert.equal(targets.get(`${mining.factionID}:20:1`).quantity, 100, "station demand above the base reserve");
  assert.equal(targets.get(`${mining.factionID}:20:2`).quantity, 200, "ore discovered in balances retains its base reserve");
});

test("freight candidate filtering shares a territory view and refreshes it after yielding", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const permission = { corporationID: 1, stationID: 2, ownerCorporationID: 3, reason: "approved" };
  f.livingState.corporateTerritories = { rules: { hosting: [permission] }, corporations: [] };
  f.livingState.flights.second = { ...f.livingState.flights.haul, flightID: "second" };
  f.routePlanner.chooseForFlight = () => null;
  let slice = 0, checks = 0;
  const views = [];
  f.services.allowsRoute = (_state, _flight, _route, _world, view) => {
    assert.ok(view, "the repeated caller must supply one shared view");
    checks++; views.push(view);
    assert.equal(view.hosts(1, 2, 3), slice === 1);
    return true;
  };
  await createFactionLogistics(f.services).plan(f.livingState, nowMs, {
    checkpoint: async () => { if (++slice === 2) permission.reason = ""; },
  });
  assert.equal(checks, 2);
  assert.notEqual(views[0], views[1]);
});

test("outpost cargo is unavailable until the hauler arrives and delivery replay does not duplicate it", async () => {
  const f = fixture(); f.pool.credit(deposit);
  let logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0];
  assert.equal(job.status, "in_transit");
  assert.equal(f.pool.available(mining.factionID, 1, 10), 5);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
  // Recreate the coordinator while its persisted job and ledger survive.
  logistics = createFactionLogistics(f.services);
  logistics.reconcile(f.livingState, nowMs + 1);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
  job.status = "delivery_pending";
  logistics.reconcile(f.livingState, nowMs + 2);
  logistics.reconcile(f.livingState, nowMs + 3);
  assert.equal(job.status, "delivered");
  assert.equal(f.pool.available(mining.factionID, 1, 30), 5);
  assert.equal(f.state.metrics.jobsDelivered, 1);
  assert.equal(f.livingState.flights.haul.freightJobID, null);
});

test("a lost transport leaves both destination stock and other haulers short", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0];
  job.status = "lost";
  logistics.reconcile(f.livingState, nowMs + 1);
  assert.equal(f.pool.available(mining.factionID, 1), 5);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
  assert.equal(f.pool.getOperation(job.corporationID, job.jobID).status, "lost");
});

test("an unfenced job cannot take cargo; recovery reserves it once", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const logistics = createFactionLogistics(f.services);
  f.failPersist(true);
  // Stage/item isolation is documented in docs/LIVING-ECONOMY-PERSISTENCE.md.
  await logistics.plan(f.livingState, nowMs);
  assert.equal(f.state.stageFailures.factionFreightPlanning.lastFailure.error, "FACTION_FREIGHT_CHECKPOINT_FAILED");
  assert.equal(f.pool.available(mining.factionID, 1, 10), 10);
  f.failPersist(false);
  logistics.reconcile(f.livingState, nowMs + 1);
  logistics.reconcile(f.livingState, nowMs + 2);
  assert.equal(f.pool.available(mining.factionID, 1, 10), 5);
});

test("a delivery whose final checkpoint fails replays the custody receipt once", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0];
  job.status = "delivery_pending";
  const arrival = structuredClone(job);
  logistics.reconcile(f.livingState, nowMs + 1);
  // Restore the earlier durable job as after a crash between ledger and job writes.
  Object.assign(job, arrival); delete job.factionSettledAtMs;
  logistics.reconcile(f.livingState, nowMs + 2);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 5);
});

test("incoming cargo covers shortages without becoming usable stock", async () => {
  const f = fixture(); f.pool.credit(deposit);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  const targets = buildTargets({ ...f, requirements: f.services.requirements() });
  assert.equal([...targets.values()][0].shortfall, 0);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
});

test("reserve targets count two complete fits per pilot across sister corporations", () => {
  const f = fixture();
  f.livingState.actors = {
    first: { actorID: "first", corporationID: mining.corporationID, homeStationID: 30,
      stockDrawn: true, fitItems: [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }] },
    second: { actorID: "second", corporationID: defence.corporationID, homeStationID: 30,
      stockDrawn: true, fitItems: [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 4 }] },
    grounded: { actorID: "grounded", corporationID: defence.corporationID, homeStationID: 40,
      stockDrawn: false, fitItems: [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 4 }] },
  };
  const targets = buildTargets({ ...f, requirements: [], resolveFit: actor => ({ items: actor.fitItems }) });
  assert.equal(targets.get(`${mining.factionID}:30:1`).quantity, 4);
  assert.equal(targets.get(`${mining.factionID}:30:2`).quantity, 6);
  assert.equal(targets.get(`${mining.factionID}:30:3`).quantity, 8);
  assert.equal(targets.get(`${mining.factionID}:40:1`).quantity, 3);
  assert.equal(targets.get(`${mining.factionID}:40:3`).quantity, 12);
});

test("a 5,000-pilot planning pass reuses issued manifests instead of validating every doctrine", () => {
  const f = fixture(); let resolutions = 0, reads = 0;
  f.livingState.actors = Object.fromEntries(Array.from({ length: 5000 }, (_, index) => {
    const actorID = `pilot-${index}`;
    return [actorID, { actorID, corporationID: defence.corporationID,
      homeStationID: 30, shipTypeID: 1, doctrineID: "test", stockDrawn: true,
      stockReservationID: `${actorID}:0:test` }];
  }));
  f.pool.getOperation = () => { reads++; return { status: "issued", shipTypeID: 1,
    items: [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }] }; };
  const targets = buildTargets({ ...f, requirements: [], resolveFit: () => { resolutions++; return null; } });
  assert.equal(reads, 5000);
  assert.equal(resolutions, 0);
  assert.equal(targets.get(`${mining.factionID}:30:1`).quantity, 10000);
  assert.equal(targets.get(`${mining.factionID}:30:2`).quantity, 30000);
});

test("higher shortfalls and recent hull losses raise destination priority; losses expire", () => {
  const f = fixture();
  f.pool.credit({ ...deposit, quantity: 100 });
  const targets = new Map([30, 40].map(stationID => [`${mining.factionID}:${stationID}:1`, {
    factionID: mining.factionID, corporationID: defence.corporationID, stationID, typeID: 1,
    quantity: 10, shortfall: stationID === 30 ? 10 : 5,
  }]));
  assert.equal(buildOpportunities({ ...f, targets, nowMs })[0].destinationStation.stationID, 30);
  f.rows.set(`/factionBaseLossesByID/${mining.factionID}:40`, { buckets: { 100: 48 } });
  assert.equal(buildOpportunities({ ...f, targets, nowMs })[0].destinationStation.stationID, 40);
  assert.equal(buildOpportunities({ ...f, targets, nowMs: nowMs + 24 * 3600000 })[0].destinationStation.stationID, 30);
});

test("new mining deposits remain raw; a previously partial refinery receipt keeps its identity", () => {
  const state = { miningDeposits: {
    fresh: { status: "pending", corporationID: mining.corporationID },
    partial: { status: "pending", corporationID: mining.corporationID, creditedTypeIDs: [1] },
  } };
  prepareMiningDeposits(state, {});
  assert.equal(state.miningDeposits.fresh.creditRawOre, true);
  assert.equal(state.miningDeposits.partial.creditRawOre, undefined);
});


test("a bad freight receipt leaves its item pending while a healthy haul delivers and replays once", () => {
  const f = fixture(), warnings = [];
  f.pool.credit(deposit);
  const good = { jobID: 'good-haul', factionLogistics: true, status: 'delivery_pending',
    corporationID: industry.corporationID, factionID: industry.factionID, assignedFlightID: 'haul',
    sourceStationID: 10, destinationStationID: 30, typeID: 1, quantity: 5 };
  f.pool.transfer({ corporationID: good.corporationID, token: good.jobID, stationID: 10,
    destinationStationID: 30, items: [{ typeID: 1, quantity: 5 }] });
  f.state.jobs = { bad: { ...good, jobID: 'missing-receipt', quantity: 1 }, good };
  f.services.reportFailure = (...row) => warnings.push(row);
  const logistics = createFactionLogistics(f.services);
  logistics.reconcile(f.livingState, nowMs);
  logistics.reconcile(f.livingState, nowMs + 1);
  assert.equal(f.state.jobs.bad.status, 'delivery_pending');
  assert.equal(good.status, 'delivered');
  assert.equal(f.pool.available(mining.factionID, 1, 10), 5);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 5);
  assert.equal(f.state.metrics.jobsDelivered, 1);
  assert.ok(warnings.every(row => row[0] === 'freightSettlement' && row[1].jobID === 'missing-receipt'));
});

// b25 (R3 arm 1, 15 Nov 2026: LEF-000748 logged STALLED on a disk stall): with the runtime's
// checkpointOrThrow, a checkpoint whose fence only timed out throws a pending-typed error.
// failItem skips it, so the job is not STALLED and the next pass runs the step again; the
// stock settles once. The stand-in below throws what checkpointOrThrow throws when
// persistState's fence is pending (pendingError with timedOut).
function pendingCheckpoint(f) {
  const control = { pendingNext: false };
  f.services.checkpointOrThrow = (ms, options, failedMessage) => {
    if (control.pendingNext) {
      control.pendingNext = false;
      throw Object.assign(new Error(failedMessage.replace(/_FAILED$/, "_PENDING")), { pending: true, busy: true, timedOut: true });
    }
    if (!f.services.persist(ms, options)) throw new Error(failedMessage);
  };
  return control;
}

test("b25: a timed-out delivery checkpoint is pending, not STALLED; the next pass settles once", async () => {
  const f = fixture(); f.pool.credit(deposit);
  const control = pendingCheckpoint(f);
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0];
  job.status = "delivery_pending";
  control.pendingNext = true;
  logistics.reconcile(f.livingState, nowMs + 1);
  assert.equal(f.state.stageFailures?.freightSettlement, undefined, "no STALLED diagnostic");
  assert.equal(job.status, "delivery_pending");
  assert.equal(job.factionSettledAtMs, undefined);
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0, "the stock waits for the save");
  logistics.reconcile(f.livingState, nowMs + 2);
  assert.equal(job.status, "delivered");
  const delivered = f.pool.available(mining.factionID, 1, 30);
  assert.equal(delivered, job.quantity, "settled");
  logistics.reconcile(f.livingState, nowMs + 3);
  assert.equal(f.pool.available(mining.factionID, 1, 30), delivered, "not twice");
});

test("b25: a REAL checkpoint failure through checkpointOrThrow is still STALLED", async () => {
  const f = fixture(); f.pool.credit(deposit);
  pendingCheckpoint(f);
  const logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const job = Object.values(f.state.jobs)[0];
  job.status = "delivery_pending";
  f.failPersist(true);
  logistics.reconcile(f.livingState, nowMs + 1);
  assert.equal(f.state.stageFailures.freightSettlement.lastFailure.error, "FACTION_FREIGHT_CHECKPOINT_FAILED");
  assert.equal(f.pool.available(mining.factionID, 1, 30), 0);
});

test("101 FA-3: freight's spare-fit demand follows the reserve-depth setting", () => {
  const config = require("../src/config");
  const saved = config.livingUniverseCorporationStockReserveDepth;
  const f = fixture();
  f.livingState.actors = {
    flying: { actorID: "flying", corporationID: mining.corporationID, homeStationID: 30,
      stockDrawn: true, fitItems: [{ typeID: 1, quantity: 3 }] },
    grounded: { actorID: "grounded", corporationID: mining.corporationID, homeStationID: 40,
      stockDrawn: false, fitItems: [{ typeID: 1, quantity: 3 }] },
  };
  try {
    for (const depth of [0, 5]) {
      config.livingUniverseCorporationStockReserveDepth = depth;
      const targets = buildTargets({ ...f, requirements: [], resolveFit: actor => ({ items: actor.fitItems }) });
      const flying = targets.get(`${mining.factionID}:30:1`);
      assert.equal(flying?.quantity || 0, 3 * depth, `flying pilot, depth ${depth}`);
      assert.equal(flying?.spareFitQuantity || 0, 3 * depth, `spare keep, depth ${depth}`);
      assert.equal(targets.get(`${mining.factionID}:40:1`).quantity, 3 * depth + 3, `grounded pilot, depth ${depth}`);
    }
    // A mining pilot's spare sets, and a flying pilot whose drone bay is short two drones.
    const issue = { corporationID: mining.corporationID, stationID: 20, token: "drone-pilot:0:combat",
      actorID: "drone-pilot", shipTypeID: 1, items: [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }] };
    f.pool.credit({ corporationID: issue.corporationID, stationID: 20, token: "drone-stock", items: issue.items });
    f.pool.reserve(issue); f.pool.issue(issue);
    f.livingState.actors = {
      miner: { actorID: "miner", corporationID: mining.corporationID, homeStationID: 30, stockDrawn: true,
        shipTypeID: 1, miningFits: { ore: { shipTypeID: 1, doctrineID: "ore" } }, fitItems: [{ typeID: 3, quantity: 4 }] },
      drones: { actorID: "drone-pilot", corporationID: mining.corporationID, homeStationID: 20, stockDrawn: true,
        shipTypeID: 1, doctrineID: "combat", stockReservationID: issue.token, droneBay: [{ typeID: 2, quantity: 5 }] },
    };
    for (const depth of [0, 5]) {
      config.livingUniverseCorporationStockReserveDepth = depth;
      const targets = buildTargets({ ...f, requirements: [], resolveFit: actor => ({ items: actor.fitItems }) });
      assert.equal(targets.get(`${mining.factionID}:30:3`)?.quantity || 0, 4 * depth, `mining pilot, depth ${depth}`);
      const drone = targets.get(`${mining.factionID}:20:2`);
      assert.equal(drone.quantity, 2 + 5 * depth, `short drone bay, depth ${depth}`);
      assert.equal(drone.spareFitQuantity, 5 * depth, `drone spare keep, depth ${depth}`);
    }
  } finally { config.livingUniverseCorporationStockReserveDepth = saved; }
});
