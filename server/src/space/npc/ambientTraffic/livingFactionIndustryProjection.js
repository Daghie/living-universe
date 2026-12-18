"use strict";

// Faction-scoped Industry read model.
//
// This module owns the one-pass indexing and reduction boundary. It does not
// authorize gameplay: it reports the stock, facilities, identities and legal
// corporation attribution that the existing services already expose. Access
// decisions remain with those services and arrive here as facts/blockers.

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { performance } = require("perf_hooks");
const affiliations = require(path.join(__dirname, "./livingUniverseAffiliations"));
const placement = require(path.join(__dirname, "./livingFactionPlacementPolicy"));
const manufacturerIdentity = require(path.join(__dirname, "./manufacturerIndustryIdentityBridge"));
const requestsView = require(path.join(__dirname, "./livingFactionIndustryRequests"));
const replacementView = require("../../../_secondary/replacementNeedsProjection");
const productionOwners = require("./factionProductionOwners");
const lendableStock = require("./livingLendableStock");
const wingStockTargets = require("../../../_secondary/loreFleetStockTargets");

const PROJECTION_CONTRACT_REVISION = 1;

const ACTIVE_FACTION_SET = new Set(placement.ACTIVE_FACTION_IDS.map(Number));
const EMPIRE_FACTION_SET = new Set([
  affiliations.FACTIONS.CALDARI_STATE.factionID,
  affiliations.FACTIONS.MINMATAR_REPUBLIC.factionID,
  affiliations.FACTIONS.AMARR_EMPIRE.factionID,
  affiliations.FACTIONS.GALLENTE_FEDERATION.factionID,
]);
const FACTION_BY_ID = new Map(
  Object.values(affiliations.FACTIONS).map(faction => [Number(faction.factionID), faction]),
);
const CANONICAL_FACTIONS = Object.freeze(placement.ACTIVE_FACTION_IDS.map(factionID => {
  const faction = FACTION_BY_ID.get(Number(factionID));
  if (!faction) throw new Error(`ACTIVE_FACTION_ID_NOT_AUTHORED:${factionID}`);
  return Object.freeze({
    factionID: Number(faction.factionID),
    factionName: String(faction.factionName),
    raceID: Number(faction.raceID) || 0,
  });
}));

const BASE_PERMISSION_MATRIX = Object.freeze({
  materials: Object.freeze({
    planningScope: "faction",
    custodyScope: "faction-at-station",
    crossCorporation: "allowed-at-authorized-same-faction-base",
    denial: "foreign-faction-or-unauthorized-base",
  }),
  blueprints: Object.freeze({
    planningScope: "faction-custodian",
    legalOwnerScope: "corporation-or-faction-copy",
    crossCorporation: "allowed-for-existing-specialist-faction-custodians",
    lockScope: "global-original-item",
    denial: "absent-original-or-active-global-lock",
  }),
  jobs: Object.freeze({
    planningScope: "faction",
    employerScope: "corporation",
    installationScope: "corporation",
    crossCorporation: "denied",
    denial: "no-silent-job-or-installation-ownership-transfer",
  }),
  facilitiesAndQueues: Object.freeze({
    planningScope: "faction",
    accessScope: "native-corporation-roles-and-office",
    crossCorporation: "decision-pending",
    denial: "faction-membership-alone-grants-no-native-access",
  }),
  wallets: Object.freeze({
    planningScope: "faction-procurement-and-escrow",
    issuerScope: "corporation",
    funding: "recorded-opening-and-shortfall-subsidies",
    crossCorporation: "decision-pending-beyond-existing-faction-procurement",
  }),
  logistics: Object.freeze({
    planningScope: "faction",
    crossCorporation: "allowed-between-authorized-same-faction-bases",
    denial: "haul-permission-does-not-grant-consumption-or-fit-issue",
  }),
  replacementSupply: Object.freeze({
    planningScope: "faction-at-station",
    responsibleCorporationScope: "victim-employer",
    custodyScope: "issuing-base",
    crossCorporation: "allowed-only-through-existing-faction-stock-contracts",
  }),
});

function permissionsForFaction(factionID) {
  const pirate = !EMPIRE_FACTION_SET.has(Number(factionID));
  return {
    ...BASE_PERMISSION_MATRIX,
    pirateOre: pirate
      ? {
          currentRule: "stock-targets-plus-factory-inputs",
          industrialStock: "retained-ore-at-authorized-bases",
          nonBaseCustody: "hold-and-haul-with-real-carrier",
          remainder: "cash-sale-only-above-targets-and-requests",
          extension: "implemented",
        }
      : {
          currentRule: "authorized-specialist-deposit",
          industrialStock: "station-local-faction",
          extension: "not-applicable",
        },
  };
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function roundMoney(value) {
  return Math.round(toFiniteNumber(value, 0) * 100) / 100;
}

function values(collection) {
  if (Array.isArray(collection)) return collection.filter(Boolean);
  if (!collection || typeof collection !== "object") return [];
  return Object.values(collection).filter(Boolean);
}

function positiveKey(...valuesToJoin) {
  const values = valuesToJoin.map(value => toPositiveInt(value, 0));
  return values.every(Boolean) ? values.join(":") : "";
}

function bump(workCounts, name, count = 1) {
  workCounts[name] = toPositiveInt(workCounts[name], 0) + count;
}

function emptyStockSummary(available) {
  return {
    available,
    types: 0,
    typesStocked: 0,
    units: available ? 0 : null,
    valueISK: available ? 0 : null,
    targetUnits: 0,
    // MINING-REACH r2: the fleet's whole-wing need and the shelf-target sum are separate fields.
    fleetNeed: 0,
    shelfTargetSum: 0,
    fillPercent: available ? 100 : null,
  };
}

function summarizeStockRows(rows, available) {
  if (!available) {
    const result = emptyStockSummary(false);
    result.types = rows.length;
    result.targetUnits = rows.reduce((sum, row) => sum + toPositiveInt(row.target, 0), 0);
    result.shelfTargetSum = result.targetUnits;
    result.fleetNeed = rows.reduce((sum, row) => sum + toPositiveInt(row.fleetNeed, 0), 0);
    return result;
  }
  let units = 0;
  let valueISK = 0;
  let target = 0;
  let fleet = 0;
  let stocked = 0;
  let filled = 0;
  for (const row of rows) {
    const quantity = toPositiveInt(row.quantity, 0);
    const wanted = toPositiveInt(row.target, 0);
    units += quantity;
    valueISK += toFiniteNumber(row.valueISK, 0);
    target += wanted;
    fleet += toPositiveInt(row.fleetNeed, 0);
    filled += Math.min(wanted, quantity);
    if (quantity > 0) stocked += 1;
  }
  return {
    available: true,
    types: rows.length,
    typesStocked: stocked,
    units,
    valueISK: roundMoney(valueISK),
    targetUnits: target,
    shelfTargetSum: target,
    fleetNeed: fleet,
    fillPercent: target > 0 ? Math.round(filled * 100 / target) : 100,
  };
}

function canonicalFactionRows() {
  return CANONICAL_FACTIONS.map(row => ({ ...row }));
}

function sourceState(source, fallback = "unavailable") {
  const state = String(source && source.state || fallback);
  return ["available", "warming", "partial", "unavailable", "error"].includes(state)
    ? state
    : fallback;
}

function buildCorporationIndex(deps, corporationIDs, diagnostics, workCounts) {
  const resolver = typeof deps.resolveCorporationAffiliation === "function"
    ? deps.resolveCorporationAffiliation
    : affiliations.getCorporationAffiliation;
  const index = new Map();
  for (const corporationID of [...corporationIDs].sort((a, b) => a - b)) {
    bump(workCounts, "corporationMappings");
    let resolved = null;
    try {
      resolved = resolver(corporationID);
    } catch (error) {
      diagnostics.mappingErrors.push({
        corporationID,
        code: "CORPORATION_MAPPING_ERROR",
        message: error.message,
      });
    }
    const factionID = toPositiveInt(resolved && resolved.factionID, 0);
    if (!resolved || !ACTIVE_FACTION_SET.has(factionID)) {
      index.set(corporationID, {
        corporationID,
        status: "unknown",
        factionID: 0,
        corporationName: resolved && resolved.corporationName
          ? String(resolved.corporationName)
          : null,
        source: resolved && resolved.source ? String(resolved.source) : null,
      });
      diagnostics.unknownCorporations.push(corporationID);
      continue;
    }
    index.set(corporationID, {
      corporationID,
      status: "known",
      factionID,
      factionName: String(resolved.factionName || FACTION_BY_ID.get(factionID).factionName),
      corporationName: resolved.corporationName ? String(resolved.corporationName) : null,
      source: String(resolved.source || "corporation-affiliation"),
    });
  }
  diagnostics.unknownCorporations = [...new Set(diagnostics.unknownCorporations)].sort((a, b) => a - b);
  return index;
}

function collectCorporationIDs(deps, sources, workCounts) {
  const ids = new Set();
  const add = value => {
    const id = toPositiveInt(value, 0);
    if (id > 0) ids.add(id);
  };
  const specs = [
    [sources.jobs, ["corporationID"]],
    [sources.deposits, ["corporationID", "supplierCorporationID", "requestedCorporationID"]],
    [sources.demands, ["corporationID"]],
    [sources.blueprints, ["corporationID"]],
    [sources.pilots, ["corporationID"]],
    [sources.custody, ["corporationID"]],
    [sources.hulls, ["corporationID"]],
    [sources.receipts, ["corporationID"]],
    [sources.marketIntakes, ["corporationID"]],
    [sources.deployments, ["corporationID"]],
  ];
  for (const [rows, fields] of specs) {
    for (const row of rows) {
      bump(workCounts, "corporationReferenceReads");
      for (const field of fields) add(row && row[field]);
    }
  }
  add(deps.requestedCorporationID);
  return ids;
}

function factionForRecord(record, options, corporationIndex, diagnostics) {
  const corporationID = toPositiveInt(record && record[options.corporationField || "corporationID"], 0);
  const explicitFactionID = (options.factionFields || ["factionID"])
    .map(field => toPositiveInt(record && record[field], 0))
    .find(Boolean) || 0;
  const mapped = corporationID > 0 ? corporationIndex.get(corporationID) : null;
  const mappedFactionID = mapped && mapped.status === "known" ? mapped.factionID : 0;
  if (options.requireCorporation === true && corporationID <= 0) {
    diagnostics.unmappedRecords.push({
      recordType: options.recordType,
      sourceID: String(options.sourceID || ""),
      corporationID: 0,
      factionID: explicitFactionID,
    });
    return { factionID: 0, corporationID: 0, status: "unknown" };
  }
  if (
    explicitFactionID > 0 && mappedFactionID > 0 &&
    explicitFactionID !== mappedFactionID
  ) {
    diagnostics.conflictingMappings.push({
      recordType: options.recordType,
      sourceID: String(options.sourceID || ""),
      corporationID,
      corporationFactionID: mappedFactionID,
      recordFactionID: explicitFactionID,
    });
    return { factionID: 0, corporationID, status: "conflict" };
  }
  if (corporationID > 0 && mappedFactionID <= 0) {
    diagnostics.unmappedRecords.push({
      recordType: options.recordType,
      sourceID: String(options.sourceID || ""),
      corporationID,
      factionID: explicitFactionID,
    });
    return { factionID: 0, corporationID, status: "unknown" };
  }
  const factionID = mappedFactionID || (ACTIVE_FACTION_SET.has(explicitFactionID) ? explicitFactionID : 0);
  if (!factionID) {
    diagnostics.unmappedRecords.push({
      recordType: options.recordType,
      sourceID: String(options.sourceID || ""),
      corporationID,
      factionID: explicitFactionID,
    });
    return { factionID: 0, corporationID, status: "unknown" };
  }
  return {
    factionID,
    corporationID,
    status: mappedFactionID ? "known" : "record-faction",
  };
}

function uniqueRows(rows, keyOf, collection, diagnostics, workCounts) {
  const byID = new Map();
  for (const row of rows) {
    bump(workCounts, `${collection}Read`);
    const id = String(keyOf(row) || "").trim();
    if (!id) {
      diagnostics.missingSourceIDs.push({ collection, row: byID.size });
      continue;
    }
    if (byID.has(id)) {
      diagnostics.duplicateSourceIDs.push({ collection, sourceID: id });
      continue;
    }
    byID.set(id, row);
  }
  return [...byID.values()];
}

function createBucket(faction) {
  return {
    ...faction,
    stationsByID: new Map(),
    corporationsByID: new Map(),
    jobs: [],
    activeJobs: [],
    completedJobs: [],
    deposits: [],
    demands: [],
    blueprints: [],
    workers: [],
    migrationRows: [],
    balances: [],
    custody: [],
    hulls: [],
    receipts: [],
    marketIntakes: [],
    deployments: [],
    baseLosses: [],
    stockByTypeID: new Map(),
    blockers: new Set(),
  };
}

function corporationBucket(bucket, corporationID, corporationIndex) {
  if (!(corporationID > 0)) return null;
  let row = bucket.corporationsByID.get(corporationID);
  if (!row) {
    const mapping = corporationIndex.get(corporationID) || {};
    row = {
      corporationID,
      corporationName: mapping.corporationName || `Corporation ${corporationID}`,
      mappingSource: mapping.source || null,
      mappingStatus: mapping.status || "unknown",
      stations: 0,
      manufacturers: 0,
      migrationRows: 0,
      blueprints: 0,
      activeJobs: 0,
      completedJobs: 0,
      deposits: 0,
      employedDeposits: 0,
      demands: 0,
      responsibleDemands: 0,
      custodyRecords: 0,
      hullRecords: 0,
      receipts: 0,
      marketIntakes: 0,
      deploymentRows: 0,
    };
    bucket.corporationsByID.set(corporationID, row);
  }
  return row;
}

function observeStation(bucket, stationID, catalogByStationID, reason = "record") {
  const numericStationID = toPositiveInt(stationID, 0);
  if (!numericStationID || bucket.stationsByID.has(numericStationID)) return;
  const station = catalogByStationID.get(numericStationID);
  if (!station) {
    bucket.stationsByID.set(numericStationID, {
      stationID: numericStationID,
      systemID: 0,
      name: `Station ${numericStationID}`,
      ownerCorporationID: 0,
      catalogKnown: false,
      facilityCapable: null,
      facilityAvailable: null,
      manufacturerCount: 0,
      waitingManufacturerCount: 0,
      sharedFactionAccess: false,
      observedFrom: reason,
    });
    bucket.blockers.add("STATION_NOT_IN_CATALOG");
    return;
  }
  const production = station.production && typeof station.production === "object"
    ? Object.keys(station.production)
    : [];
  bucket.stationsByID.set(numericStationID, {
    stationID: numericStationID,
    systemID: toPositiveInt(station.systemID, toPositiveInt(station.solarSystemID, 0)),
    name: String(station.name || `Station ${numericStationID}`),
    hubTier: String(station.hubTier || "local"),
    archetype: station.archetype ? String(station.archetype) : null,
    factionID: bucket.factionID,
    ownerCorporationID: toPositiveInt(station.corporationID || station.ownerID, 0),
    catalogKnown: true,
    facilityCapable: production.length > 0,
    // Existing economy facilities run jobs for their native station owner.
    // This is deliberately not a claim that every sister corporation may use
    // that queue: the permissions matrix keeps that extension pending.
    facilityAvailable: production.length > 0,
    manufacturerCount: 0,
    waitingManufacturerCount: 0,
    reserveBase: station.pirateReserveDock === true,
    industryEligibilityReason: station.industryEligibilityReason || station.reason || null,
    sharedFactionAccess: false,
    productionKinds: production.sort(),
    observedFrom: reason,
  });
}

const manufacturerIdleState = require("../../../_secondary/manufacturerIdleState");

function projectWorker(pilot, factionID) {
  const availability = pilot && (
    pilot.industryWorkAvailability || pilot.workAvailability || pilot.productionWorkAvailability
  ) || {};
  const intrinsic = pilot && pilot.intrinsicCapability || {};
  const identity = manufacturerIdentity.getIdentityID(pilot) || null;
  const workBlocker = availability.blocker || pilot && pilot.workAvailabilityBlocker || null;
  const operationalUnknown = workBlocker === manufacturerIdentity.UNKNOWN_OPERATIONAL_REASON ||
    availability.status === "unknown" || availability.operational == null;
  const workOperational = availability.operational === true &&
      availability.status === "operational" && !operationalUnknown
    ? true
    : operationalUnknown
      ? null
      : false;
  return {
    manufacturerIdentityID: identity,
    authoritativeManufacturerID: pilot && pilot.authoritativeManufacturerID || identity,
    authoritativeActorID: pilot && (pilot.authoritativeActorID || pilot.actorID) || null,
    pilotID: toPositiveInt(pilot && pilot.pilotID, 0) || null,
    characterID: toPositiveInt(pilot && pilot.characterID, 0) || null,
    name: pilot && pilot.name ? String(pilot.name) : null,
    factionID,
    corporationID: toPositiveInt(pilot && pilot.corporationID, 0),
    stationID: toPositiveInt(pilot && pilot.stationID, 0),
    systemID: toPositiveInt(pilot && pilot.systemID, 0),
    workplaceAssignment: pilot && pilot.pirateWorkplaceAssignment || null,
    identityStatus: pilot && pilot.identityStatus || null,
    countsAsPopulation: pilot && pilot.countsAsPopulation !== false,
    manufacturingSlots: toPositiveInt(pilot && pilot.manufacturingSlots, 0),
    researchSlots: toPositiveInt(pilot && (pilot.researchSlots || pilot.scienceSlots), 0),
    intrinsicallyCapable: intrinsic.capable === true,
    intrinsicManufacturingCapable: Boolean(intrinsic.manufacturing && intrinsic.manufacturing.capable),
    intrinsicResearchCapable: Boolean(intrinsic.research && intrinsic.research.capable),
    usableIndustryWork: availability.available === true || availability.usable === true
      ? true
      : availability.available === false || availability.usable === false
        ? false
        : null,
    workOperational,
    workAvailabilityStatus: availability.status || null,
    workAvailabilityBlocker: manufacturerIdleState.workBlocker(pilot, workBlocker),
    ...manufacturerIdleState.read(pilot),
    assignmentState: pilot && (pilot.assignmentState || pilot.workState) || null,
    currentAssignment: pilot && (pilot.currentAssignment || pilot.assignment) || null,
    reservationState: pilot && (pilot.reservationState || pilot.reservationStatus) || null,
    reservationID: pilot && pilot.reservationID || null,
    activeWorkID: pilot && pilot.activeWorkID || null,
    journey: pilot && (pilot.activeJourney || pilot.manufacturingJourney || pilot.researchJourney) || null,
    history: pilot && (pilot.workHistory || pilot.history) || null,
  };
}

// #578 (TickGap): the index build is a generator. Each `yield` is a point where the work may pause; a sync caller drives it to the
// end (`buildFactionIndustryIndex`, the same result it always gave), the Monitor's refresh path drives it in time slices
// (`createIndexBuild`) so the game thread never holds more than one slice at a time. A yield changes nothing the code computes.
// LU JOB M4b (20 Nov 2026): 20 gave turns of 80-241 ms CPU on the aged 10k world (one 430 ms wall, 'stock-stations'); 5 keeps a turn
// near the slice budget there. Pauses never change the answer (sliced == drained).
// LU JOB M5d (21 Nov 2026, R14 FINAL 10k read): 5 still gave 'stock-stations' turns of 102-172 ms (5x). 1 = a pause after every station.
const SLICE_STATIONS = 1;       // one station x ~550 goods between two pauses (cold measure 19 Nov: 60 gave turns of 25-45 ms)
const SLICE_ROWS = 500;         // ledger rows between two pauses

function* stockRowsForBucket(bucket, deps, helpers, stockAvailable, workCounts, catalogByStationID, targetGoods, reserveTypeIDs) {
  const catalog = deps.catalog;
  const materialCategories = helpers.buildIndustryMaterialCategories(catalog);
  // A visiting worker or foreign-owned balance adds a station to navigation,
  // not another copy of that station owner's automatic stock target.
  const stationIDs = new Set([...bucket.stationsByID.values()]
    .filter(station => station.observedFrom === "catalog")
    .map(station => station.stationID));
  const byTypeID = new Map();
  const stationRows = new Map();
  if (catalog) {
    let stationsDone = 0;
    for (const stationID of stationIDs) {
      if (++stationsDone % SLICE_STATIONS === 0) yield "stock-stations";
      // STATIONS is the runtime's authorized planning overlay. getStation is
      // deliberately still the raw physical catalog and can have no demand.
      const station = catalogByStationID.get(stationID);
      if (!station) continue;
      for (const good of targetGoods) {
        bump(workCounts, "targetLookups");
        const ordinary = catalog.getTargetQuantity(station, good);
        // Captured working buffers match the lending floor. Catalog-only
        // authorized input/ore shelves retain their original reserve target.
        // Finished products retain their ordinary demand target.
        const workingReserve = lendableStock.keepsWorkingSupply(station, good.typeID);
        const target = toPositiveInt(!workingReserve && station.factionResourceAccess === true &&
          reserveTypeIDs.has(good.typeID) && typeof catalog.getReserveTargetQuantity === "function"
          ? catalog.getReserveTargetQuantity(station, good, ordinary)
          : ordinary, 0);
        if (target <= 0) continue;
        const row = byTypeID.get(good.typeID) || {
          typeID: good.typeID,
          typeName: String(good.name || `Type ${good.typeID}`),
          category: String(good.category || "unknown"),
          quantity: 0,
          target: 0,
          // The whole-wing fleet floor for this good (loreFleetStockTargets: 24305 is wing 4 /
          // target 8) next to the sum of every station's shelf target. The owner asked for both.
          fleetNeed: 0,
          shelfTargetSum: 0,
          valueISK: 0,
          stations: 0,
          stationRows: [],
        };
        const fleetNeed = wingStockTargets.targetFor(station, good);
        row.target += target;
        row.shelfTargetSum = row.target;
        row.fleetNeed = Math.max(row.fleetNeed, fleetNeed);
        const stationRow = {
          sourceID: `${bucket.factionID}:${stationID}:${good.typeID}`,
          factionID: bucket.factionID,
          stationID,
          typeID: good.typeID,
          available: 0,
          target,
          fleetNeed,
        };
        if (workingReserve) {
          stationRow.stockpileTarget = toPositiveInt(catalog.getReserveTargetQuantity(station, good, ordinary), 0);
          row.stockpileTarget = (row.stockpileTarget || 0) + stationRow.stockpileTarget;
        }
        row.stationRows.push(stationRow);
        stationRows.set(stationRow.sourceID, stationRow);
        byTypeID.set(good.typeID, row);
      }
    }
  }
  let balancesDone = 0;
  for (const balance of bucket.balances) {
    if (++balancesDone % SLICE_ROWS === 0) yield "stock-balances";
    const typeID = toPositiveInt(balance && balance.typeID, 0);
    const stationID = toPositiveInt(balance && balance.stationID, 0);
    if (!typeID || !stationID) continue;
    const good = catalog && catalog.getGood(typeID) || {};
    const quantity = toPositiveInt(balance.available, 0);
    const row = byTypeID.get(typeID) || {
      typeID,
      typeName: String(good.name || `Type ${typeID}`),
      category: String(good.category || "unknown"),
      quantity: 0,
      target: 0,
      valueISK: 0,
      stations: 0,
      stationRows: [],
    };
    row.quantity += quantity;
    row.valueISK = roundMoney(row.valueISK + quantity * toFiniteNumber(good.priceAnchor, 0));
    if (quantity > 0) row.stations += 1;
    const sourceID = `${bucket.factionID}:${stationID}:${typeID}`;
    const stationRow = stationRows.get(sourceID);
    if (stationRow) stationRow.available = quantity;
    else row.stationRows.push({
      sourceID,
      factionID: bucket.factionID,
      stationID,
      typeID,
      available: quantity,
      target: 0,
    });
    byTypeID.set(typeID, row);
  }
  const materials = [];
  const products = [];
  for (const row of byTypeID.values()) {
    if (row.quantity <= 0 && row.target <= 0) continue;
    if (row.stockpileTarget !== undefined) {
      row.workingShortage = row.stationRows.reduce((sum, station) => sum + Math.max(0, station.target - station.available), 0);
      row.stockpileGap = row.stationRows.reduce((sum, station) => sum + Math.max(0, (station.stockpileTarget || 0) - station.available), 0);
    }
    const destination = reserveTypeIDs.has(row.typeID) ||
      helpers.isIndustryMaterialGood({ category: row.category }, materialCategories)
      ? materials
      : products;
    destination.push(row);
  }
  const sort = (left, right) => right.valueISK - left.valueISK ||
    left.typeName.localeCompare(right.typeName) || left.typeID - right.typeID;
  materials.sort(sort);
  products.sort(sort);
  return {
    available: stockAvailable,
    materials,
    products,
    materialSummary: summarizeStockRows(materials, stockAvailable),
    productSummary: summarizeStockRows(products, stockAvailable),
  };
}

function workforceSummary(bucket) {
  const people = bucket.workers.filter(row => row.countsAsPopulation !== false);
  return {
    allocatedPeople: people.length,
    intrinsicallyCapable: people.filter(row => row.intrinsicallyCapable).length,
    intrinsicManufacturingCapable: people.filter(row => row.intrinsicManufacturingCapable).length,
    intrinsicResearchCapable: people.filter(row => row.intrinsicResearchCapable).length,
    usableIndustryWork: people.filter(row => row.usableIndustryWork).length,
    usableIndustryWorkKnown: people.filter(row => row.usableIndustryWork !== null).length,
    workOperational: people.filter(row => row.workOperational).length,
    workOperationalKnown: people.filter(row => row.workOperational !== null).length,
    workOperationalUnknown: people.filter(row => row.workOperational === null).length,
    migrationPendingRows: bucket.migrationRows.length,
    blockers: [...new Set(people.map(row => row.workAvailabilityBlocker).filter(Boolean))].sort(),
  };
}

function replacementSupplySummary(rows) {
  let operations = 0;
  let creditedGrants = 0;
  let issued = 0;
  let lost = 0;
  for (const row of rows) {
    for (const operation of Object.values(row && row.operations || {})) {
      if (!operation) continue;
      operations += 1;
      const status = String(operation.status || "");
      if (status === "credited" && operation.authority === "living-universe-genesis") {
        creditedGrants += 1;
      }
      if (status === "issued") issued += 1;
      if (status === "lost") lost += 1;
    }
  }
  return {
    corporationRows: rows.length,
    operations,
    creditedGrantOperations: creditedGrants,
    issuedOperations: issued,
    lostOperations: lost,
  };
}

function depositSupplierID(deposit) {
  return toPositiveInt(deposit && (Object.hasOwn(deposit, "supplierCorporationID")
    ? deposit.supplierCorporationID : deposit.corporationID), 0);
}

// Owned by the disposable projection index; rebuilt with its source revisions.
// Clock-only reads use two binary searches, never rebuild or scan job records.
function buildCompletionWindow(jobs, workCounts) {
  const rows = jobs.filter(job => toPositiveInt(job.completedAtMs, 0) > 0)
    .map(job => ({ at: Number(job.completedAtMs), units: toPositiveInt(job.productQuantity, 0) }))
    .sort((a, b) => a.at - b.at);
  bump(workCounts, "completionWindowRowsIndexed", jobs.length);
  const prefixUnits = [0];
  for (const row of rows) prefixUnits.push(prefixUnits[prefixUnits.length - 1] + row.units);
  return { rows, prefixUnits };
}

function readCompletionWindow(window, nowMs, workCounts) {
  const bound = (time, inclusive) => {
    let low = 0;
    let high = window.rows.length;
    while (low < high) {
      bump(workCounts, "completionWindowComparisons");
      const middle = Math.floor((low + high) / 2);
      if (window.rows[middle].at < time || (inclusive && window.rows[middle].at === time)) {
        low = middle + 1;
      } else high = middle;
    }
    return low;
  };
  const first = bound(nowMs - 86_400_000, false);
  const end = bound(nowMs, true);
  return {
    jobsBuiltLastDay: end - first,
    unitsBuiltLastDay: window.prefixUnits[end] - window.prefixUnits[first],
  };
}

function buildSummary(bucket, stock, nowMs, sourceStates) {
  const workforce = workforceSummary(bucket);
  for (const blocker of workforce.blockers) bucket.blockers.add(blocker);
  const capableFacilities = [...bucket.stationsByID.values()]
    .filter(station => station.facilityCapable === true).length;
  const usableFacilities = [...bucket.stationsByID.values()]
    .filter(station => station.facilityAvailable === true).length;
  const usableFacilitiesKnown = [...bucket.stationsByID.values()]
    .filter(station => station.facilityAvailable !== null).length;
  const hasRecords = bucket.jobs.length + bucket.deposits.length + bucket.demands.length +
    bucket.blueprints.length + bucket.workers.length + bucket.migrationRows.length +
    bucket.balances.length +
    bucket.custody.length + bucket.hulls.length + bucket.receipts.length +
    bucket.marketIntakes.length + bucket.deployments.length + bucket.baseLosses.length > 0;
  const economyState = sourceState(sourceStates.economy, "available");
  const stockState = sourceState(sourceStates.factionStock);
  const populationState = sourceState(sourceStates.population, "available");
  const facilitiesState = sourceState(sourceStates.facilities, "available");
  const coreStates = [economyState, stockState, populationState, facilitiesState];
  let state = hasRecords ? "available" : "empty";
  if (coreStates.includes("error")) state = "error";
  else if (economyState === "unavailable" && stockState === "unavailable") {
    state = "unavailable";
  }
  else if (coreStates.includes("partial") || coreStates.includes("unavailable")) {
    state = "partial-offline";
  } else if (coreStates.includes("warming")) {
    state = hasRecords ? "partial-offline" : "warming";
  }
  if (bucket.stationsByID.size > 0 && capableFacilities === 0) {
    bucket.blockers.add("NO_USABLE_INDUSTRY_FACILITY");
  }
  if (bucket.stationsByID.size === 0) bucket.blockers.add("NO_KNOWN_INDUSTRY_STATION");
  if (!EMPIRE_FACTION_SET.has(bucket.factionID)) {
    if (capableFacilities === 0) bucket.blockers.add("PIRATE_INDUSTRY_FACILITY_MISSING");
    if (sourceState(sourceStates.routes) !== "available") {
      bucket.blockers.add("PIRATE_LOGISTICS_ROUTE_SOURCE_UNAVAILABLE");
    }
  }
  return {
    factionID: bucket.factionID,
    factionName: bucket.factionName,
    raceID: bucket.raceID,
    state,
    stationCount: bucket.stationsByID.size,
    capableFacilities,
    usableFacilities,
    usableFacilitiesKnown,
    sharedFactionFacilities: 0,
    corporationCount: bucket.corporationsByID.size,
    corporations: [...bucket.corporationsByID.values()]
      .sort((left, right) => left.corporationID - right.corporationID),
    materials: stock.materialSummary,
    products: stock.productSummary,
    stockState,
    activeJobs: bucket.activeJobs.length,
    stalledJobs: bucket.activeJobs.filter(job => Boolean(job && (job.lastError ||
      (["running", "output_pending"].includes(job.status) && Number(job.endsAtMs) > 0 && Number(job.endsAtMs) < nowMs)))).length,
    jobsCompleted: bucket.completedJobs.length,
    jobsBuiltLastDay: 0,
    unitsBuiltLastDay: 0,
    completedOutputUnits: bucket.completedJobs.reduce(
      (sum, job) => sum + toPositiveInt(job && job.productQuantity, 0), 0,
    ),
    gathering: {
      deposits: bucket.deposits.length,
      pendingDeposits: bucket.deposits.filter(deposit =>
        String(deposit && deposit.status || "") === "pending").length,
      oreUnits: bucket.deposits.reduce(
        (sum, deposit) => sum + toPositiveInt(deposit && deposit.oreUnits, 0), 0,
      ),
      oreVolumeM3: bucket.deposits.reduce(
        (sum, deposit) => sum + toFiniteNumber(deposit && deposit.oreVolumeM3, 0), 0,
      ),
    },
    workforce,
    blueprintCount: bucket.blueprints.length,
    demandCount: bucket.demands.length,
    replacementSupply: replacementSupplySummary(bucket.deployments),
    blockers: [...bucket.blockers].sort(),
    permissions: permissionsForFaction(bucket.factionID),
  };
}

function* buildFactionIndustryIndexSteps(deps = {}, options = {}, helpers = {}) {
  const buildStartedAt = performance.now();
  const heapBefore = process.memoryUsage().heapUsed;
  const state = deps.state || {};
  const nowMs = toPositiveInt(options.nowMs, simNow());
  const workCounts = {};
  bump(workCounts, "indexBuilds");
  const diagnostics = {
    unknownCorporations: [],
    mappingErrors: [],
    conflictingMappings: [],
    unmappedRecords: [],
    missingSourceIDs: [],
    duplicateSourceIDs: [],
    excludedAggregateBalanceRows: 0,
  };
  const factionStock = deps.factionStock || { state: "unavailable" };
  const sources = {
    stations: Array.isArray(deps.catalog && deps.catalog.STATIONS)
      ? deps.catalog.STATIONS.filter(Boolean)
      : [],
    jobs: uniqueRows(values(state.industryJobs), row => row.jobID, "industryJobs", diagnostics, workCounts),
    deposits: uniqueRows(values(state.miningDeposits).filter(row => !(row && row.tombstone === true)), row => row.depositID, "miningDeposits", diagnostics, workCounts),
    demands: uniqueRows(values(state.replacementDemands), row => row.demandID, "replacementDemands", diagnostics, workCounts),
    blueprints: uniqueRows(values(state.industryBlueprints), row => {
      const blueprintItemID = toPositiveInt(row && row.blueprintItemID, 0);
      const blueprintAssetID = String(row && row.blueprintAssetID || "").trim();
      return blueprintItemID > 0
        ? `item:${blueprintItemID}`
        : blueprintAssetID
          ? `asset:${blueprintAssetID}`
          : "";
    }, "industryBlueprints", diagnostics, workCounts),
    pilots: values(state.industryPilots),
    balances: uniqueRows(values(factionStock.balances), row =>
      positiveKey(row && row.factionID, row && row.stationID, row && row.typeID),
    "factionBalances", diagnostics, workCounts),
    custody: uniqueRows(values(factionStock.custody), row => {
      const token = String(row && (row.token || row.operationID) || "").trim();
      const corporationID = toPositiveInt(row && row.corporationID, 0);
      return corporationID && token ? `${corporationID}:${token}` : "";
    }, "factionCustody", diagnostics, workCounts),
    hulls: uniqueRows(values(factionStock.hulls), row =>
      positiveKey(row && row.corporationID, row && row.shipTypeID),
    "factionHulls", diagnostics, workCounts),
    receipts: uniqueRows(values(factionStock.receipts), row => {
      const receiptID = String(row && row.receiptID || "").trim();
      return receiptID || positiveKey(row && row.factionID, row && row.serial);
    }, "factionReceipts", diagnostics, workCounts),
    marketIntakes: uniqueRows(values(factionStock.marketIntakes), row =>
      String(row && row.token || "").trim(),
    "factionMarketIntakes", diagnostics, workCounts),
    deployments: uniqueRows(values(factionStock.deployments), row => {
      const corporationID = toPositiveInt(row && row.corporationID, 0);
      return corporationID ? String(corporationID) : "";
    }, "corporationDeployments", diagnostics, workCounts),
    baseLosses: uniqueRows(values(factionStock.baseLosses), row =>
      positiveKey(row && row.factionID, row && row.stationID),
    "factionBaseLosses", diagnostics, workCounts),
  };
  diagnostics.excludedAggregateBalanceRows = values(factionStock.aggregateBalances).length;
  yield "sources";
  // The Requests view's own collections, read once; see livingFactionIndustryRequests.
  // LU JOB M5b: in parts (readSourcesSteps), then its own pause point before the replacement join.
  const requestSources = yield* requestsView.readSourcesSteps(state, deps, workCounts);
  yield "requests-sources";
  // This join visits already captured rows; keep its work separate from source reads.
  workCounts.replacementNeeds = {};
  const replacementNeeds = yield* replacementView.buildReplacementNeedsSteps({
    ...deps.replacementSource, demands: sources.demands, custody: sources.custody,
    balances: sources.balances, catalog: deps.catalog, getEmployer: productionOwners.getEmployer, nowMs,
    stationName: (() => {
      let names = null;
      return stationID => (names ||= new Map(sources.stations.map(station =>
        [toPositiveInt(station && station.stationID, 0), station && station.name ? String(station.name) : null])))
        .get(toPositiveInt(stationID, 0)) || null;
    })(),
    available: deps.replacementSource?.actors !== undefined && sourceState(factionStock) === "available",
    reason: deps.replacementSource?.reason || (deps.replacementSource?.actors !== undefined
      ? factionStock.reason || "issued-fit custody is unavailable" : undefined),
  }, workCounts.replacementNeeds);
  const stationCorporationID = station => toPositiveInt(
    deps.industry && typeof deps.industry.getStationCorporationID === "function"
      ? deps.industry.getStationCorporationID(station)
      : station && (station.corporationID || station.ownerID),
    0,
  );
  yield "replacement-needs";
  const catalogByStationID = new Map();
  const stationOwnerByStationID = new Map();
  const stationEntries = [];
  const stationCorporationIDs = new Set();
  for (const station of sources.stations) {
    bump(workCounts, "stationSourceReads");
    const stationID = toPositiveInt(station && station.stationID, 0);
    const corporationID = stationCorporationID(station);
    const production = station && station.production && typeof station.production === "object"
      ? Object.keys(station.production)
      : [];
    if (stationID) {
      catalogByStationID.set(stationID, station);
      stationOwnerByStationID.set(stationID, corporationID);
    }
    if (corporationID > 0) stationCorporationIDs.add(corporationID);
    stationEntries.push({ station, stationID, corporationID, production });
  }
  const corporationIDs = collectCorporationIDs(
    { ...deps, requestedCorporationID: options.corporationID },
    sources,
    workCounts,
  );
  for (const corporationID of stationCorporationIDs) corporationIDs.add(corporationID);
  for (const corporationID of requestSources.corporationIDs) corporationIDs.add(corporationID);
  for (const corporationID of replacementNeeds.corporations) corporationIDs.add(corporationID);
  yield "corporation-ids";
  const corporationIndex = buildCorporationIndex(deps, corporationIDs, diagnostics, workCounts);
  yield "corporation-index";
  const buckets = new Map(CANONICAL_FACTIONS.map(faction => [faction.factionID, createBucket(faction)]));
  // A corporation referenced only as an employer/victim still belongs in the
  // drill-down even when it owns no catalog station. Counters below continue to
  // distinguish destination attribution from source responsibility.
  for (const mapping of corporationIndex.values()) {
    if (mapping.status !== "known") continue;
    const bucket = buckets.get(mapping.factionID);
    if (bucket) corporationBucket(bucket, mapping.corporationID, corporationIndex);
  }
  let entriesDone = 0;
  for (const entry of stationEntries) {
    if (++entriesDone % SLICE_ROWS === 0) yield "station-assignments";
    bump(workCounts, "stationFactionAssignments");
    const { station, stationID, corporationID, production } = entry;
    const mapped = factionForRecord(
      { ...station, corporationID },
      {
        recordType: "station",
        sourceID: stationID,
        factionFields: ["factionID"],
        requireCorporation: true,
      },
      corporationIndex,
      diagnostics,
    );
    const bucket = buckets.get(mapped.factionID);
    if (!bucket || !stationID) continue;
    bucket.stationsByID.set(stationID, {
      stationID,
      systemID: toPositiveInt(station.systemID, toPositiveInt(station.solarSystemID, 0)),
      name: String(station.name || `Station ${stationID}`),
      hubTier: String(station.hubTier || "local"),
      archetype: station.archetype ? String(station.archetype) : null,
      factionID: bucket.factionID,
      ownerCorporationID: corporationID,
      catalogKnown: true,
      facilityCapable: production.length > 0,
      facilityAvailable: production.length > 0,
      manufacturerCount: 0,
      waitingManufacturerCount: 0,
      reserveBase: station.pirateReserveDock === true,
      industryEligibilityReason: station.industryEligibilityReason || station.reason || null,
      sharedFactionAccess: false,
      productionKinds: production.sort(),
      observedFrom: "catalog",
    });
    const corporation = corporationBucket(bucket, corporationID, corporationIndex);
    if (corporation) corporation.stations += 1;
  }

  const addRecord = (row, spec, destination, corporationCounter, stationField = "stationID") => {
    const sourceID = String(
      typeof spec.sourceID === "function"
        ? spec.sourceID(row)
        : row && (row[spec.idField] || spec.fallbackID && row[spec.fallbackID]) || "",
    );
    const attributionCorporationID = typeof spec.attributionCorporationID === "function"
      ? toPositiveInt(spec.attributionCorporationID(row), 0)
      : toPositiveInt(row && row.corporationID, 0);
    const indexedRow = {
      ...row,
      sourceID,
      attributionCorporationID,
    };
    const mapped = factionForRecord({ ...row, corporationID: attributionCorporationID }, {
      recordType: spec.recordType,
      sourceID,
      factionFields: spec.factionFields || ["factionID"],
      requireCorporation: true,
    }, corporationIndex, diagnostics);
    const bucket = buckets.get(mapped.factionID);
    if (!bucket) return null;
    indexedRow.factionID = mapped.factionID;
    bucket[destination].push(indexedRow);
    observeStation(bucket, row && row[stationField], catalogByStationID, spec.recordType);
    const corporation = corporationBucket(bucket, mapped.corporationID, corporationIndex);
    if (corporation && corporationCounter) corporation[corporationCounter] += 1;
    return { bucket, corporation, mapped, row: indexedRow };
  };

  yield "station-assignments";
  let recordsDone = 0;
  for (const job of sources.jobs) {
    if (++recordsDone % SLICE_ROWS === 0) yield "jobs";
    const added = addRecord(
      job,
      { recordType: "industryJob", idField: "jobID" },
      "jobs",
      null,
    );
    if (!added) continue;
    const { bucket, corporation, row } = added;
    if (helpers.isActiveIndustryJob(job)) {
      bucket.activeJobs.push(row);
      if (corporation) corporation.activeJobs += 1;
    } else if (String(job.status || "") === "completed") {
      bucket.completedJobs.push(row);
      if (corporation) corporation.completedJobs += 1;
    }
  }
  for (const blueprint of sources.blueprints) {
    if (++recordsDone % SLICE_ROWS === 0) yield "blueprints";
    addRecord(blueprint, {
      recordType: "industryBlueprint",
      idField: "blueprintAssetID",
      fallbackID: "blueprintItemID",
    }, "blueprints", "blueprints");
  }
  for (const deposit of sources.deposits) {
    if (++recordsDone % SLICE_ROWS === 0) yield "deposits";
    const added = addRecord(deposit, {
      recordType: "miningDeposit",
      idField: "depositID",
      factionFields: ["requestedFactionID", "factionID"],
      // A held pirate arrival belongs to its recorded custodian, even at a
      // foreign berth or one absent from the economy catalog. This attribution
      // is reporting evidence, not station stock or permission to use the dock.
      attributionCorporationID: row => row.settlement === "pirate-ore-held-for-haul"
        ? row.pirateOreSettlement?.corporationID
        : stationOwnerByStationID.get(toPositiveInt(row && row.destinationStationID, 0)),
    }, "deposits", "deposits", "destinationStationID");
    const employerID = depositSupplierID(deposit);
    const employerMapping = corporationIndex.get(employerID);
    if (added && employerMapping && employerMapping.status === "known" &&
        employerMapping.factionID === added.bucket.factionID) {
      corporationBucket(added.bucket, employerID, corporationIndex).employedDeposits += 1;
    } else if (added && employerMapping && employerMapping.status === "known") {
      diagnostics.conflictingMappings.push({
        recordType: "miningDepositEmployer",
        sourceID: String(deposit.depositID || ""),
        corporationID: employerID,
        corporationFactionID: employerMapping.factionID,
        recordFactionID: added.bucket.factionID,
      });
    }
  }
  for (const demand of sources.demands) {
    if (++recordsDone % SLICE_ROWS === 0) yield "demands";
    const added = addRecord(demand, {
      recordType: "replacementDemand",
      idField: "demandID",
      attributionCorporationID: row => stationOwnerByStationID.get(
        toPositiveInt(row && row.stationID, 0),
      ),
    },
      "demands", "demands");
    const responsibleID = toPositiveInt(demand && demand.corporationID, 0);
    const responsibleMapping = corporationIndex.get(responsibleID);
    if (added && responsibleMapping && responsibleMapping.status === "known" &&
        responsibleMapping.factionID === added.bucket.factionID) {
      corporationBucket(added.bucket, responsibleID, corporationIndex).responsibleDemands += 1;
    } else if (added && responsibleMapping && responsibleMapping.status === "known") {
      diagnostics.conflictingMappings.push({
        recordType: "replacementDemandEmployer",
        sourceID: String(demand.demandID || ""),
        corporationID: responsibleID,
        corporationFactionID: responsibleMapping.factionID,
        recordFactionID: added.bucket.factionID,
      });
    }
  }

  yield "records";
  bump(workCounts, "industryPilotsRead", sources.pilots.length);
  const uniquePilots = manufacturerIdentity.uniqueRows(sources.pilots, { includeDuplicates: true });
  for (const pilot of uniquePilots.rows) {
    const sourceID = manufacturerIdentity.getIdentityID(pilot) ||
      String(pilot && (pilot.pilotID || pilot.characterID) || "");
    const mapped = factionForRecord(pilot, {
      recordType: "manufacturer",
      sourceID,
      factionFields: ["operatingFactionID", "factionID"],
      requireCorporation: true,
    }, corporationIndex, diagnostics);
    const bucket = buckets.get(mapped.factionID);
    if (!bucket) continue;
    const worker = projectWorker(pilot, mapped.factionID);
    if (worker.countsAsPopulation === false || manufacturerIdentity.isMigrationPending(pilot)) {
      bucket.migrationRows.push(worker);
    } else {
      bucket.workers.push(worker);
      observeStation(bucket, worker.stationID, catalogByStationID, "manufacturer");
      const station = bucket.stationsByID.get(worker.stationID);
      if (station) {
        station.manufacturerCount = (station.manufacturerCount || 0) + 1;
        if (worker.workplaceAssignment?.status === "waiting") {
          station.waitingManufacturerCount = (station.waitingManufacturerCount || 0) + 1;
        }
      }
    }
    const corporation = corporationBucket(bucket, mapped.corporationID, corporationIndex);
    if (corporation) {
      if (worker.countsAsPopulation === false || manufacturerIdentity.isMigrationPending(pilot)) {
        corporation.migrationRows += 1;
      } else {
        corporation.manufacturers += 1;
      }
    }
  }
  for (const duplicate of uniquePilots.duplicates) {
    const mapped = factionForRecord(duplicate, {
      recordType: "manufacturerProjection",
      sourceID: manufacturerIdentity.getIdentityID(duplicate) || duplicate.pilotID,
      factionFields: ["operatingFactionID", "factionID"],
      requireCorporation: true,
    }, corporationIndex, diagnostics);
    const bucket = buckets.get(mapped.factionID);
    if (!bucket) continue;
    const worker = projectWorker(duplicate, mapped.factionID);
    bucket.migrationRows.push(worker);
    const corporation = corporationBucket(bucket, mapped.corporationID, corporationIndex);
    if (corporation) corporation.migrationRows += 1;
  }

  yield "pilots";
  for (const balance of sources.balances) {
    if (++recordsDone % SLICE_ROWS === 0) yield "balances";
    const stationID = toPositiveInt(balance && balance.stationID, 0);
    const ownerCorporationID = toPositiveInt(stationOwnerByStationID.get(stationID), 0);
    const mapped = factionForRecord({
      ...balance,
      corporationID: ownerCorporationID,
    }, {
      recordType: "factionBalance",
      sourceID: `${balance && balance.factionID}:${stationID}:${balance && balance.typeID}`,
      factionFields: ["factionID"],
    }, corporationIndex, diagnostics);
    const bucket = buckets.get(mapped.factionID);
    if (!bucket) {
      continue;
    }
    bucket.balances.push({
      ...balance,
      sourceID: `${mapped.factionID}:${stationID}:${toPositiveInt(balance && balance.typeID, 0)}`,
      attributionCorporationID: ownerCorporationID,
    });
    observeStation(bucket, balance.stationID, catalogByStationID, "factionBalance");
  }
  for (const [rows, destination, counter, recordType, sourceID] of [
    [sources.custody, "custody", "custodyRecords", "factionCustody",
      row => `${row && row.corporationID}:${row && (row.token || row.operationID)}`],
    [sources.hulls, "hulls", "hullRecords", "factionHull",
      row => `${row && row.corporationID}:${row && row.shipTypeID}`],
    [sources.receipts, "receipts", "receipts", "factionReceipt",
      row => row && (row.receiptID || `${row.factionID}:${row.serial}`)],
    [sources.marketIntakes, "marketIntakes", "marketIntakes", "factionMarketIntake",
      row => row && row.token],
    [sources.deployments, "deployments", "deploymentRows", "corporationDeployment",
      row => row && row.corporationID],
  ]) {
    for (const row of rows) {
      if (++recordsDone % SLICE_ROWS === 0) yield destination;
      addRecord(row, {
        recordType,
        sourceID,
      }, destination, counter);
    }
  }
  for (const row of sources.baseLosses) {
    const bucket = buckets.get(toPositiveInt(row && row.factionID, 0));
    if (!bucket) continue;
    bucket.baseLosses.push({
      ...row,
      sourceID: `${bucket.factionID}:${toPositiveInt(row && row.stationID, 0)}`,
      factionID: bucket.factionID,
    });
    observeStation(bucket, row.stationID, catalogByStationID, "factionBaseLoss");
  }

  // Every open request, attributed with the same corporation index and joined to
  // its assignment through indexes built once here. Selection only slices it.
  yield "requests";
  const requests = requestsView.buildIndex(requestSources, {
    nowMs,
    catalog: deps.catalog,
    buckets,
    corporationIndex,
    stationOwnerByStationID,
    catalogByStationID,
    workCounts,
    attribute: (record, attributeOptions) =>
      factionForRecord(record, attributeOptions, corporationIndex, diagnostics),
  });

  const stockAvailable = ["available", "partial"].includes(sourceState(factionStock));
  const economySource = deps.sourceAvailability && deps.sourceAvailability.economy || {
    state: "available",
    generation: null,
    reason: null,
  };
  const sourceStates = {
    economy: economySource,
    factionStock,
    population: deps.sourceAvailability && deps.sourceAvailability.population || {
      state: "available",
      reason: null,
    },
    facilities: deps.sourceAvailability && deps.sourceAvailability.facilities || {
      state: sources.stations.length > 0 ? "available" : "unavailable",
      reason: sources.stations.length > 0 ? null : "station catalog is unavailable",
    },
    routes: deps.sourceAvailability && deps.sourceAvailability.routes || {
      state: "unavailable",
      reason: "faction logistics route status is not connected to this projection",
    },
  };
  const stockByFactionID = new Map();
  // One basket/index per projection, including the raw ores absent from GOODS.
  const targetGoods = deps.catalog && (deps.catalog.TRADE_GOODS || deps.catalog.GOODS) || [];
  const reserveTypeIDs = new Set((deps.catalog && deps.catalog.PROCUREMENT_INPUT_GOODS || [])
    .map(good => good.typeID));
  for (const good of targetGoods) {
    if (good.category === (deps.catalog.CATEGORY || {}).ORE) reserveTypeIDs.add(good.typeID);
  }
  const completionWindows = new Map();
  const summaries = [];
  for (const faction of CANONICAL_FACTIONS) {
    const bucket = buckets.get(faction.factionID);
    const stock = yield* stockRowsForBucket(bucket, deps, helpers, stockAvailable, workCounts,
      catalogByStationID, targetGoods, reserveTypeIDs);
    stockByFactionID.set(faction.factionID, stock);
    const window = buildCompletionWindow(bucket.completedJobs, workCounts);
    completionWindows.set(faction.factionID, window);
    const reserve = state.mineralReservePolicy?.factions?.find(row => row.factionID === faction.factionID);
    summaries.push({ ...buildSummary(bucket, stock, nowMs, sourceStates),
      mineralReserves: reserve ? { state: stockAvailable ? "available" : "unknown",
        capturedAtMs: state.mineralReservePolicy.capturedAtMs, onlineMs: state.mineralReservePolicy.onlineMs,
        ...reserve, mining: state.mineralReservePolicy.mining?.shortages.filter(row => row.factionID === faction.factionID) || [],
        miningBlockers: state.mineralReservePolicy.mining?.blockers.filter(row => row.factionID === faction.factionID) || [] } : null,
      ...readCompletionWindow(window, nowMs, workCounts) });
    yield "faction";
  }

  const industryStatus = deps.industry && typeof deps.industry.getStatus === "function"
    ? deps.industry.getStatus(state, nowMs) || {}
    : {};
  const metrics = state.metrics || {};
  const sourceRevision = {
    economy: toPositiveInt(deps.sourceRevisions && deps.sourceRevisions.economy,
      toPositiveInt(state.updatedAtMs, 0)),
    factionStock: toPositiveInt(factionStock.revision, 0),
    population: toPositiveInt(deps.sourceRevisions && deps.sourceRevisions.population, 0),
    facilities: toPositiveInt(deps.sourceRevisions && deps.sourceRevisions.facilities, 0),
    marketStock: deps.sourceRevisions && deps.sourceRevisions.marketStock || null,
    permissions: toPositiveInt(
      deps.sourceRevisions && deps.sourceRevisions.permissions,
      PROJECTION_CONTRACT_REVISION,
    ),
    summaryWindow: toPositiveInt(
      deps.sourceRevisions && deps.sourceRevisions.summaryWindow,
      Math.floor(nowMs / 86_400_000),
    ),
  };
  return {
    nowMs,
    enabled: deps.enabled !== false,
    buckets,
    corporationIndex,
    stockByFactionID,
    completionWindows,
    industryHistory: (yield "history", require("../../../_secondary/industryHistory").projectIndustryHistory(state)),
    summaries,
    requests,
    replacementNeeds,
    diagnostics,
    workCounts,
    sources: {
      economy: economySource,
      factionStock: {
        state: sourceState(factionStock),
        revision: toPositiveInt(factionStock.revision, 0),
        reason: factionStock.reason || null,
        stationRows: sources.balances.length,
        aggregateRowsExcluded: diagnostics.excludedAggregateBalanceRows,
        custodyRows: sources.custody.length,
        hullRows: sources.hulls.length,
        receiptRows: sources.receipts.length,
        marketIntakeRows: sources.marketIntakes.length,
        deploymentRows: sources.deployments.length,
      },
      marketStock: deps.stockCacheStatus
        ? { state: deps.stockCacheStatus.ready === false ? "warming" : "available",
          ...deps.stockCacheStatus }
        : { state: "unavailable", reason: "market stock snapshot is not present" },
      losses: deps.sourceAvailability && deps.sourceAvailability.losses || {
        state: "unavailable",
        reason: "ship loss rows are joined by the live Monitor",
      },
      routes: sourceStates.routes,
      replacementNeeds: { state: replacementNeeds.summary(500001).state,
        reason: replacementNeeds.summary(500001).reason },
      facilities: {
        ...sourceStates.facilities,
        state: sourceState(sourceStates.facilities),
        revision: sourceRevision.facilities,
        rows: sources.stations.length,
      },
      population: {
        ...sourceStates.population,
        state: sourceState(sourceStates.population, "available"),
        revision: sourceRevision.population,
        rows: sources.pilots.length,
      },
    },
    reconciliation: {
      uniqueSourceRows: {
        industryJobs: sources.jobs.length,
        miningDeposits: sources.deposits.length,
        replacementDemands: sources.demands.length,
        industryBlueprints: sources.blueprints.length,
        factionBalances: sources.balances.length,
        factionCustody: sources.custody.length,
        factionHulls: sources.hulls.length,
        factionReceipts: sources.receipts.length,
        factionMarketIntakes: sources.marketIntakes.length,
        corporationDeployments: sources.deployments.length,
        factionBaseLosses: sources.baseLosses.length,
        manufacturerPeople: summaries.reduce(
          (sum, row) => sum + row.workforce.allocatedPeople, 0),
        manufacturerMigrationRows: summaries.reduce(
          (sum, row) => sum + row.workforce.migrationPendingRows, 0),
      },
      stationBalanceUnits: sources.balances.reduce(
        (sum, row) => sum + toPositiveInt(row && row.available, 0), 0,
      ),
      aggregateBalanceRowsExcluded: diagnostics.excludedAggregateBalanceRows,
      duplicateSourceRowsExcluded: diagnostics.duplicateSourceIDs.length,
    },
    sourceRevision,
    industryStatus,
    metrics,
    exoticSources: Array.isArray(factionStock.exoticSources) ? factionStock.exoticSources : [],
    industry: deps.industry || null,
    performance: {
      indexBuildMs: performance.now() - buildStartedAt,
      heapDeltaBytes: process.memoryUsage().heapUsed - heapBefore,
    },
  };
}

/** The sync build: runs every pause to the end. Same answer as before the pauses existed. */
function buildFactionIndustryIndex(deps = {}, options = {}, helpers = {}) {
  return require("../../../_secondary/slicedRun").drain(buildFactionIndustryIndexSteps(deps, options, helpers));
}

/**
 * Drives an index build in slices (see _secondary/slicedRun.js). Resolves with `{ index, turns, maxTurnMs, cpuMs }`.
 */
function runIndexBuildSliced(steps, options) {
  return require("../../../_secondary/slicedRun").runSliced(steps, options)
    .then(({ value, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases, cpuMs }) => ({ index: value, turns, maxTurnMs, maxTurnCpuMs, maxTurnPhases, cpuMs }));
}

function recordBelongsToCorporation(record, corporationID) {
  return !corporationID || toPositiveInt(
    record && (record.attributionCorporationID || record.corporationID),
    0,
  ) === corporationID;
}

function projectBlueprint(blueprint, activeJobsByID) {
  const inUseByJobID = String(blueprint && blueprint.inUseByJobID || "").trim() || null;
  const installingJob = inUseByJobID ? activeJobsByID.get(inUseByJobID) || null : null;
  const blueprintItemID = toPositiveInt(blueprint && blueprint.blueprintItemID, 0);
  const blueprintAssetID = String(blueprint && blueprint.blueprintAssetID || "");
  return {
    sourceID: blueprintItemID > 0
      ? `item:${blueprintItemID}`
      : `asset:${blueprintAssetID}`,
    blueprintAssetID,
    blueprintItemID,
    factionID: toPositiveInt(blueprint && blueprint.factionID, 0),
    corporationID: toPositiveInt(blueprint && blueprint.corporationID, 0),
    stationID: toPositiveInt(blueprint && blueprint.stationID, 0),
    systemID: toPositiveInt(blueprint && blueprint.systemID, 0),
    blueprintTypeID: toPositiveInt(blueprint && blueprint.blueprintTypeID, 0),
    blueprintName: String(blueprint && blueprint.blueprintName || "Blueprint"),
    productTypeID: toPositiveInt(blueprint && blueprint.productTypeID, 0),
    productTypeName: String(blueprint && blueprint.productTypeName || "Product"),
    original: blueprint && blueprint.original === true,
    materialEfficiency: Math.max(0, Math.trunc(toFiniteNumber(blueprint && blueprint.materialEfficiency, 0))),
    timeEfficiency: Math.max(0, Math.trunc(toFiniteNumber(blueprint && blueprint.timeEfficiency, 0))),
    runsRemaining: blueprint && blueprint.original === true
      ? null
      : toPositiveInt(blueprint && blueprint.runsRemaining, 0),
    inUseByJobID,
    installedByCorporationID: toPositiveInt(installingJob && installingJob.corporationID, 0) || null,
    installedAtStationID: toPositiveInt(installingJob && installingJob.stationID, 0) || null,
    activity: installingJob
      ? String(installingJob.activity || "manufacturing")
      : null,
    updatedAtMs: toPositiveInt(blueprint && blueprint.updatedAtMs,
      toPositiveInt(blueprint && blueprint.createdAtMs, 0)),
  };
}

function buildGatheredByOre(deposits, catalog) {
  const byTypeID = new Map();
  for (const deposit of deposits) {
    for (const entry of Array.isArray(deposit && deposit.ore) ? deposit.ore : []) {
      const typeID = toPositiveInt(entry && entry.typeID, 0);
      if (!typeID) continue;
      const row = byTypeID.get(typeID) || {
        typeID,
        typeName: String(catalog && catalog.getGood(typeID) && catalog.getGood(typeID).name ||
          `Type ${typeID}`),
        units: 0,
        deposits: 0,
        pendingUnits: 0,
      };
      const quantity = toPositiveInt(entry && entry.quantity, 0);
      row.units += quantity;
      row.deposits += 1;
      if (String(deposit && deposit.status || "") === "pending") row.pendingUnits += quantity;
      byTypeID.set(typeID, row);
    }
  }
  return [...byTypeID.values()].sort((left, right) =>
    right.units - left.units || left.typeID - right.typeID);
}

// Owner, 3 Nov 2026: every original the selected faction owns, worked or not.
// The working list (blueprints above) holds an original only once a factory has
// used it, so a faction's untouched library looked missing on the Monitor. The
// seam (options.ownedBlueprints, factionID -> rows) is read for the one faction
// selected, never for the summary, and joined to the working list by the real
// item ID that an adopted original carries.
function selectOwnedBlueprints(source, factionID, corporationID, workingRows, activeJobsByID, limit, catalog) {
  if (typeof source !== "function") {
    return { ownedBlueprints: null, ownedBlueprintCount: 0, ownedBlueprintDesigns: 0,
      ownedBlueprintsInUse: 0, ownedBlueprintsFromResearchCopies: 0, ownedBlueprintsFromFactionRecipe: 0,
      ownedBlueprintState: "unavailable", ownedBlueprintReason: "this server does not report owned blueprints" };
  }
  let rows;
  try {
    rows = source(factionID);
  } catch (error) {
    return { ownedBlueprints: null, ownedBlueprintCount: 0, ownedBlueprintDesigns: 0,
      ownedBlueprintsInUse: 0, ownedBlueprintsFromResearchCopies: 0, ownedBlueprintsFromFactionRecipe: 0,
      ownedBlueprintState: "unavailable", ownedBlueprintReason: `owned blueprints failed: ${error.message}` };
  }
  rows = Array.isArray(rows) ? rows : [];
  // A library corporation's own view shows its own items; any other
  // corporation of the faction sees the faction's library.
  if (corporationID && rows.some(row => toPositiveInt(row && row.corporationID, 0) === corporationID)) {
    rows = rows.filter(row => toPositiveInt(row && row.corporationID, 0) === corporationID);
  }
  const workingByItemID = new Map();
  const copiesByTypeID = new Map();
  for (const working of workingRows) {
    const itemID = toPositiveInt(working && working.blueprintItemID, 0);
    if (working && working.original === true) {
      if (itemID > 0 && !workingByItemID.has(itemID)) workingByItemID.set(itemID, working);
    } else {
      const typeID = toPositiveInt(working && working.blueprintTypeID, 0);
      copiesByTypeID.set(typeID, (copiesByTypeID.get(typeID) || 0) + 1);
    }
  }
  const projected = rows.map(row => {
    const itemID = toPositiveInt(row && row.blueprintItemID, 0);
    const recipe = catalog?.getGood?.(toPositiveInt(row && row.productTypeID, 0))?.factionRecipe || null;
    const blueprintTypeID = toPositiveInt(row && row.blueprintTypeID, 0);
    const working = workingByItemID.get(itemID) || null;
    const jobID = working ? String(working.inUseByJobID || "").trim() : "";
    const job = jobID ? activeJobsByID.get(jobID) || null : null;
    return {
      sourceID: `item:${itemID}`,
      blueprintItemID: itemID,
      blueprintTypeID,
      blueprintName: String(row && row.blueprintName || "Blueprint"),
      productTypeID: toPositiveInt(row && row.productTypeID, 0),
      productTypeName: String(row && row.productTypeName || ""),
      corporationID: toPositiveInt(row && row.corporationID, 0),
      corporationName: String(row && row.corporationName || ""),
      factionID,
      stationID: toPositiveInt(row && row.stationID, 0),
      stationName: String(row && row.stationName || ""),
      original: true,
      materialEfficiency: Math.max(0, Math.trunc(toFiniteNumber(row && row.materialEfficiency, 0))),
      timeEfficiency: Math.max(0, Math.trunc(toFiniteNumber(row && row.timeEfficiency, 0))),
      runsRemaining: null,
      // The label follows the runtime recipe: advanced = built from research
      // copies; any other faction recipe builds without the original (LU
      // Industry ADDENDUM 3). A legacy entry without one needs the original.
      buildsFromResearchCopies: recipe?.kind === "advanced",
      buildsFromFactionRecipe: Boolean(recipe) && recipe.kind !== "advanced",
      inUse: Boolean(working),
      inUseByJobID: jobID || null,
      activity: job ? String(job.activity || "manufacturing") : null,
      copiesOut: copiesByTypeID.get(blueprintTypeID) || 0,
    };
  }).sort((left, right) => left.blueprintName.localeCompare(right.blueprintName) ||
    left.corporationID - right.corporationID || left.blueprintItemID - right.blueprintItemID);
  // The faction's copies of a design are counted once: on the original in use,
  // else on the first holder, so an empire's custodian pair (same library)
  // never shows the same copies twice (LU Industry, 3 Nov).
  const carrierByTypeID = new Map();
  for (const row of projected) {
    const carrier = carrierByTypeID.get(row.blueprintTypeID);
    if (!carrier || (!carrier.inUse && row.inUse)) carrierByTypeID.set(row.blueprintTypeID, row);
  }
  for (const row of projected) {
    if (carrierByTypeID.get(row.blueprintTypeID) !== row) row.copiesOut = 0;
  }
  return {
    ownedBlueprints: projected.slice(0, limit),
    ownedBlueprintCount: projected.length,
    ownedBlueprintDesigns: new Set(projected.map(row => row.blueprintTypeID)).size,
    ownedBlueprintHolders: new Set(projected.map(row => row.corporationID)).size,
    ownedBlueprintsInUse: projected.filter(row => row.inUse).length,
    ownedBlueprintsFromResearchCopies: projected.filter(row => !row.inUse && row.buildsFromResearchCopies).length,
    ownedBlueprintsFromFactionRecipe: projected.filter(row => !row.inUse && row.buildsFromFactionRecipe).length,
    ownedBlueprintState: "available",
    ownedBlueprintReason: null,
  };
}

// #578 (TickGap): every material and product row carries the per-station rows behind its totals; they were 13 of the 22 MB of
// the Monitor's /industry answer and the page never reads them. `options.stationRows === false` (the Monitor's default) leaves
// them out of the SELECTION; the cached index is untouched and any other caller keeps them (default true).
function withoutStationRows(rows, options) {
  if (!options || options.stationRows !== false) return rows;
  return rows.map(({ stationRows, ...rest }) => rest);
}

// #578 L4: three more detail sections the page never reads (custody 1.7 MB, receipts 0.7 MB, stockBalances 0.2 MB of the 6 MB left after the
// stationRows trim). `options.heavySections` lists the ones to send: undefined (every other caller) sends all three, the Monitor's default
// sends none and `?detail=<name>` sends one, a page at a time (`sectionOffset` / `sectionLimit`, 200 by default, 1,000 at most). The detail
// then says how many rows each section has (`sectionCounts`) so nothing is silently missing.
const HEAVY_SECTIONS = Object.freeze(["custody", "receipts", "stockBalances"]);
const SECTION_PAGE = 200;
const SECTION_PAGE_MAX = 1_000;

function heavyDetail(rows, name, options) {
  if (!Array.isArray(options.heavySections)) return { rows };
  if (!options.heavySections.includes(name)) return null;
  const limit = Math.min(SECTION_PAGE_MAX, Math.max(1, toPositiveInt(options.sectionLimit, SECTION_PAGE)));
  const offset = toPositiveInt(options.sectionOffset, 0);
  return { rows: rows.slice(offset, offset + limit), page: { name, total: rows.length, offset, limit } };
}

// The three heavy sections of one selection: all rows (default), none, or one page of one.
function selectHeavySections(bucket, factionID, corporationFilter, options) {
  const all = {
    custody: bucket.custody.filter(corporationFilter),
    receipts: bucket.receipts.filter(corporationFilter),
    stockBalances: bucket.balances.map(row => ({
      sourceID: row.sourceID, factionID, corporationID: null,
      stationID: toPositiveInt(row.stationID, 0), typeID: toPositiveInt(row.typeID, 0), available: toPositiveInt(row.available, 0),
    })),
  };
  const out = {};
  let page = null;
  for (const name of HEAVY_SECTIONS) {
    const picked = heavyDetail(all[name], name, options);
    out[name] = picked ? { [name]: picked.rows } : {};
    if (picked && picked.page) page = picked.page;
  }
  if (!Array.isArray(options.heavySections)) return out;
  out.counts = Object.fromEntries(HEAVY_SECTIONS.map(name => [name, all[name].length]));
  out.page = page;
  return out;
}

function selectFactionIndustry(index, options = {}, helpers = {}) {
  const selectionStartedAt = performance.now();
  const selectionHeapBefore = process.memoryUsage().heapUsed;
  const selectionNowMs = toPositiveInt(options.nowMs, index.nowMs);
  const selectionWork = {};
  const summaries = index.summaries.map(row => ({ ...row,
    replacementNeeds: index.replacementNeeds.summary(row.factionID),
    corporations: row.corporations.map(corporation => ({ ...corporation,
      replacementNeeds: index.replacementNeeds.summary(row.factionID, corporation.corporationID) })),
    ...readCompletionWindow(index.completionWindows.get(row.factionID), selectionNowMs, selectionWork),
    requests: requestsView.summarize(index.requests, row.factionID),
  }));
  let detailRecordReads = 0;
  const wantedCorporationID = toPositiveInt(options.corporationID, 0);
  const corporationMapping = wantedCorporationID
    ? index.corporationIndex.get(wantedCorporationID)
    : null;
  const requestedFactionID = toPositiveInt(options.factionID, 0);
  const wantedFactionID = requestedFactionID ||
    (corporationMapping && corporationMapping.status === "known"
      ? corporationMapping.factionID
      : 0);
  const selectedBucket = index.buckets.get(wantedFactionID) || null;
  const conflict = Boolean(
    requestedFactionID && corporationMapping && corporationMapping.status === "known" &&
    requestedFactionID !== corporationMapping.factionID
  );
  const buildLogLimit = Math.max(1, Math.min(500, toPositiveInt(options.buildLogLimit, 50)));
  const activeLimit = Math.max(1, Math.min(500, toPositiveInt(options.activeLimit, 50)));
  const depositLimit = Math.max(1, Math.min(500, toPositiveInt(options.depositLimit, 50)));
  const blueprintLimit = Math.max(1, Math.min(2_000, toPositiveInt(options.blueprintLimit, 500)));
  let detail = null;
  if (wantedFactionID || wantedCorporationID) {
    if (!selectedBucket || conflict) {
      detail = {
        known: false,
        state: conflict ? "error" : "unknown",
        reason: conflict
          ? "corporationID does not belong to the requested factionID"
          : "faction or corporation mapping is unknown",
        factionID: wantedFactionID || null,
        corporationID: wantedCorporationID || null,
        stations: [],
        materials: [],
        products: [],
        building: [],
        built: [],
        gathered: [],
        gatheredByOre: [],
        demands: [],
        blueprints: [],
        manufacturers: [],
      };
    } else {
      const corporationFilter = row => recordBelongsToCorporation(row, wantedCorporationID);
      detailRecordReads = selectedBucket.activeJobs.length + selectedBucket.completedJobs.length +
        selectedBucket.deposits.length + selectedBucket.demands.length +
        selectedBucket.blueprints.length + selectedBucket.workers.length +
        selectedBucket.migrationRows.length + selectedBucket.custody.length +
        selectedBucket.hulls.length + selectedBucket.receipts.length +
        selectedBucket.marketIntakes.length + selectedBucket.deployments.length;
      const activeJobs = selectedBucket.activeJobs.filter(corporationFilter);
      const completedJobs = selectedBucket.completedJobs.filter(corporationFilter);
      const deposits = selectedBucket.deposits.filter(row => corporationFilter(row) ||
        depositSupplierID(row) === wantedCorporationID);
      const demands = selectedBucket.demands.filter(corporationFilter);
      const blueprints = selectedBucket.blueprints.filter(corporationFilter);
      const workers = selectedBucket.workers.filter(corporationFilter);
      const migrationRows = selectedBucket.migrationRows.filter(corporationFilter);
      const activeJobsByID = new Map(
        selectedBucket.activeJobs.map(job => [String(job.jobID || ""), job]),
      );
      const stock = index.stockByFactionID.get(wantedFactionID);
      const selectedCorporations = wantedCorporationID
        ? [...selectedBucket.corporationsByID.values()].filter(row =>
          row.corporationID === wantedCorporationID)
        : [...selectedBucket.corporationsByID.values()];
      const factionStations = [...selectedBucket.stationsByID.values()].sort((left, right) =>
        left.stationID - right.stationID);
      const selectedStations = wantedCorporationID
        ? factionStations.filter(station => station.ownerCorporationID === wantedCorporationID)
        : factionStations;
      const heavy = selectHeavySections(selectedBucket, wantedFactionID, corporationFilter, options);
      detail = {
        known: true,
        state: index.summaries.find(row => row.factionID === wantedFactionID).state,
        selectionMode: wantedCorporationID ? "corporation" : "faction",
        factionID: wantedFactionID,
        factionName: selectedBucket.factionName,
        corporationID: wantedCorporationID || null,
        availabilityScope: "station-local-faction",
        corporations: selectedCorporations.sort((left, right) =>
          left.corporationID - right.corporationID),
        stations: selectedStations,
        factionStations,
        materials: withoutStationRows(stock.materials, options),
        mineralReserves: index.summaries.find(row => row.factionID === wantedFactionID).mineralReserves,
        products: withoutStationRows(stock.products, options),
        ...heavy.stockBalances,
        ...(heavy.counts ? { sectionCounts: heavy.counts, ...(heavy.page ? { sectionPage: heavy.page } : {}) } : {}),
        building: activeJobs
          .sort((left, right) => toFiniteNumber(left.endsAtMs, Number.MAX_SAFE_INTEGER) -
            toFiniteNumber(right.endsAtMs, Number.MAX_SAFE_INTEGER))
          .slice(0, activeLimit)
          .map(job => ({
            ...helpers.projectIndustryJob(job, selectionNowMs),
            sourceID: String(job.sourceID || job.jobID || ""),
            factionID: wantedFactionID,
            manufacturerIdentityID: manufacturerIdentity.getIdentityID(job) || null,
            authoritativeManufacturerID: job.authoritativeManufacturerID ||
              manufacturerIdentity.getIdentityID(job) || null,
            authoritativeActorID: job.authoritativeActorID || null,
            blueprintAssetID: job.blueprintAssetID ? String(job.blueprintAssetID) : null,
            blueprintItemID: toPositiveInt(job.blueprintItemID, 0) || null,
          })),
        built: completedJobs
          .sort((left, right) => toFiniteNumber(right.completedAtMs, 0) -
            toFiniteNumber(left.completedAtMs, 0))
          .slice(0, buildLogLimit)
          .map(job => ({
            ...helpers.projectIndustryJob(job, selectionNowMs),
            sourceID: String(job.sourceID || job.jobID || ""),
            factionID: wantedFactionID,
            manufacturerIdentityID: manufacturerIdentity.getIdentityID(job) || null,
            authoritativeManufacturerID: job.authoritativeManufacturerID ||
              manufacturerIdentity.getIdentityID(job) || null,
            authoritativeActorID: job.authoritativeActorID || null,
            blueprintAssetID: job.blueprintAssetID ? String(job.blueprintAssetID) : null,
            blueprintItemID: toPositiveInt(job.blueprintItemID, 0) || null,
          })),
        gathered: deposits
          .sort((left, right) => toFiniteNumber(right.createdAtMs, 0) -
            toFiniteNumber(left.createdAtMs, 0))
          .slice(0, depositLimit)
          .map(deposit => ({
            ...helpers.projectMiningDeposit(deposit, options.catalog || null),
            sourceID: String(deposit.sourceID || deposit.depositID || ""),
            factionID: wantedFactionID,
            corporationID: toPositiveInt(deposit.corporationID, 0),
            supplierCorporationID: depositSupplierID(deposit),
            supplierCorporationName: index.corporationIndex.get(depositSupplierID(deposit))
              ?.corporationName || null,
            attributionCorporationID: toPositiveInt(deposit.attributionCorporationID, 0),
            requestedCorporationID: toPositiveInt(deposit.requestedCorporationID, 0),
            requestedCorporationName: index.corporationIndex.get(
              toPositiveInt(deposit.requestedCorporationID, 0))?.corporationName || null,
            requestedFactionID: toPositiveInt(deposit.requestedFactionID, 0),
            stationID: toPositiveInt(deposit.destinationStationID, 0),
            destinationStationName: selectedBucket.stationsByID.get(
              toPositiveInt(deposit.destinationStationID, 0))?.name || null,
            destinationSystemID: toPositiveInt(deposit.destinationSystemID, 0),
            cycleID: deposit.cycleID ? String(deposit.cycleID) : null,
            resourceFamily: String(deposit.resourceFamily || "ore"),
            requestedTypeID: toPositiveInt(deposit.requestedTypeID, 0),
            custodyMode: deposit.custodyMode ? String(deposit.custodyMode) : null,
          })),
        gatheredByOre: buildGatheredByOre(deposits, options.catalog),
        replacementNeeds: index.replacementNeeds.select(wantedFactionID, wantedCorporationID, activeLimit),
        demands: demands
          .sort((left, right) => {
            const leftActive = index.replacementNeeds.byDemandID.get(left.demandID)?.currentNeed === true;
            const rightActive = index.replacementNeeds.byDemandID.get(right.demandID)?.currentNeed === true;
            return Number(rightActive) - Number(leftActive) || (leftActive
              ? toFiniteNumber(left.createdAtMs, 0) - toFiniteNumber(right.createdAtMs, 0)
              : toFiniteNumber(right.createdAtMs, 0) - toFiniteNumber(left.createdAtMs, 0));
          })
          .slice(0, buildLogLimit)
          .map(demand => ({
            ...index.replacementNeeds.byDemandID.get(demand.demandID),
            sourceID: String(demand.sourceID || demand.demandID || ""),
            demandID: String(demand.demandID || ""),
            factionID: wantedFactionID,
            corporationID: toPositiveInt(demand.corporationID, 0),
            attributionCorporationID: toPositiveInt(demand.attributionCorporationID, 0),
            status: String(demand.status || "unknown"),
            shipName: String(index.replacementNeeds.byDemandID.get(demand.demandID)?.shipName || demand.shipName || ""),
            shipTypeID: toPositiveInt(demand.shipTypeID, 0),
            stationID: toPositiveInt(demand.stationID, 0),
            systemID: toPositiveInt(demand.systemID, 0),
            requestedUnits: toPositiveInt(demand.requestedUnits, 0),
            fulfilledUnits: Object.values(demand.fulfilledQuantities || {})
              .reduce((sum, quantity) => sum + toPositiveInt(quantity, 0), 0),
            createdAtMs: toPositiveInt(demand.createdAtMs, 0),
            encounterID: demand.encounterID ? String(demand.encounterID) : null,
            actorID: demand.actorID ? String(demand.actorID) : null,
            valueISK: roundMoney(demand.valueISK),
          })),
        blueprints: blueprints
          .map(blueprint => ({
            ...projectBlueprint(blueprint, activeJobsByID),
            factionID: wantedFactionID,
          }))
          .sort((left, right) => left.blueprintName.localeCompare(right.blueprintName) ||
            Number(right.original) - Number(left.original) ||
            toPositiveInt(right.runsRemaining, 0) - toPositiveInt(left.runsRemaining, 0) ||
            left.stationID - right.stationID)
          .slice(0, blueprintLimit),
        blueprintCount: blueprints.length,
        ...selectOwnedBlueprints(options.ownedBlueprints, wantedFactionID, wantedCorporationID,
          selectedBucket.blueprints, activeJobsByID, blueprintLimit, options.catalog),
        manufacturers: workers,
        workforce: workforceSummary({ workers, migrationRows }),
        ...heavy.custody,
        hulls: selectedBucket.hulls.filter(corporationFilter),
        ...heavy.receipts,
        marketIntakes: selectedBucket.marketIntakes.filter(corporationFilter),
        replacementSupply: {
          summary: replacementSupplySummary(
            selectedBucket.deployments.filter(corporationFilter),
          ),
          corporationRows: selectedBucket.deployments.filter(corporationFilter),
        },
        baseLosses: selectedBucket.baseLosses,
        blockers: [...selectedBucket.blockers].sort(),
        sources: index.sources,
        permissions: permissionsForFaction(wantedFactionID),
        requests: requestsView.select(index.requests, wantedFactionID, {
          corporationID: wantedCorporationID,
          requestLimit: options.requestLimit,
          nowMs: selectionNowMs,
        }, selectionWork),
      };
    }
  }

  const globalWorkforce = index.summaries.reduce((total, row) => ({
    allocatedPeople: total.allocatedPeople + row.workforce.allocatedPeople,
    intrinsicallyCapable: total.intrinsicallyCapable + row.workforce.intrinsicallyCapable,
    intrinsicManufacturingCapable: total.intrinsicManufacturingCapable +
      row.workforce.intrinsicManufacturingCapable,
    intrinsicResearchCapable: total.intrinsicResearchCapable + row.workforce.intrinsicResearchCapable,
    usableIndustryWork: total.usableIndustryWork + row.workforce.usableIndustryWork,
    usableIndustryWorkKnown: total.usableIndustryWorkKnown +
      row.workforce.usableIndustryWorkKnown,
    workOperational: total.workOperational + row.workforce.workOperational,
    workOperationalKnown: total.workOperationalKnown + row.workforce.workOperationalKnown,
    workOperationalUnknown: total.workOperationalUnknown + row.workforce.workOperationalUnknown,
    migrationPendingRows: total.migrationPendingRows + row.workforce.migrationPendingRows,
  }), {
    allocatedPeople: 0,
    intrinsicallyCapable: 0,
    intrinsicManufacturingCapable: 0,
    intrinsicResearchCapable: 0,
    usableIndustryWork: 0,
    usableIndustryWorkKnown: 0,
    workOperational: 0,
    workOperationalKnown: 0,
    workOperationalUnknown: 0,
    migrationPendingRows: 0,
  });
  const uniqueBlueprints = index.summaries.flatMap(row =>
    index.buckets.get(row.factionID).blueprints);
  const blueprintSummary = {
    originals: uniqueBlueprints.filter(row => row && row.original === true).length,
    copies: uniqueBlueprints.filter(row => !(row && row.original === true)).length,
    copyRunsAvailable: uniqueBlueprints.reduce((sum, row) =>
      sum + (row && row.original === true ? 0 : toPositiveInt(row && row.runsRemaining, 0)), 0),
  };
  return {
    running: true,
    serverTime: selectionNowMs,
    industryHistory: { ...index.industryHistory,
      dailyTotals: index.industryHistory.dailyTotals.filter(row =>
        !wantedFactionID || row.factionID === wantedFactionID).map(row => ({ ...row })) },
    sourceRevision: index.sourceRevision,
    stockCache: index.sources.marketStock.state === "unavailable"
      ? null
      : index.sources.marketStock,
    sources: index.sources,
    reconciliation: index.reconciliation,
    diagnostics: index.diagnostics,
    permissions: BASE_PERMISSION_MATRIX,
    work: {
      counts: {
        ...index.workCounts,
        ...selectionWork,
        detailSelections: detail ? 1 : 0,
        detailRecordReads,
      },
      timingMs: {
        indexBuild: index.performance.indexBuildMs,
        // Only a sliced build (#578) has these: how many turns it took and the longest single hold of the game thread.
        ...(index.performance.slices ? { indexSlices: index.performance.slices, indexMaxSliceMs: index.performance.maxSliceMs, indexMaxSliceCpuMs: index.performance.maxSliceCpuMs } : {}),
        selection: performance.now() - selectionStartedAt,
      },
      memoryBytes: {
        indexHeapDelta: index.performance.heapDeltaBytes,
        selectionHeapDelta: process.memoryUsage().heapUsed - selectionHeapBefore,
      },
    },
    totals: {
      factions: CANONICAL_FACTIONS.length,
      corporations: new Set(index.summaries.flatMap(row =>
        row.corporations.map(corporation => corporation.corporationID))).size,
      stations: new Set(index.summaries.flatMap(row =>
        [...index.buckets.get(row.factionID).stationsByID.keys()])).size,
      activeJobs: index.summaries.reduce((sum, row) => sum + row.activeJobs, 0),
      jobsCompleted: index.summaries.reduce((sum, row) => sum + row.jobsCompleted, 0),
      outputUnitsProduced: index.summaries.reduce(
        (sum, row) => sum + row.completedOutputUnits, 0),
      inputUnitsConsumed: toFiniteNumber(index.industryStatus.inputUnitsConsumed, 0),
      lifetimeIndustry: {
        jobsCompleted: toPositiveInt(index.industryStatus.jobsCompleted, 0),
        outputUnitsProduced: toFiniteNumber(index.industryStatus.outputUnitsProduced, 0),
        inputUnitsConsumed: toFiniteNumber(index.industryStatus.inputUnitsConsumed, 0),
      },
      workforce: index.industryStatus.workforce || null,
      factionWorkforce: globalWorkforce,
      blueprints: blueprintSummary,
      blueprintTargets: {
        materialEfficiency: toPositiveInt(depsOr(index, "BLUEPRINT_TARGET_ME"), 8),
        timeEfficiency: toPositiveInt(depsOr(index, "BLUEPRINT_TARGET_TE"), 16),
      },
      oreUnitsMined: toFiniteNumber(index.metrics.oreUnitsMined, 0),
      miningRuns: toFiniteNumber(index.metrics.miningRuns, 0),
      mineralUnitsRefined: toFiniteNumber(index.metrics.mineralUnitsRefined, 0),
      pendingMiningDeposits: index.summaries.reduce(
        (sum, row) => sum + row.gathering.pendingDeposits, 0),
      // #261/#262: invention attempts and exotic accrual lanes.
      exotic: require("../../../_secondary/exoticMaterials/exoticMonitor")
        .summarize(index.metrics, { exoticSources: index.exoticSources }),
    },
    factions: summaries,
    detail,
  };
}

// The industry constants live on the dependency rather than in this module.
// Store them on the index without making the public snapshot larger.
function depsOr(index, key) {
  return index.industry && index.industry[key];
}

function getIndustryProjection(deps = {}, options = {}, helpers = {}) {
  const nowMs = toPositiveInt(options.nowMs, simNow());
  if (deps.enabled === false) {
    return {
      running: false,
      reason: "the living economy is off -- set xeve.livingEconomyEnabled",
      serverTime: nowMs,
      factions: canonicalFactionRows().map(row => ({ ...row, state: "unavailable" })),
      detail: null,
    };
  }
  const index = buildFactionIndustryIndex(deps, { ...options, nowMs }, helpers);
  return selectFactionIndustry(index, { ...options, nowMs, catalog: deps.catalog }, helpers);
}

module.exports = {
  CANONICAL_FACTIONS,
  PROJECTION_CONTRACT_REVISION,
  buildCorporationIndex,
  buildFactionIndustryIndex,
  buildFactionIndustryIndexSteps,
  runIndexBuildSliced,
  canonicalFactionRows,
  getIndustryProjection,
  selectFactionIndustry,
};
