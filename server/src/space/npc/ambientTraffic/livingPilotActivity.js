"use strict";
const { simNow } = require("./livingSimClock");

// What a pilot is doing right now, as one sortable word -- and, for a freight
// pilot, what it is hauling, from where, and to which station it finally ends.
//
// WHY THIS IS NOT `resolveActorPresence().assignment`
//
// The presence projection answers "could a player see this pilot in Local", and
// its `assignment` says "available" for every docked flight. A hauler that has
// reserved forty thousand units of Veldspar and is sitting at the source station
// waiting to undock is docked, so it read "available" beside an idle one, and
// the Pilots table could not tell the two apart. The record that can is the
// freight job (livingEconomyRuntime) and the work-contract evaluation
// (livingRoleWorkContracts, #244) built over it, so this module reads those and
// nothing inferred from a route name.
//
// TWO LAYERS, BECAUSE THEY COST DIFFERENT AMOUNTS
//
//   - `activityOf(actor, flight)` is one small record per pilot. The Pilots
//     table sorts and filters on it, so it is asked for every matched pilot, and
//     it is memoised for the life of the index -- one classification per pilot
//     per snapshot however many requests page through it.
//   - `workFor(actor, flight)` is the full description of a freight assignment:
//     cargo, pickup, final destination, leg, ids, estimate. It is asked for the
//     rows of one page only, never for the population.
//
// The index holds the #244 evidence index, which is itself one pass over the
// economy's jobs, trades, salvage and deposits, built once per snapshot by the
// caller. Nothing here walks the world: every lookup is a Map read keyed by a
// flight id the evidence index already grouped. `stats` counts the work so a
// test can assert it stays linear in pilots and does not depend on how many
// pages were read.
//
// Everything comes back as ids. Naming a station or a system is an SDE read this
// layer has no dependency on, so the panel's server joins names onto the page it
// is about to return -- the division `listPilots` already draws for hull groups.

const roleWorkContracts = require("./livingRoleWorkContracts");

// Rank is the ascending sort order: the pilots doing the most for the player's
// economy first, "nothing to report" last. A descending sort reverses it.
const ACTIVITY = Object.freeze({
  hauling: Object.freeze({ rank: 10, label: "Hauling" }),
  delivering: Object.freeze({ rank: 20, label: "Delivering" }),
  to_pickup: Object.freeze({ rank: 30, label: "Travelling to pickup" }),
  loading: Object.freeze({ rank: 40, label: "Loading" }),
  working: Object.freeze({ rank: 50, label: "On duty" }),
  // A pirate wing pulled onto a combat-probe gank (livingGank), from the hidden timer to the end of the fight.
  ganking: Object.freeze({ rank: 54, label: "Ganking" }),
  idle_ready: Object.freeze({ rank: 60, label: "Ready for work" }),
  blocked: Object.freeze({ rank: 70, label: "Blocked" }),
  idle: Object.freeze({ rank: 80, label: "Docked, no job" }),
  unknown: Object.freeze({ rank: 90, label: "Unknown" }),
});

const ACTIVITY_KEYS = Object.freeze(Object.keys(ACTIVITY)
  .sort((left, right) => ACTIVITY[left].rank - ACTIVITY[right].rank));

// The roles whose work is a freight job. `shuttle` is a network traveller with
// no cargo record, so it is classified by its contract like the escorts.
const FREIGHT_ROLES = Object.freeze(new Set(["hauler", "courier", "market_operator"]));

// Blockers that mean "staged, not stuck": the job exists and is waiting for its
// next step, which the job's own status already names. Reporting them as
// `blocked` would put every hauler that has just been given a job on the
// blocked list for the few seconds the reservation takes.
const STAGING_BLOCKERS = Object.freeze(new Set([
  "FREIGHT_SOURCE_CUSTODY_PENDING",
  "COLLECTION_PICKUP_ASSIGNMENT_PENDING",
  "COLLECTION_PURCHASE_PENDING",
  "COLLECTION_RETURN_ASSIGNMENT_PENDING",
]));

// What a job is for, off the fields the planners write. Ordered: the first
// match names the job, the rest are kept as `demandKinds`.
const DEMAND_LABELS = Object.freeze({
  production_input: "Production input",
  replacement: "Replacement stock",
  campaign_supply: "Campaign supply",
  outpost_supply: "Outpost supply",
});

const JOB_KIND_LABELS = Object.freeze({
  station_freight: "Station freight",
  outpost_freight: "Outpost supply run",
  estate_delivery: "Family estate delivery",
  station_collection: "Market collection",
});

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

function isDocked(flight, dockedPhase) {
  return text(flight && flight.phase) === dockedPhase && !(flight && flight.materialized === true);
}

function record(key, details = {}) {
  const entry = ACTIVITY[key] || ACTIVITY.unknown;
  return {
    key: ACTIVITY[key] ? key : "unknown",
    rank: entry.rank,
    label: entry.label,
    blocker: details.blocker || null,
    // Which authority produced the word. "work_contract" is #244's evaluation
    // over the job records; "flight" is only the flight's own phase, which is
    // what a role with no work-contract evidence available (a miner, whose
    // evidence needs a world read) can honestly offer.
    source: details.source || "work_contract",
    contractStatus: details.contractStatus || null,
    workID: details.workID || null,
    workStage: details.workStage || null,
    legalBaseAudited: details.legalBaseAudited === true,
  };
}

function purposeOf(job) {
  const kinds = Array.isArray(job && job.priorityDemandKinds) ? job.priorityDemandKinds : [];
  const named = kinds.map(text).filter(Boolean);
  const kind = text(job && job.kind);
  if (kind === "station_collection" || (job && job.stationCollection === true)) {
    return { kind: "market_collection", label: JOB_KIND_LABELS.station_collection, demandKinds: named };
  }
  if (kind === "estate_delivery" || (job && job.estateDelivery)) {
    return { kind: "estate_delivery", label: JOB_KIND_LABELS.estate_delivery, demandKinds: named };
  }
  // A demand kind is more useful than the generic job kind: "production input"
  // says what the shipment is for, "station freight" says only that it is one.
  const demand = named.find(value => DEMAND_LABELS[value]);
  if (demand) return { kind: demand, label: DEMAND_LABELS[demand], demandKinds: named };
  if (job && text(job.procurementOrderID)) {
    return { kind: "procurement", label: "Procurement order", demandKinds: named };
  }
  return {
    kind: kind || "freight",
    label: JOB_KIND_LABELS[kind] || "Freight",
    demandKinds: named,
  };
}

// Where the flight is on the route the job carries, as an index into that
// route's systems. -1 when the flight is not on it: a route the job does not
// know is not a leg, and a made-up index would print a leg that is not there.
function routePosition(systemIDs, currentSystemID) {
  if (!Array.isArray(systemIDs) || systemIDs.length === 0 || !currentSystemID) return -1;
  return systemIDs.findIndex(systemID => positive(systemID) === currentSystemID);
}

function describeRoute(job, flight) {
  if (job?.planetTrip) return null;
  const candidates = [
    { source: "job.routeSpec", spec: job && job.routeSpec },
    { source: "flight.dynamicRouteSpec", spec: flight && flight.dynamicRouteSpec },
  ];
  for (const { source, spec } of candidates) {
    const systemIDs = Array.isArray(spec && spec.systemIDs)
      ? spec.systemIDs.map(positive).filter(Boolean) : [];
    if (systemIDs.length < 1) continue;
    const currentSystemID = positive(flight && flight.currentSystemID);
    const index = routePosition(systemIDs, currentSystemID);
    return {
      routeID: text(spec.routeID) || null,
      source,
      systemIDs,
      jumps: Math.max(0, systemIDs.length - 1),
      currentIndex: index,
      currentSystemID: currentSystemID || null,
      nextSystemID: index >= 0 && index + 1 < systemIDs.length ? systemIDs[index + 1] : null,
      riskBand: text(spec.riskBand) || text(job && job.riskBand) || null,
    };
  }
  return null;
}

function estimateArrival(job) {
  if (job?.planetTrip && Number.isFinite(Number(job.planetTrip.returnAtMs))) {
    return { etaAtMs: Number(job.planetTrip.returnAtMs), etaSource: "planet_trip_return" };
  }
  const minutes = Number(job && job.estimatedTravelMinutes);
  const started = positive(job && (job.reservedAtMs || job.createdAtMs));
  if (!(minutes > 0) || !started) return { etaAtMs: null, etaSource: null };
  return {
    etaAtMs: Math.round(started + minutes * 60_000),
    // A planner's figure from when the cargo was reserved, not a tracked
    // arrival: the panel says so beside the time.
    etaSource: "planned_travel_minutes",
  };
}

/**
 * The freight assignment behind one freight pilot's flight, from records.
 *
 * `evidence` is the flight's row in the #244 evidence index
 * (`evidenceIndex.byFlightID.get(flightID)`), so this is a handful of property
 * reads. Returns null when the flight has neither a job nor a repositioning
 * marker -- a pilot with nothing assigned has no assignment to describe, and an
 * empty object would draw as one.
 *
 * `gaps` names every field this job type does not record, in the operator's
 * words. The panel prints them, because a blank cell reads as a bug and an
 * invented station reads as a fact.
 */
function describeFreightAssignment(flight, evidence, options = {}) {
  const dockedPhase = options.dockedPhase || "docked";
  const job = evidence && (evidence.freightJob || evidence.collectionJob) || null;
  if (job) {
    const trade = evidence.stationTrade || null;
    const collection = job.stationCollection === true;
    const returning = collection && Boolean(trade && trade.collection && trade.collection.returning === true);
    const gaps = [];
    // A collection job re-points itself at each leg: its `source` and
    // `destination` flip when the pilot turns around, so the run's true pickup
    // and final stop come from the trade, which never changes.
    const pickupStationID = collection
      ? positive(trade && trade.stationID)
      : positive(job.sourceStationID);
    const finalStationID = collection
      ? positive(trade && trade.destinationStationID) || positive(job.collectionHomeStationID)
      : positive(job.destinationStationID);
    if (!pickupStationID) gaps.push("pickup station not recorded on this job");
    if (!finalStationID) gaps.push("final destination not recorded on this job");
    const route = describeRoute(job, flight);
    if (!route && !job.planetTrip) gaps.push("no route recorded on this job or flight");
    const legStationID = collection && !returning ? pickupStationID : finalStationID;
    const docked = isDocked(flight, dockedPhase);
    let stage = collection
      ? (returning ? "returning_with_cargo" : "outbound_to_pickup")
      : job.planetTrip && text(job.status) === "planet_trip" ? "outbound_to_pickup" : "carrying";
    if (text(job.status) === "reserving") stage = "reserving_cargo";
    else if (text(job.status) === "delivery_pending") stage = "arrived_settling";
    else if (docked && route && route.currentIndex === 0) stage = "awaiting_departure";
    const purpose = purposeOf(job);
    const requestID = text(job.procurementOrderID) ||
      (job.estateDelivery && text(job.estateDelivery.projectKey)) ||
      text(job.stationTradeID) || null;
    const arrival = estimateArrival(job);
    return {
      kind: "job",
      jobID: text(job.jobID),
      jobKind: text(job.kind) || (collection ? "station_collection" : null),
      jobStatus: text(job.status),
      stage,
      purpose,
      requestID,
      cargo: {
        typeID: positive(job.typeID),
        typeName: text(job.typeName) || null,
        quantity: positive(job.quantity),
        volumeM3: Number.isFinite(Number(job.cargoVolume)) ? Number(job.cargoVolume) : null,
        valueISK: Number.isFinite(Number(job.estimatedValue)) ? Number(job.estimatedValue) : null,
        // A collection's outbound leg carries nothing yet: the goods are bought
        // at the pickup station, so the manifest is the order, not the hold.
        aboard: collection ? returning && text(job.status) !== "reserving"
          : text(job.status) === "in_transit" || text(job.status) === "delivery_pending",
      },
      from: { stationID: pickupStationID || null },
      to: { stationID: finalStationID || null },
      legToStationID: legStationID || null,
      route,
      ...arrival,
      gaps,
    };
  }
  const reposition = flight && flight.freightReposition;
  if (reposition && text(reposition.status) === "enroute") {
    // The pilot is flying empty to a pickup station. The record fixes the
    // pickup and the *hinted* cargo and destination the planner chose it for; it
    // does not fix a quantity, which is only decided at the dock.
    return {
      kind: "reposition",
      jobID: null,
      jobKind: null,
      jobStatus: null,
      stage: "repositioning_empty",
      purpose: purposeOf({ priorityDemandKinds: reposition.priorityDemandKinds }),
      requestID: null,
      cargo: {
        typeID: positive(reposition.hintedTypeID),
        typeName: null,
        quantity: 0,
        volumeM3: null,
        valueISK: null,
        aboard: false,
      },
      from: { stationID: positive(reposition.targetStationID) || null },
      to: { stationID: positive(reposition.hintedDestinationStationID) || null },
      legToStationID: positive(reposition.targetStationID) || null,
      route: describeRoute({ routeSpec: null }, flight),
      etaAtMs: null,
      etaSource: null,
      gaps: [
        "quantity is decided at the pickup dock",
        "cargo and final destination are the planner's hint, not a booked job",
      ],
    };
  }
  return null;
}

/**
 * Build the per-snapshot index.
 *
 *   evidence       the #244 evidence index (`buildEvidenceIndex`), or null for a
 *                  reader with none -- an old save, a stopped server. Everything
 *                  is then `unknown` for the roles that need it, and says so,
 *                  rather than reporting a docked hauler as idle.
 *   dockedPhase    the runtime's PHASE.DOCKED, passed in like `listPilots` does.
 *   evaluateActor  injectable for tests; defaults to the real contract.
 */
function createPilotActivityIndex(deps = {}) {
  const stats = {
    classified: 0,
    memoHits: 0,
    contractEvaluations: 0,
    legalityChecks: 0,
    legalityMemoHits: 0,
    workDescriptions: 0,
    evidenceFlightRows: 0,
    evidenceBuilds: 0,
  };
  // The legal-operating-base audit is the expensive part of a contract
  // evaluation: a route-permission walk, measured at ~0.7 ms per flight on the
  // shipped 5,000 pilots -- 1.2 s cold for the whole population, on the same
  // thread the simulation ticks on. Two rules keep it off that path:
  //
  //   - It is asked once per flight, not once per pilot. The answer is a fact
  //     about the flight (home base, corporation, faction, the route it flies),
  //     which every pilot on it shares.
  //   - It is asked only for the freight roles, which are what this view exists
  //     to explain. Every other role is judged on its work alone and its row says
  //     `legalBaseAudited: false`; the Universe tab's census still reports the
  //     audit for them, over its own cached walk.
  const rawEvidence = deps.evidence || null;
  const legalityByFlightID = new Map();
  const hasAudit = Boolean(rawEvidence && typeof rawEvidence.authorizeActorBase === "function");
  const freightEvidence = hasAudit
    ? {
      ...rawEvidence,
      authorizeActorBase(actor, flight) {
        const flightID = text(flight && flight.flightID);
        const shared = flightID && text(actor && actor.flightID) === flightID;
        if (shared && legalityByFlightID.has(flightID)) {
          stats.legalityMemoHits += 1;
          return legalityByFlightID.get(flightID);
        }
        stats.legalityChecks += 1;
        const answer = rawEvidence.authorizeActorBase(actor, flight);
        if (shared) legalityByFlightID.set(flightID, answer);
        return answer;
      },
    }
    : rawEvidence;
  // The same evidence with the audit removed, for the roles that skip it.
  const plainEvidence = hasAudit ? { ...rawEvidence, authorizeActorBase: null } : rawEvidence;
  const evidence = freightEvidence;
  const dockedPhase = deps.dockedPhase || "docked";
  // What "legally based" means for a pilot with no audit: true unless the caller
  // says otherwise. The runtime's evidence carries an audit for the freight roles
  // and it overrides this per flight; everything else is judged on its work, and
  // says so on its row (`legalBaseAudited: false`).
  const legallyBased = deps.legallyBased !== false;
  const evaluateActor = typeof deps.evaluateActor === "function"
    ? deps.evaluateActor : roleWorkContracts.evaluateActor;
  const memo = new Map();
  stats.evidenceFlightRows = evidence && evidence.byFlightID ? evidence.byFlightID.size : 0;
  stats.evidenceBuilds = evidence ? 1 : 0;

  function contractFor(actor, flight) {
    stats.contractEvaluations += 1;
    const audited = FREIGHT_ROLES.has(roleOf(actor)) && hasAudit;
    const result = evaluateActor({
      actor, flight, flightActors: [],
      // An unaudited role is taken as based: the audit is a separate question
      // and its absence must not read as a failure of the work. (An audited
      // role's own audit overrides this per flight.)
      legallyBased,
      evidenceIndex: audited ? freightEvidence : plainEvidence,
    });
    return { ...result, legalBaseAudited: audited };
  }

  function evidenceRowOf(flight) {
    return evidence && evidence.byFlightID
      ? evidence.byFlightID.get(text(flight && flight.flightID)) || null : null;
  }

  // Whether the flight itself holds a freight assignment: an active job in the
  // evidence index, or a repositioning marker. The job belongs to the flight,
  // not to a role -- a convoy of three escort-role pilots can be the flight a
  // faction outpost job was assigned to, and calling its pilots "on duty" would
  // hide the shipment they are flying.
  function flightHoldsFreight(flight, row) {
    if (row && (row.freightJob || row.collectionJob)) return true;
    const reposition = flight && flight.freightReposition;
    return Boolean(reposition && text(reposition.status) === "enroute");
  }

  function classifyFreight(actor, flight, flightRow, freightRole) {
    // #244 only speaks for the roles that own a freight contract. An escort in a
    // convoy is judged by the job's status alone, so its escort contract's own
    // blockers cannot overwrite what the flight is carrying.
    const result = evidence && freightRole ? contractFor(actor, flight) : null;
    const note = {
      contractStatus: result && result.status,
      blocker: result && result.blocker,
      workID: result && result.workID,
      workStage: result && result.workStage,
      legalBaseAudited: result && result.legalBaseAudited,
    };
    const assignment = describeFreightAssignment(flight, flightRow, { dockedPhase });
    if (assignment && assignment.kind === "job") {
      // A job that fails #244's checks is blocked whatever its status says,
      // except for the staging blockers, which the status already explains.
      if (result && result.status === "blocked" && result.blocker &&
          !STAGING_BLOCKERS.has(result.blocker)) {
        return record("blocked", note);
      }
      const status = assignment.jobStatus;
      const collectionOutbound = assignment.stage === "outbound_to_pickup";
      let key = "hauling";
      if (status === "reserving") key = "loading";
      else if (status === "delivery_pending") {
        // At the pickup of a collection the pilot is waiting on the purchase
        // and the return assignment, which is loading; at the final stop it is
        // handing the cargo over.
        key = assignment.jobKind === "station_collection" && !(
          flightRow && flightRow.stationTrade && flightRow.stationTrade.collection &&
          flightRow.stationTrade.collection.returning === true)
          ? "loading" : "delivering";
      } else if (assignment.stage === "awaiting_departure") key = "loading";
      else if (collectionOutbound) key = "to_pickup";
      return record(key, note);
    }
    if (assignment && assignment.kind === "reposition") return record("to_pickup", note);
    if (!freightRole) return classifyOther(actor, flight);
    if (!evidence) return record("unknown", { ...note, blocker: roleWorkContracts.UNKNOWN_REASON });
    if (result && result.status === "unknown") return record("unknown", note);
    // Eligible transport with no job is idle_ready. A blocked contract here
    // can mean a dangling assignment or cargo without custody, so keep its
    // reason even when no assignment could be described above.
    if (result && result.status === "blocked") return record("blocked", note);
    if (result && result.status === "idle_ready") return record("idle_ready", note);
    return record("idle", { ...note, blocker: null });
  }

  function classifyOther(actor, flight) {
    const role = roleOf(actor);
    const docked = isDocked(flight, dockedPhase);
    // Miners' evidence is a per-system world read that this index deliberately
    // does not do. Their word comes from the flight alone, and says so.
    if (role === "miner" || role === "mining_support" || !evidence) {
      if (!evidence && role !== "miner" && role !== "mining_support") {
        return record("unknown", { blocker: roleWorkContracts.UNKNOWN_REASON });
      }
      return record(docked ? "idle" : "working", { source: "flight" });
    }
    const result = contractFor(actor, flight);
    const note = {
      contractStatus: result.status, blocker: result.blocker,
      workID: result.workID, workStage: result.workStage,
      legalBaseAudited: result.legalBaseAudited,
    };
    if (result.status === "active") return record("working", note);
    if (result.status === "idle_ready") return record("idle_ready", note);
    if (result.status === "unknown") return record("unknown", note);
    const contract = roleWorkContracts.CONTRACTS[role];
    if (docked && contract && result.blocker === contract.blocker) {
      return record("idle", { ...note, blocker: null });
    }
    return record("blocked", note);
  }

  function activityOf(actor, flight) {
    const actorID = text(actor && actor.actorID);
    if (actorID && memo.has(actorID)) {
      stats.memoHits += 1;
      return memo.get(actorID);
    }
    stats.classified += 1;
    let result;
    if (!flight) {
      result = record("unknown", { source: "flight", blocker: "NO_FLIGHT_RECORD" });
    } else if (flight.gankOp) {
      // The hunt's stage, with the time left where there is one (hidden timer, search window). Memoised
      // with the snapshot, so the countdown is as fresh as the index.
      const op = flight.gankOp;
      const left = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
      const now = simNow();
      const stage = { hidden: "waiting", searching: "searching", engaging: "engaging" }[op.phase] || null;
      // "<target> · gank in M:SS": the time left until the search window closes, hidden timer included.
      const who = op.targetName ? `${op.targetName} · ` : "";
      const until = Number(op.searchEndsAtMs) > 0 ? op.searchEndsAtMs : Number(op.searchStartsAtMs) || 0;
      const detail = op.phase === "engaging" ? `${who}${op.band ? op.band + " sec" : "on grid"}`
        : op.phase === "hidden" || op.phase === "searching" ? `${who}search in ${left(until - now)}` : (who ? who.replace(/ · $/, "") : null);
      result = record("ganking", { source: "flight", workStage: stage, workDetail: detail });
    } else {
      const freightRole = FREIGHT_ROLES.has(roleOf(actor));
      const row = evidenceRowOf(flight);
      result = freightRole || flightHoldsFreight(flight, row)
        ? classifyFreight(actor, flight, row, freightRole)
        : classifyOther(actor, flight);
    }
    if (actorID) memo.set(actorID, result);
    return result;
  }

  function workFor(actor, flight) {
    if (!flight) return null;
    const row = evidenceRowOf(flight);
    const freightRole = FREIGHT_ROLES.has(roleOf(actor));
    if (!freightRole && !flightHoldsFreight(flight, row)) return null;
    stats.workDescriptions += 1;
    const assignment = describeFreightAssignment(flight, row, { dockedPhase });
    if (assignment) {
      assignment.assignmentCargo = { ...assignment.cargo };
      let quantity = assignment.kind === "reposition" ? 0 : null;
      try {
        if (roleOf(actor) !== "hauler") quantity = 0;
        else if (typeof deps.getActorCargo === "function") {
          quantity = (deps.getActorCargo(actor, flight) || [])
            .filter(item => Number(item.typeID) === assignment.assignmentCargo.typeID)
            .reduce((sum, item) => sum + positive(item.quantity), 0);
        }
      } catch (_error) {
        quantity = null;
        assignment.gaps.push("this pilot's cargo custody is unavailable");
      }
      const share = quantity === null ? null : assignment.assignmentCargo.quantity > 0
        ? quantity / assignment.assignmentCargo.quantity : 0;
      assignment.cargo = { ...assignment.assignmentCargo, quantity, aboard: quantity > 0,
        custodyKnown: quantity !== null,
        volumeM3: share === null || assignment.assignmentCargo.volumeM3 === null ? null : assignment.assignmentCargo.volumeM3 * share,
        valueISK: share === null || assignment.assignmentCargo.valueISK === null ? null : assignment.assignmentCargo.valueISK * share };
    }
    if (assignment && !freightRole) {
      // Said on the row so the card cannot be read as this pilot's own hold.
      assignment.gaps.push("this pilot is not a freight hull; the job belongs to its flight");
    }
    return assignment;
  }

  return { activityOf, workFor, stats, hasEvidence: Boolean(evidence) };
}

module.exports = {
  ACTIVITY,
  ACTIVITY_KEYS,
  FREIGHT_ROLES,
  STAGING_BLOCKERS,
  createPilotActivityIndex,
  describeFreightAssignment,
  purposeOf,
};
