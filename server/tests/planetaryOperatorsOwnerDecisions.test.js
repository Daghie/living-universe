"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
// #260 owner decisions of 4 Oct 2026, one test (or more) per decision.
const { createPlanetaryOperators } = require("../src/_secondary/planetaryOperators");
const runtime = require("../src/_secondary/planetaryOperators/runtime");
const freight = require("../src/_secondary/planetaryOperators/freight");
const { hubSurplus } = require("../src/_secondary/planetaryOperators/surplus");
const { DEFAULTS, resolveConfig } = require("../src/_secondary/planetaryOperators/config");
const { recipeNeeds, hubTargets } = require("../src/_secondary/planetaryOperators/reserves");
const { defaultCatalog } = require("../src/_secondary/planetaryOperators/catalog");
const { HOUR_MS } = require("../src/_secondary/planetaryOperators/accrual");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry] = EMPLOYERS;
const F = mining.factionID;
const catalog = defaultCatalog();
const WATER = catalog.byName("Water"), NANITES = catalog.byName("Nanites");
const MIN = 60_000;

function store(authorize = (employer, station) => employer.factionID === F && [10, 20, 30].includes(station)) {
  const cache = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  return createFactionResources({
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([k]) => k.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([k, v]) => [k.slice(id.length + 1), copy(v)])) : null;
    },
    write: (id, value) => { cache.set(id, copy(value)); return true; },
    remove: id => { cache.delete(id); return true; }, flush() {}, authorize,
  });
}

function lane(pool, { planetID = 4001, laneIndex = 0, product = WATER, hours = 1, berthStationID = 77 } = {}) {
  const { laneID } = pool.planetary.upsertLane({ factionID: F, planetID, lane: laneIndex, planetTypeID: 11, systemID: 3001,
    berthStationID, typeID: product.typeID, operatorKey: `allocation:${F}:shuttle:0`, staffed: true, capUnits: 100000 }, 0);
  pool.planetary.accrue(laneID, hours * HOUR_MS, { unitsPerHour: 6000, p0Cost: product.p0Cost, maxWindowMs: 30 * 24 * HOUR_MS, staffed: true });
  return laneID;
}

const catalogStub = { getStation: stationID => ({ stationID, systemID: stationID }),
  getGood: typeID => ({ typeID, name: `good-${typeID}`, priceAnchor: 1, volume: 1 }) };
const routes = { buildRouteSpec: (a, b) => ({ routeID: `${a.stationID}-${b.stationID}`, systemIDs: [a.systemID, b.systemID] }),
  getEstimatedTravelMinutes: () => 5 };
const access = { authorize: (employer, stationID) => employer.factionID === F && [10, 20, 30].includes(stationID) };
access.authorizeTransport = access.authorize;
const hubOf = () => ({ corporationID: industry.corporationID, stationID: 20 });

// Three standalone shuttle packs, the network wing's shuttle and a miner.
function population() {
  const flights = {}, actors = {};
  for (const [id, key] of [["s0", "shuttle:0"], ["s1", "shuttle:1"], ["s2", "shuttle:2"], ["net", "shuttle:mixed:0"], ["mine", "miner:0"]]) {
    flights[id] = { flightID: id, homeFactionID: F, homeCorporationID: industry.corporationID, routeID: `route-${id}`,
      phase: "travelling", coverageRole: key.startsWith("miner") ? "miner" : "shuttle",
      coverage: { key: `allocation:${F}:${key}` }, actorIDs: [`${id}-pilot`] };
    actors[`${id}-pilot`] = { actorID: `${id}-pilot`, role: key.startsWith("miner") ? "miner" : "shuttle" };
  }
  return { flights, actors };
}

test("decision 1: two operators per faction keep flying their courier routes while planets run in the background", () => {
  const pool = store(), living = population(), before = structuredClone(living);
  const svc = createPlanetaryOperators({ catalog, holdings: () => pool.planetary, factions: () => [F],
    candidates: () => ({ planets: [{ planetID: 1, typeID: 11, systemID: 1, berthStationID: 77 },
      { planetID: 2, typeID: 2016, systemID: 1, berthStationID: 77 }], hubStationID: 20 }),
    staffing: runtime.staffing, employer: owners.getEmployer });
  svc.pass({ livingState: living, nowMs: 0 });
  svc.pass({ livingState: living, nowMs: 2 * HOUR_MS });
  const { plan } = svc.report(F);
  assert.equal(plan.operators.length, 2);
  assert.equal(DEFAULTS.operatorsPerFaction, 2);
  // Nothing about the pilots' flights, routes or roles changed: the planet work is abstract.
  assert.deepEqual(living, before);
  assert.ok(pool.planetary.listLanes().some(row => row.produced > 0), "the lanes produced in the background");
});

test("decision 2: the accepted tuning is the default", () => {
  const config = resolveConfig();
  assert.equal(config.planetsPerOperator, 5);
  assert.equal(config.burstFraction, 0.5);
  assert.equal(config.laneStorageM3, 1000);
  assert.equal(config.reserveRuns, 10);
  assert.equal(config.laneAccrualIntervalMs, 10 * MIN);
  assert.equal(config.maxPickupOffersPerPass, 2);
  assert.equal(config.maxActivePickups, 24);
  assert.equal(config.nearbyJumps, 2);
  // Reserves are sized for ten recipe runs: Nanites are 4 per Nanite Repair Paste run.
  assert.equal(recipeNeeds(catalog, { runsCovered: config.reserveRuns }).get(NANITES.typeID), 40);
  assert.deepEqual(recipeNeeds(catalog), recipeNeeds(catalog, { runsCovered: config.reserveRuns }));
  assert.throws(() => resolveConfig({ hubSurplusCapFactor: 0.5 }), /hubSurplusCapFactor/);
});

test("decision 3: goods above the reserve also go to the hub, up to the larger surplus cap, after the reserve", () => {
  const config = resolveConfig();
  // Nanites: 40 recipe need -> reserve 60 (+50 %), surplus cap 180 (3 x the reserve).
  assert.deepEqual(hubTargets(40, config), { reserve: 60, surplusCap: 180 });
  const pool = store();
  lane(pool, { product: NANITES, hours: 200 }); // 500 Nanites on the planet
  const state = { jobs: {}, metrics: {} };
  const args = { pool, access, catalog: catalogStub, routePlanner: routes, requirements: [], state, hubOf };
  // An empty hub: the reserve comes first.
  let [row] = freight.opportunities(args);
  assert.equal(row.destinationStation.stationID, 20);
  assert.equal(row.hubTier, "reserve"); assert.equal(row.destinationNeeded, 60); assert.equal(row.score, 1);
  // The reserve is held: the planet's goods above it still go to the hub, as surplus.
  pool.credit({ corporationID: industry.corporationID, stationID: 20, token: "reserve-held",
    items: [{ typeID: NANITES.typeID, quantity: 60 }] });
  [row] = freight.opportunities(args);
  assert.equal(row.hubTier, "surplus"); assert.equal(row.destinationNeeded, 120); assert.ok(row.score < 1);
  // Surplus already flying there counts against the cap.
  state.jobs.inbound = { factionLogistics: true, status: "in_transit", destinationStationID: 20, typeID: NANITES.typeID, quantity: 100 };
  [row] = freight.opportunities(args);
  assert.equal(row.destinationNeeded, 20);
  // At the cap nothing more is hauled; the planet keeps the rest until its own cap.
  delete state.jobs.inbound;
  pool.credit({ corporationID: industry.corporationID, stationID: 20, token: "surplus-held",
    items: [{ typeID: NANITES.typeID, quantity: 120 }] });
  assert.deepEqual(freight.opportunities(args), []);
  assert.equal(state.metrics.planetaryPickupNoDestination, 1);
});

test("decision 3 seam: the hub's PI stock above its reserve is what a market trader (#255) may request", () => {
  const pool = store(), config = resolveConfig();
  const needs = recipeNeeds(catalog, { runsCovered: config.reserveRuns });
  pool.credit({ corporationID: industry.corporationID, stationID: 20, token: "hub-stock",
    items: [{ typeID: NANITES.typeID, quantity: 150 }] });
  const result = hubSurplus({ pool, hub: hubOf, catalog, needs, config, factionID: F });
  assert.equal(result.available, true); assert.equal(result.hubStationID, 20);
  const nanites = result.rows.find(row => row.typeID === NANITES.typeID);
  assert.deepEqual(nanites, { factionID: F, typeID: NANITES.typeID, name: "Nanites", hubStationID: 20,
    hubCorporationID: industry.corporationID, held: 150, reserveTarget: 60, surplusCap: 180, transferable: 90 });
  assert.ok(result.rows.filter(row => row.typeID !== NANITES.typeID).every(row => row.transferable === 0));
  assert.equal(hubSurplus({ pool, hub: () => null, catalog, needs, config, factionID: F }).reason, "PI_NO_HUB");
  // The default runtime exposes the same read once a pulse handed it a ledger.
  const fresh = runtime.createDefault({ factions: () => [], candidates: () => ({ planets: [] }), hubOf });
  assert.equal(fresh.hubSurplus(F).reason, "PI_LEDGER_UNAVAILABLE");
  fresh.pass({ ledger: { factionResources: pool }, livingState: { flights: {} }, nowMs: 0 });
  assert.equal(fresh.hubSurplus(F).rows.find(row => row.typeID === NANITES.typeID).transferable, 90);
});

test("decision 4: pirate operators also use planets along their lowsec corridors, after home and before nearby", () => {
  const pirate = owners.EMPLOYERS.find(row => row.pirate);
  // Home 1 -- 2 -- 3 -- 4 -- 5 -- 6 -- 7 ; corridor systems 4 and 9 (9 is off the map's graph).
  const graph = new Map([[1, [2]], [2, [1, 3]], [3, [2, 4]], [4, [3, 5]], [5, [4, 6]], [6, [5, 7]], [7, [6]], [9, []]]);
  const world = {
    getStationsForSystem: id => [{ stationID: 800 + id }],
    getCelestialsForSystem: id => [{ itemID: id * 10, typeID: 11, groupID: 7 }],
  };
  const asked = [];
  const corridors = (factionID, _world, limit) => { asked.push([factionID, limit]); return [9, 4, 1]; };
  const candidates = runtime.createWorldCandidates({ world, config: {}, corridors,
    authority: () => ({ graph, permits: () => false }) });
  const living = { corporateTerritories: { corporations: [{ corporationID: pirate.corporationID, factionID: pirate.factionID,
    operationalHQStationID: 801, pirateTerritory: { claimedSystemIDs: [1] }, bases: [{ systemID: 1 }] }] } };
  const result = candidates(pirate.factionID, living);
  assert.deepEqual(asked, [[pirate.factionID, DEFAULTS.maxCorridorSystems]]);
  const bySystem = new Map(result.planets.map(row => [row.systemID, row]));
  // Home first; corridor systems next (home system 1 stays home); then the nearby ring around both.
  assert.deepEqual(result.planets.map(row => row.systemID), [1, 4, 9, 2, 3, 5, 6]);
  assert.deepEqual([4, 9].map(id => [bySystem.get(id).corridor, bySystem.get(id).outsideTerritory]), [[true, false], [true, false]]);
  assert.equal(bySystem.get(1).corridor, undefined);
  assert.ok([2, 3, 5, 6].every(id => bySystem.get(id).outsideTerritory && !bySystem.get(id).corridor));
  assert.ok(!bySystem.has(7), "three jumps from home and corridor is out of reach");
  // An empire faction never reads pirate corridors.
  asked.length = 0;
  const empire = runtime.createWorldCandidates({ world, config: {}, corridors,
    authority: () => ({ graph, permits: () => true }) })(F, { corporateTerritories: { corporations: [{
      corporationID: industry.corporationID, factionID: F, operationalHQStationID: 801, bases: [{ systemID: 1, operatingSystemIDs: [1] }] }] } });
  assert.deepEqual(asked, []);
  assert.ok(empire.planets.every(row => !row.corridor));
});

test("decision 4: the corridor list is the faction's admitted lowsec systems, nearest the pirate home first, bounded", () => {
  const authority = { corridors: [
    { pirateFactionID: 500011, admitted: [{ systemID: 30, pirateJumps: 3 }, { systemID: 31, pirateJumps: 1 }] },
    { pirateFactionID: 500011, admitted: [{ systemID: 30, pirateJumps: 2 }, { systemID: 32, pirateJumps: 2 }] },
    { pirateFactionID: 500010, admitted: [{ systemID: 40, pirateJumps: 0 }] },
  ] };
  assert.deepEqual(runtime.corridorSystems(500011, null, 10, authority), [31, 30, 32]);
  assert.deepEqual(runtime.corridorSystems(500011, null, 2, authority), [31, 30]);
  assert.deepEqual(runtime.corridorSystems(500012, null, 10, authority), []);
});

test("decision 4: a corridor planet supplies what the pirate home lacks before any planet outside territory", () => {
  const { selectPlanets } = require("../src/_secondary/planetaryOperators/selection");
  const needs = new Map([[WATER.typeID, 10], [catalog.byName("Reactive Metals").typeID, 10]]);
  const picked = selectPlanets({ catalog, needs, maxPlanets: 10, candidates: [
    { planetID: 1, typeID: 11 },
    { planetID: 3, typeID: 2015, outsideTerritory: true, jumps: 1 },
    { planetID: 2, typeID: 2015, corridor: true },
  ] });
  assert.deepEqual(picked.planets.map(row => row.planetID), [1, 2]);
  assert.deepEqual(picked.missingNames, []);
});

// A faction logistics harness over the real planner, as the service test builds it.
function logisticsHarness(pool, { flights, requests }) {
  const { createFactionLogistics } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
  const defence = EMPLOYERS[2];
  const state = { jobs: {}, metrics: {} };
  const failures = [];
  const actors = Object.fromEntries(flights.map(id => [`${id}-pilot`, { actorID: `${id}-pilot`, role: "hauler",
    flightID: id, stockDrawn: true, stockReservationID: `issue-${id}` }]));
  const livingState = { actors, flights: Object.fromEntries(flights.map(id => [id, { flightID: id,
    homeCorporationID: industry.corporationID, family: "hauler", phase: "docked", stationID: 20, actorIDs: [`${id}-pilot`],
    nextTransitionAtMs: 0 }])) };
  let serial = 0;
  const routePlanner = { ...routes, chooseForFlight: () => null, chooseRepositionForFlight: () => null };
  const logistics = createFactionLogistics({ catalog: { ...catalogStub, PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 0,
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }) }, routePlanner,
    getLedger: () => ({ factionResources: pool, factionAccess: { ...access, active: () => true, stations: () => [] } }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: flight => flight.stationID,
    getFlightLogisticsProfile: () => ({ capacityM3: 1000, maximumCargoValueISK: 1e12, logisticsClass: "bulk" }),
    assignRoute: () => { throw Error("a planet trip never flies a gate or station route"); }, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 2,
    requirements: () => requests.map(row => ({ demandKind: "production_input", corporationID: defence.corporationID,
      stationID: 20, typeID: NANITES.typeID, ...row })),
    reportFailure: (stage, item, error) => failures.push({ stage, message: error.message }) });
  return { logistics, state, livingState, defence, failures };
}

test("decision 5: a planet collected at its own station needs a timed trip to the planet and back before unloading", async () => {
  const pool = store(), laneID = lane(pool, { product: NANITES, hours: 10, berthStationID: 20 }); // 25 Nanites
  const trip = resolveConfig().hubPlanetTripMs;
  const h = logisticsHarness(pool, { flights: ["h1", "h2"], requests: [{ remainingQuantity: 10 }] });
  const T0 = 20 * HOUR_MS;
  assert.equal(await h.logistics.plan(h.livingState, T0), 1);
  const [job] = Object.values(h.state.jobs);
  assert.equal(job.status, "planet_trip"); assert.equal(job.planetTrip.returnAtMs, T0 + trip);
  assert.equal(job.sourceStationID, 20); assert.equal(job.destinationStationID, 20); assert.equal(job.quantity, 10);
  assert.equal(h.livingState.flights[job.assignedFlightID].freightJobID, job.jobID);
  assert.ok(h.livingState.flights[job.assignedFlightID].nextTransitionAtMs >= T0 + trip, "held docked for the trip");
  // No instant collection: nothing has left the planet and no custody exists during the trip.
  assert.equal(pool.planetary.getLane(laneID).available, 25);
  assert.equal(pool.getOperation(h.defence.corporationID, job.jobID), null);
  // The goods on their way count as inbound: the second docked hauler is not sent for the same need.
  assert.equal(await h.logistics.plan(h.livingState, T0 + MIN), 0);
  h.logistics.reconcile(h.livingState, T0 + trip - 1);
  assert.equal(job.status, "planet_trip");
  assert.equal(pool.available(F, NANITES.typeID, 20), 0);
  // Back from the planet: picked up, then unloaded at the station, both receipted.
  h.logistics.reconcile(h.livingState, T0 + trip);
  assert.equal(job.status, "delivered");
  assert.equal(pool.available(F, NANITES.typeID, 20), 10);
  assert.equal(pool.planetary.getLane(laneID).available, 15);
  assert.equal(pool.planetary.getLane(laneID).inTransit, 0);
  assert.equal(pool.getOperation(h.defence.corporationID, job.jobID).status, "delivered");
  assert.ok(pool.planetary.listReceipts(F).some(row => row.kind === "planetary-pickup" && row.token === job.jobID));
  assert.equal(h.livingState.flights[job.assignedFlightID].freightJobID, null);
  h.logistics.reconcile(h.livingState, T0 + trip + MIN);
  assert.equal(pool.available(F, NANITES.typeID, 20) + pool.planetary.getLane(laneID).available, 25, "conserved, credited once");
});

test("decision 5: a trip that finds the planet emptied takes only what is there, or closes with nothing moved", async () => {
  for (const left of [4, 0]) {
    const pool = store(), laneID = lane(pool, { product: NANITES, hours: 10, berthStationID: 20 }); // 25 Nanites
    const h = logisticsHarness(pool, { flights: ["h1"], requests: [{ remainingQuantity: 10 }] });
    await h.logistics.plan(h.livingState, 0);
    const [job] = Object.values(h.state.jobs);
    const requestedVolume = job.cargoVolume;
    // Another pickup drains the planet while the hauler is away.
    pool.haulPlanetary({ corporationID: h.defence.corporationID, token: `other-${left}`, planetID: 4001, stationID: 20,
      destinationStationID: 30, items: [{ typeID: NANITES.typeID, quantity: 25 - left }], nowMs: MIN });
    h.logistics.reconcile(h.livingState, HOUR_MS);
    assert.equal(job.status, left ? "delivered" : "cancelled");
    if (left) assert.equal(job.cargoVolume, requestedVolume * left / 10, "clamped cargo has its real volume");
    assert.equal(pool.available(F, NANITES.typeID, 20), left);
    assert.equal(pool.planetary.getLane(laneID).available, 0);
    assert.equal(pool.planetary.getLane(laneID).inTransit, 25 - left, "only the other pickup is still in a hold");
    assert.deepEqual(h.failures, [], "closing an empty pickup must not fall through to missing-custody settlement");
  }
});

test("decision 6: undelivered planet goods become pickup-station stock and every unit stays accounted for", () => {
  const pool = store();
  const { laneID } = pool.planetary.upsertLane({ factionID: F, planetID: 4001, lane: 0, planetTypeID: 11, systemID: 3001,
    berthStationID: 77, typeID: WATER.typeID, operatorKey: "op", staffed: true, capUnits: 40 }, 0);
  const rates = { unitsPerHour: 6000, p0Cost: WATER.p0Cost, maxWindowMs: 30 * 24 * HOUR_MS, staffed: true };
  pool.planetary.accrue(laneID, HOUR_MS, rates); // 40, at cap
  const job = { corporationID: industry.corporationID, token: "split", planetID: 4001, stationID: 77, destinationStationID: 20,
    items: [{ typeID: WATER.typeID, quantity: 40 }], nowMs: HOUR_MS };
  pool.haulPlanetary(job);
  // The planet refills to its cap while the hauler is out.
  pool.planetary.accrue(laneID, 2 * HOUR_MS, rates);
  const portion = (id, quantity, disposition) => ({ ...job, originalItems: job.items, portionID: id,
    items: [{ typeID: WATER.typeID, quantity }], disposition, nowMs: 2 * HOUR_MS,
    arrivedStationID: disposition === "returned" ? 77 : disposition === "delivered" ? 20 : 0 });
  pool.settleTransferPortion(portion("lost", 5, "lost"));
  pool.settleTransferPortion(portion("delivered", 10, "delivered"));
  pool.settleTransferPortion(portion("returned", 25, "returned"));
  // Held for an hour at the pickup station, then unloaded there; never back onto the planet.
  assert.equal(pool.planetary.getLane(laneID).inTransit, 0);
  assert.equal(pool.available(F, WATER.typeID, 77), 0);
  assert.equal(pool.releaseTransferPortion({ ...portion("returned", 25, "returned"), nowMs: 3 * HOUR_MS }).success, true);
  assert.equal(pool.releaseTransferPortion({ ...portion("returned", 25, "returned"), nowMs: 3 * HOUR_MS }).replayed, true);
  const row = pool.planetary.getLane(laneID);
  assert.equal(row.available, 40, "the planet holds only what it made since, within its cap");
  assert.ok(row.available <= row.capUnits);
  assert.equal(row.undelivered, 25);
  assert.equal(pool.available(F, WATER.typeID, 77), 25);
  assert.equal(pool.available(F, WATER.typeID, 20), 10);
  // Conservation: made = on the planet + in holds + at stations + lost.
  assert.equal(row.produced, 80);
  assert.equal(row.available + row.inTransit + pool.available(F, WATER.typeID) + 5, 80);
  assert.ok(pool.planetary.listReceipts(F).some(receipt => receipt.kind === "planetary-pickup-unloaded-at-berth" &&
    receipt.quantity === 25 && receipt.stationID === 77));
  // A cancelled pickup is unloaded at the pickup station too, exactly once.
  const cancel = { ...job, token: "cancel", items: [{ typeID: WATER.typeID, quantity: 15 }], nowMs: 3 * HOUR_MS };
  pool.haulPlanetary(cancel);
  pool.cancelTransfer(cancel); pool.cancelTransfer(cancel);
  assert.equal(pool.planetary.getLane(laneID).available, 25);
  assert.equal(pool.available(F, WATER.typeID, 77), 40);
  assert.equal(pool.planetary.getLane(laneID).available + pool.available(F, WATER.typeID) + 5, 80);
});

test("decision 5: a trip marked as returning by crew recovery still ends at its return time and holds no custody before", () => {
  const planetTrip = require("../src/_secondary/planetaryOperators/planetTrip");
  const pool = store();
  lane(pool, { product: NANITES, hours: 10, berthStationID: 20 });
  const checkpoints = [];
  const job = { jobID: "t", status: "return_pending", sourceReservationStatus: "pending", factionID: F, planetID: 4001,
    typeID: NANITES.typeID, sourceStationID: 20, quantity: 40, planetTrip: { returnAtMs: 100 } };
  const args = { pool, nowMs: 99, checkpoint: (row, at) => checkpoints.push(at) };
  assert.equal(planetTrip.arrive(job, args), false);
  assert.equal(planetTrip.arrive(job, { ...args, nowMs: 100 }), true);
  assert.equal(job.status, "reserving"); assert.equal(job.quantity, 25, "clamped to what the planet holds");
  assert.deepEqual(checkpoints, [100]);
  // After the reservation the ordinary path owns the job.
  const applied = { ...job, status: "return_pending", sourceReservationStatus: "applied" };
  assert.equal(planetTrip.arrive(applied, { ...args, nowMs: 100 }), true);
  assert.equal(applied.status, "return_pending");
  assert.equal(planetTrip.tripQuantity({ sourceAvailable: 50, destinationNeeded: 40, good: { volume: 2 }, sourceUnitPrice: 1 },
    { capacityM3: 50, maximumCargoValueISK: 1e9 }), 22);
});

test("the default #255 seam uses the current pulse's world and forgets a replaced world", () => {
  const pool = store();
  pool.credit({ corporationID: industry.corporationID, stationID: 20, token: "current-hub-stock",
    items: [{ typeID: NANITES.typeID, quantity: 150 }] });
  const svc = runtime.createDefault({ factions: () => [] });
  const living = { flights: {}, corporateTerritories: { corporations: [{ corporationID: industry.corporationID,
    factionID: F, operationalHQStationID: 20, bases: [] }] } };
  svc.pass({ ledger: { factionResources: pool }, livingState: living, nowMs: 0 });
  assert.equal(svc.hubSurplus(F).available, true);
  assert.equal(svc.hubSurplus(F).rows.find(row => row.typeID === NANITES.typeID).transferable, 90);
  living.corporateTerritories.corporations[0].operationalHQStationID = 30;
  assert.equal(svc.hubSurplus(F).hubStationID, 30, "in-place authority changes must be visible");
  svc.pass({ ledger: { factionResources: pool }, livingState: { flights: {} }, nowMs: 1 });
  assert.equal(svc.hubSurplus(F).reason, "PI_NO_HUB", "a replacement world must not retain the old authority");
});

test("hub trips do not assign recovering or unissued haulers", async () => {
  for (const reason of ["hold", "recovery", "unissued"]) {
    const pool = store();
    lane(pool, { product: NANITES, hours: 10, berthStationID: 20 });
    const h = logisticsHarness(pool, { flights: ["h1"], requests: [{ remainingQuantity: 10 }] });
    if (reason === "hold") h.livingState.flights.h1.capsuleerTaskHold = { holdUntilMs: HOUR_MS };
    if (reason === "recovery") h.livingState.actors["h1-pilot"].capsuleerRecovery = { phase: "clone" };
    if (reason === "unissued") h.livingState.actors["h1-pilot"].stockDrawn = false;
    assert.equal(await h.logistics.plan(h.livingState, 0), 0, reason);
    assert.deepEqual(h.state.jobs, {}, "a hauler without a working issued hull cannot make a trip");
  }
});

test("an unreserved hub trip with an unavailable crew closes without collecting or losing planet stock", async () => {
  const pool = store(), laneID = lane(pool, { product: NANITES, hours: 10, berthStationID: 20 });
  const h = logisticsHarness(pool, { flights: ["h1"], requests: [{ remainingQuantity: 10 }] });
  await h.logistics.plan(h.livingState, 0);
  const [job] = Object.values(h.state.jobs);
  h.livingState.actors["h1-pilot"].capsuleerDetached = { taskID: "recovery" };
  h.logistics.reconcile(h.livingState, resolveConfig().hubPlanetTripMs);
  assert.equal(job.status, "cancelled");
  assert.equal(h.livingState.flights.h1.freightJobID, null);
  assert.equal(pool.planetary.getLane(laneID).available, 25);
  assert.equal(pool.planetary.getLane(laneID).inTransit, 0);
  assert.equal(pool.available(F, NANITES.typeID), 0);
  assert.equal(pool.getOperation(h.defence.corporationID, job.jobID), null);
});

test("the real pilot-activity evidence recognizes an assigned planet trip without claiming cargo aboard", async () => {
  const pool = store();
  lane(pool, { product: NANITES, hours: 10, berthStationID: 20 });
  const h = logisticsHarness(pool, { flights: ["h1"], requests: [{ remainingQuantity: 10 }] });
  await h.logistics.plan(h.livingState, 0);
  const [job] = Object.values(h.state.jobs), pilot = h.livingState.actors["h1-pilot"], flight = h.livingState.flights.h1;
  flight.dynamicRouteSpec = { routeID: "previous-delivery", systemIDs: [1, 2] };
  const contracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
  const evidence = contracts.buildEvidenceIndex({ livingState: h.livingState, economyState: h.state });
  assert.equal(evidence.byFlightID.get("h1")?.freightJob, job);
  const activity = require("../src/space/npc/ambientTraffic/livingPilotActivity").createPilotActivityIndex({ evidence,
    getActorCargo: () => [] });
  assert.equal(activity.activityOf(pilot, flight).blocker, null);
  const work = activity.workFor(pilot, flight);
  assert.equal(work.jobID, job.jobID);
  assert.equal(work.cargo.aboard, false);
  assert.equal(work.cargo.quantity, 0, "the pilot has not collected anything yet");
  assert.equal(work.assignmentCargo.quantity, 10, "the finite pickup order remains visible");
  assert.equal(work.route, null, "a timed planet trip must not display the hauler's previous gate route");
  assert.equal(work.etaAtMs, job.planetTrip.returnAtMs);
  assert.equal(activity.activityOf(pilot, flight).workStage, "assigned_pickup");
  const malformed = { ...job, planetTrip: { ...job.planetTrip, returnAtMs: job.planetTrip.returnAtMs + 1 } };
  const invalid = contracts.buildEvidenceIndex({ livingState: h.livingState, economyState: { jobs: { [job.jobID]: malformed } } });
  assert.equal(contracts.evaluateActor({ actor: pilot, flight, legallyBased: true, evidenceIndex: invalid }).status, "blocked",
    "a trip marker alone cannot authorize an invalid contract");
});

test("a hub pickup committed before a lost reply keeps its custody when the crew becomes unavailable", async () => {
  const pool = store(), laneID = lane(pool, { product: NANITES, hours: 10, berthStationID: 20 });
  const h = logisticsHarness(pool, { flights: ["h1"], requests: [{ remainingQuantity: 10 }] });
  await h.logistics.plan(h.livingState, 0);
  const [job] = Object.values(h.state.jobs);
  const originalHaul = pool.haulPlanetary;
  let repliesLost = 0;
  pool.haulPlanetary = details => {
    const result = originalHaul(details);
    if (!repliesLost++) throw Error("lost committed reply");
    return result;
  };
  const at = job.planetTrip.returnAtMs;
  h.logistics.reconcile(h.livingState, at);
  assert.equal(job.status, "reserving");
  assert.equal(pool.planetary.getLane(laneID).inTransit, 10);
  assert.equal(pool.planetary.getLane(laneID).available, 15);
  h.livingState.actors["h1-pilot"].capsuleerDetached = { taskID: "recovery" };
  h.logistics.reconcile(h.livingState, at + MIN);
  assert.equal(job.status, "delivered", "committed cargo is settled rather than cancelled as an unreserved trip");
  assert.equal(pool.available(F, NANITES.typeID, 20), 10);
  assert.equal(pool.planetary.getLane(laneID).inTransit, 0);
  assert.equal(pool.planetary.getLane(laneID).available, 15);
  h.logistics.reconcile(h.livingState, at + 2 * MIN);
  assert.equal(pool.available(F, NANITES.typeID, 20), 10, "retry credits exactly once");
  assert.deepEqual(h.failures, [{ stage: "freightSettlement", message: "lost committed reply" }]);
});

test("two hub-trip offers materialize and sort a large flight table only once", () => {
  const flights = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`unrelated-${i}`, {
    flightID: `unrelated-${i}`, family: "miner", phase: "docked" }]));
  for (const id of ["h1", "h2"]) flights[id] = { flightID: id, family: "hauler", phase: "docked",
    actorIDs: [id], homeCorporationID: industry.corporationID, nextTransitionAtMs: 0 };
  let reads = 0, serial = 0;
  const livingState = { get flights() { reads++; return flights; }, actors: Object.fromEntries(["h1", "h2"].map(id => [id, {
    actorID: id, role: "hauler", stockDrawn: true, stockReservationID: `issue-${id}` }])) };
  const trip = { factionID: F, corporationID: industry.corporationID, planetID: 4001,
    sourceStation: { stationID: 20 }, good: { ...NANITES, priceAnchor: 1 }, sourceUnitPrice: 1,
    sourceAvailable: 10, destinationNeeded: 10, tripMs: 6 * MIN, score: 1 };
  const state = { jobs: {}, metrics: {} };
  const created = require("../src/_secondary/planetaryOperators/planetTrip").start({ trips: [trip, { ...trip, planetID: 4002 }],
    livingState, state, nowMs: 0, limit: 2, employerOf: owners.getEmployer, hasCargoHauler: () => true,
    getDockedStationID: () => 20, getFlightLogisticsProfile: () => ({ capacityM3: 1000, maximumCargoValueISK: 1e12 }),
    allocateJobID: () => `job-${++serial}`, checkpoint: () => {}, markFlight: () => {} });
  assert.equal(created, 2);
  assert.equal(reads, 1, "share one operation-scoped flight listing across both offers");
  assert.deepEqual(Object.values(state.jobs).map(row => row.assignedFlightID), ["h1", "h2"]);
});
