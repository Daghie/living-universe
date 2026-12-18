"use strict";
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");

const factionPlacement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
const populationCensus = require("../src/space/npc/ambientTraffic/livingPopulationCensus");
const monitorUniverse = require("../../tools/lu-monitor/universe");
const monitorBridge = require("../src/_secondary/luMonitor/server");
const roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts");
const territorialPopulation = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");
const [LEGAL_SYSTEM_ID, LEGAL_FACTION_ID, LEGAL_REGION_ID] =
  require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json").systems[0];

const TARGET = 1_000;
const FACTION_ID = factionPlacement.ACTIVE_FACTION_IDS[0];
const MANUFACTURER_ID = "manufacturer:living_actor_0001";

function manufacturerActor(overrides = {}) {
  return {
    actorID: "living_actor_0001",
    role: "manufacturer",
    manufacturerIdentityID: MANUFACTURER_ID,
    authoritativeManufacturerID: MANUFACTURER_ID,
    authoritativeActorID: "living_actor_0001",
    authoritativeCharacterID: 2_120_000_001,
    factionID: FACTION_ID,
    factionName: "Caldari State",
    corporationID: 1_000_001,
    corporationName: "Caldari Navy",
    flightID: "living_flight_0001",
    currentSystemID: 30_000_142,
    ...overrides,
  };
}

function manufacturerRows() {
  return {
    identityRows: [
      {
        manufacturerIdentityID: MANUFACTURER_ID,
        authoritativeManufacturerID: MANUFACTURER_ID,
        authoritativeActorID: "living_actor_0001",
        pilotID: 2_120_000_001,
        characterID: 2_120_000_001,
        factionID: FACTION_ID,
        corporationID: 1_000_001,
        manufacturingSlots: 3,
        productionCapable: true,
        productionCapability: { operational: true, slots: 3 },
        identityStatus: "authoritative",
        researchSpecialization: true,
      },
      // A research assignment is an extension of the same Manufacturer, not
      // another population row. This duplicate also proves the worker index
      // is built once and deduplicated before the actor join.
      {
        manufacturerIdentityID: MANUFACTURER_ID,
        authoritativeManufacturerID: MANUFACTURER_ID,
        pilotID: 2_120_000_001,
        characterID: 2_120_000_001,
        factionID: FACTION_ID,
        corporationID: 1_000_001,
        manufacturingSlots: 2,
        productionCapable: true,
        productionCapability: { operational: true, slots: 2 },
        identityStatus: "authoritative",
        researchSpecialization: true,
      },
    ],
  };
}

function allocation(overrides = {}) {
  return {
    allocationPolicyRevision: 2,
    coverage: { target: TARGET },
    migration: { status: "complete" },
    ...overrides,
  };
}

function summarize(overrides = {}) {
  return populationCensus.summarizePopulation({
    populationTarget: TARGET,
    populationAllocation: allocation(),
    actors: [manufacturerActor()],
    flights: {
      living_flight_0001: {
        flightID: "living_flight_0001",
        actorIDs: ["living_actor_0001"],
        coverageRole: "manufacturer",
        family: "hauler",
        phase: "virtual_crossing",
        currentSystemID: 30_000_142,
      },
    },
    workforce: manufacturerRows(),
    ...overrides,
  });
}

test("a Manufacturer with industry, research, journey and ambient projections is one person", () => {
  const census = summarize();

  assert.equal(census.actualUniquePeople, 1);
  assert.equal(census.actual.actorRows, 1);
  assert.equal(census.actual.roles.manufacturer, 1);
  assert.equal(census.manufacturer.total, 1);
  assert.equal(census.manufacturer.allocatedManufacturerIdentities, 1);
  assert.equal(census.manufacturer.intrinsicallyCapable, 1);
  assert.equal(census.manufacturer.intrinsicManufacturingCapable, 1);
  assert.equal(census.manufacturer.intrinsicResearchCapable, 1);
  assert.equal(census.manufacturer.productionCapable, 1);
  assert.equal(census.manufacturer.manufacturersWithUsableIndustryWork, 0);
  assert.equal(census.manufacturer.workOperational, 0);
  assert.equal(
    census.manufacturer.workAvailabilityBlockers.NO_REAL_PRODUCTION_STATION_OR_WORK_PATH,
    1,
  );
  assert.equal(census.manufacturer.byFaction[String(FACTION_ID)].intrinsicallyCapable, 1);
  assert.equal(census.manufacturer.byFaction[String(FACTION_ID)].usableIndustryWork, 0);
  assert.equal(census.manufacturer.duplicateIndustryRows, 1);
  assert.equal(census.manufacturer.pendingMigration, 0);
  assert.equal(census.work.workforceIndexBuilds, 1);
  assert.equal(census.work.flightIndexBuilds, 1);
});

test("a pending stale projection is visible but cannot override the authoritative worker", () => {
  const census = summarize({
    workforce: {
      identityRows: [
        {
          manufacturerIdentityID: MANUFACTURER_ID,
          authoritativeManufacturerID: MANUFACTURER_ID,
          pilotID: 2_120_000_001,
          characterID: 2_120_000_001,
          identityStatus: "authoritative",
          countsAsPopulation: true,
          manufacturingSlots: 1,
          researchSlots: 1,
          intrinsicCapability: {
            capable: true,
            manufacturing: { capable: true, slots: 1 },
            research: { capable: true, slots: 1 },
          },
          productionCapability: { capable: true, slots: 1 },
          industryWorkAvailability: { available: false, usable: false, operational: false },
        },
        {
          manufacturerIdentityID: MANUFACTURER_ID,
          authoritativeManufacturerID: MANUFACTURER_ID,
          pilotID: 2_120_000_099,
          characterID: 2_120_000_001,
          identityStatus: "migration-pending",
          countsAsPopulation: false,
          manufacturingSlots: 99,
          researchSlots: 99,
          intrinsicCapability: {
            capable: true,
            manufacturing: { capable: true, slots: 99 },
            research: { capable: true, slots: 99 },
          },
          productionCapability: { capable: true, slots: 99 },
          usableIndustryWork: true,
          industryWorkAvailability: { available: true, usable: true, operational: true },
        },
      ],
    },
  });

  assert.equal(census.actualUniquePeople, 1);
  assert.equal(census.manufacturer.total, 1);
  assert.equal(census.manufacturer.byFaction[String(FACTION_ID)].productionSlots, 1);
  assert.equal(census.manufacturer.manufacturersWithUsableIndustryWork, 0);
  assert.equal(census.manufacturer.duplicateIndustryRows, 1);
  assert.equal(census.migration.pending, true);
  assert.equal(census.migration.pendingManufacturerRows.length, 1);
  assert.equal(census.migration.pendingManufacturerRows[0].pilotID, 2_120_000_099);
});

test("legacy duplicate workers use pilot identity before inconsistent character projections", () => {
  const active = {
    pilotID: 7_501,
    characterID: 2_120_000_001,
    name: "Active legacy projection",
    manufacturingSlots: 3,
    intrinsicManufacturingCapable: true,
    industryWorkAvailability: { available: false, usable: false, operational: false },
  };
  const idle = {
    pilotID: 7_501,
    characterID: 2_120_000_099,
    name: "Idle duplicate projection",
    manufacturingSlots: 1,
    intrinsicManufacturingCapable: true,
    industryWorkAvailability: { available: false, usable: false, operational: false },
  };
  for (const rows of [[active, idle], [idle, active]]) {
    const census = summarize({ workforce: { rows } });
    assert.equal(census.actualUniquePeople, 1);
    assert.equal(census.manufacturer.duplicateIndustryRows, 1);
    assert.equal(census.manufacturer.byFaction[String(FACTION_ID)].productionSlots, 3);
  }
});

test("configured target and actual people remain different while migration is pending", () => {
  const census = summarize({
    populationAllocation: allocation({
      retirements: [{
        operationID: "allocation-retirement:2:1000:living_flight_legacy",
        state: "custody_settlement_pending",
        blockers: ["actual-berth-unresolved"],
        heldEquipment: [{
          actorID: "living_actor_legacy",
          status: "held",
          survivingItems: [{ typeID: 100, quantity: 1 }],
          returnReceipt: null,
        }],
        replacement: {
          status: "pending",
          actorIDs: [],
          supplyDemandIDs: ["replacement-demand-1"],
        },
      }],
      migration: {
        status: "pending",
        pendingFlightKeys: [{ flightID: "planned_flight_0002", reason: "allocation-room" }],
        pendingRetirementFlights: [{
          flightID: "living_flight_legacy",
          blockers: ["flight-not-docked", "flight-has-reservations-or-work"],
        }],
        pendingStockReturns: 1,
      },
    }),
  });

  assert.equal(census.configuredPopulationTarget, TARGET);
  assert.equal(census.actualUniquePeople, 1);
  assert.equal(census.migration.pending, true);
  assert.equal(census.migration.status, "pending");
  assert.equal(census.migration.pendingRetirementCount, 1);
  assert.equal(census.migration.pendingStockReturns, 1);
  assert.equal(census.migration.retirementLifecycle.custody_settlement_pending, 1);
  assert.equal(census.migration.retirements[0].heldEquipment[0].status, "held");
  assert.deepEqual(census.migration.retirements[0].replacement.supplyDemandIDs,
    ["replacement-demand-1"]);
  const reasons = census.migration.blockerReasons.map(row => row.reason);
  for (const reason of [
    "allocation-room",
    "EQUIPMENT_HANDOFF_PENDING_STOCK_RETURN",
    "FACTION_ROLE_TARGET_SHORTFALL",
    "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244",
    "flight-has-reservations-or-work",
    "flight-not-docked",
    "actual-berth-unresolved",
  ]) assert.ok(reasons.includes(reason), `missing blocker ${reason}`);
  assert.equal(census.status.migrationPending.value, true);
});

test("the census always emits all nine fixed faction targets and role/block targets", () => {
  const census = summarize({ actors: [], flights: {}, workforce: null });
  const factionRows = Object.values(census.target.factions);

  assert.equal(factionRows.length, 9);
  assert.deepEqual(
    factionRows.map(row => row.roles.manufacturer),
    Array(9).fill(10),
  );
  assert.equal(Object.keys(census.target.roles).length, 12);
  assert.deepEqual(Object.keys(census.target.blocks).sort(), [
    "combat", "hauling_market", "manufacturer", "mining_support_salvage", "travel",
  ]);
  assert.equal(Object.keys(census.manufacturer.byFaction).length, 9);
  assert.ok(Object.values(census.manufacturer.byFaction).every(row => row.targetPeople === 10));
});

test("malformed formations are visible and legal route coverage is not operational work", () => {
  const census = summarize({
    actors: [manufacturerActor({
      actorID: "living_actor_escort_0001",
      role: "escort",
      manufacturerIdentityID: "",
      authoritativeManufacturerID: "",
      authoritativeActorID: "",
      authoritativeCharacterID: 0,
      flightID: "malformed_escort_flight",
    })],
    flights: {
      malformed_escort_flight: {
        flightID: "malformed_escort_flight",
        actorIDs: ["living_actor_escort_0001"],
        coverageRole: "escort",
        family: "convoy",
        homeFactionID: FACTION_ID,
        homeCorporationID: 1_000_001,
      },
    },
    workforce: null,
    populationAllocation: allocation({
      coverage: {
        target: TARGET,
        roleCells: [{
          factionID: FACTION_ID,
          role: "escort",
          factionName: "Caldari State",
          corporationID: 1_000_001,
          corporationName: "Caldari Navy",
          operatingFamily: "convoy",
          allocated: true,
          legallyBased: true,
          operational: false,
          operationalStatus: "unknown",
          operationalReason: populationCensus.UNKNOWN_OPERATIONAL_REASON,
        }],
      },
    }),
  });
  const escortCell = census.roleCells.find(row => row.factionID === FACTION_ID && row.role === "escort");

  assert.equal(census.formations.malformedCount, 1);
  assert.deepEqual(census.formations.malformed[0].reasons, ["FORMATION_SIZE_MISMATCH"]);
  assert.equal(escortCell.legallyBased, true);
  assert.equal(escortCell.operational, false);
  assert.equal(escortCell.operationalStatus, "unknown");
  assert.equal(escortCell.operationalReason, populationCensus.UNKNOWN_OPERATIONAL_REASON);
  assert.equal(census.status.operational.status, "unknown");
});

test("presence does not infer hostility from a pirate family without explicit conflict", () => {
  const neutral = summarize({
    actors: [manufacturerActor({ role: "highsec_pirate" })],
    flights: {
      living_flight_0001: {
        flightID: "living_flight_0001",
        actorIDs: ["living_actor_0001"],
        coverageRole: "highsec_pirate",
        family: "pirate",
        phase: "virtual_crossing",
        currentSystemID: 30_000_142,
      },
    },
    workforce: null,
  });
  assert.equal(neutral.actual.presence.hostilePeople, 0);

  const conflict = summarize({
    actors: [manufacturerActor({ role: "highsec_pirate" })],
    flights: {
      living_flight_0001: {
        flightID: "living_flight_0001",
        actorIDs: ["living_actor_0001"],
        coverageRole: "highsec_pirate",
        family: "pirate",
        phase: "virtual_crossing",
        currentSystemID: 30_000_142,
        explicitConflictFactionIDs: [500002],
      },
    },
    workforce: null,
  });
  assert.equal(conflict.actual.presence.hostilePeople, 1);
});

test("the one-pass summary exposes deterministic caller work counts", () => {
  const census = summarize();

  assert.equal(census.work.actorIndexBuilds, 1);
  assert.equal(census.work.flightIndexBuilds, 1);
  assert.equal(census.work.targetCellIndexBuilds, 1);
  assert.equal(census.work.targetCellJoins, 108);
  assert.equal(census.work.fullTableScans, 3);
  assert.equal(census.work.flightRowsVisited, 1);
});

test("live work evidence separates capability, usability, active work and blockers", () => {
  const station = { stationID: 60_000_001, production: { manufacturing: 1 } };
  const industryPilot = {
    authoritativeActorID: "living_actor_0001",
    manufacturerIdentityID: MANUFACTURER_ID,
    stationID: station.stationID,
    intrinsicCapability: { manufacturing: { capable: true } },
  };
  const industryJob = {
    jobID: "industry-active",
    status: "running",
    manufacturerIdentityID: MANUFACTURER_ID,
    stationID: station.stationID,
    corporationID: 1_000_001,
    productTypeID: 34,
    productQuantity: 10,
    inputs: [{ typeID: 35, quantity: 20 }],
  };
  const roleWorkEvidence = roleWorkContracts.buildEvidenceIndex({
    economyState: { industryPilots: { pilot: industryPilot }, industryJobs: { job: industryJob } },
    getStation: stationID => Number(stationID) === station.stationID ? station : null,
    authorizeHost: () => true,
  });
  const census = summarize({
    populationAllocation: allocation({
      coverage: {
        target: TARGET,
        roleCells: [{
          factionID: FACTION_ID,
          role: "manufacturer",
          corporationID: 1_000_001,
          allocated: true,
          legallyBased: true,
        }],
      },
    }),
    roleWorkEvidence,
  });
  const cell = census.roleCells.find(row => row.factionID === FACTION_ID && row.role === "manufacturer");

  assert.equal(cell.allocatedActors, 1);
  assert.equal(cell.legallyBasedActors, 1);
  assert.equal(cell.capableActors, 1);
  assert.equal(cell.usableActors, 1);
  assert.equal(cell.activeActors, 1);
  assert.equal(cell.operationalActors, 1);
  assert.equal(cell.operational, false, "one active Manufacturer does not satisfy the ten-person cell");
  assert.equal(census.manufacturer.workOperational, 1);
  assert.equal(census.work.roleEvidence.builds, 1);
  assert.equal(census.work.roleEvidence.industryJobsVisited, 1);
});

function manufacturerEvidence({ station, jobs = {}, authorize = () => true, pilot = true }) {
  const industryPilot = {
    authoritativeActorID: "living_actor_0001",
    manufacturerIdentityID: MANUFACTURER_ID,
    stationID: 60_000_001,
    intrinsicCapability: { manufacturing: { capable: true } },
  };
  return roleWorkContracts.buildEvidenceIndex({
    economyState: { industryPilots: pilot ? { pilot: industryPilot } : {}, industryJobs: jobs },
    getStation: () => station,
    authorizeHost: authorize,
  });
}

function manufacturerCell(census) {
  return census.roleCells.find(row => row.factionID === FACTION_ID && row.role === "manufacturer");
}

const LEGAL_MANUFACTURER_CELLS = () => allocation({
  coverage: {
    target: TARGET,
    roleCells: [{ factionID: FACTION_ID, role: "manufacturer", corporationID: 1_000_001,
      allocated: true, legallyBased: true }],
  },
});

test("an idle Manufacturer at a canonical-view facility is idle_ready and carries no blocker", () => {
  // The station entry has the shape the faction industry view gives an empire
  // industry base: a planning production profile the raw catalog never listed.
  const census = summarize({
    populationAllocation: LEGAL_MANUFACTURER_CELLS(),
    roleWorkEvidence: manufacturerEvidence({
      station: { stationID: 60_000_001, factionResourceAccess: true, production: { 34: { batch: 1 } } },
    }),
  });
  const cell = manufacturerCell(census);
  assert.equal(cell.idleReadyActors, 1);
  assert.equal(cell.usableActors, 1);
  assert.equal(cell.operationalActors, 1);
  assert.equal(cell.workBlockedActors, 0);
  assert.deepEqual(cell.workBlockers, {});
  assert.equal(census.manufacturer.manufacturersWithUsableIndustryWork, 1);
  assert.equal(census.manufacturer.workOperational, 1);
  assert.deepEqual(census.manufacturer.workAvailabilityBlockers, {});
  assert.equal(census.manufacturer.byFaction[String(FACTION_ID)].workStatus, "partial");
});

test("a running line is active, and an operational Manufacturer is never reported as missing", () => {
  const station = { stationID: 60_000_001, production: { 34: { batch: 1 } } };
  const job = { jobID: "industry-active", status: "running", manufacturerIdentityID: MANUFACTURER_ID,
    stationID: station.stationID, corporationID: 1_000_001, productTypeID: 34, productQuantity: 10,
    inputs: [{ typeID: 35, quantity: 20 }] };
  // No workforce rows reach the census here (workforce: null), the case the live
  // Monitor hit when the compact identity rows were dropped in transit. The
  // evidence index still finds the worker, and the census must not invent a
  // MANUFACTURER_WORKFORCE_PROJECTION_MISSING blocker for a person who is working.
  const census = summarize({
    workforce: null,
    populationAllocation: LEGAL_MANUFACTURER_CELLS(),
    roleWorkEvidence: manufacturerEvidence({ station, jobs: { job } }),
  });
  const cell = manufacturerCell(census);
  assert.equal(cell.activeActors, 1);
  assert.equal(cell.operationalActors, 1);
  assert.deepEqual(census.manufacturer.workAvailabilityBlockers, {});
  assert.deepEqual(census.manufacturer.byFaction[String(FACTION_ID)].workAvailabilityBlockers, {});
});

test("a station without a facility stays blocked and an unauthorized host stays blocked", () => {
  const blockedBy = evidence => {
    const census = summarize({ populationAllocation: LEGAL_MANUFACTURER_CELLS(), roleWorkEvidence: evidence });
    return { cell: manufacturerCell(census), census };
  };
  const noFacility = blockedBy(manufacturerEvidence({ station: { stationID: 60_000_001, production: {} } }));
  assert.equal(noFacility.cell.workBlockedActors, 1);
  assert.equal(noFacility.cell.usableActors, 0);
  assert.equal(noFacility.cell.operationalActors, 0);
  assert.equal(noFacility.cell.workBlockers.NO_PRODUCTION_QUEUE_OR_FACILITY_AT_STATION, 1);
  assert.equal(noFacility.census.manufacturer.workOperational, 0);
  const denied = blockedBy(manufacturerEvidence({
    station: { stationID: 60_000_001, production: { 34: { batch: 1 } } }, authorize: () => false,
  }));
  assert.equal(denied.cell.workBlockedActors, 1);
  assert.equal(denied.cell.operationalActors, 0);
  assert.equal(denied.cell.workBlockers.UNAUTHORIZED_MANUFACTURING_HOST, 1);
  assert.equal(denied.census.manufacturer.workStatus, "blocked");
});

test("census and Monitor re-audit host revocation and employer or base transfer per actor", () => {
  const stationID = 60_000_001;
  const otherStationID = 60_000_002;
  const corporationID = 1_000_001;
  const actor = manufacturerActor({
    role: "shuttle",
    factionID: LEGAL_FACTION_ID,
    corporationID,
    homeStationID: stationID,
    homeSystemID: LEGAL_SYSTEM_ID,
  });
  const route = { routeID: "legal-shuttle-route", kind: "network",
    systemIDs: [LEGAL_SYSTEM_ID], endpointStationIDs: [stationID, otherStationID] };
  const flight = {
    flightID: actor.flightID,
    actorIDs: [actor.actorID],
    coverageRole: "shuttle",
    family: "shuttle",
    phase: "docked",
    routeID: route.routeID,
    plannedSystemIDs: [...route.systemIDs],
    operationalBaseStationID: stationID,
    homeStationID: stationID,
    homeSystemID: LEGAL_SYSTEM_ID,
    homeCorporationID: corporationID,
    homeFactionID: LEGAL_FACTION_ID,
    roleWorkContracts: roleWorkContracts.buildFlightDeclarations(["shuttle"], route,
      { hostingFamily: "shuttle" }),
  };
  const hosting = [{ corporationID, stationID, ownerCorporationID: 42, reason: "audited host" }];
  const livingState = {
    actors: { [actor.actorID]: actor },
    flights: { [flight.flightID]: flight },
    corporateTerritories: {
      rules: { empireTerritoryRevision: 1, hosting },
      corporations: [{ corporationID, factionID: LEGAL_FACTION_ID, specialty: "distribution",
        bases: [{ stationID, systemID: LEGAL_SYSTEM_ID, routeIDs: [route.routeID],
          operatingSystemIDs: [LEGAL_SYSTEM_ID] }] }],
    },
  };
  const system = { solarSystemID: LEGAL_SYSTEM_ID, regionID: LEGAL_REGION_ID,
    factionID: LEGAL_FACTION_ID, security: 0.8 };
  const world = {
    getSolarSystems: () => [system],
    getSolarSystemByID: id => Number(id) === LEGAL_SYSTEM_ID ? system : null,
    getStargatesForSystem: () => [],
    getStationByID: id => Number(id) === stationID
      ? { stationID, solarSystemID: LEGAL_SYSTEM_ID, corporationID: 42 } : null,
    getStationFactionID: () => LEGAL_FACTION_ID,
  };
  const roleWorkEvidence = roleWorkContracts.buildEvidenceIndex({
    livingState,
    authorizeActorBase: (row, currentFlight) =>
      territorialPopulation.actorHasLegalOperatingBase(
        livingState, row, currentFlight, world,
      ),
  });
  const census = () => summarize({
    actors: [actor],
    flights: livingState.flights,
    workforce: null,
    populationAllocation: allocation({ coverage: { target: TARGET, roleCells: [{
      factionID: LEGAL_FACTION_ID, role: "shuttle", corporationID,
      operatingFamily: "shuttle", allocated: true, legallyBased: true,
    }] } }),
    roleWorkEvidence,
  });
  const shuttleCell = report => report.roleCells.find(row =>
    row.factionID === LEGAL_FACTION_ID && row.role === "shuttle");

  assert.equal(shuttleCell(census()).legallyBasedActors, 1);
  hosting.length = 0;
  const revoked = census();
  assert.equal(shuttleCell(revoked).legallyBasedActors, 0);
  assert.equal(shuttleCell(revoked).workBlockers.NO_LEGAL_OPERATING_BASE, 1);
  const monitor = monitorUniverse.allocationFromCensus(revoked, { allocationPolicyRevision: 2 });
  assert.equal(shuttleCell(monitor).legallyBasedActors, 0);

  hosting.push({ corporationID, stationID, ownerCorporationID: 42, reason: "restored" });
  actor.corporationID = corporationID + 1;
  assert.equal(shuttleCell(census()).legallyBasedActors, 0, "employer transfer stayed falsely legal");
  actor.corporationID = corporationID;
  actor.homeStationID = otherStationID;
  assert.equal(shuttleCell(census()).legallyBasedActors, 0, "base transfer stayed falsely legal");
});

test("census and Monitor use public collection authority outside the ordinary base area", (t) => {
  const employer = forSpecialty(LEGAL_FACTION_ID, "industry");
  const homeStationID = 60_000_001;
  const sourceStationID = 60_000_002;
  const sourceSystemID = LEGAL_SYSTEM_ID + 10_000_000;
  const collectionJobID = "collection-public-route";
  const route = { routeID: "collection-outbound", kind: "network", collectionJobID,
    systemIDs: [LEGAL_SYSTEM_ID, sourceSystemID],
    endpointStationIDs: [homeStationID, sourceStationID] };
  const returnRoute = { routeID: "collection-return", kind: "network", collectionJobID,
    systemIDs: [...route.systemIDs].reverse(),
    endpointStationIDs: [...route.endpointStationIDs].reverse() };
  const actor = { actorID: "public-collection-courier", role: "courier",
    flightID: "public-collection-flight", factionID: employer.factionID,
    corporationID: employer.corporationID, homeStationID, homeSystemID: LEGAL_SYSTEM_ID };
  const flight = { flightID: actor.flightID, actorIDs: [actor.actorID], coverageRole: "courier",
    family: "hauler", phase: "virtual_crossing", routeID: route.routeID,
    dynamicRouteSpec: route, freightJobID: collectionJobID,
    operationalBaseStationID: homeStationID, homeStationID, homeSystemID: LEGAL_SYSTEM_ID,
    homeCorporationID: employer.corporationID, homeFactionID: employer.factionID,
    roleWorkContracts: roleWorkContracts.buildFlightDeclarations(["courier"], route,
      { hostingFamily: "hauler" }) };
  const hosting = [{ corporationID: employer.corporationID, stationID: homeStationID,
    ownerCorporationID: 42, reason: "audited host" }];
  const livingState = { actors: { [actor.actorID]: actor }, flights: { [flight.flightID]: flight },
    corporateTerritories: { rules: { empireTerritoryRevision: 1, hosting }, corporations: [{
      corporationID: employer.corporationID, factionID: employer.factionID,
      specialty: employer.specialty, bases: [{ stationID: homeStationID,
        systemID: LEGAL_SYSTEM_ID, routeIDs: ["home-route"],
        operatingSystemIDs: [LEGAL_SYSTEM_ID] }],
    }] } };
  const job = { jobID: collectionJobID, assignedFlightID: flight.flightID,
    stationCollection: true, stationTradeID: "trade-public-route", status: "in_transit",
    typeID: 34, quantity: 4, cargoVolume: 4, sourceStationID: homeStationID,
    destinationStationID: sourceStationID, collectionHomeStationID: homeStationID,
    routeID: route.routeID, routeSpec: route, returnRouteSpec: returnRoute,
    sourceReservationStatus: "not-required" };
  const trade = { tradeID: job.stationTradeID, status: "purchasing",
    stationID: sourceStationID, destinationStationID: homeStationID,
    collection: { jobID: collectionJobID } };
  const economyState = { jobs: { [job.jobID]: job }, stationTrades: { [trade.tradeID]: trade } };
  let atWar = false, sourceSecurity = 1;
  const warState = require("../src/services/corporation/warRuntimeState");
  t.mock.method(warState, "listWarsForOwner", () => atWar ? [{ timeFinished: null }] : []);
  const world = { getStationByID: id => Number(id) === homeStationID
    ? { stationID: homeStationID, solarSystemID: LEGAL_SYSTEM_ID, corporationID: 42 }
    : Number(id) === sourceStationID
      ? { stationID: sourceStationID, solarSystemID: sourceSystemID, corporationID: 1_000_045 }
      : null,
  getSolarSystemByID: id => ({ solarSystemID: Number(id),
    security: Number(id) === sourceSystemID ? sourceSecurity : 1 }) };
  const allocationCell = { factionID: employer.factionID, role: "courier",
    corporationID: employer.corporationID, operatingFamily: "hauler",
    allocated: true, legallyBased: true };
  const read = () => {
    const territoryPlan = territorialPopulation.planFor(livingState);
    const evidence = roleWorkContracts.buildEvidenceIndex({ livingState, economyState,
      authorizeActorBase: (row, currentFlight) =>
        territorialPopulation.actorHasLegalOperatingBase(
          livingState, row, currentFlight, world, territoryPlan,
        ) });
    const census = summarize({ actors: [actor], flights: livingState.flights,
      workforce: null, populationAllocation: allocation({ coverage: { target: TARGET,
        roleCells: [allocationCell] } }), roleWorkEvidence: evidence });
    const monitor = monitorUniverse.allocationFromCensus(census, { allocationPolicyRevision: 2 });
    const find = report => report.roleCells.find(row =>
      row.factionID === employer.factionID && row.role === "courier");
    return { census: find(census), monitor: find(monitor), evidence };
  };
  const rejected = reason => {
    assert.equal(territorialPopulation.actorHasLegalOperatingBase(
      livingState, actor, flight, world,
    ), false, reason);
    const result = read();
    for (const cell of [result.census, result.monitor]) {
      assert.equal(cell.legallyBasedActors, 0, reason);
      assert.equal(cell.workBlockers.NO_LEGAL_OPERATING_BASE, 1, reason);
    }
  };

  assert.equal(territorialPopulation.allowsRoute(livingState, flight, route, world), true);
  assert.equal(territorialPopulation.actorHasLegalOperatingBase(
    livingState, actor, flight, world,
  ), true);
  let result = read();
  assert.equal(result.census.legallyBasedActors, 1);
  assert.equal(result.census.activeActors, 1);
  assert.equal(result.monitor.legallyBasedActors, 1);
  assert.equal(result.monitor.activeActors, 1);

  hosting.length = 0;
  rejected("revoked hosting");
  hosting.push({ corporationID: employer.corporationID, stationID: homeStationID,
    ownerCorporationID: 42, reason: "restored host" });
  atWar = true;
  rejected("war");
  atWar = false;
  sourceSecurity = 0.4;
  rejected("disallowed security");
  sourceSecurity = 1;
  flight.freightJobID = "another-claim";
  rejected("wrong collection claim");
  flight.freightJobID = collectionJobID;
  actor.corporationID = employer.corporationID + 1;
  rejected("foreign employer");
});

test("legal-base audit delegates an assigned lowsec expedition to its journey authority", (t) => {
  const employer = forSpecialty(LEGAL_FACTION_ID, "mining");
  const actor = { actorID: "expedition-miner", role: "miner", flightID: "expedition-flight",
    factionID: employer.factionID, corporationID: employer.corporationID,
    homeStationID: 60_000_001, homeSystemID: LEGAL_SYSTEM_ID };
  const flight = { flightID: actor.flightID, actorIDs: [actor.actorID], family: "miner",
    homeFactionID: actor.factionID, homeCorporationID: actor.corporationID,
    homeStationID: actor.homeStationID, homeSystemID: actor.homeSystemID,
    operationalBaseStationID: actor.homeStationID,
    routeID: "home-mining-route", plannedSystemIDs: [LEGAL_SYSTEM_ID],
    lowsecExpedition: { ownerID: "expedition", status: "outbound",
      systemIDs: [LEGAL_SYSTEM_ID, LEGAL_SYSTEM_ID + 1] },
    missionJourney: { ownerID: "expedition", status: "outbound",
      systemIDs: [LEGAL_SYSTEM_ID, LEGAL_SYSTEM_ID + 1] } };
  const corporation = { corporationID: employer.corporationID, factionID: employer.factionID,
    bases: [{ stationID: actor.homeStationID, systemID: actor.homeSystemID,
      routeIDs: [flight.routeID], operatingSystemIDs: [actor.homeSystemID] }] };
  const plan = { present: true,
    corporation: id => Number(id) === employer.corporationID ? corporation : null,
    empireCorporation: id => Number(id) === employer.corporationID ? corporation : null };
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  t.mock.method(permission, "permits", (candidate, systems) =>
    candidate === flight && systems === flight.missionJourney.systemIDs);
  assert.equal(territorialPopulation.actorHasLegalOperatingBase(
    { actors: { [actor.actorID]: actor }, flights: { [flight.flightID]: flight } },
    actor, flight, {}, plan,
  ), true);
});

test("Monitor and offline census adapters report the same target and actual people", () => {
  const census = summarize();
  const offlineAllocation = monitorUniverse.allocationFromCensus(census, {
    allocationPolicyRevision: 2,
  });
  const status = {
    enabled: true,
    populationTarget: TARGET,
    populationAllocation: {
      allocationPolicyRevision: 2,
      coverage: { target: TARGET },
      migration: census.migration,
    },
    actorCount: census.actualUniquePeople,
    actorRowCount: census.actual.actorRows,
    flightCount: 1,
    materializedShips: 0,
    populationCensus: census,
    pilotPresence: {},
    roles: census.actual.roles,
    factions: census.actual.factionsByName,
    phases: {},
    systems: {},
    localPilotCount: 0,
    conflict: { roaming: {} },
    economy: { enabled: true, stations: 0, goods: 0, routes: 0, activeJobs: 0,
      pendingMiningDeposits: 0, stockRows: 0, industry: { activeJobs: 0 } },
  };
  monitorBridge.__testing.invalidateUniverseCache();
  const calls = { status: 0, directEconomy: 0 };
  const seams = {
    livingUniverse: { getStatus() { calls.status += 1; return status; } },
    livingEconomy: { getStatus() { calls.directEconomy += 1; return status.economy; } },
  };
  const live = monitorBridge.__testing.collectUniverse(seams, 1_000);
  const cached = monitorBridge.__testing.collectUniverse(seams, 2_000);

  assert.equal(calls.status, 1);
  assert.equal(calls.directEconomy, 0);
  assert.equal(live.population.actualUniquePeople, offlineAllocation.census.actualUniquePeople);
  assert.equal(live.population.allocation.manufacturer.total, offlineAllocation.manufacturer.total);
  assert.equal(
    live.population.allocation.manufacturer.intrinsicManufacturingCapable,
    1,
  );
  assert.equal(
    live.population.allocation.manufacturer.manufacturersWithUsableIndustryWork,
    0,
  );
  assert.equal(
    live.population.allocation.manufacturer.workOperational,
    0,
  );
  assert.deepEqual(
    live.population.allocation.roleCells.map(row => [row.factionID, row.role, row.targetActors, row.actualPeople]),
    offlineAllocation.roleCells.map(row => [row.factionID, row.role, row.targetActors, row.actualPeople]),
  );
  assert.equal(cached.population.allocation.census.actualUniquePeople, 1);
  assert.equal(monitorBridge.__testing.DEFAULT_HOST, "127.0.0.1");
});

test("the work census counts a supplied hauler awaiting a job as idle-ready capacity", () => {
  const pilot = manufacturerActor({ role: "hauler", stockDrawn: true });
  const currentFlight = { flightID: pilot.flightID, family: "hauler", actorIDs: [pilot.actorID], phase: "docked" };
  const census = summarize({ actors: [pilot], flights: { [pilot.flightID]: currentFlight }, workforce: null,
    populationAllocation: allocation({ coverage: { target: TARGET, roleCells: [{ factionID: FACTION_ID,
      role: "hauler", corporationID: pilot.corporationID, allocated: true, legallyBased: true }] } }),
    roleWorkEvidence: roleWorkContracts.buildEvidenceIndex({ economyState: {},
      operatingBlocker: () => null }) });
  const cell = census.roleCells.find(row => row.role === "hauler" && row.factionID === FACTION_ID);
  assert.equal(cell.idleReadyActors, 1);
  assert.equal(cell.activeActors, 0);
  assert.equal(cell.workBlockedActors, 0);
  assert.deepEqual(cell.workBlockers, {});
});

test("the census names the retirements that hold the batch, oldest first, with their age and blockers", () => {
  const nowMs = 1_800_000_000_000;
  const census = summarize({
    nowMs,
    populationAllocation: allocation({
      retirements: [
        { operationID: "op-new", outgoingFlightID: "flight-new", state: "retirement_pending_busy",
          blockers: ["actor-has-reservations-or-work"], createdAtMs: nowMs - 60_000 },
        { operationID: "op-old", outgoingFlightID: "flight-old", state: "returning_to_base",
          blockers: ["flight-not-docked"], createdAtMs: nowMs - 3_600_000 },
        { operationID: "op-settled", outgoingFlightID: "flight-ok", state: "equipment_returned",
          blockers: [], createdAtMs: nowMs - 9_000_000, equipmentSettledAtMs: nowMs - 8_000_000 },
        { operationID: "op-done", outgoingFlightID: "gone", state: "replacement_activated",
          blockers: [], createdAtMs: nowMs - 9_000_000, equipmentSettledAtMs: nowMs - 8_000_000 },
      ],
    }),
  });
  const stuck = census.migration.stuckRetirements;
  assert.deepEqual(stuck.map(row => row.operationID), ["op-old", "op-new"]);
  assert.equal(stuck[0].ageMs, 3_600_000);
  assert.equal(stuck[0].flightID, "flight-old");
  assert.deepEqual(stuck[0].blockers, ["flight-not-docked"]);
  assert.equal(census.migration.oldestStuckRetirementAgeMs, 3_600_000);
});

test("#599: planned flights held for ceiling room are shown, and are not pending work", () => {
  const held = [{ key: "police|g|r|1", family: "police", size: 3, reason: "whole flight held until the allocation ceiling has room" }];
  const census = summarize({
    populationAllocation: allocation({ migration: { status: "complete", pendingFlightKeys: [], ceilingHeldFlightKeys: held } }),
  });
  assert.equal(census.migration.ceilingHeldFlights, 1);
  assert.deepEqual(census.migration.ceilingHeldFlightKeys, held);
  assert.equal(census.migration.status, "complete");
  assert.ok(!census.migration.blockerReasons.some(row => row.reason === held[0].reason), "not a migration blocker");
});
