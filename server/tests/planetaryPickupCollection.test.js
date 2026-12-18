"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics, buildOpportunities } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const industry = owners.EMPLOYERS.find(row => row.specialty === "industry"), F = industry.factionID;
const products = require("../src/_secondary/planetaryOperators/catalog").defaultCatalog();
const water = products.byName("Water"), nanites = products.byName("Nanites"), HOUR = 3_600_000;

function fixture() {
  let rows = new Map(), pool, state = { jobs: {}, metrics: {} }, disk, serial = 0;
  const access = { active: () => true, stations: () => [],
    authorize: (owner, station) => owner.factionID === F && station === 20 };
  access.authorizeTransport = access.authorize;
  const createPool = () => createFactionResources({
    read(id) {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, value]) =>
        [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  pool = createPool();
  const spec = { factionID: F, planetID: 4001, lane: 0, planetTypeID: 11, systemID: 77,
    berthStationID: 77, typeID: water.typeID, operatorKey: "operator", staffed: true, capUnits: 1000 };
  const { laneID } = pool.planetary.upsertLane(spec, 0);
  pool.planetary.accrue(laneID, HOUR, { unitsPerHour: 1500, p0Cost: water.p0Cost, maxWindowMs: HOUR, staffed: true });
  const pickup = { corporationID: industry.corporationID, stationID: 77, destinationStationID: 20,
    planetID: 4001, token: "undelivered-planet-pickup", items: [{ typeID: water.typeID, quantity: 10 }] };
  pool.haulPlanetary(pickup); pool.cancelTransfer(pickup); pool.cancelTransfer(pickup);
  const livingState = { actors: { pilot: { actorID: "pilot", role: "hauler" } }, flights: {
    haul: { flightID: "haul", family: "hauler", homeCorporationID: industry.corporationID,
      phase: "docked", stationID: 77, actorIDs: ["pilot"] } } };
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getStation: stationID => ({ stationID, systemID: stationID }),
    getGood: typeID => ({ typeID, name: "Water", volume: 1, priceAnchor: 1, shipmentQuantity: 100 }),
    getTargetQuantity: () => 0 };
  const routePlanner = {
    buildRouteSpec: (a, b) => ({ routeID: "collect", systemIDs: [a.systemID, b.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, station, opportunities) => {
      const row = opportunities.find(row => row.sourceStation.stationID === station);
      return row ? { ...row, quantity: 5, cargoVolume: 5, capacityM3: 10,
        capacityUtilization: 0.5, logisticsProfile: { logisticsClass: "bulk" } } : null;
    }, chooseRepositionForFlight: () => null,
  };
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => { disk = structuredClone(state); return true; },
    markJob: () => {}, markFlight: () => {}, getDockedStationID: flight => flight.stationID,
    getFlightLogisticsProfile: () => ({}), assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `collect-${++serial}`, getMaxActiveJobs: () => 10, getMaxJobsPerPulse: () => 1,
    requirements: () => [{ corporationID: industry.corporationID, stationID: 20, typeID: water.typeID, remainingQuantity: 5 }] };
  return { get pool() { return pool; }, get state() { return state; }, access, spec, laneID, catalog, routePlanner,
    livingState, services, restart() { rows = structuredClone(rows); pool = createPool(); state = structuredClone(disk); } };
}

test("an existing planet pickup berth offers unloaded faction goods without becoming a general transport base", () => {
  const f = fixture(), targets = new Map([["destination", { factionID: F, corporationID: industry.corporationID,
    stationID: 20, typeID: water.typeID, quantity: 5, shortfall: 5 }]]);
  const rows = buildOpportunities({ targets, pool: f.pool, access: f.access, catalog: f.catalog, routePlanner: f.routePlanner, nowMs: HOUR });
  assert.equal(rows.length, 1); assert.deepEqual(rows[0].planetaryCollection, { planetID: 4001 });
  assert.equal(rows[0].sourceAvailable, 10);
  assert.equal(f.access.authorizeTransport(industry, 77), false);
  assert.throws(() => f.pool.reserve({ corporationID: industry.corporationID, stationID: 77,
    token: "general-warehouse", items: [{ typeID: water.typeID, quantity: 1 }] }), /FACTION_BASE_UNAUTHORIZED/);
});

test("collection commits a finite debit and arrives once across lost reply, cold restart and delivery replay", async () => {
  const f = fixture(), transfer = f.pool.transfer;
  f.pool.transfer = input => { transfer(input); throw Error("collection reply lost"); };
  await createFactionLogistics(f.services).plan(f.livingState, HOUR);
  let [job] = Object.values(f.state.jobs);
  assert.equal(job.status, "reserving"); assert.deepEqual(job.planetaryCollection, { planetID: 4001 });
  assert.equal(f.pool.available(F, water.typeID, 77), 5); assert.equal(f.pool.available(F, water.typeID, 20), 0);
  f.restart();
  // The permission may end after a committed debit; replay remains the same custody, never a fresh withdrawal.
  f.pool.planetary.retireLane(f.laneID, HOUR + 1);
  createFactionLogistics(f.services).reconcile(f.livingState, HOUR + 1);
  [job] = Object.values(f.state.jobs); assert.equal(job.status, "in_transit");
  job.status = "delivery_pending"; f.services.persist(); const beforeArrival = structuredClone(f.state);
  createFactionLogistics(f.services).reconcile(f.livingState, HOUR + 2);
  Object.assign(f.state, beforeArrival);
  createFactionLogistics(f.services).reconcile(f.livingState, HOUR + 3);
  f.restart(); createFactionLogistics(f.services).reconcile(f.livingState, HOUR + 4);
  assert.equal(f.pool.available(F, water.typeID, 77), 5); assert.equal(f.pool.available(F, water.typeID, 20), 5);
  assert.equal(f.pool.available(F, water.typeID), 10);
  assert.equal(f.pool.planetary.getLane(f.laneID), null);
});

test("permission is limited to processed planet goods, the same faction, the recorded berth and planet, and an authorized destination", () => {
  const f = fixture(), input = { corporationID: industry.corporationID, stationID: 77, destinationStationID: 20,
    token: "narrow", items: [{ typeID: water.typeID, quantity: 1 }], planetaryCollection: { planetID: 4001 } };
  for (const change of [{ items: [{ typeID: 34, quantity: 1 }] }, { items: [{ typeID: products.byName("Aqueous Liquids").typeID, quantity: 1 }] },
    { planetaryCollection: { planetID: 4002 } }, { stationID: 78 }, { destinationStationID: 78 },
    { corporationID: owners.EMPLOYERS.find(row => row.factionID !== F).corporationID }]) {
    assert.throws(() => f.pool.transfer({ ...input, ...change }), /FACTION_BASE_UNAUTHORIZED/);
  }
  assert.equal(f.pool.available(F, water.typeID, 77), 10);
  f.pool.planetary.retireLane(f.laneID, HOUR + 1);
  assert.throws(() => f.pool.transfer(input), /FACTION_BASE_UNAUTHORIZED/);
});

test("a re-pointed lane can still collect its old unloaded planet product at the same berth", () => {
  const f = fixture();
  f.pool.planetary.upsertLane({ ...f.spec, typeID: nanites.typeID }, HOUR + 1);
  assert.equal(f.pool.planetary.getLane(f.laneID).typeID, nanites.typeID);
  f.pool.transfer({ corporationID: industry.corporationID, stationID: 77, destinationStationID: 20,
    token: "old-water", items: [{ typeID: water.typeID, quantity: 10 }], planetaryCollection: { planetID: 4001 } });
  assert.equal(f.pool.available(F, water.typeID, 77), 0);
});

test("lane retirement staged in the same custody transaction revokes a new collection debit", () => {
  const f = fixture();
  assert.throws(() => f.pool.transaction(() => {
    f.pool.planetary.retireLane(f.laneID, HOUR + 1);
    f.pool.transfer({ corporationID: industry.corporationID, stationID: 77, destinationStationID: 20,
      token: "staged-retirement", items: [{ typeID: water.typeID, quantity: 1 }], planetaryCollection: { planetID: 4001 } });
  }), /FACTION_BASE_UNAUTHORIZED/);
  assert.equal(f.pool.available(F, water.typeID, 77), 10);
  assert.equal(f.pool.getOperation(industry.corporationID, "staged-retirement"), null);
  assert.ok(f.pool.planetary.getLane(f.laneID), "the refused outer transaction changes nothing");
});

test("one planning pass indexes pickup lanes once across many destinations and unrelated balances", () => {
  const f = fixture(), original = f.pool.planetary.collectionSnapshot;
  let captures = 0;
  f.pool.planetary.collectionSnapshot = () => { captures++; return original(); };
  const targets = new Map(Array.from({ length: 1000 }, (_, i) => [i, { factionID: F,
    corporationID: industry.corporationID, stationID: 20 + i, typeID: water.typeID, quantity: 5, shortfall: 5 }]));
  const rows = buildOpportunities({ targets, pool: f.pool, access: f.access, catalog: f.catalog,
    routePlanner: f.routePlanner, nowMs: HOUR, limit: 2000 });
  assert.equal(rows.length, 999); assert.equal(captures, 1);
});
