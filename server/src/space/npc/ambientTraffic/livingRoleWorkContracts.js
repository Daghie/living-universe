"use strict";

// Role work is evidence, not an implication of a route family.  This module is
// deliberately pure: planners author declarations, runtimes add current work
// records, and the census evaluates both without starting jobs or inventing
// stock.  An absent evidence index therefore remains unknown for old saves and
// stopped-server readers.

const manufacturerIdentity = require("./manufacturerIndustryIdentityBridge");
const planetTrip = require("../../../_secondary/planetaryOperators/planetTrip");

const UNKNOWN_REASON = "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244";

const CONTRACTS = Object.freeze({
  shuttle: Object.freeze({ work: "network_travel", blocker: "NO_AUTHORED_TRAVEL_WORK" }),
  courier: Object.freeze({ work: "station_collection", blocker: "NO_PICKUP_DELIVERY_COMPLETION_CONTRACT" }),
  hauler: Object.freeze({ work: "finite_freight", blocker: "NO_FINITE_CARGO_CUSTODY" }),
  market_operator: Object.freeze({ work: "market_collection", blocker: "NO_MARKET_COLLECTION_SETTLEMENT_PATH" }),
  manufacturer: Object.freeze({ work: "station_manufacturing", blocker: "NO_ACTIVE_MANUFACTURING_CONTRACT" }),
  miner: Object.freeze({ work: "resource_extraction", blocker: "NO_VALID_RESOURCE_WORK" }),
  mining_support: Object.freeze({ work: "resource_support", blocker: "NO_SUPPORTED_RESOURCE_WORK" }),
  salvager: Object.freeze({ work: "wreck_recovery", blocker: "NO_RECOVERABLE_WRECK_ASSIGNMENT" }),
  escort: Object.freeze({ work: "protective_duty", blocker: "NO_PROTECTED_FLIGHT_OR_DEFENSIVE_DUTY" }),
  police: Object.freeze({ work: "encounter_patrol", blocker: "NO_AUTHORED_ENCOUNTER_WORK" }),
  highsec_pirate: Object.freeze({ work: "encounter_raid", blocker: "NO_AUTHORED_ENCOUNTER_WORK" }),
  combat: Object.freeze({ work: "encounter_defence", blocker: "NO_AUTHORED_ENCOUNTER_WORK" }),
});

const ACTIVE_FREIGHT_STATUSES = new Set(["planet_trip", "reserving", "in_transit", "delivery_pending"]);
const ACTIVE_INDUSTRY_STATUSES = new Set(["reserving", "running", "output_pending"]);
const ACTIVE_SALVAGE_STATUSES = new Set(["outbound", "recovering", "returning", "delivery_pending"]);
const ACTIVE_COLLECTION_TRADE_STATUSES = new Set(["purchasing", "awaiting_collection"]);
const ACTIVE_ENCOUNTER_PHASES = new Set(["forming", "active", "resolving"]);

function text(value) {
  return String(value == null ? "" : value).trim();
}

function positive(value) {
  const number = Math.trunc(Number(value) || 0);
  return number > 0 ? number : 0;
}

function roleOf(actor) {
  return text(actor && (actor.role || actor.roleAssignment)).toLowerCase();
}

function activePhase(flight) {
  const phase = text(flight && flight.phase);
  return !["", "docked"].includes(phase) || flight && flight.materialized === true;
}

function groundedByStock(actor) {
  return positive(actor && actor.awaitingStockShipTypeID) > 0 &&
    actor && actor.stockDrawn !== true;
}

function state(status, details = {}) {
  const operational = status === "active" || status === "idle_ready";
  return {
    allocated: true,
    legallyBased: details.legallyBased === true,
    capable: details.capable === true,
    usable: details.usable === true,
    operational,
    status,
    blocker: operational ? null : text(details.blocker) || UNKNOWN_REASON,
    contract: details.contract || null,
    workID: text(details.workID) || null,
    workStage: text(details.workStage || details.stage) || null,
  };
}

function blocked(contract, blocker, details = {}) {
  return state("blocked", {
    legallyBased: details.legallyBased,
    capable: details.capable !== false,
    usable: details.usable === true,
    contract,
    blocker,
    workID: details.workID,
    workStage: details.workStage || details.stage,
  });
}

function declaredWork(role, flight) {
  const rows = flight && flight.roleWorkContracts;
  const row = rows && typeof rows === "object" ? rows[role] : null;
  return row && typeof row === "object" ? row : null;
}

function usableEndpointRoute(route) {
  const endpoints = route && route.endpointStationIDs;
  return Boolean(route && route.kind === "network" && text(route.routeID) &&
    Array.isArray(route.systemIDs) && route.systemIDs.length > 0 &&
    Array.isArray(endpoints) && endpoints.length === 2 &&
    positive(endpoints[0]) && positive(endpoints[1]) &&
    positive(endpoints[0]) !== positive(endpoints[1]));
}

function usableResourceRoute(route) {
  return Boolean(route && route.kind === "duty" && text(route.routeID) &&
    positive(route.systemID) && positive(route.stationID) &&
    positive(route.dutyAnchorID) && text(route.resourceFamily));
}

function usableCustodyRoute(route, sourceStationID = 0, destinationStationID = 0) {
  if (!route || !text(route.routeID) || !Array.isArray(route.systemIDs) ||
      route.systemIDs.length === 0 || route.systemIDs.some(systemID => !positive(systemID)) ||
      !Array.isArray(route.endpointStationIDs) || route.endpointStationIDs.length !== 2 ||
      route.endpointStationIDs.some(stationID => !positive(stationID)) ||
      positive(route.endpointStationIDs[0]) === positive(route.endpointStationIDs[1])) {
    return false;
  }
  return (!positive(sourceStationID) || positive(route.endpointStationIDs[0]) === positive(sourceStationID)) &&
    (!positive(destinationStationID) || positive(route.endpointStationIDs[1]) === positive(destinationStationID));
}

function buildFlightDeclarations(roles, route, options = {}) {
  const declarations = {};
  const routeID = text(route && route.routeID);
  const stationID = positive(options.stationID);
  const hostingFamily = text(options.hostingFamily);
  for (const role of new Set((roles || []).map(value => text(value).toLowerCase()).filter(Boolean))) {
    const contract = CONTRACTS[role];
    if (!contract) continue;
    if (role === "shuttle" && ["hauler", "shuttle"].includes(hostingFamily) &&
        usableEndpointRoute(route)) {
      declarations[role] = {
        kind: contract.work,
        routeID,
        sourceStationID: positive(route.endpointStationIDs[0]),
        destinationStationID: positive(route.endpointStationIDs[1]),
      };
    } else if (["miner", "mining_support"].includes(role) &&
        (hostingFamily === "miner" || options.pirateMining === true) &&
        usableResourceRoute(route)) {
      declarations[role] = {
        kind: contract.work,
        routeID,
        systemID: positive(route.systemID),
        stationID: positive(route.stationID),
        resourceAnchorID: positive(route.dutyAnchorID),
        resourceFamily: text(route.resourceFamily),
      };
    } else if (role === "manufacturer" && (stationID || options.manufacturerActors?.length)) {
      declarations[role] = options.manufacturerActors
        ? buildManufacturerDeclaration(options.manufacturerActors, options.manufacturerWorkplaces)
        : { kind: contract.work, stationID };
    } else if (role === "escort" && routeID) {
      declarations[role] = { kind: contract.work, duty: "defensive_standby", routeID };
    } else if (["police", "highsec_pirate", "combat"].includes(role) && routeID) {
      declarations[role] = {
        kind: contract.work,
        duty: role === "highsec_pirate" ? "raid_patrol" : role === "police" ? "law_patrol" : "territorial_defence",
        routeID,
      };
    }
  }
  return declarations;
}

// The workforce owns workplaces. A mixed flight cannot have one shared factory;
// the station alias is present only when every Manufacturer works at that station.
function buildManufacturerDeclaration(actors, workplaces) {
  const workplacesByActorID = {};
  for (const actor of actors.filter(manufacturerIdentity.isManufacturerActor)
    .sort((a, b) => text(a.actorID).localeCompare(text(b.actorID)))) {
    const row = workplaces?.get(text(actor.actorID));
    const workplace = row && Number(row.corporationID) === Number(actor.corporationID) ? row : null;
    workplacesByActorID[text(actor.actorID)] = {
      corporationID: positive(actor.corporationID),
      stationID: positive(workplace?.stationID || actor.manufacturerWorkplaceStationID || actor.homeStationID),
      systemID: positive(workplace?.systemID || actor.manufacturerWorkplaceSystemID || actor.homeSystemID),
    };
  }
  const stations = new Set(Object.values(workplacesByActorID).map(row => row.stationID));
  return { kind: CONTRACTS.manufacturer.work, workplacesByActorID,
    ...(stations.size === 1 ? { stationID: [...stations][0] } : {}) };
}

function manufacturerDeclarationMatches(declaration, actor, workplace) {
  const row = declaration?.workplacesByActorID?.[text(actor.actorID)];
  if (declaration?.kind !== CONTRACTS.manufacturer.work || !row ||
      Number(row.corporationID) !== Number(workplace.corporationID) ||
      Number(row.stationID) !== Number(workplace.stationID) || Number(row.systemID) !== Number(workplace.systemID)) return false;
  const stations = new Set(Object.values(declaration.workplacesByActorID).map(entry => Number(entry?.stationID)));
  return stations.size === 1 ? Number(declaration.stationID) === [...stations][0] : declaration.stationID === undefined;
}

// A manufacturing line, as opposed to research or copying, that has not finished.
function isActiveManufacturingJob(job) {
  if (!job || !ACTIVE_INDUSTRY_STATUSES.has(text(job.status))) return false;
  const activityGroup = text(job.activityGroup).toLowerCase();
  const activity = text(job.activity).toLowerCase();
  return activityGroup === "manufacturing" ||
    !(activityGroup || activity && activity !== "manufacturing");
}

// A line that names what it builds, how many, and from which finite inputs.
function hasManufacturingContract(job) {
  return Boolean(job && positive(job.productTypeID) && positive(job.productQuantity) &&
    Array.isArray(job.inputs) && job.inputs.length > 0 &&
    job.inputs.every(input => positive(input && input.typeID) && positive(input && input.quantity)));
}

// The one line that proves a Manufacturer is working right now: hosted at the
// given station by the given corporation, with a valid input/output contract,
// past reservation and carrying no error. Shared by the census and the Industry
// projection so both call the same evidence "running".
function findRunningManufacturingJob(jobs, stationID, corporationID) {
  for (const job of jobs || []) {
    if (Number(job.stationID) !== Number(stationID) ||
        Number(job.corporationID) !== Number(corporationID)) continue;
    if (hasManufacturingContract(job) && text(job.status) !== "reserving" && !job.lastError) return job;
  }
  return null;
}

// Active manufacturing lines keyed by Manufacturer identity. One pass over the
// job table; callers ask per identity afterwards.
function indexActiveManufacturingJobs(economyState) {
  const byIdentityID = new Map();
  for (const job of Object.values(economyState && economyState.industryJobs || {})) {
    if (!isActiveManufacturingJob(job)) continue;
    const identityID = manufacturerIdentity.getIdentityID(job);
    if (!identityID) continue;
    if (!byIdentityID.has(identityID)) byIdentityID.set(identityID, []);
    byIdentityID.get(identityID).push(job);
  }
  return byIdentityID;
}

// A facility-backed Manufacturer row carries operational:false with an
// unresolved (#244) reason, because a station catalog alone never proves work.
// A valid running line at the row's own station does. Returns the row's own
// availability unchanged when there is no such line, so unknown stays unknown.
function withRunningManufacturingWork(availability, row, jobsByIdentityID) {
  if (!availability || availability.schedulerEligible !== true) return availability;
  const identityID = manufacturerIdentity.getIdentityID(row);
  const job = identityID && jobsByIdentityID instanceof Map
    ? findRunningManufacturingJob(jobsByIdentityID.get(identityID), row.stationID, row.corporationID)
    : null;
  if (!job) return availability;
  return { ...availability, operational: true, status: "active", blocker: null,
    workID: text(job.jobID) || null };
}

// The evidence index as a generator: it yields between rows so a caller with a
// time budget (the Monitor's status refresh, b22 A1b) can build it in slices
// instead of in one O(economy tables) walk. `buildEvidenceIndex` drives it to
// completion, so the answer is the same either way.
function* buildEvidenceIndexSteps(options = {}) {
  let steps = 0;
  const livingState = options.livingState && typeof options.livingState === "object"
    ? options.livingState : {};
  const economyState = options.economyState && typeof options.economyState === "object"
    ? options.economyState : {};
  const byFlightID = new Map();
  const workersByActorID = new Map();
  const workersByIdentityID = new Map();
  const industryJobsByIdentityID = new Map();
  const encountersByID = new Map();
  const work = {
    builds: 1,
    jobsVisited: 0,
    tradesVisited: 0,
    industryPilotsVisited: 0,
    industryJobsVisited: 0,
    salvageJobsVisited: 0,
    salvageSitesVisited: 0,
    miningDepositsVisited: 0,
    resourceFlightsVisited: 0,
    encountersVisited: 0,
  };
  const forFlight = flightID => {
    const key = text(flightID);
    if (!byFlightID.has(key)) byFlightID.set(key, {});
    return byFlightID.get(key);
  };
  const trades = new Map();
  for (const trade of Object.values(economyState.stationTrades || {})) {
    work.tradesVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (trade && trade.tradeID) trades.set(String(trade.tradeID), trade);
  }
  for (const job of Object.values(economyState.jobs || {})) {
    work.jobsVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!job || !job.assignedFlightID || !ACTIVE_FREIGHT_STATUSES.has(text(job.status))) continue;
    const row = forFlight(job.assignedFlightID);
    if (job.stationCollection === true) {
      row.collectionJob = job;
      row.stationTrade = trades.get(text(job.stationTradeID)) || null;
    } else {
      row.freightJob = job;
    }
  }
  for (const worker of Object.values(economyState.industryPilots || {})) {
    work.industryPilotsVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!worker || typeof worker !== "object") continue;
    const actorID = text(worker.authoritativeActorID || worker.actorID);
    const identityID = manufacturerIdentity.getIdentityID(worker);
    if (actorID) workersByActorID.set(actorID, worker);
    if (identityID) workersByIdentityID.set(identityID, worker);
  }
  for (const job of Object.values(economyState.industryJobs || {})) {
    work.industryJobsVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!isActiveManufacturingJob(job)) continue;
    const identityID = manufacturerIdentity.getIdentityID(job);
    if (identityID) {
      if (!industryJobsByIdentityID.has(identityID)) industryJobsByIdentityID.set(identityID, []);
      industryJobsByIdentityID.get(identityID).push(job);
    }
  }
  const sites = new Map();
  for (const site of Object.values(economyState.salvageSites || {})) {
    work.salvageSitesVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (site && site.siteID) sites.set(String(site.siteID), site);
  }
  for (const job of Object.values(economyState.salvageJobs || {})) {
    work.salvageJobsVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!job || !job.flightID || !ACTIVE_SALVAGE_STATUSES.has(text(job.status))) continue;
    const row = forFlight(job.flightID);
    row.salvageJob = job;
    row.salvageSite = sites.get(text(job.siteID)) || null;
  }
  for (const deposit of Object.values(economyState.miningDeposits || {})) {
    work.miningDepositsVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!deposit || !deposit.assignedFlightID || ["delivered", "failed", "lost", "held"].includes(text(deposit.status))) continue;
    forFlight(deposit.assignedFlightID).miningDeposit = deposit;
  }
  for (const encounter of Object.values(livingState.encounters || {})) {
    work.encountersVisited += 1;
    if ((++steps & 255) === 0) yield;
    if (!encounter || !encounter.encounterID ||
        (encounter.phase && !ACTIVE_ENCOUNTER_PHASES.has(text(encounter.phase)))) continue;
    encountersByID.set(String(encounter.encounterID), encounter);
  }
  if (typeof options.inspectResourceWork === "function") {
    for (const flight of Object.values(livingState.flights || {})) {
      if (!flight || (flight.family !== "miner" &&
          !declaredWork("miner", flight) && !declaredWork("mining_support", flight))) continue;
      work.resourceFlightsVisited += 1;
      // LU T3c: one flight per step - a flight's resource read can visit a whole system's rocks, so
      // 16 of them in one step overran the 5 ms slice budget. A yield costs well under a microsecond.
      ++steps;
      yield "resource";
      const row = forFlight(flight.flightID);
      try {
        row.resourceWork = options.inspectResourceWork(flight);
      } catch (_error) {
        row.resourceWork = { evidenceAvailable: false };
      }
    }
    const resourceWork = options.inspectResourceWork.work;
    work.resourceSystemReads = Number(resourceWork && resourceWork.resourceSystemReads) || 0;
    work.resourceEntitiesVisited = Number(resourceWork && resourceWork.resourceEntitiesVisited) || 0;
  } else {
    work.resourceSystemReads = 0;
    work.resourceEntitiesVisited = 0;
  }
  return {
    byFlightID,
    retirementsByOperationID: new Map(Object.values(livingState.retirements || {})
      .filter(record => record && record.operationID)
      .map(record => [String(record.operationID), record])),
    workersByActorID,
    workersByIdentityID,
    industryJobsByIdentityID,
    encountersByID,
    // A targeted roster lookup also serves activity readers which evaluate one
    // pilot at a time without materializing every flight's whole crew.
    getActor: actorID => livingState.actors?.[text(actorID)] || null,
    getStation: typeof options.getStation === "function" ? options.getStation : null,
    authorizeHost: typeof options.authorizeHost === "function" ? options.authorizeHost : null,
    authorizeActorBase: typeof options.authorizeActorBase === "function"
      ? options.authorizeActorBase : null,
    operatingBlocker: typeof options.operatingBlocker === "function"
      ? options.operatingBlocker : null,
    work,
  };
}

function buildEvidenceIndex(options = {}) {
  const steps = buildEvidenceIndexSteps(options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function collectionLifecycle(evidence, flight) {
  const job = evidence && evidence.collectionJob;
  const trade = evidence && evidence.stationTrade;
  const invalid = blocker => ({ valid: false, blocker });
  if (!job || !trade || job.stationCollection !== true ||
      text(job.assignedFlightID) !== text(flight && flight.flightID) ||
      text(flight && flight.freightJobID) !== text(job.jobID) ||
      !ACTIVE_FREIGHT_STATUSES.has(text(job.status)) ||
      !ACTIVE_COLLECTION_TRADE_STATUSES.has(text(trade.status)) ||
      text(trade.collection && trade.collection.jobID) !== text(job.jobID) ||
      positive(job.quantity) === 0 || positive(job.typeID) === 0 ||
      !(Number(job.cargoVolume) > 0 && Number.isFinite(Number(job.cargoVolume))) ||
      text(job.sourceReservationStatus) !== "not-required" ||
      positive(job.collectionHomeStationID) === 0 ||
      positive(trade.stationID) === 0 || positive(trade.destinationStationID) === 0 ||
      !usableCustodyRoute(job.returnRouteSpec, trade.stationID, trade.destinationStationID)) {
    return invalid("INVALID_MARKET_COLLECTION_CONTRACT");
  }
  const returning = trade.collection.returning === true;
  const expectedSource = returning ? trade.stationID : job.collectionHomeStationID;
  const expectedDestination = returning ? trade.destinationStationID : trade.stationID;
  if (!usableCustodyRoute(job.routeSpec, expectedSource, expectedDestination) ||
      text(job.routeID) !== text(job.routeSpec.routeID)) {
    return invalid("INVALID_MARKET_COLLECTION_ROUTE");
  }
  if (text(job.status) === "reserving") {
    return { valid: true, active: false, usable: true, stage: "awaiting_pickup_assignment",
      blocker: "COLLECTION_PICKUP_ASSIGNMENT_PENDING" };
  }
  if (!returning && text(job.status) === "delivery_pending") {
    return { valid: true, active: false, usable: true,
      stage: text(trade.status) === "purchasing" ? "awaiting_purchase" : "awaiting_return_assignment",
      blocker: text(trade.status) === "purchasing"
        ? "COLLECTION_PURCHASE_PENDING" : "COLLECTION_RETURN_ASSIGNMENT_PENDING" };
  }
  if (returning && (trade.collection.ready !== true || text(trade.status) !== "awaiting_collection")) {
    return invalid("COLLECTION_CARGO_CUSTODY_UNPROVEN");
  }
  return { valid: true, active: true, usable: true,
    stage: returning
      ? text(job.status) === "delivery_pending" ? "awaiting_settlement" : "cargo_in_custody"
      : "assigned_pickup" };
}

function validFreight(job, flightID) {
  return Boolean(job && text(job.assignedFlightID) === text(flightID) &&
    ACTIVE_FREIGHT_STATUSES.has(text(job.status)) && positive(job.quantity) && positive(job.typeID) &&
    Number(job.cargoVolume) > 0 && Number.isFinite(Number(job.cargoVolume)) &&
    positive(job.sourceStationID) && positive(job.destinationStationID) &&
    (planetTrip.isPendingTrip(job) || text(job.routeID) === text(job.routeSpec && job.routeSpec.routeID) &&
      usableCustodyRoute(job.routeSpec, job.sourceStationID, job.destinationStationID)));
}

function validResourceDeclaration(declaration, contract, flight) {
  const assignedRouteID = text(flight && flight.dutyRelocation && flight.dutyRelocation.dutyRouteID) ||
    text(flight && flight.routeID);
  return Boolean(declaration && declaration.kind === contract.work &&
    text(declaration.routeID) === assignedRouteID && positive(declaration.systemID) &&
    positive(declaration.stationID) && positive(declaration.resourceAnchorID) &&
    text(declaration.resourceFamily));
}

function resourceQualification(contract, declaration, evidence, flight) {
  // An ice request temporarily owns an ore wing. Its validated expedition is
  // the work contract while travelling, mining and settling, just as a pirate
  // expedition owns a wing whose permanent route remains at its home base.
  const ice = flight?.knownSpaceIceExpedition || flight?.gasExpedition;
  const miningFamily = ice?.resourceFamily || "ice";
  if (flight?.family === "miner" && ice &&
      ["outbound", "mining", "delivering", "settling", "returning"].includes(text(ice.status)) &&
      text(ice.ownerID) && (miningFamily === "gas" || text(ice.ownerID) === text(flight.missionID)) &&
      positive(ice.supplierCorporationID) === positive(flight.homeCorporationID) &&
      positive(ice.supplierCorporationID) && positive(ice.factionID) === positive(flight.homeFactionID) &&
      positive(ice.factionID) && positive(ice.typeID) && positive(ice.site?.systemID) &&
      positive(ice.site?.dutyAnchorID || ice.site?.anchorID) && text(ice.site?.resourceFamily) === miningFamily) {
    return { status: "active", blocker: null, workID: text(ice.ownerID) };
  }
  // Pirate miners are dispatched onto dynamic sites from stronghold/patrol
  // routes. Their issued expedition is the work contract, not that static
  // route. Legal-base and whole-crew stock checks already ran in evaluateActor.
  const op = flight && flight.lowsecExpedition;
  const site = op && op.site;
  if (flight && flight.family === "miner" && flight.pirateMining && op && op.pirate === true &&
      ["ore", "moon"].includes(text(flight.pirateMining.resource)) &&
      ["outbound", "mining", "mined", "returning"].includes(text(op.status)) &&
      text(op.ownerID) && text(op.minerFlightID) === text(flight.flightID) &&
      positive(op.homeStationID) === positive(flight.operationalBaseStationID || flight.homeStationID) &&
      positive(op.homeStationID) && positive(op.factionID) === positive(flight.homeFactionID) &&
      positive(op.factionID) && positive(site && site.systemID) &&
      positive(site && (site.dutyAnchorID || site.anchorID)) &&
      Array.isArray(op.systemIDs) && op.systemIDs.includes(positive(site.systemID))) {
    return { status: "active", blocker: null, workID: text(op.ownerID) };
  }
  if (!validResourceDeclaration(declaration, contract, flight)) {
    return { status: "blocked", blocker: contract.blocker };
  }
  const resource = evidence && evidence.resourceWork;
  if (!resource || resource.evidenceAvailable !== true) {
    return { status: "unknown", blocker: "RESOURCE_WORK_EVIDENCE_UNAVAILABLE" };
  }
  if (text(resource.routeID) !== text(declaration.routeID) ||
      text(resource.resourceFamily) !== text(declaration.resourceFamily) ||
      positive(resource.resourceAnchorID) !== positive(declaration.resourceAnchorID)) {
    return { status: "blocked", blocker: "RESOURCE_ASSIGNMENT_MISMATCH" };
  }
  const custody = resource.cargoInCustody === true;
  const settlement = resource.settlementPending === true || Boolean(evidence && evidence.miningDeposit);
  if (resource.sourceAvailable !== true && !custody && !settlement) {
    return { status: "blocked", blocker: text(resource.blocker) || "NO_AVAILABLE_RESOURCE_SOURCE" };
  }
  const active = ["extracting", "returning", "settling", "relocating"]
    .includes(text(resource.activity));
  return { status: active ? "active" : "idle_ready", blocker: null,
    workID: text(resource.workID) || null };
}

function evaluateManufacturer(actor, flight, index, legal) {
  const identityID = manufacturerIdentity.getIdentityID(actor);
  const worker = index.workersByActorID.get(text(actor && actor.actorID)) ||
    index.workersByIdentityID.get(identityID) || null;
  const intrinsic = worker && worker.intrinsicCapability;
  const capable = Boolean(worker && (
    intrinsic && intrinsic.manufacturing && intrinsic.manufacturing.capable === true ||
    worker.productionCapability && worker.productionCapability.capable !== false
  ));
  if (!worker) return blocked(CONTRACTS.manufacturer, "MANUFACTURER_WORKFORCE_PROJECTION_MISSING", { legallyBased: legal, capable: false });
  if (!capable) return blocked(CONTRACTS.manufacturer, "NO_MANUFACTURING_SLOTS_OR_SKILLS", { legallyBased: legal, capable: false });
  const stationID = positive(worker.stationID || actor.homeStationID || flight && flight.homeStationID);
  if (!stationID) return blocked(CONTRACTS.manufacturer, "NO_REAL_PRODUCTION_STATION_OR_WORK_PATH", { legallyBased: legal, capable });
  const station = index.getStation ? index.getStation(stationID) : null;
  if (!station) return blocked(CONTRACTS.manufacturer, "PRODUCTION_STATION_NOT_IN_CATALOG", { legallyBased: legal, capable });
  const jobs = index.industryJobsByIdentityID.get(identityID) || [];
  const hostedJobs = jobs.filter(job =>
    Number(job.stationID) === stationID &&
    Number(job.corporationID) === Number(actor.corporationID));
  // A running job is a stronger facility receipt than the public catalog: the
  // faction economy can legally project an authorized hosted base into its
  // production station view without adding that base to public market seed.
  if ((!station.production || Object.keys(station.production).length === 0) && hostedJobs.length === 0) {
    return blocked(CONTRACTS.manufacturer, "NO_PRODUCTION_QUEUE_OR_FACILITY_AT_STATION", { legallyBased: legal, capable });
  }
  if (!index.authorizeHost || index.authorizeHost(Number(actor.corporationID), stationID) !== true) {
    return blocked(CONTRACTS.manufacturer, "UNAUTHORIZED_MANUFACTURING_HOST", { legallyBased: legal, capable });
  }
  // Ready and waiting is not blocked: an authorized, capable Manufacturer at a
  // facility with no line yet is usable work capacity awaiting an order, the
  // same idle_ready every other role reports when its duty is authored but not
  // currently running. Blocked stays for a missing facility, host or contract.
  if (jobs.length === 0) {
    return state("idle_ready", {
      legallyBased: legal, capable, usable: true, contract: CONTRACTS.manufacturer,
    });
  }
  const validJobs = hostedJobs.filter(hasManufacturingContract);
  if (validJobs.length === 0) {
    return blocked(CONTRACTS.manufacturer, "MANUFACTURING_INPUT_OUTPUT_CONTRACT_INVALID", {
      legallyBased: legal, capable, usable: true, workID: jobs[0] && jobs[0].jobID,
    });
  }
  const activeJob = validJobs.find(job => text(job.status) !== "reserving" && !job.lastError);
  if (!activeJob) {
    const pendingJob = validJobs[0];
    return blocked(CONTRACTS.manufacturer,
      text(pendingJob.lastError) || "MANUFACTURING_INPUT_RESERVATION_PENDING", {
        legallyBased: legal, capable, usable: true, workID: pendingJob.jobID,
      });
  }
  return state("active", {
    legallyBased: legal, capable, usable: true,
    contract: CONTRACTS.manufacturer, workID: activeJob.jobID,
  });
}

function evaluateActor(options = {}) {
  const actor = options.actor || {};
  const flight = options.flight || null;
  const role = roleOf(actor);
  const contract = CONTRACTS[role] || null;
  const index = options.evidenceIndex;
  let legal = options.legallyBased === true;
  if (index && index.authorizeActorBase) {
    const audited = index.authorizeActorBase(actor, flight);
    if (audited == null) {
      return state("unknown", { legallyBased: false, capable: true,
        blocker: "LEGAL_OPERATING_BASE_EVIDENCE_UNAVAILABLE", contract });
    }
    legal = audited === true;
  }
  if (!contract) return blocked(null, "AUTHORABLE_ROLE_CONTRACT_MISSING", { legallyBased: legal, capable: false });
  if (!legal) return blocked(contract, "NO_LEGAL_OPERATING_BASE", { legallyBased: false, capable: true });
  if (!index) return state("unknown", { legallyBased: true, capable: true, blocker: UNKNOWN_REASON, contract });
  const evidence = index.byFlightID.get(text(flight && flight.flightID)) || {};
  const declaration = declaredWork(role, flight);
  const replacementOperationID = text(flight && flight.retirementReplacementOperationID);
  const replacementRetirement = replacementOperationID &&
    index.retirementsByOperationID instanceof Map
    ? index.retirementsByOperationID.get(replacementOperationID)
    : null;
  const replacementActivationPending = replacementOperationID &&
    text(replacementRetirement && replacementRetirement.state) !== "replacement_activated";
  const operatingBlocker = replacementActivationPending
    ? "RETIREMENT_REPLACEMENT_ACTIVATION_PENDING"
    : groundedByStock(actor)
    ? "AWAITING_CORPORATION_HULL_STOCK"
    : index.operatingBlocker && text(index.operatingBlocker(flight, actor));
  if (operatingBlocker) {
    return blocked(contract, operatingBlocker, { legallyBased: legal, capable: true, usable: false });
  }

  if (role === "manufacturer") return evaluateManufacturer(actor, flight, index, legal);
  if (role === "courier" || role === "market_operator") {
    if (["hauler", "convoy"].includes(flight?.family) &&
        !evidence.collectionJob && !evidence.freightJob && !text(flight?.freightJobID) && !flight?.freightManifest) {
      return state("idle_ready", { legallyBased: legal, capable: true, usable: true, contract });
    }
    const lifecycle = collectionLifecycle(evidence, flight);
    if (!lifecycle.valid || !lifecycle.active) {
      return blocked(contract, lifecycle.blocker || contract.blocker, {
        legallyBased: legal, usable: lifecycle.usable === true,
        workID: evidence.collectionJob && evidence.collectionJob.jobID,
        stage: lifecycle.stage,
      });
    }
    return state("active", { legallyBased: legal, capable: true, usable: true, contract,
      workID: evidence.collectionJob.jobID, stage: lifecycle.stage });
  }
  if (role === "hauler") {
    const job = evidence.freightJob || evidence.collectionJob;
    // Idle capacity has no custody yet. Match the real-carrier planner's family
    // and lead-pilot rule after the legal-base and issued-hull checks above.
    // A dangling assignment or cargo manifest remains blocked, never idle.
    const leadID = text(flight && flight.actorIDs && flight.actorIDs[0]);
    const lead = (options.flightActors || []).find(row => text(row.actorID) === leadID) || index.getActor?.(leadID);
    if (!job && !text(flight && flight.freightJobID) && !flight?.freightManifest &&
        ["hauler", "convoy"].includes(text(flight && flight.family)) && roleOf(lead) === "hauler") {
      return state("idle_ready", { legallyBased: legal, capable: true, usable: true, contract });
    }
    if (!validFreight(job, flight && flight.flightID)) return blocked(contract, contract.blocker, { legallyBased: legal });
    if (planetTrip.isPendingTrip(job)) {
      return state("active", { legallyBased: legal, capable: true, usable: true, contract,
        workID: job.jobID, stage: "assigned_pickup" });
    }
    if (!["applied", "not-required"].includes(text(job.sourceReservationStatus))) {
      return blocked(contract, "FREIGHT_SOURCE_CUSTODY_PENDING", { legallyBased: legal, usable: true, workID: job.jobID });
    }
    if (job.stationCollection === true) {
      const lifecycle = collectionLifecycle(evidence, flight);
      if (!lifecycle.valid || !lifecycle.active) {
        return blocked(contract, lifecycle.blocker || contract.blocker, {
          legallyBased: legal, usable: lifecycle.usable === true, workID: job.jobID,
          stage: lifecycle.stage,
        });
      }
    }
    return state("active", { legallyBased: legal, capable: true, usable: true, contract, workID: job.jobID });
  }
  if (role === "salvager") {
    const job = evidence.salvageJob;
    const site = evidence.salvageSite;
    const recoverable = site && Array.isArray(site.wrecks) && site.wrecks.some(wreck =>
      Array.isArray(wreck.salvage) && wreck.salvage.some(item => positive(item.quantity)));
    const assigned = Boolean(job && text(job.flightID) === text(flight && flight.flightID) &&
      positive(job.destinationStationID));
    const sourceAssigned = Boolean(site && text(site.assignedJobID) === text(job && job.jobID));
    const outputs = Array.isArray(job && job.outputs) ? job.outputs : [];
    const finiteReturn = outputs.length > 0 && outputs.every(item =>
      positive(item && item.typeID) && positive(item && item.quantity)) &&
      flight && flight.salvageManifest && text(flight.salvageManifest.jobID) === text(job && job.jobID);
    const outbound = job && ["outbound", "recovering"].includes(text(job.status));
    const returning = job && ["returning", "delivery_pending"].includes(text(job.status));
    if (!assigned || outbound && (!sourceAssigned || !recoverable) ||
        returning && !finiteReturn || (!outbound && !returning)) {
      return blocked(contract, contract.blocker, { legallyBased: legal });
    }
    return state("active", { legallyBased: legal, capable: true, usable: true, contract, workID: job.jobID });
  }
  if (role === "miner" || role === "mining_support") {
    const miners = (options.flightActors || []).filter(row => roleOf(row) === "miner");
    const eligibleMiner = role === "miner" || miners.some(row => !groundedByStock(row));
    if (!eligibleMiner) return blocked(contract, "NO_ELIGIBLE_SUPPORTED_MINER", { legallyBased: legal });
    const qualification = resourceQualification(contract, declaration, evidence, flight);
    if (qualification.status === "unknown") {
      return state("unknown", { legallyBased: legal, capable: true,
        blocker: qualification.blocker, contract });
    }
    if (qualification.status === "blocked") {
      return blocked(contract, role === "mining_support" && qualification.blocker === contract.blocker
        ? CONTRACTS.mining_support.blocker : qualification.blocker, { legallyBased: legal });
    }
    const status = evidence.miningDeposit ? "active" : qualification.status;
    return state(status, {
      legallyBased: legal, capable: true, usable: true, contract,
      workID: evidence.miningDeposit && (evidence.miningDeposit.depositID || evidence.miningDeposit.manifestID) ||
        qualification.workID,
    });
  }
  if (role === "escort") {
    const journey = flight && flight.missionJourney;
    const authoredDuty = declaration && declaration.kind === contract.work &&
      declaration.duty === "defensive_standby" &&
      text(declaration.routeID) === text(flight && flight.routeID);
    const duty = text(journey && journey.kind || authoredDuty && declaration.duty);
    const assigned = Boolean(flight && flight.securityAssignment) ||
      Boolean(evidence.salvageJob) ||
      ["security_standby", "security_response", "traffic_escort", "shipment_escort", "defensive_standby", "mining_escort"].includes(duty);
    if (!assigned) return blocked(contract, contract.blocker, { legallyBased: legal });
    return state(activePhase(flight) || evidence.salvageJob ? "active" : "idle_ready", {
      legallyBased: legal, capable: true, usable: true, contract,
      workID: journey && journey.ownerID || flight && flight.securityAssignment && flight.securityAssignment.ownerID,
    });
  }
  if (["police", "highsec_pirate", "combat"].includes(role)) {
    const encounter = flight && index.encountersByID.get(text(flight.encounterID));
    const authored = declaration && declaration.kind === contract.work && text(declaration.duty) &&
      text(declaration.routeID) === text(flight && flight.routeID);
    if (!encounter && !authored) return blocked(contract, contract.blocker, { legallyBased: legal });
    return state(encounter || activePhase(flight) ? "active" : "idle_ready", {
      legallyBased: legal, capable: true, usable: true, contract,
      workID: encounter && encounter.encounterID || declaration && declaration.routeID,
    });
  }
  if (role === "shuttle") {
    const authored = declaration && declaration.kind === contract.work &&
      text(declaration.routeID) === text(flight && flight.routeID) &&
      positive(declaration.sourceStationID) && positive(declaration.destinationStationID) &&
      positive(declaration.sourceStationID) !== positive(declaration.destinationStationID);
    if (!authored) return blocked(contract, contract.blocker, { legallyBased: legal });
    return state(activePhase(flight) ? "active" : "idle_ready", {
      legallyBased: legal, capable: true, usable: true, contract, workID: declaration.routeID,
    });
  }
  return state("unknown", { legallyBased: legal, capable: true, blocker: UNKNOWN_REASON, contract });
}

function evaluateFlight(options = {}) {
  const actors = Array.isArray(options.actors) ? options.actors : [];
  const results = actors.map(actor => evaluateActor({ ...options, actor, flightActors: actors }));
  const operational = results.length > 0 && results.every(result => result.operational);
  return {
    operational,
    status: operational
      ? results.some(result => result.status === "active") ? "active" : "idle_ready"
      : results.some(result => result.status === "blocked") ? "blocked" : "unknown",
    blockers: [...new Set(results.map(result => result.blocker).filter(Boolean))],
    results,
  };
}

function departureBlocker(options = {}) {
  const flight = options.flight || {};
  const actors = Array.isArray(options.actors) ? options.actors : [];
  const roles = [...new Set(actors.map(roleOf).filter(Boolean))];
  for (const role of roles) {
    const contract = CONTRACTS[role];
    const declaration = declaredWork(role, flight);
    if (!contract) return "AUTHORABLE_ROLE_CONTRACT_MISSING";
    if (role === "manufacturer") return "STATION_MANUFACTURING_IS_DOCKED_WORK";
    if (["courier", "hauler", "market_operator"].includes(role)) {
      if (!text(flight.freightJobID) && flight.estateReturnPending !== true && !flight.freightReposition && !flight.shipmentEscort?.returning) {
        return contract.blocker;
      }
      continue;
    }
    if (role === "salvager") {
      if (!flight.missionJourney && !flight.salvageManifest) return contract.blocker;
      continue;
    }
    if (role === "escort") {
      if (!flight.securityAssignment && !flight.missionJourney &&
          !(declaration && declaration.kind === contract.work &&
            declaration.duty === "defensive_standby" &&
            text(declaration.routeID) === text(flight.routeID))) return contract.blocker;
      continue;
    }
    if (role === "miner" || role === "mining_support") {
      if (!validResourceDeclaration(declaration, contract, flight)) {
        return contract.blocker;
      }
      continue;
    }
    if (["police", "highsec_pirate", "combat", "shuttle"].includes(role)) {
      if (!flight.encounterID && !flight.missionJourney &&
          (!declaration || declaration.kind !== contract.work ||
            text(declaration.routeID) !== text(flight.routeID))) return contract.blocker;
    }
  }
  return null;
}

// A resource EXPEDITION (known-space ice) is the work contract of the wing that
// flies it. An idle pirate mining wing holds no declared resource route (its home
// patrol route is not a resource route), so the ordinary route check would refuse
// it. Route departure keeps using departureBlocker unchanged.
function expeditionDepartureBlocker(options = {}) {
  const flight = options.flight || {};
  const actors = Array.isArray(options.actors) ? options.actors : [];
  if (flight.family === "miner" && flight.pirateMining &&
      ["ore", "moon"].includes(text(flight.pirateMining.resource)) &&
      !declaredWork("miner", flight) && actors.length > 0 &&
      actors.every(actor => ["miner", "mining_support"].includes(roleOf(actor)))) return null;
  return departureBlocker(options);
}

module.exports = {
  CONTRACTS,
  UNKNOWN_REASON,
  expeditionDepartureBlocker,
  buildEvidenceIndex,
  buildEvidenceIndexSteps,
  buildFlightDeclarations,
  buildManufacturerDeclaration,
  manufacturerDeclarationMatches,
  collectionLifecycle,
  departureBlocker,
  evaluateActor,
  evaluateFlight,
  findRunningManufacturingJob,
  indexActiveManufacturingJobs,
  withRunningManufacturingWork,
};
