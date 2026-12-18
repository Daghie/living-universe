"use strict";

// A grounded pilot's complete fit, freighted from stock its own faction already
// holds elsewhere. Nothing here creates goods: every unit moved is a unit that was
// credited before, it leaves a source station only above that station's own
// pilots' needs, and it is in custody in transit until a hauler delivers it.
//
// The fixture is the one livingFactionLogistics.test.js uses, with actors that
// carry a fit. World-lane coverage of the same flow is in
// livingGroundedPilotFreightWorld.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics, buildTargets, buildOpportunities } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining, industry, defence] = EMPLOYERS;
const nowMs = 100 * 3600000;
const FIT = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }];

function fixture(employer = mining, stations = [10, 20, 30, 40]) {
  const rows = new Map();
  const allowed = (e, stationID) => e.factionID === employer.factionID && stations.includes(stationID);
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
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 0,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  let routeAvailable = true;
  const routePlanner = {
    buildRouteSpec: (source, destination) => routeAvailable ? ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }) : null,
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, stationID, opportunities) => {
      const best = opportunities.find(row => row.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(5, best.sourceAvailable, best.destinationNeeded),
        cargoVolume: 5, capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null,
  };
  const state = { jobs: {}, metrics: {} };
  const livingState = { actors: {}, flights: {} };
  let serial = 0;
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: flight => flight.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, flight, status) => { job.status = status; if (flight) flight.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 50, getMaxJobsPerPulse: () => 50,
    requirements: () => [], resolveFit: actor => ({ items: actor.fitItems || FIT }) };
  return { pool, rows, access, catalog, routePlanner, state, livingState, services, employer,
    setRoute: value => { routeAvailable = value; } };
}

const resolveFit = actor => ({ items: actor.fitItems || FIT });
function pilot(f, id, station, extra = {}) {
  f.livingState.actors[id] = { actorID: id, corporationID: f.employer.corporationID, homeStationID: station,
    stockDrawn: true, flightID: `flight-${id}`, fitItems: FIT, ...extra };
  f.livingState.flights[`flight-${id}`] = { flightID: `flight-${id}`, family: extra.family || "miner" };
  delete f.livingState.actors[id].family;
  return f.livingState.actors[id];
}
function haulerAt(f, id, station, corporation = industry) {
  f.livingState.actors[`${id}-pilot`] = { actorID: `${id}-pilot`, role: "hauler", corporationID: corporation.corporationID };
  f.livingState.flights[id] = { flightID: id, homeCorporationID: corporation.corporationID, family: "hauler",
    phase: "docked", stationID: station, actorIDs: [`${id}-pilot`] };
  return f.livingState.flights[id];
}
const credit = (f, station, typeID, quantity, token) => f.pool.credit({ corporationID: f.employer.corporationID,
  stationID: station, token, items: [{ typeID, quantity }] });
const holding = (f, station, typeID) => f.pool.available(f.employer.factionID, typeID, station);

test("a grounded pilot asks for its initial fit on top of two spares, ranked above everything else", () => {
  const f = fixture();
  pilot(f, "walker", 30, { stockDrawn: false });
  pilot(f, "carrier", 40, { stockDrawn: false, family: "hauler", role: "hauler" });
  pilot(f, "flying", 20);
  credit(f, 10, 1, 100, "seed-1"); credit(f, 10, 2, 100, "seed-2");
  const targets = buildTargets({ ...f, requirements: [], resolveFit });
  const key = (station, type) => `${f.employer.factionID}:${station}:${type}`;
  assert.equal(targets.get(key(30, 1)).quantity, 3, "two spares plus the pilot's own initial fit");
  assert.equal(targets.get(key(30, 2)).quantity, 9);
  assert.equal(targets.get(key(20, 1)).quantity, 2, "a pilot with its ship wants two spares only");
  assert.equal(targets.get(key(30, 1)).hasGrounded, true);
  assert.equal(targets.get(key(40, 1)).hasGroundedCapacity, true, "a grounded hauler is the faction's missing capacity");
  assert.ok(!targets.get(key(20, 1)).hasGrounded);

  const opportunities = buildOpportunities({ ...f, targets, nowMs });
  const order = [...new Set(opportunities.map(row => row.destinationStation.stationID))];
  assert.equal(order[0], 40, "hull-less freight carriers first");
  assert.ok(order.indexOf(30) > -1 && order.indexOf(30) < (order.indexOf(20) === -1 ? Infinity : order.indexOf(20)),
    "grounded pilots before pilots that only want spares");
});

test("a source station keeps what its own pilots need and lends only the rest", () => {
  const f = fixture();
  pilot(f, "walker", 30, { stockDrawn: false });
  pilot(f, "resident", 20);                       // wants two spare fits at station 20
  credit(f, 20, 1, 3, "seed-1a"); credit(f, 20, 2, 9, "seed-2a"); // five and six: one fit above its own spares
  const targets = buildTargets({ ...f, requirements: [], resolveFit });
  const opportunities = buildOpportunities({ ...f, targets, nowMs });
  const fromTwenty = opportunities.filter(row => row.sourceStation.stationID === 20 && row.destinationStation.stationID === 30);
  assert.ok(fromTwenty.length > 0);
  for (const row of fromTwenty) {
    const own = row.good.typeID === 1 ? 2 : 6;
    assert.equal(row.sourceAvailable, holding(f, 20, row.good.typeID) - own, `type ${row.good.typeID}`);
  }
  // A station holding exactly its own pilots' spares lends nothing.
  const g = fixture();
  pilot(g, "walker", 30, { stockDrawn: false }); pilot(g, "resident", 20);
  credit(g, 20, 1, 2, "seed-1b"); credit(g, 20, 2, 6, "seed-2b");
  assert.equal(buildOpportunities({ ...g, targets: buildTargets({ ...g, requirements: [], resolveFit }), nowMs }).length, 0);
});

// MINING-REACH r2 (diag 77): the seven grounded pilots waited because every holder sat below
// its own shelf target, so `available - own target` offered nothing. A grounded or replacement
// destination may now draw below the source shelf target, down to its protected requests.
test("a grounded destination lends below a source's shelf target, while its own spares stay protected", () => {
  const f = fixture();
  pilot(f, "walker", 30, { stockDrawn: false });
  pilot(f, "resident", 20);
  // The station holds a reserve its own pilots are supposed to keep: target 5 (2 spares + 3
  // reserve), so the old `available - own target` offers nothing from 3 units.
  const requirements = [{ corporationID: f.employer.corporationID, stationID: 20, typeID: 1,
    remainingQuantity: 3, demandClass: "reserve" }];
  credit(f, 20, 1, 3, "below-shelf");
  const targets = buildTargets({ ...f, requirements, resolveFit });
  assert.equal(targets.get(`${f.employer.factionID}:20:1`).quantity, 5);
  assert.equal(targets.get(`${f.employer.factionID}:20:1`).reserveQuantity, 3);
  const opportunities = buildOpportunities({ ...f, targets, requirements, nowMs });
  const fromTwenty = opportunities.filter(row => row.sourceStation.stationID === 20 &&
    row.destinationStation.stationID === 30 && Number(row.good.typeID) === 1);
  assert.equal(fromTwenty.length, 1, "the below-shelf unit is offered");
  assert.equal(fromTwenty[0].sourceAvailable, 1, "available 3 minus the 2 protected spares");
  assert.ok(fromTwenty[0].destinationNeeded > 0);
  // An ordinary stock need is not a grounded/replacement wait: the same stock at the shelf
  // target offers nothing to it.
  const g = fixture();
  pilot(g, "resident", 20);
  credit(g, 20, 1, 2, "below-shelf-2");
  const stockNeed = [{ corporationID: g.employer.corporationID, stationID: 30, typeID: 1,
    remainingQuantity: 2, demandClass: "stock" }];
  const gTargets = buildTargets({ ...g, requirements: stockNeed, resolveFit });
  assert.equal(buildOpportunities({ ...g, targets: gTargets, requirements: stockNeed, nowMs }).length, 0,
    "an ordinary stock destination gets no below-shelf lend");
});

test("a grounded request with no source, or no path, stays open and is counted", async () => {
  const f = fixture();
  pilot(f, "walker", 30, { stockDrawn: false });
  haulerAt(f, "haul", 10);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  assert.equal(Object.keys(f.state.jobs).length, 0);
  assert.equal(f.state.metrics.groundedSupplyRows, 2, "both item types of the fit are still wanted");
  assert.equal(f.state.metrics.groundedSupplyUnitsShort, 3 + 9);
  assert.equal(f.state.metrics.groundedSupplyRowsNoSource, 2);
  assert.equal(f.state.metrics.groundedSupplyRowsNoRoute, 0);

  credit(f, 10, 1, 10, "seed-1"); credit(f, 10, 2, 30, "seed-2");
  f.setRoute(false);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs + 1);
  assert.equal(Object.keys(f.state.jobs).length, 0);
  assert.equal(f.state.metrics.groundedSupplyRowsNoSource, 0);
  assert.equal(f.state.metrics.groundedSupplyRowsNoRoute, 2, "stock exists but nothing can carry it");
  assert.equal(holding(f, 10, 1), 10, "a refused request moved nothing");
});

test("freight is reserved once, netted as inbound, and conserved through a restart mid-haul", async () => {
  const f = fixture();
  pilot(f, "walker", 30, { stockDrawn: false });
  haulerAt(f, "haulA", 10); haulerAt(f, "haulB", 10);
  credit(f, 10, 1, 10, "seed-1"); credit(f, 10, 2, 30, "seed-2");
  const total = typeID => holding(f, 10, typeID) + holding(f, 30, typeID);
  const before = [total(1), total(2)];
  const custody = () => Object.values(f.state.jobs).filter(j => j.status === "in_transit")
    .reduce((sums, job) => { sums[job.typeID] = (sums[job.typeID] || 0) + job.quantity; return sums; }, {});

  let logistics = createFactionLogistics(f.services);
  await logistics.plan(f.livingState, nowMs);
  const jobs = Object.values(f.state.jobs);
  assert.ok(jobs.length > 0 && jobs.every(job => job.status === "in_transit"));
  assert.equal(holding(f, 30, 1), 0, "nothing is usable until delivery");
  for (const typeID of [1, 2]) assert.equal(total(typeID) + (custody()[typeID] || 0), before[typeID - 1], "conserved in transit");

  // Restart: a new coordinator, the same persisted jobs and ledger.
  logistics = createFactionLogistics(f.services);
  logistics.reconcile(f.livingState, nowMs + 1);
  for (const typeID of [1, 2]) assert.equal(total(typeID) + (custody()[typeID] || 0), before[typeID - 1]);
  const requested = Object.values(f.state.jobs).length;
  haulerAt(f, "haulC", 10);
  await logistics.plan(f.livingState, nowMs + 2);
  const inboundUnits = type => Object.values(f.state.jobs).filter(j => j.typeID === type && j.status === "in_transit")
    .reduce((sum, job) => sum + job.quantity, 0);
  assert.ok(inboundUnits(1) <= 3 && inboundUnits(2) <= 9, "inbound cargo covers the shortage, so it is not requested twice");
  assert.ok(Object.values(f.state.jobs).length >= requested);

  for (const job of Object.values(f.state.jobs)) job.status = "delivery_pending";
  logistics.reconcile(f.livingState, nowMs + 3);
  logistics.reconcile(f.livingState, nowMs + 4);
  assert.ok(holding(f, 30, 1) <= 3 && holding(f, 30, 2) <= 9);
  for (const typeID of [1, 2]) assert.equal(total(typeID), before[typeID - 1], "delivered and replayed without a double credit");
});

test("a pirate corporation's pilot is a target and its hauler a candidate", async () => {
  const pirate = owners.EMPLOYERS.find(employer => employer.pirate);
  assert.ok(pirate);
  const f = fixture(pirate, [10, 30]);
  pilot(f, "raider", 30, { stockDrawn: false });
  haulerAt(f, "pirate-haul", 10, pirate);
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 10, token: "p1", items: [{ typeID: 1, quantity: 10 }, { typeID: 2, quantity: 30 }] });
  const targets = buildTargets({ ...f, requirements: [], resolveFit });
  assert.equal(targets.get(`${pirate.factionID}:30:1`)?.quantity, 3);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  assert.ok(Object.values(f.state.jobs).some(job => job.factionID === pirate.factionID && job.destinationStationID === 30));
});

test("planning 5,000 pilots with 1,643 grounded validates each grounded fit once and reads each issued manifest once", () => {
  const f = fixture(mining, [10, 20, 30, 40, 50, 60]);
  let resolutions = 0, reads = 0;
  for (let index = 0; index < 5000; index += 1) {
    const grounded = index < 1643;
    const actor = pilot(f, `p${index}`, 10 + (index % 6) * 10, { stockDrawn: !grounded,
      stockReservationID: grounded ? null : `p${index}:0:test`, doctrineID: "test", shipTypeID: 1 });
    if (grounded) actor.awaitingStockShipTypeID = 1;
  }
  f.pool.getOperation = () => { reads += 1; return { status: "issued", shipTypeID: 1, items: FIT }; };
  const started = process.hrtime.bigint();
  const targets = buildTargets({ ...f, requirements: [], resolveFit: actor => { resolutions += 1; return { items: actor.fitItems }; } });
  const report = {};
  credit(f, 10, 1, 100000, "seed-1"); credit(f, 10, 2, 300000, "seed-2");
  const opportunities = buildOpportunities({ ...f, targets, nowMs, report });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(resolutions, 1643);
  assert.equal(reads, 5000 - 1643);
  assert.ok(opportunities.length <= 256, "a pulse raises a bounded number of candidate requests");
  assert.ok(report.groundedRows > 0 && report.groundedRows <= 12, "rows are per station and item type, not per pilot");
  assert.ok(elapsedMs < 5000, `planning took ${elapsedMs} ms`);
});
