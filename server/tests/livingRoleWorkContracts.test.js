"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const contracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const placement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");

const STATION = { stationID: 60_000_001, production: { manufacturing: 1 } };

test("mixed Manufacturer declarations use each workforce station and refuse a divergent flight projection", () => {
  const workers = [actor("manufacturer", { actorID: "worker-hq", manufacturerWorkplaceStationID: 99 }),
    actor("manufacturer", { actorID: "worker-extra", manufacturerWorkplaceStationID: 99 })];
  const workplaces = new Map(workers.map((worker, index) => [worker.actorID,
    { corporationID: worker.corporationID, stationID: STATION.stationID + index, systemID: 10 + index }]));
  const declaration = contracts.buildFlightDeclarations(["manufacturer"], {}, {
    stationID: 99, manufacturerActors: workers, manufacturerWorkplaces: workplaces,
  }).manufacturer;
  assert.equal(declaration.stationID, undefined, "mixed workplaces cannot share a station alias");
  for (const worker of workers) {
    assert.deepEqual(declaration.workplacesByActorID[worker.actorID], workplaces.get(worker.actorID));
    assert.equal(contracts.manufacturerDeclarationMatches(declaration, worker, workplaces.get(worker.actorID)), true);
  }
  declaration.workplacesByActorID[workers[1].actorID].stationID = STATION.stationID;
  assert.equal(contracts.manufacturerDeclarationMatches(declaration, workers[1], workplaces.get(workers[1].actorID)), false);
  const uniform = contracts.buildManufacturerDeclaration([workers[0]], workplaces);
  assert.equal(uniform.stationID, STATION.stationID);
  uniform.stationID = 99;
  assert.equal(contracts.manufacturerDeclarationMatches(uniform, workers[0], workplaces.get(workers[0].actorID)), false);
});

function actor(role, overrides = {}) {
  return {
    actorID: `${role}-actor`,
    role,
    factionID: 500_001,
    corporationID: 1_000_001,
    homeStationID: STATION.stationID,
    manufacturerIdentityID: role === "manufacturer" ? "manufacturer:manufacturer-actor" : undefined,
    ...overrides,
  };
}

test("an issued ice task makes both ore-wing roles active without borrowing its old ore anchor", () => {
  for (const role of ["miner", "mining_support"]) {
    const pilot = actor(role);
    const crew = role === "miner" ? [pilot] : [actor("miner"), pilot];
    const current = flight(crew.map(row => row.role), { family: "miner", missionID: "ice-task",
      homeCorporationID: pilot.corporationID, homeFactionID: pilot.factionID,
      knownSpaceIceExpedition: { ownerID: "ice-task", status: "mining", typeID: 1,
        supplierCorporationID: pilot.corporationID, factionID: pilot.factionID,
        site: { systemID: 9, dutyAnchorID: 99, resourceFamily: "ice" } } });
    const options = { actor: pilot, flight: current, flightActors: crew, legallyBased: true, evidenceIndex: index() };
    assert.equal(contracts.evaluateActor(options).status, "active");
    current.knownSpaceIceExpedition.ownerID = "another-task";
    assert.equal(contracts.evaluateActor(options).operational, false);
  }
});

function flight(roles, overrides = {}) {
  const route = { routeID: "route-1", kind: "network", systemIDs: [1, 2],
    endpointStationIDs: [60_000_001, 60_000_002], resourceFamily: "ore" };
  return {
    flightID: "flight-1",
    family: "hauler",
    phase: "docked",
    routeID: route.routeID,
    homeStationID: STATION.stationID,
    roleWorkContracts: contracts.buildFlightDeclarations(roles, route, {
      stationID: STATION.stationID,
      hostingFamily: "hauler",
    }),
    ...overrides,
  };
}

function index(economyState = {}, livingState = {}, authorizeHost = () => true, options = {}) {
  return contracts.buildEvidenceIndex({
    economyState,
    livingState,
    getStation: stationID => Number(stationID) === STATION.stationID ? STATION : null,
    authorizeHost,
    ...options,
  });
}

function resourceIndex(currentFlight, overrides = {}) {
  return index({}, { flights: { [currentFlight.flightID]: currentFlight } }, () => true, {
    inspectResourceWork: () => ({
      evidenceAvailable: true,
      routeID: currentFlight.roleWorkContracts.miner?.routeID ||
        currentFlight.roleWorkContracts.mining_support?.routeID,
      resourceFamily: "ore",
      resourceAnchorID: 99,
      sourceAvailable: true,
      activity: "",
      ...overrides,
    }),
  });
}

test("all twelve authorable roles have one explicit work contract", () => {
  assert.deepEqual(
    Object.keys(contracts.CONTRACTS).sort(),
    ["combat", "courier", "escort", "hauler", "highsec_pirate", "manufacturer", "market_operator",
      "miner", "mining_support", "police", "salvager", "shuttle"],
  );
});

test("a patrol route cannot qualify unrelated economic work", () => {
  const patrol = flight(["police"], { family: "police" });
  const evidenceIndex = index();
  for (const role of ["courier", "hauler", "market_operator", "manufacturer", "salvager"]) {
    const result = contracts.evaluateActor({ actor: actor(role), flight: patrol, legallyBased: true, evidenceIndex });
    assert.equal(result.operational, false, role);
    assert.equal(result.status, "blocked", role);
  }
});

test("a supplied real hauler with no job is idle_ready; missing custody on an assignment stays blocked", () => {
  const pilot = actor("hauler", { stockDrawn: true });
  const currentFlight = flight(["hauler"], { actorIDs: [pilot.actorID] });
  const evaluate = (economy = {}, options = {}) => contracts.evaluateActor({ actor: pilot,
    flight: currentFlight, flightActors: [pilot], legallyBased: true, evidenceIndex: index(economy), ...options });
  assert.equal(evaluate().status, "idle_ready");
  assert.equal(evaluate().usable, true);
  assert.equal(evaluate().blocker, null);
  currentFlight.freightJobID = "dangling";
  assert.equal(evaluate().blocker, "NO_FINITE_CARGO_CUSTODY");
  delete currentFlight.freightJobID;
  currentFlight.freightManifest = { jobID: "dangling", quantity: 1 };
  assert.equal(evaluate().status, "blocked");
  delete currentFlight.freightManifest;
  assert.equal(evaluate({ jobs: { bad: { jobID: "bad", assignedFlightID: currentFlight.flightID,
    status: "in_transit", quantity: 0 } } }).status, "blocked");
  assert.equal(evaluate({}, { actor: { ...pilot, stockDrawn: false, awaitingStockShipTypeID: 1 } }).blocker,
    "AWAITING_CORPORATION_HULL_STOCK");
  assert.equal(evaluate({}, { legallyBased: false }).blocker, "NO_LEGAL_OPERATING_BASE");
  assert.equal(evaluate({}, { flightActors: [actor("courier", { actorID: pilot.actorID })] }).status, "blocked");
});

test("replacement work stays blocked until its retirement activation is recorded", () => {
  const operationID = "allocation-retirement:2:1000:flight-1";
  const currentFlight = flight(["hauler"], {
    retirementReplacementOperationID: operationID,
  });
  const cargo = {
    jobID: "replacement-cargo",
    assignedFlightID: currentFlight.flightID,
    status: "in_transit",
    typeID: 34,
    quantity: 4,
    cargoVolume: 4,
    sourceStationID: 60_000_001,
    destinationStationID: 60_000_002,
    routeID: "cargo-route",
    routeSpec: {
      routeID: "cargo-route",
      systemIDs: [1, 2],
      endpointStationIDs: [60_000_001, 60_000_002],
    },
    sourceReservationStatus: "applied",
  };
  const livingState = {
    retirements: {
      [operationID]: { operationID, state: "replacement_demand_pending" },
    },
  };
  const pending = contracts.evaluateActor({
    actor: actor("hauler"),
    flight: currentFlight,
    legallyBased: true,
    evidenceIndex: index({ jobs: { [cargo.jobID]: cargo } }, livingState),
  });
  assert.equal(pending.operational, false);
  assert.equal(pending.blocker, "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING");

  livingState.retirements[operationID].state = "replacement_activated";
  const activated = contracts.evaluateActor({
    actor: actor("hauler"),
    flight: currentFlight,
    legallyBased: true,
    evidenceIndex: index({ jobs: { [cargo.jobID]: cargo } }, livingState),
  });
  assert.equal(activated.operational, true);
});

test("freight and station collection require finite custody and the complete return path", () => {
  const currentFlight = flight(["hauler", "courier", "market_operator"]);
  const cargo = { jobID: "cargo", assignedFlightID: currentFlight.flightID, status: "in_transit",
    typeID: 34, cargoVolume: 4,
    quantity: 4, sourceStationID: 60_000_001, destinationStationID: 60_000_002,
    routeID: "cargo-route", routeSpec: { routeID: "cargo-route", systemIDs: [1, 2],
      endpointStationIDs: [60_000_001, 60_000_002] }, sourceReservationStatus: "applied" };
  assert.equal(contracts.evaluateActor({ actor: actor("hauler"), flight: currentFlight,
    legallyBased: true, evidenceIndex: index({ jobs: { cargo } }) }).status, "active");

  const collection = { ...cargo, jobID: "collection", stationCollection: true,
    sourceReservationStatus: "not-required", stationTradeID: "trade",
    collectionHomeStationID: 60_000_001,
    returnRouteSpec: { routeID: "return-route", systemIDs: [2, 1],
      endpointStationIDs: [60_000_002, 60_000_001] } };
  const trade = { tradeID: "trade", status: "awaiting_collection",
    stationID: 60_000_002, destinationStationID: 60_000_001,
    collection: { jobID: "collection" } };
  currentFlight.freightJobID = collection.jobID;
  const collectionIndex = index({ jobs: { collection }, stationTrades: { trade } });
  for (const role of ["courier", "market_operator"]) {
    assert.equal(contracts.evaluateActor({ actor: actor(role), flight: currentFlight,
      legallyBased: true, evidenceIndex: collectionIndex }).status, "active");
  }
  delete collection.returnRouteSpec;
  assert.equal(contracts.evaluateActor({ actor: actor("courier"), flight: currentFlight,
    legallyBased: true, evidenceIndex: index({ jobs: { collection }, stationTrades: { trade } }) }).operational, false);
});

test("pending or malformed collection records are usable only after a real pickup assignment", () => {
  const currentFlight = flight(["courier"]);
  currentFlight.freightJobID = "collection";
  const outbound = { routeID: "outbound", systemIDs: [1, 2],
    endpointStationIDs: [60_000_001, 60_000_002] };
  const inbound = { routeID: "inbound", systemIDs: [2, 1],
    endpointStationIDs: [60_000_002, 60_000_001] };
  const job = { jobID: "collection", assignedFlightID: currentFlight.flightID,
    stationCollection: true, stationTradeID: "trade", status: "reserving",
    typeID: 34, quantity: 4, cargoVolume: 4, sourceStationID: 60_000_001,
    destinationStationID: 60_000_002, collectionHomeStationID: 60_000_001,
    routeID: outbound.routeID, routeSpec: outbound, returnRouteSpec: inbound,
    sourceReservationStatus: "not-required" };
  const trade = { tradeID: "trade", status: "purchasing", stationID: 60_000_002,
    destinationStationID: 60_000_001, collection: { jobID: job.jobID } };
  const evaluate = () => contracts.evaluateActor({ actor: actor("courier"), flight: currentFlight,
    legallyBased: true, evidenceIndex: index({ jobs: { job }, stationTrades: { trade } }) });
  assert.equal(evaluate().blocker, "COLLECTION_PICKUP_ASSIGNMENT_PENDING");
  assert.equal(evaluate().workStage, "awaiting_pickup_assignment");
  assert.equal(evaluate().usable, true);
  job.quantity = 0;
  assert.equal(evaluate().blocker, "INVALID_MARKET_COLLECTION_CONTRACT");
  job.quantity = 4;
  job.routeSpec = {};
  assert.equal(evaluate().blocker, "INVALID_MARKET_COLLECTION_ROUTE");
  job.routeSpec = outbound;
  job.status = "in_transit";
  assert.equal(evaluate().status, "active");
  job.status = "delivery_pending";
  assert.equal(evaluate().blocker, "COLLECTION_PURCHASE_PENDING");
  assert.equal(evaluate().workStage, "awaiting_purchase");
  trade.status = "awaiting_collection";
  assert.equal(evaluate().blocker, "COLLECTION_RETURN_ASSIGNMENT_PENDING");
  assert.equal(evaluate().workStage, "awaiting_return_assignment");
  trade.collection.ready = true;
  trade.collection.returning = true;
  job.status = "in_transit";
  job.sourceStationID = 60_000_002;
  job.destinationStationID = 60_000_001;
  job.routeID = inbound.routeID;
  job.routeSpec = inbound;
  assert.equal(evaluate().workStage, "cargo_in_custody");
});

test("mining needs a duty anchor, available resources, an issued hull and activity receipts", () => {
  const route = { routeID: "mine", kind: "duty", systemID: 1,
    stationID: STATION.stationID, dutyAnchorID: 99, resourceFamily: "ore" };
  const miner = actor("miner");
  const currentFlight = { flightID: "mine-flight", family: "miner", actorIDs: [miner.actorID],
    routeID: route.routeID, phase: "docked",
    roleWorkContracts: contracts.buildFlightDeclarations(["miner"], route, { hostingFamily: "miner" }) };
  assert.deepEqual(contracts.buildFlightDeclarations(["miner"], {
    routeID: "patrol", kind: "network", systemIDs: [1, 2], resourceFamily: "ore",
  }, { hostingFamily: "miner" }), {});
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: index() }).status, "unknown");
  const absent = resourceIndex(currentFlight, { sourceAvailable: false });
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: absent }).blocker, "NO_AVAILABLE_RESOURCE_SOURCE");
  const depleted = resourceIndex(currentFlight, {
    sourceAvailable: false, blocker: "NO_PERSISTED_BELT_RESOURCES",
  });
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: depleted }).blocker, "NO_PERSISTED_BELT_RESOURCES");
  miner.awaitingStockShipTypeID = 123;
  miner.stockDrawn = false;
  const grounded = contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: resourceIndex(currentFlight) });
  assert.equal(grounded.capable, true);
  assert.equal(grounded.usable, false);
  assert.equal(grounded.operational, false);
  assert.equal(grounded.blocker, "AWAITING_CORPORATION_HULL_STOCK");
  delete miner.awaitingStockShipTypeID;
  miner.stockDrawn = true;
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: resourceIndex(currentFlight) }).status, "idle_ready");
  currentFlight.phase = "duty";
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: resourceIndex(currentFlight) }).status, "idle_ready",
  "a phase without an extraction receipt is not active work");
  assert.equal(contracts.evaluateActor({ actor: miner, flight: currentFlight,
    legallyBased: true, evidenceIndex: resourceIndex(currentFlight, { activity: "extracting",
      workID: "cycle-1" }) }).status, "active");
});

test("support requires a resource-qualified miner in the same flight", () => {
  const route = { routeID: "mine", kind: "duty", systemID: 1,
    stationID: STATION.stationID, dutyAnchorID: 99, resourceFamily: "ore" };
  const support = actor("mining_support");
  const miner = actor("miner", { stockDrawn: false, awaitingStockShipTypeID: 123 });
  const currentFlight = { flightID: "mine-flight", family: "miner",
    actorIDs: [support.actorID, miner.actorID], routeID: route.routeID, phase: "docked",
    roleWorkContracts: contracts.buildFlightDeclarations(["mining_support", "miner"], route,
      { hostingFamily: "miner" }) };
  const result = contracts.evaluateActor({ actor: support, flight: currentFlight,
    flightActors: [support, miner], legallyBased: true, evidenceIndex: resourceIndex(currentFlight) });
  assert.equal(result.blocker, "NO_ELIGIBLE_SUPPORTED_MINER");
});

test("dynamic pirate domestic, supply and proactive work qualifies miners and support across all pirates", () => {
  for (const factionID of placement.PIRATE_FACTION_IDS) {
    for (const mode of ["domestic", "supply", "proactive"]) {
      for (const status of ["outbound", "mining", "mined", "returning"]) {
        const miner = actor("miner", { factionID, stockDrawn: true });
        const support = actor("mining_support", { factionID, stockDrawn: true });
        const currentFlight = flight(["miner", "mining_support"], {
          family: "miner", actorIDs: [miner.actorID, support.actorID], homeFactionID: factionID,
          pirateMining: { resource: "ore" }, phase: "duty", operationalBaseStationID: STATION.stationID,
          lowsecExpedition: { pirate: true, ownerID: "pirate-mining:flight-1:1000", status,
            minerFlightID: "flight-1", homeStationID: STATION.stationID, factionID,
            site: { systemID: 2, anchorID: 99 }, systemIDs: [1, 2],
            supply: mode !== "domestic", proactive: mode === "proactive" },
        });
        const before = structuredClone(currentFlight);
        const evidenceIndex = resourceIndex(currentFlight, { sourceAvailable: false });
        const result = contracts.evaluateFlight({ flight: currentFlight, actors: [miner, support],
          legallyBased: true, evidenceIndex });
        assert.equal(result.status, "active", `${factionID}:${mode}:${status}`);
        assert.deepEqual(result.blockers, []);
        assert.ok(result.results.every(row => row.workID === currentFlight.lowsecExpedition.ownerID));
        assert.deepEqual(currentFlight, before, "census qualification is read-only");
      }
    }
  }
});

test("dynamic pirate work never masks unissued pilots, whole-flight stock blockers or invalid operations", () => {
  const miner = actor("miner", { stockDrawn: true });
  const support = actor("mining_support", { stockDrawn: true });
  const currentFlight = flight(["miner", "mining_support"], {
    family: "miner", pirateMining: { resource: "ore" }, homeFactionID: 500020,
    operationalBaseStationID: STATION.stationID,
    lowsecExpedition: { pirate: true, ownerID: "operation", status: "mining", factionID: 500020,
      minerFlightID: "flight-1", homeStationID: STATION.stationID,
      site: { systemID: 2, anchorID: 99 }, systemIDs: [1, 2] },
  });
  const evaluate = evidenceIndex => contracts.evaluateFlight({ actors: [miner, support],
    flight: currentFlight, legallyBased: true, evidenceIndex });
  const evidenceIndex = resourceIndex(currentFlight);
  support.stockDrawn = false;
  support.awaitingStockShipTypeID = 123;
  assert.equal(evaluate(evidenceIndex).results[1].blocker, "AWAITING_CORPORATION_HULL_STOCK");
  const held = index({}, {}, () => true, { operatingBlocker: () => "AWAITING_CORPORATION_HULL_STOCK" });
  assert.ok(evaluate(held).results.every(row => row.blocker === "AWAITING_CORPORATION_HULL_STOCK"));
  support.stockDrawn = true;
  delete support.awaitingStockShipTypeID;
  for (const patch of [{ status: "complete" }, { minerFlightID: "another" },
    { homeStationID: 0 }, { site: { systemID: 2, anchorID: 0 } }, { systemIDs: [1] }]) {
    const original = currentFlight.lowsecExpedition;
    currentFlight.lowsecExpedition = { ...original, ...patch };
    assert.equal(evaluate(evidenceIndex).results[0].blocker, "NO_VALID_RESOURCE_WORK");
    assert.equal(evaluate(evidenceIndex).results[1].blocker, "NO_SUPPORTED_RESOURCE_WORK");
    currentFlight.lowsecExpedition = original;
  }
});

test("manufacturer work checks capability, facility, authorization, inputs and output", () => {
  const manufacturer = actor("manufacturer");
  const currentFlight = flight(["manufacturer"]);
  const pilot = { authoritativeActorID: manufacturer.actorID,
    manufacturerIdentityID: manufacturer.manufacturerIdentityID,
    stationID: STATION.stationID,
    intrinsicCapability: { manufacturing: { capable: true } },
    productionCapability: { capable: true } };
  const job = { jobID: "industry", status: "running", activityGroup: "manufacturing",
    manufacturerIdentityID: manufacturer.manufacturerIdentityID,
    stationID: STATION.stationID, corporationID: manufacturer.corporationID,
    productTypeID: 34, productQuantity: 10, inputs: [{ typeID: 35, quantity: 20 }] };
  const economy = { industryPilots: { pilot }, industryJobs: { job } };
  assert.equal(contracts.evaluateActor({ actor: manufacturer, flight: currentFlight,
    legallyBased: true, evidenceIndex: index(economy) }).status, "active");
  assert.equal(contracts.evaluateActor({ actor: manufacturer, flight: currentFlight,
    legallyBased: true, evidenceIndex: index(economy, {}, () => false) }).blocker,
  "UNAUTHORIZED_MANUFACTURING_HOST");
  const noOutput = { ...job, productQuantity: 0 };
  assert.equal(contracts.evaluateActor({ actor: manufacturer, flight: currentFlight,
    legallyBased: true, evidenceIndex: index({ ...economy, industryJobs: { noOutput } }) }).blocker,
  "MANUFACTURING_INPUT_OUTPUT_CONTRACT_INVALID");
  // A copying line is not manufacturing work: the Manufacturer is ready, not blocked.
  const science = { ...job, jobID: "science", activity: "copying", activityGroup: "science" };
  const scienceOnly = contracts.evaluateActor({ actor: manufacturer, flight: currentFlight,
    legallyBased: true, evidenceIndex: index({ ...economy, industryJobs: { science } }) });
  assert.equal(scienceOnly.status, "idle_ready");
  assert.equal(scienceOnly.usable, true);
  assert.equal(scienceOnly.operational, true);
});

// The catalog lists an empire industry base or a pirate headquarters with no
// production profile although the faction scheduler runs lines there. The census
// asks the same station view the scheduler plans against, so a station that view
// holds counts as a facility whether or not the public catalog agrees.
function manufacturerCase(overrides = {}) {
  const manufacturer = actor("manufacturer");
  const pilot = { authoritativeActorID: manufacturer.actorID,
    manufacturerIdentityID: manufacturer.manufacturerIdentityID, stationID: STATION.stationID,
    intrinsicCapability: { manufacturing: { capable: true } } };
  const job = { jobID: "industry", status: "running", activityGroup: "manufacturing",
    manufacturerIdentityID: manufacturer.manufacturerIdentityID,
    stationID: STATION.stationID, corporationID: manufacturer.corporationID,
    productTypeID: 34, productQuantity: 10, inputs: [{ typeID: 35, quantity: 20 }] };
  const evaluate = ({ station, jobs = {}, authorize = () => true }) => contracts.evaluateActor({
    actor: manufacturer, flight: flight(["manufacturer"]), legallyBased: true,
    evidenceIndex: contracts.buildEvidenceIndex({
      economyState: { industryPilots: { pilot }, industryJobs: jobs },
      livingState: {},
      getStation: () => station,
      authorizeHost: authorize,
    }) });
  return { manufacturer, pilot, job, evaluate, ...overrides };
}

test("an authorized industry base with no catalog production is usable and ready", () => {
  const { evaluate } = manufacturerCase();
  // Shape of the canonical view's entry for an empire industry base: a planning
  // production profile the raw catalog entry never had.
  const result = evaluate({ station: { stationID: STATION.stationID, factionResourceAccess: true,
    production: { 34: { batch: 1 } } } });
  assert.equal(result.status, "idle_ready");
  assert.equal(result.usable, true);
  assert.equal(result.operational, true);
  assert.equal(result.blocker, null);
});

test("a pirate facility counts as a production station for its own corporation", () => {
  const { evaluate } = manufacturerCase();
  const result = evaluate({ station: { stationID: STATION.stationID, pirateFacility: true,
    factionResourceAccess: true, production: { 34: { batch: 1 } } } });
  assert.equal(result.usable, true);
  assert.equal(result.status, "idle_ready");
});

test("a Manufacturer with no line is idle_ready, not blocked", () => {
  const { evaluate } = manufacturerCase();
  const result = evaluate({ station: STATION });
  assert.deepEqual(
    { status: result.status, usable: result.usable, operational: result.operational,
      blocker: result.blocker, capable: result.capable },
    { status: "idle_ready", usable: true, operational: true, blocker: null, capable: true });
});

test("a Manufacturer with a valid running line is active and operational", () => {
  const { evaluate, job } = manufacturerCase();
  const result = evaluate({ station: STATION, jobs: { job } });
  assert.equal(result.status, "active");
  assert.equal(result.operational, true);
  assert.equal(result.workID, "industry");
});

test("a station the industry view does not run is still blocked", () => {
  const { evaluate } = manufacturerCase();
  for (const production of [{}, undefined]) {
    const result = evaluate({ station: { stationID: STATION.stationID, production } });
    assert.equal(result.status, "blocked");
    assert.equal(result.blocker, "NO_PRODUCTION_QUEUE_OR_FACILITY_AT_STATION");
    assert.equal(result.usable, false);
    assert.equal(result.operational, false);
  }
  assert.equal(evaluate({ station: null }).blocker, "PRODUCTION_STATION_NOT_IN_CATALOG");
});

test("an unauthorized host stays blocked even with a facility and no line", () => {
  const { evaluate } = manufacturerCase();
  const result = evaluate({ station: STATION, authorize: () => false });
  assert.equal(result.status, "blocked");
  assert.equal(result.blocker, "UNAUTHORIZED_MANUFACTURING_HOST");
  assert.equal(result.usable, false);
  assert.equal(result.operational, false);
});

test("a line stuck in reservation is usable but not yet working", () => {
  const { evaluate, job } = manufacturerCase();
  const result = evaluate({ station: STATION, jobs: { job: { ...job, status: "reserving" } } });
  assert.equal(result.status, "blocked");
  assert.equal(result.blocker, "MANUFACTURING_INPUT_RESERVATION_PENDING");
  assert.equal(result.usable, true);
});

test("running work overrides an unresolved availability stamp only with a valid line at its station", () => {
  const { manufacturer, pilot, job } = manufacturerCase();
  const stamp = { allocated: true, available: true, usable: true, operational: false,
    schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" };
  const row = { ...pilot, corporationID: manufacturer.corporationID };
  const index = jobs => contracts.indexActiveManufacturingJobs({ industryJobs: jobs });
  const running = contracts.withRunningManufacturingWork(stamp, row, index({ job }));
  assert.equal(running.operational, true);
  assert.equal(running.status, "active");
  assert.equal(running.blocker, null);
  // Nothing running: the same object comes back, still unknown.
  assert.equal(contracts.withRunningManufacturingWork(stamp, row, index({})), stamp);
  // A line at another station, in another corporation, unfinished by contract, or
  // held in reservation is not evidence for this row.
  for (const bad of [{ stationID: 1 }, { corporationID: 2 }, { productQuantity: 0 },
    { status: "reserving" }, { lastError: "x" }, { activityGroup: "science", activity: "copying" }]) {
    assert.equal(contracts.withRunningManufacturingWork(stamp, row, index({ job: { ...job, ...bad } })), stamp,
      JSON.stringify(bad));
  }
  // A row the scheduler may not use gets no override.
  const ineligible = { ...stamp, schedulerEligible: false };
  assert.equal(contracts.withRunningManufacturingWork(ineligible, row, index({ job })), ineligible);
});

test("salvage and mixed flights qualify every actor independently", () => {
  const salvageFlight = flight(["salvager", "escort"], {
    family: "salvage",
    roleWorkContracts: contracts.buildFlightDeclarations(["salvager", "escort"],
      { routeID: "salvage-route", kind: "network", systemIDs: [1, 2] },
      { stationID: STATION.stationID, hostingFamily: "salvage" }),
  });
  const salvageJob = { jobID: "salvage-job", flightID: salvageFlight.flightID,
    siteID: "site", destinationStationID: STATION.stationID, status: "outbound" };
  const site = { siteID: "site", assignedJobID: salvageJob.jobID,
    wrecks: [{ salvage: [{ typeID: 1, quantity: 1 }] }] };
  const actors = [actor("salvager"), actor("escort")];
  const ready = contracts.evaluateFlight({ actors, flight: salvageFlight, legallyBased: true,
    evidenceIndex: index({ salvageJobs: { salvageJob }, salvageSites: { site } }) });
  assert.equal(ready.operational, true);
  const missingWreck = contracts.evaluateFlight({ actors, flight: salvageFlight, legallyBased: true,
    evidenceIndex: index({ salvageJobs: { salvageJob }, salvageSites: { site: { ...site, wrecks: [] } } }) });
  assert.equal(missingWreck.operational, false);
  assert.ok(missingWreck.blockers.includes("NO_RECOVERABLE_WRECK_ASSIGNMENT"));

  salvageJob.status = "returning";
  salvageJob.outputs = [{ typeID: 1, quantity: 2 }];
  salvageFlight.salvageManifest = { jobID: salvageJob.jobID, outputs: salvageJob.outputs };
  const returning = contracts.evaluateActor({ actor: actors[0], flight: salvageFlight,
    legallyBased: true,
    evidenceIndex: index({ salvageJobs: { salvageJob },
      salvageSites: {} }) });
  assert.equal(returning.status, "active",
    "finite recovered cargo remains valid return work after source cleanup");
  salvageJob.outputs = [];
  assert.equal(contracts.evaluateActor({ actor: actors[0], flight: salvageFlight,
    legallyBased: true,
    evidenceIndex: index({ salvageJobs: { salvageJob }, salvageSites: { site } }) }).operational,
  false, "a return with no recovery receipt is not operational");
});

test("placement contracts remain same-faction across specialists and pirate fallback", () => {
  for (const factionID of placement.ACTIVE_FACTION_IDS) {
    for (const role of Object.keys(contracts.CONTRACTS)) {
      const policy = placement.rolePolicy(factionID, role);
      assert.equal(policy.factionID, factionID);
      assert.ok(policy.corporationID > 0);
      assert.equal(policy.territoryFamily, placement.ROLE_TERRITORY_FAMILY[role]);
    }
  }
  const blood = placement.PIRATE_FACTION_IDS[2];
  assert.equal(new Set(Object.keys(contracts.CONTRACTS).map(role =>
    placement.rolePolicy(blood, role).corporationID)).size, 1,
  "Blood Raiders use their one canonical corporation for every role");
});

test("empire specialist, pirate specialist and pirate generalist hosts obey the same role contract", () => {
  const route = { routeID: "resource-route", kind: "duty", systemID: 1,
    stationID: STATION.stationID, dutyAnchorID: 99, resourceFamily: "ore" };
  const currentFlight = {
    flightID: "resource-flight",
    routeID: route.routeID,
    phase: "docked",
    roleWorkContracts: contracts.buildFlightDeclarations(["miner"], route, {
      hostingFamily: "miner",
    }),
  };
  const cases = [
    { label: "empire specialist", factionID: placement.EMPIRE_FACTION_IDS[0],
      corporationID: placement.rolePolicy(placement.EMPIRE_FACTION_IDS[0], "miner").corporationID,
      specialty: "mining" },
    { label: "pirate specialist", factionID: placement.PIRATE_FACTION_IDS[0],
      corporationID: 98_000_001, specialty: "mining", pirateFactionKey: "guristas" },
    { label: "pirate generalist", factionID: placement.PIRATE_FACTION_IDS[1],
      corporationID: placement.rolePolicy(placement.PIRATE_FACTION_IDS[1], "miner").corporationID,
      pirateFactionKey: "angels" },
  ];
  for (const row of cases) {
    const result = contracts.evaluateActor({
      actor: actor("miner", row),
      flight: currentFlight,
      legallyBased: true,
      evidenceIndex: resourceIndex(currentFlight),
    });
    assert.equal(result.status, "idle_ready", row.label);
  }
});

test("changing host permission immediately changes qualification", () => {
  const manufacturer = actor("manufacturer");
  const currentFlight = flight(["manufacturer"]);
  const economy = {
    industryPilots: { pilot: { authoritativeActorID: manufacturer.actorID,
      manufacturerIdentityID: manufacturer.manufacturerIdentityID, stationID: STATION.stationID,
      intrinsicCapability: { manufacturing: { capable: true } } } },
    industryJobs: { job: { jobID: "job", status: "running",
      manufacturerIdentityID: manufacturer.manufacturerIdentityID,
      stationID: STATION.stationID, corporationID: manufacturer.corporationID,
      productTypeID: 34, productQuantity: 1, inputs: [{ typeID: 35, quantity: 2 }] } },
  };
  let allowed = true;
  const result = () => contracts.evaluateActor({ actor: manufacturer, flight: currentFlight,
    legallyBased: true, evidenceIndex: index(economy, {}, () => allowed) });
  assert.equal(result().operational, true);
  allowed = false;
  assert.equal(result().blocker, "UNAUTHORIZED_MANUFACTURING_HOST");
});

test("the departure gate holds unassigned work and admits complete mixed assignments", () => {
  const mixedActors = [actor("shuttle"), actor("courier"), actor("market_operator")];
  const mixedFlight = flight(mixedActors.map(row => row.role));
  assert.equal(
    contracts.departureBlocker({ flight: mixedFlight, actors: mixedActors }),
    "NO_PICKUP_DELIVERY_COMPLETION_CONTRACT",
  );
  mixedFlight.freightJobID = "station-collection:1";
  assert.equal(contracts.departureBlocker({ flight: mixedFlight, actors: mixedActors }), null);
  mixedFlight.routeID = "changed-route";
  assert.equal(contracts.departureBlocker({ flight: mixedFlight, actors: mixedActors }),
    "NO_AUTHORED_TRAVEL_WORK");

  const manufacturerFlight = flight(["manufacturer"]);
  assert.equal(contracts.departureBlocker({ flight: manufacturerFlight,
    actors: [actor("manufacturer")] }), "STATION_MANUFACTURING_IS_DOCKED_WORK");
  const salvageFlight = flight(["salvager"]);
  assert.equal(contracts.departureBlocker({ flight: salvageFlight,
    actors: [actor("salvager")] }), "NO_RECOVERABLE_WRECK_ASSIGNMENT");
});

test("every faction and authorable role qualifies only from its own complete contract", () => {
  let evaluated = 0;
  for (const factionID of placement.ACTIVE_FACTION_IDS) {
    for (const role of Object.keys(contracts.CONTRACTS)) {
      const policy = placement.rolePolicy(factionID, role);
      const currentActor = actor(role, {
        actorID: `${factionID}-${role}`,
        factionID,
        corporationID: policy.corporationID,
        manufacturerIdentityID: role === "manufacturer" ? `manufacturer:${factionID}-${role}` : undefined,
      });
      const route = role === "miner" || role === "mining_support"
        ? { routeID: `${factionID}-${role}-route`, kind: "duty", systemID: 1,
          stationID: STATION.stationID, dutyAnchorID: 99, resourceFamily: "ore" }
        : { routeID: `${factionID}-${role}-route`, kind: "network", systemIDs: [1, 2],
          endpointStationIDs: [STATION.stationID, 60_000_002] };
      const currentFlight = {
        flightID: `${factionID}-${role}-flight`,
        family: policy.operatingFamily,
        phase: "docked",
        routeID: route.routeID,
        homeStationID: STATION.stationID,
        roleWorkContracts: contracts.buildFlightDeclarations([role], route, {
          stationID: STATION.stationID,
          hostingFamily: policy.territoryFamily,
        }),
      };
      const economy = {};
      if (role === "hauler") {
        economy.jobs = { freight: { jobID: "freight", assignedFlightID: currentFlight.flightID,
          status: "in_transit", typeID: 34, quantity: 1, cargoVolume: 1,
          sourceStationID: STATION.stationID,
          destinationStationID: 60_000_002, routeID: route.routeID, routeSpec: route,
          sourceReservationStatus: "applied" } };
        currentFlight.freightJobID = "freight";
      }
      if (role === "courier" || role === "market_operator") {
        economy.jobs = { collection: { jobID: "collection", assignedFlightID: currentFlight.flightID,
          stationCollection: true, stationTradeID: "trade", status: "in_transit",
          typeID: 34, quantity: 1, cargoVolume: 1,
          sourceStationID: STATION.stationID, destinationStationID: 60_000_002,
          collectionHomeStationID: STATION.stationID,
          routeID: route.routeID, routeSpec: route,
          returnRouteSpec: { routeID: `${route.routeID}-return`, kind: "network",
            systemIDs: [2, 1], endpointStationIDs: [60_000_002, STATION.stationID] },
          sourceReservationStatus: "not-required" } };
        economy.stationTrades = { trade: { tradeID: "trade", status: "awaiting_collection",
          stationID: 60_000_002, destinationStationID: STATION.stationID,
          collection: { jobID: "collection" } } };
        currentFlight.freightJobID = "collection";
      }
      if (role === "manufacturer") {
        economy.industryPilots = { pilot: { authoritativeActorID: currentActor.actorID,
          manufacturerIdentityID: currentActor.manufacturerIdentityID, stationID: STATION.stationID,
          intrinsicCapability: { manufacturing: { capable: true } } } };
        economy.industryJobs = { job: { jobID: "industry", status: "running",
          manufacturerIdentityID: currentActor.manufacturerIdentityID,
          stationID: STATION.stationID, corporationID: currentActor.corporationID,
          productTypeID: 34, productQuantity: 1, inputs: [{ typeID: 35, quantity: 2 }] } };
      }
      if (role === "salvager") {
        economy.salvageSites = { site: { siteID: "site", assignedJobID: "salvage",
          wrecks: [{ salvage: [{ typeID: 1, quantity: 1 }] }] } };
        economy.salvageJobs = { job: { jobID: "salvage", flightID: currentFlight.flightID,
          siteID: "site", destinationStationID: STATION.stationID, status: "outbound" } };
      }
      const evidenceIndex = role === "miner" || role === "mining_support"
        ? index(economy, { flights: { [currentFlight.flightID]: currentFlight } }, () => true, {
            inspectResourceWork: () => ({ evidenceAvailable: true, routeID: route.routeID,
              resourceFamily: "ore", resourceAnchorID: 99, sourceAvailable: true }),
          })
        : index(economy);
      const flightActors = role === "mining_support" ? [currentActor, actor("miner")] : [currentActor];
      const result = contracts.evaluateActor({ actor: currentActor, flight: currentFlight,
        flightActors, legallyBased: true, evidenceIndex });
      assert.equal(result.operational, true, `${factionID}/${role}: ${result.blocker}`);
      evaluated += 1;
    }
  }
  assert.equal(evaluated, 108);
});

test("an escort flying a mining expedition escort journey is doing qualified work", () => {
  const escorting = flight(["escort"], { family: "convoy",
    missionJourney: { kind: "mining_escort", ownerID: "MM-1" } });
  const result = contracts.evaluateActor({ actor: actor("escort"), flight: escorting,
    legallyBased: true, evidenceIndex: index({}) });
  assert.equal(result.operational, true);
  assert.equal(result.workID, "MM-1");
});

test("a shipment escort has qualified work and its client's empty return remains departure work", () => {
  const escorting = flight(["escort"], { family: "convoy",
    missionJourney: { kind: "shipment_escort", ownerID: "protection:freight-1" } });
  const result = contracts.evaluateActor({ actor: actor("escort"), flight: escorting,
    legallyBased: true, evidenceIndex: index() });
  assert.equal(result.operational, true);
  assert.equal(result.workID, "protection:freight-1");
  const returning = flight(["hauler"], { shipmentEscort: { returning: true } });
  assert.equal(contracts.departureBlocker({ flight: returning, actors: [actor("hauler")] }), null);
  returning.shipmentEscort.returning = false;
  assert.equal(contracts.departureBlocker({ flight: returning, actors: [actor("hauler")] }), "NO_FINITE_CARGO_CUSTODY");
});

test("supplied idle couriers and market operators remain blocked by a dangling cargo assignment or illegal base", () => {
  for (const role of ['courier', 'market_operator']) {
    const pilot = actor(role, { stockDrawn: true });
    const currentFlight = flight([role], { actorIDs: [pilot.actorID] });
    const evaluate = (legal = true) => contracts.evaluateActor({ actor: pilot, flight: currentFlight,
      flightActors: [pilot], legallyBased: legal, evidenceIndex: index() });
    assert.equal(evaluate().status, 'idle_ready');
    currentFlight.freightJobID = 'ghost';
    assert.equal(evaluate().status, 'blocked');
    delete currentFlight.freightJobID;
    assert.equal(evaluate(false).blocker, 'NO_LEGAL_OPERATING_BASE');
  }
});
