"use strict";

// The Industry tab's Requests view: every open request a faction's economy has
// raised, and who -- if anyone -- has been sent to fill it.
//
// This module owns one job. It reads the collections the economy already keeps
// (replacement and campaign demands, the production-input rows those demands
// and ordinary stock production raise, open mining demands, standing market buy
// orders, active freight jobs), attributes each row to a faction with the SAME
// corporation index the rest of the Industry projection uses, and joins each
// row to its assignment through indexes built once per snapshot.
//
// It never creates a request, moves stock or decides an assignment. An
// assignment here is a fact read off a record that already exists: a freight job
// heading to the requesting station with the requested item, an industry job
// making the requested product, a mining mission a demand was claimed by. Where a
// request type has no assignment concept in the data (a market buy order is
// filled by whoever sells into it) the row says so, rather than printing an
// invented pilot.
//
// COST. `readSources` visits each source collection once. `buildIndex` builds
// three lookup maps once and then answers every row with map reads; no row scans
// another row's collection. `select` reads only the selected faction's rows. The
// whole thing hangs off the faction industry index, so it is rebuilt only when
// that index is (see livingEconomyRuntime.getIndustryProjection).
//
// Two things this module has no business reaching are injected. A mining
// mission's record (the mission service owns it) arrives as `getMission`, called
// once per open mining demand while the index is built, so a row's assignment
// and the faction's unassigned count are decided in one place. A flight's crew
// and the station, system and item names arrive AFTER selection through
// `attachCrews` and `attachNames`, over the bounded rows that were selected. The
// live Monitor and the offline reader each pass their own accessors into the same
// functions, so the join cannot drift between them.

const ACTIVE_FREIGHT_STATES = new Set(["planet_trip", "reserving", "in_transit", "delivery_pending"]);

// Order the kinds are listed in, and the words the panel prints for them.
const REQUEST_KINDS = Object.freeze([
  "replacement",
  "production_input",
  "campaign",
  "mining",
  "freight",
  "procurement",
  // b26 L6a: player buy orders a faction is building for (build to order).
  "customer",
]);

const KIND_LABELS = Object.freeze({
  replacement: "Replacement hull / fitting",
  production_input: "Material to a Manufacturer station",
  campaign: "Campaign supply",
  mining: "Mining demand (ore / ice / moon)",
  freight: "Freight job",
  procurement: "Market buy order",
  customer: "Player buy order (build to order)",
});

const DEFAULT_KIND_LIMIT = 50;
const MAX_KIND_LIMIT = 200;
// A row carries at most this many assignment items; `count` is the honest total.
const MAX_ASSIGNMENTS_PER_ROW = 3;
// Distinct flights whose crews one payload joins. Past it a row says the crew
// was not joined rather than the payload growing without a bound.
const DEFAULT_CREW_JOIN_LIMIT = 150;

const UNASSIGNED_REASONS = Object.freeze({
  // Nothing in the data claims this request yet.
  NO_ASSIGNMENT_RECORDED: "NO_ASSIGNMENT_RECORDED",
  MINING_MISSIONS_DISABLED: "MINING_MISSIONS_DISABLED",
  AWAITING_MISSION_CLAIM: "AWAITING_MISSION_CLAIM",
  MISSION_HAS_NO_FLIGHT: "MISSION_HAS_NO_FLIGHT",
  MISSION_RECORD_MISSING: "MISSION_RECORD_MISSING",
  NO_FLIGHT_ASSIGNED: "NO_FLIGHT_ASSIGNED",
});
const CLOSED_MISSION_PHASES = new Set(["complete", "failed"]);

const MARKET_ORDER_REASON = "MARKET_ORDER_FILLED_BY_ANY_SELLER";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function bump(workCounts, name, count = 1) {
  workCounts[name] = toPositiveInt(workCounts[name], 0) + count;
}

function isCollection(value) {
  return value !== null && typeof value === "object";
}

function values(collection) {
  if (Array.isArray(collection)) return collection.filter(Boolean);
  if (!isCollection(collection)) return [];
  return Object.values(collection).filter(Boolean);
}

function pairKey(stationID, typeID) {
  return `${toPositiveInt(stationID, 0)}:${toPositiveInt(typeID, 0)}`;
}

function deliveryKey(corporationID, stationID, typeID) {
  return `${toPositiveInt(corporationID, 0)}:${toPositiveInt(stationID, 0)}:${toPositiveInt(typeID, 0)}`;
}

// The newest delivery and the last day's, for one mining demand's key.
const RECENT_DELIVERY_MS = 24 * 60 * 60 * 1000;
// #330: how long a completed mining order stays listed beside the open ones.
const FINISHED_ROW_MS = RECENT_DELIVERY_MS;
function summarizeDeliveries(entries, nowMs) {
  if (!entries || !entries.length) return null;
  let last = null, count = 0, units = 0;
  for (const entry of entries) {
    if (!last || entry.atMs > last.atMs) last = entry;
    if (nowMs > 0 && entry.atMs > 0 && nowMs - entry.atMs <= RECENT_DELIVERY_MS) {
      count += 1;
      units += entry.units;
    }
  }
  return { lastDelivery: { atMs: last.atMs, units: last.units },
    recentDeliveries: { count, units, windowMs: RECENT_DELIVERY_MS } };
}

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// ---------------------------------------------------------------------------
// Sources.

/**
 * One pass over each request collection that the faction projection does not
 * already hold. Returns the unique open rows, the corporations they name (so the
 * caller can map them to factions before attributing anything), and which
 * sources were actually present -- an absent collection is "unavailable", which
 * is not the same answer as "none open".
 */
function readSources(state, deps = {}, workCounts = {}) {
  const steps = readSourcesSteps(state, deps, workCounts);
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

// LU JOB M5b (21 Nov 2026, R14 FINAL 10k read: one 587 ms turn of the Monitor's sliced index rebuild ran from 'sources' to
// 'replacement-needs:custody', and this read is the first part of it): the same read as a generator that pauses every
// SOURCE_PAUSE_ROWS rows. Each loop walks a list taken before its first pause (values() copies), so none is half read;
// readSources drains it and returns what it always did.
const SOURCE_PAUSE_ROWS = 200;
function* readSourcesSteps(state, deps = {}, workCounts = {}) {
  let sincePause = 0;
  const raw = deps.requestSources || {};
  const stockRows = Array.isArray(raw.stockInputRows) ? raw.stockInputRows : null;
  const pirateSupply = raw.pirateSupply || null;
  const corporationIDs = new Set();
  const noteCorporation = row => {
    const id = toPositiveInt(row && row.corporationID, 0);
    if (id > 0) corporationIDs.add(id);
  };

  const campaign = [];
  for (const demand of values(state.campaignDemands)) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    if (String(demand.status || "") === "pending") campaign.push(demand);
  }
  const mining = [];
  // #330: a completed order closes and leaves the open list. The recent ones are kept
  // apart (buildIndex applies the window) so the owner can see what they delivered.
  const finishedMining = [];
  for (const demand of values(state.miningDemands)) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    if (String(demand.status || "") === "closed" && demand.closeReason === "complete" &&
        toPositiveInt(demand.closedAtMs, 0) > 0) {
      finishedMining.push(demand);
      noteCorporation(demand);
      continue;
    }
    if (String(demand.status || "") !== "open") continue;
    mining.push(demand);
    noteCorporation(demand);
  }
  // #297: a filled mining demand closes and the next opens under the same key,
  // so the open row always reads 0 delivered. The mission deposits that landed
  // for the same corporation, station and ore say what did arrive. One pass over
  // the deposits, and only when a mining demand is open to be described.
  // Wanted by corporation and station only: an order that fell back to the plain
  // grade (#330) delivers that grade, and its row is looked up under it.
  const miningDeliveries = new Map();
  if (mining.length > 0) {
    const wanted = new Set(mining.map(demand => deliveryKey(demand.corporationID, demand.stationID, 0)));
    for (const deposit of values(state.miningDeposits)) {
      bump(workCounts, "requestDeliverySourceReads");
      if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
      if (!deposit || deposit.custodyMode !== "mission-destination") continue;
      const corporationID = deposit.requestedCorporationID || deposit.corporationID;
      if (!wanted.has(deliveryKey(corporationID, deposit.destinationStationID, 0))) continue;
      const typeID = toPositiveInt(deposit.requestedTypeID, 0);
      const key = deliveryKey(corporationID, deposit.destinationStationID, typeID);
      const lines = Array.isArray(deposit.ore) ? deposit.ore.filter(line => toPositiveInt(line && line.typeID, 0) === typeID) : [];
      pushTo(miningDeliveries, key, {
        atMs: toPositiveInt(deposit.createdAtMs, 0),
        units: lines.length
          ? lines.reduce((sum, line) => sum + toPositiveInt(line.quantity, 0), 0)
          : toPositiveInt(deposit.oreUnits, 0),
      });
    }
  }
  const procurementOrders = state.procurement && state.procurement.orders;
  const procurement = [];
  for (const order of values(procurementOrders)) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    if (String(order.state || "") !== "open" || toPositiveInt(order.remainingQuantity, 0) <= 0) continue;
    procurement.push(order);
    noteCorporation(order);
  }
  const freight = [];
  for (const job of values(state.jobs)) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    if (!ACTIVE_FREIGHT_STATES.has(String(job.status || ""))) continue;
    freight.push(job);
    noteCorporation(job);
  }
  const stock = [];
  for (const row of stockRows || []) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    if (!row) continue;
    stock.push(row);
    noteCorporation(row);
  }
  for (const group of pirateSupply?.factions || []) {
    for (const row of group.rows || []) {
      bump(workCounts, "requestPirateSupplySourceReads");
      if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
      noteCorporation(row);
    }
  }

  // b26 L6a: build-to-order records (open, and closed in the last day), read off the state; no market read.
  const customer = [];
  for (const record of values(state.factionMarkets && state.factionMarkets.buildToOrder &&
    state.factionMarkets.buildToOrder.orders)) {
    bump(workCounts, "requestSourceReads");
    if (++sincePause % SOURCE_PAUSE_ROWS === 0) yield "requests-sources";
    customer.push(record);
    noteCorporation(record);
  }

  return {
    campaign,
    customer,
    mining,
    finishedMining,
    miningDeliveries,
    procurement,
    freight,
    stock,
    pirateSupply,
    corporationIDs,
    getMission: typeof raw.getMission === "function" ? raw.getMission : null,
    miningMissionsEnabled: raw.miningMissionsEnabled === true
      ? true
      : raw.miningMissionsEnabled === false ? false : null,
    availability: {
      replacement: { state: "available", reason: null },
      campaign: isCollection(state.campaignDemands)
        ? { state: "available", reason: null }
        : { state: "unavailable", reason: "campaign demands are not in this state" },
      mining: isCollection(state.miningDemands)
        ? { state: "available", reason: null }
        : { state: "unavailable", reason: "mining demands are not in this state" },
      freight: isCollection(state.jobs)
        ? { state: "available", reason: null }
        : { state: "unavailable", reason: "freight jobs are not in this state" },
      procurement: isCollection(procurementOrders)
        ? { state: "available", reason: null }
        : { state: "unavailable", reason: "procurement orders are not in this state" },
      // Replacement- and campaign-class inputs live on the persisted demands.
      // Ordinary stock production's inputs are recomputed in memory every pulse
      // and never written, so a reader without the runtime cannot have them.
      stockInputs: stockRows
        ? { state: "available", reason: null }
        : {
          state: "unavailable",
          reason: raw.stockInputReason ||
            "stock-class input rows are computed in memory each pulse and are not persisted",
        },
    },
  };
}

// ---------------------------------------------------------------------------
// Rows.

function itemRemaining(item, demand) {
  const fulfilled = toPositiveInt(
    demand.fulfilledQuantities && demand.fulfilledQuantities[item.typeID], 0);
  const requested = toPositiveInt(item.quantity, 0);
  return { requested, delivered: Math.min(requested, fulfilled), remaining: Math.max(0, requested - fulfilled) };
}

function blockedStatus(status) {
  return /^blocked/.test(String(status || ""));
}

/**
 * Build every faction's request rows, once.
 *
 * `context`:
 *   nowMs, catalog, buckets (factionID -> projection bucket), attribute(record,
 *   options) -> {factionID, corporationID, status}, stationOwnerByStationID,
 *   catalogByStationID, corporationIndex, workCounts
 */
function buildIndex(sources, context) {
  const { nowMs, catalog, buckets, attribute, workCounts } = context;
  const stationOwnerByStationID = context.stationOwnerByStationID || new Map();
  const catalogByStationID = context.catalogByStationID || new Map();
  const corporationIndex = context.corporationIndex || new Map();
  const missionsEnabled = sources.miningMissionsEnabled;
  const getMission = sources.getMission;

  const stationName = stationID => {
    const station = catalogByStationID.get(toPositiveInt(stationID, 0));
    return station && station.name ? String(station.name) : null;
  };
  const stationSystemID = stationID => {
    const station = catalogByStationID.get(toPositiveInt(stationID, 0));
    return station ? toPositiveInt(station.systemID, toPositiveInt(station.solarSystemID, 0)) : 0;
  };
  const corporationName = corporationID => {
    const mapping = corporationIndex.get(toPositiveInt(corporationID, 0));
    return mapping && mapping.corporationName ? String(mapping.corporationName) : null;
  };
  const typeNameOf = (typeID, fallback) => {
    const good = catalog && typeof catalog.getGood === "function"
      ? catalog.getGood(typeID)
      : null;
    if (good && good.name) return String(good.name);
    const text = String(fallback || "").trim();
    // The mining demand raised for a shelf shortage is written with the type ID as
    // its name (livingEconomyMiningDemand.raiseStockDemands); that is not a name.
    return text && text !== String(typeID) ? text : `Type ${toPositiveInt(typeID, 0)}`;
  };

  // ---- the three indexes, built once ----
  const freightByDestination = new Map();
  for (const job of sources.freight) {
    bump(workCounts, "requestIndexEntries");
    pushTo(freightByDestination, pairKey(job.destinationStationID, job.typeID), job);
  }
  const industryByFactionProduct = new Map();
  for (const [factionID, bucket] of buckets) {
    for (const job of bucket.activeJobs) {
      bump(workCounts, "requestIndexEntries");
      if (String(job.activity || "manufacturing") !== "manufacturing") continue;
      pushTo(industryByFactionProduct, `${factionID}:${toPositiveInt(job.productTypeID, 0)}`, job);
    }
  }
  const miningByStationMineral = new Map();
  for (const demand of sources.mining) {
    bump(workCounts, "requestIndexEntries");
    if (toPositiveInt(demand.mineralTypeID, 0) <= 0) continue;
    pushTo(miningByStationMineral, pairKey(demand.stationID, demand.mineralTypeID), demand);
  }

  const freightAssignments = (stationID, typeID) => {
    bump(workCounts, "requestIndexLookups");
    const jobs = freightByDestination.get(pairKey(stationID, typeID)) || [];
    bump(workCounts, "requestIndexCandidatesVisited", jobs.length);
    return jobs.map(job => ({
      kind: "freight_job",
      jobID: String(job.jobID || ""),
      status: String(job.status || ""),
      flightID: job.assignedFlightID ? String(job.assignedFlightID) : null,
      quantity: toPositiveInt(job.quantity, 0),
      sourceStationID: toPositiveInt(job.sourceStationID, 0),
      sourceStationName: stationName(job.sourceStationID),
      destinationStationID: toPositiveInt(job.destinationStationID, 0),
    }));
  };
  const industryAssignments = (factionID, typeID) => {
    bump(workCounts, "requestIndexLookups");
    const jobs = industryByFactionProduct.get(`${factionID}:${toPositiveInt(typeID, 0)}`) || [];
    bump(workCounts, "requestIndexCandidatesVisited", jobs.length);
    return jobs.map(job => ({
      kind: "industry_job",
      jobID: String(job.jobID || ""),
      status: String(job.status || ""),
      pilotID: job.pilotID ? String(job.pilotID) : null,
      pilotName: job.pilotName ? String(job.pilotName) : null,
      manufacturerIdentityID: job.manufacturerIdentityID ? String(job.manufacturerIdentityID) : null,
      stationID: toPositiveInt(job.stationID, 0),
      stationName: stationName(job.stationID),
      quantity: toPositiveInt(job.productQuantity, 0),
      endsAtMs: toPositiveInt(job.endsAtMs, 0),
    }));
  };
  // One description of each open mining demand: the mission that claimed it, what
  // that mission holds, and -- when nobody is flying it -- why not. Built on first
  // use, so the mission store is asked once per claimed demand however many rows
  // (the demand's own and any input it is raised for) end up naming it.
  const miningDescriptions = new Map();
  const describeMining = demand => {
    const key = String(demand.demandID || "");
    if (miningDescriptions.has(key)) return miningDescriptions.get(key);
    const missionID = demand.missionID ? String(demand.missionID) : null;
    const description = { demand, missionID, mission: null, reason: null, item: null };
    if (!missionID) {
      // Nothing has picked the demand up. The mission service writes its own
      // refusal on the demand; with the layer off there is nobody to ask.
      description.reason = demand.missionError ? String(demand.missionError)
        : missionsEnabled === false ? UNASSIGNED_REASONS.MINING_MISSIONS_DISABLED
          : UNASSIGNED_REASONS.AWAITING_MISSION_CLAIM;
      description.item = {
        kind: "mining_demand", demandID: key, missionID: null, flightID: null,
        oreTypeID: toPositiveInt(demand.oreTypeID, 0),
        oreTypeName: typeNameOf(demand.oreTypeID, demand.oreTypeName),
        requestedUnits: toPositiveInt(demand.requestedUnits, 0),
        carrying: false, reason: description.reason,
      };
    } else {
      const item = {
        kind: "mining_mission", demandID: key, missionID, flightID: null,
        oreTypeID: toPositiveInt(demand.oreTypeID, 0),
        oreTypeName: typeNameOf(demand.oreTypeID, demand.oreTypeName),
        requestedUnits: toPositiveInt(demand.requestedUnits, 0),
        missionState: "not_joined", carrying: true, reason: null,
      };
      if (getMission) {
        bump(workCounts, "requestMissionLookups");
        let mission = null;
        try {
          mission = getMission(missionID) || null;
        } catch (_error) {
          mission = null;
        }
        description.mission = mission;
        if (!mission) {
          item.missionState = "record_missing";
          description.reason = UNASSIGNED_REASONS.MISSION_RECORD_MISSING;
        } else {
          const phase = mission.phase ? String(mission.phase) : null;
          item.missionState = "found";
          item.phase = phase;
          item.flightID = mission.flightID ? String(mission.flightID) : null;
          item.missionSystemID = toPositiveInt(mission.systemID, 0);
          item.deliveredUnits = toPositiveInt(mission.deliveredUnits, 0);
          item.lastError = mission.lastError ? String(mission.lastError) : null;
          if (mission.gradeFallback) {
            item.gradeFallback = { ...mission.gradeFallback };
            item.oreTypeID = toPositiveInt(mission.typeID, item.oreTypeID);
            item.oreTypeName = typeNameOf(item.oreTypeID, mission.typeName);
            item.requestedUnits = toPositiveInt(mission.requestedUnits, item.requestedUnits);
          }
          if (CLOSED_MISSION_PHASES.has(phase)) {
            description.reason = `MISSION_${String(phase).toUpperCase()}`;
          } else if (!item.flightID) {
            // A mission holding the demand with no flight on it has sent nobody.
            description.reason = item.lastError || UNASSIGNED_REASONS.MISSION_HAS_NO_FLIGHT;
          }
        }
      }
      // The mission is always listed; it only counts as carrying the request when
      // a flight is on it (or the store could not be read to say otherwise).
      item.carrying = description.reason === null;
      item.reason = description.reason;
      description.item = item;
    }
    miningDescriptions.set(key, description);
    return description;
  };
  const miningAssignments = (stationID, typeID) => {
    bump(workCounts, "requestIndexLookups");
    const demands = miningByStationMineral.get(pairKey(stationID, typeID)) || [];
    bump(workCounts, "requestIndexCandidatesVisited", demands.length);
    return demands.map(demand => ({ ...describeMining(demand).item }));
  };

  const rowsByFaction = new Map();
  const unattributedByKind = {};
  const skip = kind => { unattributedByKind[kind] = (unattributedByKind[kind] || 0) + 1; };
  let satisfiedInputsHidden = 0;
  const emit = (factionID, row) => {
    row.factionID = factionID;
    row.ageMs = row.createdAtMs > 0 ? Math.max(0, nowMs - row.createdAtMs) : null;
    bump(workCounts, "requestRowsBuilt");
    pushTo(rowsByFaction, factionID, row);
  };
  // An item is listed whether or not it carries the request (a mission with no
  // miner on it is context, not a carrier); the row is assigned only when
  // something does. Freight and build items always carry.
  const finishAssignment = (row, items, unassignedReason) => {
    const carrying = items.some(item => item.carrying !== false);
    row.assignment = {
      state: carrying ? "assigned" : "unassigned",
      reason: carrying ? null : unassignedReason || UNASSIGNED_REASONS.NO_ASSIGNMENT_RECORDED,
      count: items.length,
      items: items.slice(0, MAX_ASSIGNMENTS_PER_ROW),
    };
  };

  // ---- replacement demands (already attributed to a faction bucket) ----
  const inputRow = (factionID, demand, item, input, demandKind, demandClass, producerStationID, ownerCorporationID) => {
    const required = toPositiveInt(input.requiredQuantity, 0);
    const missing = toPositiveInt(input.missingQuantity, 0);
    if (required <= 0 || producerStationID <= 0) return;
    if (missing <= 0) {
      satisfiedInputsHidden += 1;
      return;
    }
    const routable = toPositiveInt(input.routableQuantity, 0);
    const status = missing > routable ? "blocked_inputs" : "awaiting_inputs";
    const blocker = status === "blocked_inputs"
      ? "PRODUCTION_INPUT_STOCK_EXHAUSTED"
      : "AWAITING_PRODUCTION_INPUT_FREIGHT";
    const row = {
      requestID: `${demandKind}:input:${demand.demandID}:${item.typeID}:${input.typeID}`,
      kind: demandKind === "campaign_supply" ? "campaign" : "production_input",
      requestClass: demandClass,
      parentDemandID: String(demand.demandID || ""),
      typeID: toPositiveInt(input.typeID, 0),
      typeName: typeNameOf(input.typeID, input.typeName),
      outputTypeID: toPositiveInt(item.typeID, 0),
      outputTypeName: typeNameOf(item.typeID, item.typeName),
      requestedQuantity: required,
      deliveredQuantity: Math.max(0, required - missing),
      remainingQuantity: missing,
      sourceStationID: 0,
      sourceStationName: null,
      sourceSystemID: 0,
      destinationStationID: producerStationID,
      destinationStationName: stationName(producerStationID),
      destinationSystemID: stationSystemID(producerStationID),
      corporationID: ownerCorporationID,
      corporationName: corporationName(ownerCorporationID),
      status,
      blocker,
      createdAtMs: toPositiveInt(demand.createdAtMs, 0),
      blockedSinceMs: toPositiveInt(item.supply && item.supply.blockedInputsSinceMs, 0),
      subKind: demandKind === "campaign_supply" ? "campaign_input" : "replacement_input",
    };
    const items = [...freightAssignments(producerStationID, input.typeID)];
    if (status === "blocked_inputs") items.push(...miningAssignments(producerStationID, input.typeID));
    finishAssignment(row, items, blocker);
    return row;
  };

  const emitDemandLines = (factionID, demand, demandKind, requestingCorporationID) => {
    const isCampaign = demandKind === "campaign_supply";
    const demandClass = isCampaign ? "campaign" : "replacement";
    for (const item of Array.isArray(demand.requirements) ? demand.requirements : []) {
      const { requested, delivered, remaining } = itemRemaining(item, demand);
      if (remaining <= 0) continue;
      const supply = item.supply || {};
      const producerStationID = toPositiveInt(supply.producerStationID, 0);
      const status = String(supply.supplyStatus || "unaudited");
      const row = {
        requestID: `${demandKind}:${demand.demandID}:${item.typeID}`,
        kind: isCampaign ? "campaign" : "replacement",
        requestClass: demandClass,
        replacementKind: isCampaign ? null : require("../../../_secondary/replacementNeedsProjection").demandKind(demand),
        parentDemandID: String(demand.demandID || ""),
        typeID: toPositiveInt(item.typeID, 0),
        typeName: typeNameOf(item.typeID, item.typeName),
        requirementKind: item.kind ? String(item.kind) : null,
        requestedQuantity: requested,
        deliveredQuantity: delivered,
        remainingQuantity: remaining,
        sourceStationID: producerStationID,
        sourceStationName: producerStationID ? stationName(producerStationID) : null,
        sourceSystemID: producerStationID ? stationSystemID(producerStationID) : 0,
        destinationStationID: toPositiveInt(demand.stationID, 0),
        destinationStationName: stationName(demand.stationID),
        destinationSystemID: toPositiveInt(demand.systemID, stationSystemID(demand.stationID)),
        corporationID: requestingCorporationID,
        corporationName: corporationName(requestingCorporationID),
        status,
        blocker: supply.blockingReason ? String(supply.blockingReason) : null,
        supplyClass: supply.supplyClass ? String(supply.supplyClass) : null,
        createdAtMs: toPositiveInt(demand.createdAtMs, 0),
        blockedSinceMs: toPositiveInt(supply.blockedInputsSinceMs, 0),
        subKind: isCampaign ? "campaign_line" : (item.kind ? String(item.kind) : "line"),
        shipName: !isCampaign && demand.shipName ? String(demand.shipName) : null,
      };
      const items = [
        ...freightAssignments(demand.stationID, item.typeID),
        ...industryAssignments(factionID, item.typeID),
      ];
      finishAssignment(row, items, row.blocker || UNASSIGNED_REASONS.NO_ASSIGNMENT_RECORDED);
      emit(factionID, row);
      for (const input of Array.isArray(supply.inputRequirements) ? supply.inputRequirements : []) {
        bump(workCounts, "requestSourceReads");
        const built = inputRow(factionID, demand, item, input, demandKind, demandClass,
          producerStationID, requestingCorporationID);
        if (built) emit(factionID, built);
      }
    }
  };

  for (const [factionID, bucket] of buckets) {
    for (const demand of bucket.demands) {
      bump(workCounts, "requestSourceReads");
      if (String(demand.status || "") !== "pending") continue;
      emitDemandLines(factionID, demand, "replacement", toPositiveInt(demand.corporationID, 0));
    }
  }

  // ---- campaign supply (no corporation on the record: the station owner is
  // the requester, and the same corporation index gives its faction) ----
  for (const demand of sources.campaign) {
    const ownerID = toPositiveInt(stationOwnerByStationID.get(toPositiveInt(demand.stationID, 0)), 0);
    const mapped = attribute({ ...demand, corporationID: ownerID }, {
      recordType: "campaignDemand",
      sourceID: String(demand.demandID || ""),
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("campaign");
      continue;
    }
    emitDemandLines(mapped.factionID, demand, "campaign_supply", ownerID);
  }

  // ---- ordinary stock production's own input requests (live only) ----
  for (const stockRow of sources.stock) {
    const mapped = attribute(stockRow, {
      recordType: "stockInputRequest",
      sourceID: String(stockRow.demandID || ""),
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("production_input");
      continue;
    }
    const stationID = toPositiveInt(stockRow.stationID, 0);
    const required = toPositiveInt(stockRow.remainingQuantity, 0);
    const missing = toPositiveInt(stockRow.missingQuantity, 0);
    if (missing <= 0) {
      satisfiedInputsHidden += 1;
      continue;
    }
    const status = String(stockRow.supplyStatus || "awaiting_inputs");
    const row = {
      requestID: `stock:${stockRow.demandID}`,
      kind: "production_input",
      // A pirate base's reserve top-up shares this source (livingStockProductionInputs'
      // reserve rows) but is not a stock-production request.
      requestClass: stockRow.demandClass === "reserve" ? "reserve" : "stock",
      parentDemandID: String(stockRow.parentDemandID || ""),
      typeID: toPositiveInt(stockRow.typeID, 0),
      typeName: typeNameOf(stockRow.typeID, stockRow.typeName),
      outputTypeID: toPositiveInt(stockRow.outputTypeID, 0),
      outputTypeName: typeNameOf(stockRow.outputTypeID, null),
      requestedQuantity: required,
      deliveredQuantity: Math.max(0, required - missing),
      remainingQuantity: missing,
      sourceStationID: 0,
      sourceStationName: null,
      sourceSystemID: 0,
      destinationStationID: stationID,
      destinationStationName: stationName(stationID),
      destinationSystemID: toPositiveInt(stockRow.systemID, stationSystemID(stationID)),
      corporationID: mapped.corporationID,
      corporationName: corporationName(mapped.corporationID),
      status,
      blocker: stockRow.blockingReason ? String(stockRow.blockingReason) : null,
      createdAtMs: toPositiveInt(stockRow.demandCreatedAtMs, 0),
      blockedSinceMs: toPositiveInt(stockRow.blockedInputsSinceMs, 0),
      subKind: stockRow.demandClass === "reserve" ? "reserve_input" : "stock_input",
    };
    const items = [...freightAssignments(stationID, stockRow.typeID)];
    if (blockedStatus(status)) items.push(...miningAssignments(stationID, stockRow.typeID));
    finishAssignment(row, items, row.blocker);
    emit(mapped.factionID, row);
  }

  // ---- mining demands ----
  for (const demand of sources.mining) {
    const mapped = attribute(demand, {
      recordType: "miningDemandRequest",
      sourceID: String(demand.demandID || ""),
      factionFields: ["factionID"],
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("mining");
      continue;
    }
    const description = describeMining(demand);
    const requested = toPositiveInt(description.item.requestedUnits, 0);
    const family = String(demand.resourceFamily || "ore");
    const item = description.item;
    const row = {
      requestID: `mining:${demand.demandID}`,
      kind: "mining",
      requestClass: family,
      parentDemandID: String(demand.demandID || ""),
      typeID: item.oreTypeID,
      typeName: item.oreTypeName,
      ...(item.gradeFallback ? { gradeFallback: { ...item.gradeFallback } } : {}),
      resourceFamily: family,
      reason: demand.reason ? String(demand.reason) : null,
      // What the ore is wanted for: a blocked production line's missing mineral,
      // or a corporation's thin shelf.
      forMineralTypeID: toPositiveInt(demand.mineralTypeID, 0),
      forMineralTypeName: demand.mineralTypeID ? typeNameOf(demand.mineralTypeID, demand.mineralTypeName) : null,
      requestedQuantity: requested,
      deliveredQuantity: 0,
      remainingQuantity: requested,
      sourceStationID: 0,
      sourceStationName: null,
      // Where the mission is working, once it has picked a system.
      sourceSystemID: toPositiveInt(item.missionSystemID, 0),
      destinationStationID: toPositiveInt(demand.stationID, 0),
      destinationStationName: stationName(demand.stationID),
      destinationSystemID: toPositiveInt(demand.systemID, stationSystemID(demand.stationID)),
      corporationID: mapped.corporationID,
      corporationName: corporationName(mapped.corporationID),
      status: demand.missionID ? "claimed_by_mission" : "open_unclaimed",
      blocker: description.reason,
      createdAtMs: toPositiveInt(demand.raisedAtMs, 0),
      blockedSinceMs: toPositiveInt(demand.blockedSinceMs, 0),
      subKind: family,
    };
    if (item.missionState === "found") {
      row.deliveredQuantity = Math.min(requested, toPositiveInt(item.deliveredUnits, 0));
      row.remainingQuantity = Math.max(0, requested - row.deliveredQuantity);
      if (item.phase) row.status = `mission_${item.phase}`;
    }
    const delivered = summarizeDeliveries((sources.miningDeliveries || new Map()).get(
      deliveryKey(demand.corporationID, demand.stationID, row.typeID)), nowMs);
    if (delivered) Object.assign(row, delivered);
    finishAssignment(row, [{ ...item }], description.reason);
    emit(mapped.factionID, row);
  }

  // ---- #330: mining orders completed in the last day, listed apart and never counted as open ----
  const finishedByFaction = new Map();
  for (const demand of sources.finishedMining || []) {
    const finishedAtMs = toPositiveInt(demand.closedAtMs, 0);
    if (!(nowMs > 0) || nowMs - finishedAtMs > FINISHED_ROW_MS) continue;
    const mapped = attribute(demand, {
      recordType: "miningDemandRequest",
      sourceID: String(demand.demandID || ""),
      factionFields: ["factionID"],
      requireCorporation: true,
    });
    if (!mapped.factionID) continue;
    const missionID = demand.missionID ? String(demand.missionID) : null;
    let mission = null;
    if (missionID && getMission) {
      bump(workCounts, "requestMissionLookups");
      try {
        mission = getMission(missionID) || null;
      } catch (_error) {
        mission = null;
      }
    }
    const typeID = toPositiveInt(mission && mission.gradeFallback ? mission.typeID : demand.oreTypeID, 0);
    // The mission's own count while its record lasts; the demand's copy after that.
    const delivered = Math.max(toPositiveInt(mission && mission.deliveredUnits, 0), toPositiveInt(demand.deliveredUnits, 0));
    const requested = toPositiveInt(demand.requestedUnits, 0);
    pushTo(finishedByFaction, mapped.factionID, {
      requestID: `mining:${demand.demandID}`, kind: "mining", requestClass: String(demand.resourceFamily || "ore"),
      parentDemandID: String(demand.demandID || ""), factionID: mapped.factionID,
      typeID, typeName: typeNameOf(typeID, mission && mission.gradeFallback ? mission.typeName : demand.oreTypeName),
      ...(mission && mission.gradeFallback ? { gradeFallback: { ...mission.gradeFallback } } : {}),
      forMineralTypeID: toPositiveInt(demand.mineralTypeID, 0),
      forMineralTypeName: demand.mineralTypeID ? typeNameOf(demand.mineralTypeID, demand.mineralTypeName) : null,
      // A wing that fills its hold delivers past the order; the full count is shown.
      requestedQuantity: requested, deliveredQuantity: delivered, remainingQuantity: Math.max(0, requested - delivered),
      destinationStationID: toPositiveInt(demand.stationID, 0), destinationStationName: stationName(demand.stationID),
      destinationSystemID: toPositiveInt(demand.systemID, stationSystemID(demand.stationID)),
      corporationID: mapped.corporationID, corporationName: corporationName(mapped.corporationID),
      status: "finished", blocker: null, createdAtMs: toPositiveInt(demand.raisedAtMs, 0), finishedAtMs,
      assignment: { state: "finished", reason: null, count: missionID ? 1 : 0, items: missionID ? [{ kind: "mining_mission",
        demandID: String(demand.demandID || ""), missionID, flightID: mission && mission.flightID ? String(mission.flightID) : null,
        missionState: mission ? "found" : getMission ? "record_missing" : "not_joined", phase: "complete",
        deliveredUnits: delivered, carrying: false, reason: null }] : [] },
    });
  }
  for (const rows of finishedByFaction.values()) {
    rows.sort((left, right) => right.finishedAtMs - left.finishedAtMs || (left.requestID < right.requestID ? -1 : 1));
  }

  // ---- standing market buy orders: no assignment concept, by design ----
  for (const order of sources.procurement) {
    const mapped = attribute(order, {
      recordType: "procurementOrderRequest",
      sourceID: String(order.orderID || ""),
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("procurement");
      continue;
    }
    const entered = toPositiveInt(order.enteredQuantity, 0);
    const remaining = toPositiveInt(order.remainingQuantity, 0);
    const stationID = toPositiveInt(order.stationID, 0);
    const row = {
      requestID: `procurement:${order.orderID}`,
      kind: "procurement",
      requestClass: "market",
      parentDemandID: String(order.orderID || ""),
      typeID: toPositiveInt(order.typeID, 0),
      typeName: typeNameOf(order.typeID, order.typeName),
      requestedQuantity: entered,
      deliveredQuantity: Math.min(entered, toPositiveInt(order.filledQuantity, Math.max(0, entered - remaining))),
      remainingQuantity: remaining,
      sourceStationID: 0,
      sourceStationName: null,
      sourceSystemID: 0,
      destinationStationID: stationID,
      destinationStationName: stationName(stationID),
      destinationSystemID: toPositiveInt(order.systemID, stationSystemID(stationID)),
      corporationID: mapped.corporationID,
      corporationName: corporationName(mapped.corporationID),
      status: "open_buy_order",
      blocker: null,
      priceISK: Math.round(toFiniteNumber(order.price, 0) * 100) / 100,
      createdAtMs: toPositiveInt(order.createdAtMs, 0),
      blockedSinceMs: 0,
      subKind: "buy_order",
    };
    row.assignment = {
      state: "not_assigned_by_design",
      reason: MARKET_ORDER_REASON,
      count: 0,
      items: [],
    };
    emit(mapped.factionID, row);
  }

  // ---- b26 L6a: player buy orders a faction builds for; the assignment is the industry job ----
  for (const record of sources.customer || []) {
    const open = record.status === "building" || record.status === "filling";
    const closedAtMs = toPositiveInt(record.closedAtMs, 0);
    if (!open && (!(nowMs > 0) || nowMs - closedAtMs > FINISHED_ROW_MS)) continue;
    const mapped = attribute(record, {
      recordType: "buildToOrderRequest",
      sourceID: String(record.orderID || ""),
      factionFields: ["factionID"],
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("customer");
      continue;
    }
    const units = toPositiveInt(record.units, 0);
    const stationID = toPositiveInt(record.stationID, 0);
    const row = {
      requestID: `customer:${record.orderID}`,
      kind: "customer",
      requestClass: "build_to_order",
      parentDemandID: String(record.orderID || ""),
      typeID: toPositiveInt(record.typeID, 0),
      typeName: typeNameOf(record.typeID, null),
      requestedQuantity: units,
      deliveredQuantity: Math.min(units, toPositiveInt(record.filledUnits, 0)),
      remainingQuantity: record.status === "filled" ? 0 : units,
      sourceStationID: stationID,
      sourceStationName: stationName(stationID),
      sourceSystemID: stationSystemID(stationID),
      destinationStationID: stationID,
      destinationStationName: stationName(stationID),
      destinationSystemID: stationSystemID(stationID),
      corporationID: mapped.corporationID,
      corporationName: corporationName(mapped.corporationID),
      // building / filling / filled / lapsed; a lapsed row names why (BID_GONE, BELOW_COST, ...).
      status: `customer_${String(record.status || "")}`,
      blocker: record.reason || null,
      priceISK: Math.round(toFiniteNumber(record.price, 0) * 100) / 100,
      createdAtMs: toPositiveInt(record.createdAtMs, 0),
      blockedSinceMs: 0,
      subKind: "build_to_order",
      jobID: String(record.jobID || ""),
    };
    finishAssignment(row, record.jobID ? [{ kind: "industry_job", jobID: String(record.jobID),
      status: String(record.status || ""), quantity: units }] : [], UNASSIGNED_REASONS.NO_ASSIGNMENT_RECORDED);
    emit(mapped.factionID, row);
  }

  // ---- active freight jobs ----
  for (const job of sources.freight) {
    const mapped = attribute(job, {
      recordType: "freightJobRequest",
      sourceID: String(job.jobID || ""),
      factionFields: ["factionID"],
      requireCorporation: true,
    });
    if (!mapped.factionID) {
      skip("freight");
      continue;
    }
    const quantity = toPositiveInt(job.quantity, 0);
    const row = {
      requestID: `freight:${job.jobID}`,
      kind: "freight",
      requestClass: job.factionLogistics ? "faction_logistics" : "trade",
      parentDemandID: String(job.jobID || ""),
      typeID: toPositiveInt(job.typeID, 0),
      typeName: typeNameOf(job.typeID, job.typeName),
      requestedQuantity: quantity,
      deliveredQuantity: 0,
      remainingQuantity: quantity,
      sourceStationID: toPositiveInt(job.sourceStationID, 0),
      sourceStationName: stationName(job.sourceStationID),
      sourceSystemID: stationSystemID(job.sourceStationID),
      destinationStationID: toPositiveInt(job.destinationStationID, 0),
      destinationStationName: stationName(job.destinationStationID),
      destinationSystemID: stationSystemID(job.destinationStationID),
      corporationID: mapped.corporationID,
      corporationName: corporationName(mapped.corporationID),
      status: String(job.status || ""),
      blocker: null,
      createdAtMs: toPositiveInt(job.createdAtMs, 0),
      blockedSinceMs: 0,
      subKind: String(job.kind || "freight"),
      jobID: String(job.jobID || ""),
    };
    const flightID = job.assignedFlightID ? String(job.assignedFlightID) : null;
    finishAssignment(row, flightID ? [{
      kind: "freight_job",
      jobID: String(job.jobID || ""),
      status: String(job.status || ""),
      flightID,
      quantity,
      sourceStationID: row.sourceStationID,
      sourceStationName: row.sourceStationName,
      destinationStationID: row.destinationStationID,
    }] : [], UNASSIGNED_REASONS.NO_FLIGHT_ASSIGNED);
    emit(mapped.factionID, row);
  }

  // Autonomous trips have no generic demand ID. Keep their separate dispatch
  // snapshot beside the requests rather than inflating open-demand counts.
  const pirateSupplyByFaction = new Map();
  for (const group of sources.pirateSupply?.factions || []) {
    const rows = [];
    for (const trip of group.rows || []) {
      bump(workCounts, "requestPirateSupplyRowsVisited");
      const mapped = attribute(trip, { recordType: "pirateSupply", sourceID: trip.ownerID });
      if (mapped.factionID !== group.factionID) continue;
      const destinationStationID = toPositiveInt(trip.destinationStationID, 0);
      const items = [{ kind: "pirate_expedition", flightID: trip.flightID,
        carrying: true, ownerID: trip.ownerID }];
      if (trip.escortFlightID) items.push({ kind: "pirate_escort", flightID: trip.escortFlightID,
        ownerID: trip.ownerID });
      rows.push({ ...trip, requestID: `pirate:${trip.ownerID}`, kind: "mining",
        requestClass: trip.mode, typeName: typeNameOf(trip.typeID, null),
        remainingQuantity: Math.max(0, trip.requestedQuantity - trip.deliveredQuantity),
        corporationName: corporationIndex.get(trip.corporationID)?.corporationName || null,
        destinationSystemID: stationSystemID(destinationStationID),
        destinationStationName: stationName(destinationStationID),
        assignment: { state: "assigned", reason: null, count: items.length, items },
      });
    }
    const deposits = (group.deposits || []).slice(0, 5).map(row => ({ ...row,
      typeName: typeNameOf(row.typeID, null), stationName: stationName(row.stationID) }));
    pirateSupplyByFaction.set(group.factionID, { ...group, rows, deposits });
  }

  // ---- order once, count once ----
  const attention = row => (blockedStatus(row.status) ? 0 : row.assignment.state === "unassigned" ? 1 : 2);
  const kindOrder = new Map(REQUEST_KINDS.map((kind, index) => [kind, index]));
  const byFaction = new Map();
  for (const [factionID, rows] of rowsByFaction) {
    rows.sort((left, right) =>
      kindOrder.get(left.kind) - kindOrder.get(right.kind) ||
      attention(left) - attention(right) ||
      (left.createdAtMs || Number.MAX_SAFE_INTEGER) - (right.createdAtMs || Number.MAX_SAFE_INTEGER) ||
      (left.requestID < right.requestID ? -1 : left.requestID > right.requestID ? 1 : 0));
    byFaction.set(factionID, { rows, counts: countRows(rows) });
  }
  return {
    byFaction,
    finishedByFaction,
    pirateSupplyByFaction,
    pirateSupplyAvailable: sources.pirateSupply?.available === true,
    pirateSupplyRecordedAtMs: sources.pirateSupply?.recordedAtMs || 0,
    availability: sources.availability,
    unattributedByKind,
    unattributedRows: Object.values(unattributedByKind).reduce((sum, count) => sum + count, 0),
    satisfiedInputsHidden,
    totalRows: [...byFaction.values()].reduce((sum, entry) => sum + entry.rows.length, 0),
  };
}

function emptyKindCounts() {
  return { open: 0, unassigned: 0, blocked: 0 };
}

function countRows(rows) {
  const counts = { open: rows.length, unassigned: 0, blocked: 0, byKind: {} };
  for (const kind of REQUEST_KINDS) counts.byKind[kind] = emptyKindCounts();
  for (const row of rows) {
    const bucket = counts.byKind[row.kind];
    bucket.open += 1;
    if (row.assignment.state === "unassigned") {
      bucket.unassigned += 1;
      counts.unassigned += 1;
    }
    if (blockedStatus(row.status)) {
      bucket.blocked += 1;
      counts.blocked += 1;
    }
  }
  return counts;
}

/** The summary row's small block: what the rail can say without the detail. */
function summarize(index, factionID) {
  const entry = index && index.byFaction.get(factionID);
  const counts = entry ? entry.counts : countRows([]);
  return {
    open: counts.open,
    unassigned: counts.unassigned,
    blocked: counts.blocked,
    byKind: counts.byKind,
  };
}

function availabilityFor(index, kind) {
  const availability = index.availability || {};
  if (kind === "production_input") {
    const replacement = availability.replacement || { state: "available", reason: null };
    const stock = availability.stockInputs || { state: "unavailable", reason: null };
    if (stock.state === "available") return replacement;
    return {
      state: "partial",
      reason: `stock-class inputs: ${stock.reason || "unavailable"}`,
    };
  }
  return availability[kind] || { state: "available", reason: null };
}

/**
 * One faction's request block, capped per kind.
 *
 * `options.corporationID` narrows to one requesting corporation, exactly like the
 * rest of the drill-down. `options.requestLimit` bounds each kind; the total in
 * the block is therefore at most six times it, and `more` says what was left.
 */
function select(index, factionID, options = {}, workCounts = {}) {
  const limit = Math.max(1, Math.min(MAX_KIND_LIMIT,
    toPositiveInt(options.requestLimit, DEFAULT_KIND_LIMIT)));
  const corporationID = toPositiveInt(options.corporationID, 0);
  const selectionNowMs = toPositiveInt(options.nowMs, 0);
  const entry = index && index.byFaction.get(factionID);
  const source = entry ? entry.rows : [];
  const kinds = {};
  const shownByKind = {};
  for (const kind of REQUEST_KINDS) {
    const availability = availabilityFor(index || {}, kind);
    kinds[kind] = {
      state: availability.state,
      reason: availability.reason,
      total: 0,
      shown: 0,
      more: 0,
      unassigned: 0,
      blocked: 0,
    };
    shownByKind[kind] = 0;
  }
  const rows = [];
  for (const row of source) {
    bump(workCounts, "requestSelectionReads");
    if (corporationID && row.corporationID !== corporationID) continue;
    const bucket = kinds[row.kind];
    bucket.total += 1;
    if (row.assignment.state === "unassigned") bucket.unassigned += 1;
    if (blockedStatus(row.status)) bucket.blocked += 1;
    if (shownByKind[row.kind] >= limit) continue;
    shownByKind[row.kind] += 1;
    rows.push(cloneRow(row, selectionNowMs));
  }
  let total = 0;
  for (const kind of REQUEST_KINDS) {
    kinds[kind].shown = shownByKind[kind];
    kinds[kind].more = kinds[kind].total - shownByKind[kind];
    total += kinds[kind].total;
  }
  bump(workCounts, "requestRowsSelected", rows.length);
  const finished = (index?.finishedByFaction?.get(factionID) || [])
    .filter(row => !corporationID || row.corporationID === corporationID).slice(0, limit)
    .map(row => cloneRow(row, selectionNowMs));
  bump(workCounts, "requestRowsSelected", finished.length);
  const autonomous = index?.pirateSupplyByFaction?.get(factionID);
  const autonomousRows = (autonomous?.rows || [])
    .filter(row => !corporationID || row.corporationID === corporationID);
  return {
    contract: 1,
    limitPerKind: limit,
    corporationID: corporationID || null,
    total,
    shown: rows.length,
    more: total - rows.length,
    kinds,
    kindLabels: KIND_LABELS,
    rows,
    // #330: completed mining orders of the last day, newest first; not in any count above.
    finished,
    finishedWindowMs: FINISHED_ROW_MS,
    unattributedRows: index ? index.unattributedRows : 0,
    unattributedByKind: index ? { ...index.unattributedByKind } : {},
    satisfiedInputsHidden: index ? index.satisfiedInputsHidden : 0,
    joins: { missions: "pending", crews: "pending" },
    nowMs: toPositiveInt(options.nowMs, 0) || null,
    pirateSupply: {
      available: index?.pirateSupplyAvailable === true,
      recordedAtMs: index?.pirateSupplyRecordedAtMs || null,
      wingLimit: autonomous?.wingLimit || 4,
      deposits: (autonomous?.deposits || []).map(row => ({ ...row })),
      total: corporationID ? autonomousRows.length : autonomous?.total || 0,
      more: Math.max(0, (corporationID ? autonomousRows.length : autonomous?.total || 0) -
        Math.min(autonomousRows.length, limit)),
      partial: Boolean(corporationID && autonomous?.total > autonomous?.rows.length),
      attemptScope: "faction",
      attempts: (autonomous?.attempts || []).map(row => ({ ...row, blockers: [...row.blockers] })),
      rows: autonomousRows.slice(0, limit).map(row => cloneRow(row, selectionNowMs)),
      matched: autonomousRows.length,
      limit,
    },
  };
}

// The index is shared by every selection and every poll; a selected row must be
// its own object so the joins below cannot write back into it.
// The age is the selection's, not the index's: the index outlives many polls.
function cloneRow(row, nowMs) {
  return {
    ...row,
    ...(row.gradeFallback ? { gradeFallback: { ...row.gradeFallback } } : {}),
    ageMs: nowMs > 0 && row.createdAtMs > 0 ? Math.max(0, nowMs - row.createdAtMs) : row.ageMs,
    assignment: {
      ...row.assignment,
      items: row.assignment.items.map(item => ({ ...item,
        ...(item.gradeFallback ? { gradeFallback: { ...item.gradeFallback } } : {}) })),
    },
    ...(row.lastDelivery ? { lastDelivery: { ...row.lastDelivery },
      recentDeliveries: { ...row.recentDeliveries } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Joins over the selected rows (bounded by the per-kind cap).

/**
 * Fill the names the projection could not: a station outside the economy catalog,
 * a system, an item. Each resolver is optional and answers a string or null; the
 * live Monitor reads its world data and the offline reader reads the same static
 * tables, and neither is a dependency of the projection.
 */
function attachNames(block, resolversArgument = {}) {
  const resolvers = resolversArgument || {};
  if (!block || !Array.isArray(block.rows)) return { resolved: 0 };
  const memo = new Map();
  const ask = (kind, id) => {
    const resolver = resolvers[kind];
    const numeric = toPositiveInt(id, 0);
    if (typeof resolver !== "function" || !numeric) return null;
    const key = `${kind}:${numeric}`;
    if (!memo.has(key)) {
      let value = null;
      try {
        value = resolver(numeric) || null;
      } catch (_error) {
        value = null;
      }
      memo.set(key, value ? String(value) : null);
    }
    return memo.get(key);
  };
  const placeholder = name => !name || /^Type \d+$/.test(String(name));
  for (const row of [...block.rows, ...(block.pirateSupply?.rows || [])]) {
    row.sourceStationName = row.sourceStationName || ask("stationName", row.sourceStationID);
    row.destinationStationName = row.destinationStationName || ask("stationName", row.destinationStationID);
    if (row.rendezvousStationID) row.rendezvousStationName = ask("stationName", row.rendezvousStationID);
    // A station outside the economy catalog has no system on the row.
    if (!row.sourceSystemID && row.sourceStationID) {
      row.sourceSystemID = toPositiveInt(ask("stationSystemID", row.sourceStationID), 0);
    }
    if (!row.destinationSystemID && row.destinationStationID) {
      row.destinationSystemID = toPositiveInt(ask("stationSystemID", row.destinationStationID), 0);
    }
    row.sourceSystemName = ask("systemName", row.sourceSystemID);
    row.destinationSystemName = ask("systemName", row.destinationSystemID);
    if (placeholder(row.typeName)) row.typeName = ask("typeName", row.typeID) || row.typeName;
    if (row.outputTypeID && placeholder(row.outputTypeName)) {
      row.outputTypeName = ask("typeName", row.outputTypeID) || row.outputTypeName;
    }
    for (const item of row.assignment.items) {
      if ("sourceStationName" in item && !item.sourceStationName) {
        item.sourceStationName = ask("stationName", item.sourceStationID);
      }
      if (item.kind === "industry_job" && !item.stationName) {
        item.stationName = ask("stationName", item.stationID);
      }
      if (item.missionSystemID) item.missionSystemName = ask("systemName", item.missionSystemID);
    }
  }
  for (const row of block.pirateSupply?.deposits || []) {
    row.systemName = ask("systemName", row.systemID);
    row.stationName = row.stationName || ask("stationName", row.stationID);
    if (placeholder(row.typeName)) row.typeName = ask("typeName", row.typeID) || row.typeName;
  }
  return { resolved: memo.size };
}

/**
 * Attach the crew to every assignment item that names a flight.
 * `getCrew(flightID)` answers the Monitor's crew shape or null (the flight has
 * been reconciled away). At most `limit` distinct flights are joined.
 */
function attachCrews(block, getCrew, options = {}) {
  if (!block || !Array.isArray(block.rows) || typeof getCrew !== "function") {
    if (block && block.joins) block.joins.crews = "unavailable";
    return { joined: 0, skipped: 0 };
  }
  const limit = Math.max(0, toPositiveInt(options.limit, DEFAULT_CREW_JOIN_LIMIT));
  const cache = new Map();
  let joined = 0;
  let skipped = 0;
  for (const row of [...block.rows, ...(block.pirateSupply?.rows || [])]) {
    for (const item of row.assignment.items) {
      if (!item.flightID) continue;
      if (!cache.has(item.flightID)) {
        if (cache.size >= limit) {
          cache.set(item.flightID, { skipped: true });
          skipped += 1;
        } else {
          let crew = null;
          try {
            crew = getCrew(item.flightID) || null;
          } catch (_error) {
            crew = null;
          }
          cache.set(item.flightID, { crew });
          joined += 1;
        }
      }
      const entry = cache.get(item.flightID);
      if (entry.skipped) {
        item.crewState = "not_joined_cap";
        item.crew = null;
      } else if (!entry.crew) {
        item.crewState = "flight_gone";
        item.crew = null;
      } else {
        item.crewState = "joined";
        item.crew = entry.crew;
      }
    }
  }
  if (block.joins) block.joins.crews = skipped > 0 ? "partial" : "joined";
  return { joined, skipped };
}

module.exports = {
  ACTIVE_FREIGHT_STATES,
  FINISHED_ROW_MS,
  DEFAULT_CREW_JOIN_LIMIT,
  DEFAULT_KIND_LIMIT,
  KIND_LABELS,
  MARKET_ORDER_REASON,
  MAX_ASSIGNMENTS_PER_ROW,
  MAX_KIND_LIMIT,
  REQUEST_KINDS,
  UNASSIGNED_REASONS,
  attachCrews,
  attachNames,
  buildIndex,
  readSources,
  readSourcesSteps,
  select,
  summarize,
};
