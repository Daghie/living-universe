"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const territories = require("../src/space/npc/ambientTraffic/livingTerritories");
const { createFactionAccess } = require("../src/space/npc/ambientTraffic/livingFactionAccess");
const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");
const roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const [systemID, factionID, regionID] = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json").systems[0];

test("targeted territory queries do not build indexes of unrelated bases", () => {
  let baseReads = 0;
  const corporations = Array.from({ length: 25 }, (_, i) => ({ corporationID: i + 1,
    get bases() { baseReads++; return [{ stationID: i + 100 }]; } }));
  const audit = { corporations };
  for (let i = 0; i < 1000; i++) {
    assert.equal(territories.forAudit(audit).corporation(1), corporations[0]);
    assert.equal(territories.forAudit(audit).base(1, 100).stationID, 100);
  }
  assert.equal(baseReads, 1000, "only the requested corporation's bases should be visited");
  const view = territories.forAudit(audit);
  corporations[0].corporationID = 99;
  assert.equal(view.corporation(1), null);
  assert.equal(view.corporation(99), corporations[0]);
});

function fixture() {
  const employer = forSpecialty(factionID, "industry");
  let hostingReads = 0, worldReads = 0, quantity = 5;
  const permission = { corporationID: employer.corporationID, stationID: 10, ownerCorporationID: 42, reason: "approved" };
  const hosting = Array.from({ length: 11000 }, (_, i) => ({
    get corporationID() { hostingReads++; return employer.corporationID; },
    stationID: 100 + i, ownerCorporationID: 42, reason: "approved",
  }));
  hosting.push(permission);
  const audit = { rules: { empireTerritoryRevision: 1, hosting }, corporations: [
    { corporationID: employer.corporationID, bases: [{ stationID: 10, systemID, kind: "headquarters" }] },
  ] };
  const world = { getStationByID: stationID => { worldReads++; return { stationID, solarSystemID: systemID, ownerID: 42 }; },
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }) };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  const supply = createFactionEconomy({ ledger: { factionAccess: access, factionResources: { available: () => quantity } },
    catalog: {}, getStockRow: () => ({ quantity: 100 }) });
  return { supply, access, permission, audit, employer, counts: () => ({ hostingReads, worldReads }), setQuantity: value => { quantity = value; } };
}

test("a planning stock reader shares authorization work and keeps quantities live", () => {
  const f = fixture();
  const read = f.supply.getStockRow.planningSnapshot();
  for (let i = 0; i < 1000; i++) assert.equal(read(null, 10, i).quantity, 5);
  assert.ok(f.counts().hostingReads <= 22000, "a permission is checked once per planning slice");
  assert.ok(f.counts().worldReads < 10, "stock lookups share station authorization");
  f.setQuantity(9);
  assert.equal(read(null, 10, 1).quantity, 9);
  f.permission.reason = "";
  assert.equal(f.supply.getStockRow(null, 10, 1, f.employer.corporationID).quantity, 0);
  assert.equal(f.supply.getStockRow.planningSnapshot()(null, 10, 1, f.employer.corporationID).quantity, 0);
  f.permission.reason = "approved";
  f.audit.rules.hosting = [];
  assert.equal(f.supply.getStockRow.planningSnapshot()(null, 10, 1, f.employer.corporationID).quantity, 0);
});

test("a route candidate batch checks one hosting triple once, then observes revocation in the next batch", () => {
  const f = fixture();
  const { allowsRoute } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  const corporation = f.audit.corporations[0];
  corporation.factionID = factionID; corporation.specialty = "industry";
  corporation.bases[0].operatingSystemIDs = [systemID];
  const state = { corporateTerritories: f.audit };
  const flight = { homeCorporationID: f.employer.corporationID, operationalBaseStationID: 10 };
  const route = { systemIDs: [systemID], endpointStationIDs: [10, 10] };
  const world = { getStationByID: stationID => ({ stationID, solarSystemID: systemID, ownerID: 42 }),
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }) };
  let plan = territories.forAudit(f.audit, { snapshot: true });
  world.getSolarSystems = () => [world.getSolarSystemByID(systemID)];
  world.getStargatesForSystem = () => [];
  for (let i = 0; i < 256; i++) assert.equal(allowsRoute(state, flight, route, world, plan), true);
  assert.equal(f.counts().hostingReads, 11000);
  f.permission.reason = "";
  plan = territories.forAudit(f.audit, { snapshot: true });
  assert.equal(allowsRoute(state, flight, route, world, plan), false);
});

test("regional planning reuses empty results and rebuilds on expiry or invalidation", async t => {
  const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
  let builds = 0;
  t.mock.method(planner, "buildRegionalOpportunities", async () => { builds++; return []; });
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const api = runtime._testing;
  const now = 1700000000000;
  api.setRuntimeStateForTest(require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState(), now);
  await api.getRegionalOpportunities(new Map(), now);
  await api.getRegionalOpportunities(new Map(), now + 1);
  assert.equal(builds, 1);
  await api.getRegionalOpportunities(new Map(), now + 1000000);
  assert.equal(builds, 2);
  runtime.notifyExternalFreightDemandMutation();
  await api.getRegionalOpportunities(new Map(), now + 1000001);
  assert.equal(builds, 3);
  runtime.notifyExternalFreightDemandMutation();
  t.mock.method(planner, "buildRegionalOpportunities", async () => { throw Error("planning failed"); });
  await assert.rejects(api.getRegionalOpportunities(new Map(), now + 1000002), /planning failed/);
  assert.equal(api.getRoutePlanningForTest().lastBuiltAtMs, 0);
  t.mock.method(planner, "buildRegionalOpportunities", async () => [{ score: 1 }]);
  const rebuilt = await api.getRegionalOpportunities(new Map(), now + 1000003);
  assert.equal(rebuilt.length, 1);
  assert.equal(await api.getRegionalOpportunities(new Map(), now + 1000004), rebuilt);
});

test("industry refreshes its authorization snapshot after each planning yield", async () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const good = catalog.GOODS.find(row => !catalog.isMineralGood(row));
  assert.ok(good);
  let generation = 0, snapshots = 0, reads = 0;
  const getStockRow = () => { throw Error("planning must use its scoped reader"); };
  getStockRow.planningSnapshot = () => {
    snapshots++;
    const captured = generation;
    return () => { reads++; assert.equal(captured, generation, "no snapshot survives a yield"); return { quantity: 100 }; };
  };
  await industry._testing.buildCandidates(state, new Map(), getStockRow, 1700000000000, {
    stations: [], allStations: Array.from({ length: 33 }, (_, i) => ({ stationID: i + 1, corporationID: 1 })),
    priorityRequirements: [{ typeID: good.typeID, remainingQuantity: 1 }],
    workBudget: { checkpoint: async () => { generation++; } },
  });
  assert.equal(reads, 33);
  assert.equal(generation, 2);
  assert.equal(snapshots, 3);
});

test("a realistic population work census indexes each mutable source once", () => {
  const flights = {}, actors = {};
  for (let index = 0; index < 1_000; index += 1) {
    const flightID = `flight-${index}`;
    const routeID = `route-${index}`;
    flights[flightID] = { flightID, routeID, phase: "docked",
      roleWorkContracts: { shuttle: { kind: "network_travel", routeID,
        sourceStationID: 60_000_001, destinationStationID: 60_000_002 } } };
    actors[`actor-${index}`] = { actorID: `actor-${index}`, role: "shuttle", flightID };
  }
  const rows = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index), index]));
  const economyState = {
    jobs: Object.fromEntries(Object.keys(rows(320)).map((key, index) => [key, {
      jobID: `job-${index}`, assignedFlightID: `flight-${index}`, status: "in_transit",
      quantity: 1, sourceStationID: 1, destinationStationID: 2, routeID: `freight-${index}`,
      routeSpec: { systemIDs: [1, 2] }, sourceReservationStatus: "applied",
    }])),
    industryPilots: Object.fromEntries(Object.keys(rows(90)).map((key, index) => [key, {
      authoritativeActorID: `manufacturer-${index}`,
      manufacturerIdentityID: `manufacturer:${index}`,
    }])),
    industryJobs: Object.fromEntries(Object.keys(rows(90)).map((key, index) => [key, {
      jobID: `industry-${index}`, status: "running",
      manufacturerIdentityID: `manufacturer:${index}`,
    }])),
    salvageSites: Object.fromEntries(Object.keys(rows(48)).map((key, index) => [key, {
      siteID: `site-${index}`, wrecks: [],
    }])),
    salvageJobs: Object.fromEntries(Object.keys(rows(48)).map((key, index) => [key, {
      jobID: `salvage-${index}`, status: "outbound", siteID: `site-${index}`,
      flightID: `flight-${320 + index}`,
    }])),
    miningDeposits: Object.fromEntries(Object.keys(rows(25)).map((key, index) => [key, {
      depositID: `deposit-${index}`, status: "pending", assignedFlightID: `flight-${400 + index}`,
    }])),
  };
  const evidence = roleWorkContracts.buildEvidenceIndex({ livingState: { flights }, economyState });
  for (const actor of Object.values(actors)) {
    assert.equal(roleWorkContracts.evaluateActor({ actor, flight: flights[actor.flightID],
      legallyBased: true, evidenceIndex: evidence }).operational, true);
  }
  assert.deepEqual(evidence.work, {
    builds: 1,
    jobsVisited: 320,
    tradesVisited: 0,
    industryPilotsVisited: 90,
    industryJobsVisited: 90,
    salvageJobsVisited: 48,
    salvageSitesVisited: 48,
    miningDepositsVisited: 25,
    resourceFlightsVisited: 0,
    resourceSystemReads: 0,
    resourceEntitiesVisited: 0,
    encountersVisited: 0,
  });
});

test("a status operation reads and indexes persisted resources once per shared system", () => {
  const systems = 5, flightsPerSystem = 40, unrelatedPerSystem = 200;
  let reads = 0, depleted = false;
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime({ miningRuntimeState: {
      readPersistedSystemEntities(system) {
        reads += 1;
        const rows = {};
        for (let index = 0; index < unrelatedPerSystem; index += 1) {
          rows[`unrelated-${system}-${index}`] = { beltID: 9000 + index,
            yieldKind: index % 2 ? "ice" : "ore", yieldTypeID: 1000 + index,
            remainingQuantity: 10 };
        }
        rows[`assigned-${system}`] = { beltID: 7000 + system, yieldKind: "ore",
          yieldTypeID: 34, remainingQuantity: depleted ? 0 : 10 };
        return rows;
      },
    } });
  const livingState = { flights: {} };
  const routes = [];
  for (let system = 1; system <= systems; system += 1) {
    const route = { routeID: `mine-${system}`, kind: "duty", systemID: system,
      stationID: 60_000_000 + system, dutyAnchorID: 7000 + system,
      resourceFamily: "ore" };
    routes.push(route);
    for (let index = 0; index < flightsPerSystem; index += 1) {
      const flightID = `miner-${system}-${index}`;
      livingState.flights[flightID] = { flightID, family: "miner", routeID: route.routeID,
        phase: "docked", roleWorkContracts: roleWorkContracts.buildFlightDeclarations(
          ["miner"], route, { hostingFamily: "miner" },
        ) };
    }
  }
  universe._testing.setRouteDefinitionsForTest(routes);
  const inspect = universe._testing.createResourceWorkInspector();
  const evidence = roleWorkContracts.buildEvidenceIndex({ livingState,
    inspectResourceWork: inspect });
  assert.equal(reads, systems);
  assert.equal(evidence.work.resourceFlightsVisited, systems * flightsPerSystem);
  assert.equal(evidence.work.resourceSystemReads, systems);
  assert.equal(evidence.work.resourceEntitiesVisited, systems * (unrelatedPerSystem + 1));
  for (const flight of Object.values(livingState.flights)) {
    assert.equal(evidence.byFlightID.get(flight.flightID).resourceWork.sourceAvailable, true);
  }

  depleted = true;
  const nextRead = roleWorkContracts.buildEvidenceIndex({ livingState,
    inspectResourceWork: universe._testing.createResourceWorkInspector() });
  assert.equal(reads, systems * 2, "the next status read observes changed depletion");
  assert.equal(nextRead.work.resourceSystemReads, systems);
  for (const flight of Object.values(livingState.flights)) {
    assert.equal(nextRead.byFlightID.get(flight.flightID).resourceWork.sourceAvailable, false);
  }

  depleted = false;
  const reassigned = { routeID: `mine-${systems + 1}`, kind: "duty",
    systemID: systems + 1, stationID: 60_000_000 + systems + 1,
    dutyAnchorID: 7000 + systems + 1, resourceFamily: "ore" };
  routes.push(reassigned);
  universe._testing.setRouteDefinitionsForTest(routes);
  const movedFlight = livingState.flights["miner-1-0"];
  movedFlight.routeID = reassigned.routeID;
  movedFlight.roleWorkContracts = roleWorkContracts.buildFlightDeclarations(
    ["miner"], reassigned, { hostingFamily: "miner" },
  );
  const movedRead = roleWorkContracts.buildEvidenceIndex({ livingState,
    inspectResourceWork: universe._testing.createResourceWorkInspector() });
  assert.equal(reads, systems * 3 + 1,
    "a changed assignment is read from its new system on the next status operation");
  assert.equal(movedRead.work.resourceSystemReads, systems + 1);
  assert.equal(movedRead.byFlightID.get(movedFlight.flightID).resourceWork.routeID,
    reassigned.routeID);
  assert.equal(movedRead.byFlightID.get(movedFlight.flightID).resourceWork.sourceAvailable, true);
});
