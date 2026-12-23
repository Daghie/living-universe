"use strict";

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const rows = value => Array.isArray(value) ? value : Object.values(value || {});
// Custody issue states after a pilot took the hull: still flying it, or settled.
const BOARDED_STATUSES = new Set(["issued", "lost", "returned"]);
// The living runtime's flight phases with the flight at a station (PHASE.DOCKED, PHASE.STATION_DWELL).
const DOCKED_PHASES = new Set(["docked", "station_dwell"]);
function demandKind(demand) {
  if (["destroyed", "rearm", "firstIssue"].includes(demand?.replacementKind)) return demand.replacementKind;
  return String(demand?.encounterID || "").startsWith("rearm:") ? "rearm" : "destroyed";
}

// LU JOB M4b (20 Nov 2026): the per-row loops (demand history, waiting pilots, need rows, pilot counts) pause every this many rows, so a
// caller that runs the index in time slices (buildFactionIndustryIndexSteps under runSliced) never holds the thread for the whole
// join (A-leg 10k: 185 ms in one piece).
// LU JOB M5b (21 Nov 2026, R14 FINAL 10k read: one 587 ms turn, cpu 424, ending at 'replacement-needs:custody'): the actor map, the
// custody map and the boarded-issue lists pause the same way. Each walks a list fixed before its first pause (the actors as listed
// at the start, the custody rows of the index's own detached copy), so a list is never half read; an actor's fields can change
// during a pause, as they already could for every later loop here.
const PAUSE_EVERY_ROWS = 200;

function buildReplacementNeeds(input, work = {}) {
  const steps = buildReplacementNeedsSteps(input, work);
  for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
}

// Reporting only. One capture of actors/custody/demands, no stock mutation and no
// per-pilot runtime queries. Counts precede display limits; issued custody is the
// evidence for boarding, not fulfilled/cancelled demand status.
function* buildReplacementNeedsSteps({ actors, demands = [], custody = [], balances = [], catalog,
  getEmployer, resolveFit, remainingItems, nowMs, available = actors !== undefined && actors !== null,
  reason = "current pilot replacement needs require the running server", stationName = () => null,
  shipFetchWaitMs = 45 * 60_000, flightOf = () => null }, work = {}) {
  const count = key => { work[key] = (work[key] || 0) + 1; };
  const actorByID = new Map(), issueByKey = new Map(), demandsByActor = new Map();
  let sincePause = 0;
  const key = (corp, token) => `${corp}:${token}`;
  const actorList = Array.isArray(actors) ? [...actors] : rows(actors);
  for (const actor of actorList) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:actors";
    count("replacementActorsRead"); actorByID.set(String(actor.actorID), actor);
  }
  const custodyList = [...custody];
  for (const issue of custodyList) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:custody-map";
    count("replacementCustodyRead"); issueByKey.set(key(issue.corporationID, issue.token), issue);
  }
  const matchingIssue = actor => {
    const issue = actor?.stockDrawn && actor.stockReservationID && issueByKey.get(key(actor.corporationID, actor.stockReservationID));
    return issue?.status === "issued" && String(issue.actorID) === String(actor.actorID) &&
      Number(issue.shipTypeID) === Number(actor.shipTypeID) && Array.isArray(issue.items) &&
      issue.items.every(item => positive(item.typeID) && positive(item.quantity)) &&
      issue.items.some(item => Number(item.typeID) === Number(actor.shipTypeID) && Number(item.quantity) === 1) ? issue : null;
  };
  const name = typeID => catalog?.getGood(typeID)?.name || `Type ${typeID}`;
  const normalize = items => {
    const quantities = new Map();
    for (const item of rows(items)) if (positive(item.typeID) && positive(item.quantity)) {
      quantities.set(positive(item.typeID), (quantities.get(positive(item.typeID)) || 0) + positive(item.quantity));
    }
    return quantities;
  };
  // Each loss keeps its own boarding: the first hull issued to that pilot after
  // the loss and before the pilot's next loss, from any issue still on record
  // (issued, or since lost or returned). The pilot's current ship alone would
  // stamp every older loss with the newest boarding time.
  const generationOf = (issue, actorID) => {
    const prefix = `${actorID}:`;
    return String(issue?.token || "").startsWith(prefix) ? Number(String(issue.token).slice(prefix.length).split(":")[0]) : NaN;
  };
  const issuesByActor = new Map();
  for (const issue of custodyList) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:custody";
    if (!BOARDED_STATUSES.has(issue?.status) || !positive(issue.createdAtMs) || !Array.isArray(issue.items) ||
      !issue.items.every(item => positive(item.typeID) && positive(item.quantity)) ||
      !issue.items.some(item => Number(item.typeID) === Number(issue.shipTypeID) && Number(item.quantity) === 1)) continue;
    const list = issuesByActor.get(String(issue.actorID)) || [];
    list.push(issue); issuesByActor.set(String(issue.actorID), list);
  }
  for (const list of issuesByActor.values()) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:custody";
    list.sort((a, b) => positive(a.createdAtMs) - positive(b.createdAtMs));
  }
  yield "replacement-needs:custody";
  // Boarding an untouched request closes it as cancelled with closedByHandout
  // (livingEconomyRuntime recordReplacementHandout): that is a boarding at its
  // atMs, not a cancellation. Only a cancellation without it is one.
  const handoutAtMs = demand => demand.status === "cancelled" ? positive(demand.closedByHandout?.atMs) : 0;
  const cancelled = demand => demand.status === "cancelled" && !handoutAtMs(demand);
  const lossesByActor = new Map();
  for (const demand of demands) {
    if (cancelled(demand) || demandKind(demand) !== "destroyed" || !positive(demand.createdAtMs)) continue;
    const list = lossesByActor.get(String(demand.actorID)) || [];
    list.push(demand); lossesByActor.set(String(demand.actorID), list);
  }
  // The pilot's next loss after this one: a different encounter, not a re-raise.
  const nextLossAtMs = demand => (lossesByActor.get(String(demand.actorID)) || [])
    .filter(other => positive(other.createdAtMs) > positive(demand.createdAtMs) &&
      String(other.encounterID || other.demandID) !== String(demand.encounterID || demand.demandID))
    .reduce((first, other) => Math.min(first, positive(other.createdAtMs)), Infinity);
  const history = [];
  for (const demand of [...demands]) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:history";
    count("replacementDemandsRead");
    const kind = demandKind(demand), employer = getEmployer(positive(demand.corporationID));
    const lostAtMs = positive(demand.createdAtMs), nextAtMs = lostAtMs ? nextLossAtMs(demand) : Infinity;
    const handedOutAtMs = handoutAtMs(demand);
    const boarding = demand.status === "cancelled" || kind !== "destroyed" || !lostAtMs ? null
      : (issuesByActor.get(String(demand.actorID)) || []).find(issue => Number(issue.shipTypeID) === Number(demand.shipTypeID) &&
        positive(issue.createdAtMs) >= lostAtMs && positive(issue.createdAtMs) < nextAtMs &&
        (demand.requiredStockGeneration === undefined || generationOf(issue, demand.actorID) >= positive(demand.requiredStockGeneration)));
    // A later loss proves the pilot boarded in between even when that issue
    // has since been folded out of custody; only its time is then unknown.
    const issued = handedOutAtMs > 0 || Boolean(boarding) ||
      (kind === "destroyed" && demand.status !== "cancelled" && lostAtMs > 0 && nextAtMs < Infinity);
    const row = { ...demand, replacementKind: kind, shipName: name(positive(demand.shipTypeID)),
      profileLabel: demand.profileLabel || demand.shipName || null,
      corporationName: demand.corporationName || employer?.corporationName || `Corporation ${positive(demand.corporationID)}`,
      factionID: positive(employer?.factionID || demand.factionID), pilotIssued: Boolean(issued),
      currentNeed: false,
      pilotIssuedAtMs: handedOutAtMs || (boarding ? positive(boarding.createdAtMs) : 0),
      stage: issued ? "issued" : demand.status === "cancelled" ? "cancelled" : demand.stockCreditedAtMs > 0
        ? "credited" : demand.status === "fulfilled" ? "staged" : "pending" };
    const group = demandsByActor.get(String(demand.actorID)) || [];
    group.push(row); demandsByActor.set(String(demand.actorID), group);
    history.push(row);
  }
  for (const group of demandsByActor.values()) group.sort((a, b) => positive(b.createdAtMs) - positive(a.createdAtMs));
  const local = new Map(balances.map(row => [`${row.factionID}:${row.stationID}:${row.typeID}`, positive(row.available)]));
  // Two passes: classify every waiting pilot, then share local stock oldest
  // demand first (actorID breaks ties; pilots with no demand go last), so the
  // rows the panel lists first are not short of stock a younger pilot took.
  const waiting = [];
  yield "replacement-needs:history";
  for (const actor of actorByID.values()) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:waiting";
    if (actor.retiredAtMs) continue;
    const employer = getEmployer(positive(actor.corporationID));
    if (!employer || Number(employer.factionID) !== Number(actor.factionID)) continue;
    const issue = matchingIssue(actor), awaiting = positive(actor.awaitingStockShipTypeID);
    let kind = null, missing = null;
    if (awaiting && Number(issue?.shipTypeID) !== awaiting) {
      // 101 IND-W2: stockGeneration also advances past returned or cancelled records, so it is not evidence
      // of a loss; a latest boarding that was handed back means this wait is not a destroyed ship either.
      kind = (positive(actor.losses) || positive(actor.replacementCount)) &&
        issuesByActor.get(String(actor.actorID))?.at(-1)?.status !== "returned" ? "destroyed" : "firstIssue";
    } else if (issue && actor.shipEquipment && !actor.shipEquipment.rearmed && typeof remainingItems === "function") {
      const remaining = normalize(remainingItems(actor));
      missing = rows(issue.items).map(item => ({ ...item, quantity: Math.max(0, positive(item.quantity) - (remaining.get(positive(item.typeID)) || 0)) })).filter(item => item.quantity);
      if (missing.length) kind = "rearm";
    }
    if (!kind) continue;
    const shipTypeID = awaiting || positive(actor.shipTypeID);
    const demand = (demandsByActor.get(String(actor.actorID)) || []).find(row =>
      row.replacementKind === kind && Number(row.shipTypeID) === shipTypeID && row.status !== "cancelled" && !row.pilotIssued);
    const stationID = positive(demand?.stationID || actor.stockLocationStationID || actor.homeStationID);
    let items = [];
    if (kind === "rearm") {
      items = missing.map(item => {
        const required = demand?.requirements?.find(row => Number(row.typeID) === Number(item.typeID));
        return { ...item, supply: required?.supply };
      });
    } else if (demand) {
      items = rows(demand.requirements).map(item => ({ ...item,
        quantity: Math.max(0, positive(item.quantity) - positive(demand.fulfilledQuantities?.[item.typeID])) })).filter(item => item.quantity);
    } else if (typeof resolveFit === "function") {
      const selected = shipTypeID === Number(actor.primaryShipTypeID) ? { ...actor, shipTypeID,
        profileID: actor.primaryProfileID, doctrineID: actor.primaryDoctrineID, equipmentBand: actor.primaryEquipmentBand,
        droneBay: actor.primaryDroneBay } : actor;
      items = rows(resolveFit(selected)?.items);
    }
    waiting.push({ actor, employer, kind, shipTypeID, demand, stationID, items });
  }
  // The saved clocks behind a wait, as absolute times so the panel can count
  // down between captures: the recovery deadline before boarding, and the
  // ship-fetch wait that starts once a boarding pilot finds no fit at home.
  const recoveryOf = actor => {
    const recovery = actor.capsuleerRecovery;
    return recovery ? { phase: String(recovery.phase || ""), lostAtMs: positive(recovery.lostAtMs),
      readyAtMs: positive(recovery.readyAtMs), blocker: recovery.blocker || null } : null;
  };
  const shipFetchOf = actor => {
    if (actor.fetch) return { inProgress: true, phase: String(actor.fetch.phase || ""), waitingSinceMs: 0, eligibleAtMs: 0, blocked: null };
    const since = positive(actor.awaitingStockSinceMs);
    if (!since || !positive(actor.awaitingStockShipTypeID)) return null;
    const freightLost = positive(actor.fetchFreightLostAtMs);
    return { inProgress: false, phase: null, waitingSinceMs: since,
      eligibleAtMs: freightLost >= since ? freightLost : since + positive(shipFetchWaitMs), blocked: actor.fetchBlocked || null };
  };
  // A survivor rearms only when its flight docks, so its wait is the flight's:
  // docked or not, and since when the current journey has held it in space.
  const rearmWaitOf = actor => {
    const flight = flightOf(actor);
    if (!flight) return null;
    const phase = String(flight.phase || "");
    return { flightID: String(flight.flightID || actor.flightID || ""), phase,
      docked: DOCKED_PHASES.has(phase), outSinceMs: positive(flight.missionJourney?.startedAtMs) };
  };
  const order = row => positive(row.demand?.createdAtMs) || Number.MAX_SAFE_INTEGER;
  waiting.sort((a, b) => order(a) - order(b) || String(a.actor.actorID).localeCompare(String(b.actor.actorID)));
  const needs = [];
  yield "replacement-needs:waiting";
  for (const { actor, employer, kind, shipTypeID, demand, stationID, items } of waiting) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:needs";
    const requirements = items.map(item => {
      const inventoryKey = `${actor.factionID}:${stationID}:${item.typeID}`;
      const availableLocal = local.get(inventoryKey) || 0;
      const quantity = positive(item.quantity), missingQuantity = Math.max(0, quantity - availableLocal);
      local.set(inventoryKey, Math.max(0, availableLocal - quantity));
      return { typeID: positive(item.typeID), typeName: name(positive(item.typeID)), quantity,
        missingQuantity, localQuantity: Math.min(quantity, availableLocal),
        kind: item.kind || (Number(item.typeID) === shipTypeID ? "hull" : "fitting"),
        supplyStatus: missingQuantity === 0 ? "available_local" : item.supply?.supplyStatus || "unavailable",
        blockingReason: missingQuantity === 0 ? null : item.supply?.blockingReason ||
          (demand ? "SUPPLY_AUDIT_UNAVAILABLE" : "NO_REPLACEMENT_DEMAND"),
        producerStationID: positive(item.supply?.producerStationID), inputRequirements: item.supply?.inputRequirements || [] };
    });
    const stage = demand?.stage || "unrequested";
    if (demand) demand.currentNeed = true;
    const blockers = [...new Set(requirements.map(row => row.blockingReason).filter(Boolean))];
    if (!items.length) blockers.push(stage === "credited" ? "AWAITING_PILOT_ISSUE" : stage === "staged"
      ? "AWAITING_STOCK_CREDIT" : "REPLACEMENT_MANIFEST_UNAVAILABLE");
    needs.push({ actorID: String(actor.actorID), pilotName: actor.pilot?.characterName || actor.pilotName || String(actor.actorID),
      corporationID: positive(actor.corporationID), corporationName: actor.corporationName || employer.corporationName,
      factionID: positive(employer.factionID), replacementKind: kind, shipTypeID, shipName: name(shipTypeID),
      stationID, demandID: demand?.demandID || null, createdAtMs: positive(demand?.createdAtMs),
      ageMs: demand?.createdAtMs ? Math.max(0, nowMs - demand.createdAtMs) : null, stage, requirements, blockers,
      stationName: stationName(stationID) || null, recovery: recoveryOf(actor), shipFetch: kind === "rearm" ? null : shipFetchOf(actor),
      rearmWait: kind === "rearm" ? rearmWaitOf(actor) : null });
  }
  needs.sort((a, b) => (a.createdAtMs || Number.MAX_SAFE_INTEGER) - (b.createdAtMs || Number.MAX_SAFE_INTEGER) || a.actorID.localeCompare(b.actorID));
  const byFaction = new Map(), byCorporation = new Map();
  yield "replacement-needs:needs";
  function bucket(map, id) {
    if (!map.has(id)) map.set(id, { pilots: 0, destroyed: [], rearm: [], firstIssue: [], history: [], missing: new Map(), missingHull: 0 });
    return map.get(id);
  }
  for (const actor of actorByID.values()) {
    if (++sincePause % PAUSE_EVERY_ROWS === 0) yield "replacement-needs:groups";
    const employer = getEmployer(positive(actor.corporationID));
    if (employer && !actor.retiredAtMs && Number(employer.factionID) === Number(actor.factionID)) {
      bucket(byFaction, employer.factionID).pilots++; bucket(byCorporation, positive(actor.corporationID)).pilots++;
    }
  }
  for (const row of needs) for (const group of [bucket(byFaction, row.factionID), bucket(byCorporation, positive(row.corporationID))]) {
    group[row.replacementKind].push(row);
    if (row.replacementKind === "destroyed" && row.requirements.some(item => item.kind === "hull" && item.missingQuantity > 0)) {
      group.missingHull++;
    }
    if (row.replacementKind === "destroyed") for (const item of row.requirements.filter(item => item.missingQuantity > 0)) {
      const missing = group.missing.get(item.typeID) || { typeID: item.typeID, typeName: item.typeName, kind: item.kind, pilots: 0, quantity: 0 };
      missing.pilots++; missing.quantity += item.missingQuantity; group.missing.set(item.typeID, missing);
    }
  }
  for (const row of [...history].sort((a, b) => positive(b.createdAtMs) - positive(a.createdAtMs))) if (!row.currentNeed) {
    for (const group of [bucket(byFaction, row.factionID), bucket(byCorporation, positive(row.corporationID))]) group.history.push(row);
  }
  function summarize(group) {
    return { state: available ? "available" : "unavailable", reason: available ? null : reason,
      pilots: available ? group?.pilots || 0 : null, waitingDestroyed: available ? group?.destroyed.length || 0 : null,
      destroyedMissingHull: available ? group?.missingHull || 0 : null,
      survivorRearm: available ? group?.rearm.length || 0 : null, firstIssue: available ? group?.firstIssue.length || 0 : null,
      missingTypeCount: available ? group?.missing.size || 0 : null, history: group?.history.length || 0 };
  }
  return { history, byDemandID: new Map(history.map(row => [row.demandID, row])),
    corporations: [...byCorporation.keys()], summary: (factionID, corporationID = 0) =>
    summarize((corporationID ? byCorporation : byFaction).get(corporationID || factionID)),
  select(factionID, corporationID, limit = 50) {
    const group = (corporationID ? byCorporation : byFaction).get(corporationID || factionID);
    const result = summarize(group);
    result.missing = available ? [...(group?.missing.values() || [])] : [];
    for (const kind of ["destroyed", "rearm", "firstIssue", "history"]) result[kind + "Rows"] =
      (group?.[kind] || []).slice(0, Math.max(1, Math.min(500, positive(limit) || 50)));
    return result;
  } };
}

module.exports = { buildReplacementNeeds, buildReplacementNeedsSteps, demandKind, PAUSE_EVERY_ROWS };
