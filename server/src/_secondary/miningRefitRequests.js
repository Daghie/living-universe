"use strict";

const { fitActor, difference, reserveItems } = require("./multiRoleMiningFits");

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../modApi").livingSimClock.simNow();
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const key = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
const REVIEW_MS = 60_000;

// Called only after the ordinary refit has validated every member and proved a
// local stock shortage. Save intent, not a per-tick production/route lookup.
function recordMiningRefitNeed(rows, stationID, family, markActor, nowMs = simNow()) {
  for (const { actor, next, changed } of rows) {
    if (!changed) continue;
    const old = actor.miningRefitNeed;
    if (old?.family === family && old.stationID === stationID && old.issueToken === actor.stockReservationID &&
        old.doctrineID === next.doctrineID) continue;
    actor.miningRefitNeed = { family, stationID, issueToken: actor.stockReservationID,
      doctrineID: next.doctrineID, recordedAtMs: nowMs };
    markActor(actor);
  }
}

// One minute review: enumerate actors and requests once, derive one fit per
// waiting pilot, one protection view and one balance view for the wanted items.
// Local/inbound/remote quantities are shared, never promised to several pilots.
// Routes are queried once per source/destination pair. Derived maps expire here.
function createMiningRefitRequests(d) {
  // Freight's own reader, handed in by the runtime; refused at construction, not at the first review.
  if (typeof d.reserveDepth !== "function") throw Error("MINING_REFIT_RESERVE_DEPTH_REQUIRED");
  let nextReviewAtMs = 0;
  let checkpointPending = false;
  let reviewedState = null, protectedLocal = new Map();
  // b31 P3b F7-1 (R19): a credit that returned false is a quiet wait ONLY when it was deferred because the stock fence is owed
  // (creditOwed); a refused or invalid demand stays a plain reported failure instead of retrying silently for ever.
  const waitOrFail = (demand, name) => (d.creditOwed?.(demand) === true
    ? require("./persistencePending").namedPending(name) : Error(name));
  function persist(nowMs) {
    checkpointPending = true;
    if (d.persist(nowMs) !== true) throw Error("MINING_REFIT_REQUEST_CHECKPOINT_PENDING");
    checkpointPending = false;
  }
  async function review(livingState, nowMs, workBudget) {
    if (checkpointPending) persist(nowMs);
    if (reviewedState !== d.state()) nextReviewAtMs = 0;
    if (nowMs < nextReviewAtMs) return { waiting: true };
    const state = d.state(), ledger = d.ledger(), pool = ledger.factionResources;
    reviewedState = null;
    if (!pool || !ledger.factionAccess.active()) return { skipped: "FACTION_STOCK_INACTIVE" };
    const actors = Object.values(livingState?.actors || {}), actorByID = new Map(actors.map(actor => [String(actor.actorID), actor]));
    const requests = Object.values(state.replacementDemands || {}), byActor = new Map(), serials = new Map();
    const active = [], types = new Set(), factions = new Set(), changed = new Set();
    const result = { actorsRead: actors.length, requestsRead: requests.length, fits: 0, distinctFits: 0, balancesRead: 0, routes: 0, created: 0, updated: 0, closed: 0, receiptChecks: 0, recovered: 0 };
    // The native resolver validates and caches doctrines, but still clones a
    // profile/loadout before that cache. Share identical validated fit inputs
    // across this review only, including spare/alternate protection. Skills and
    // every selected-fit input distinguish keys; the next review starts fresh.
    const fits = new Map();
    function resolveFit(actor) {
      if (!actor) return null;
      const signature = JSON.stringify([actor.profileID, actor.doctrineID, actor.shipTypeID,
        actor.role, actor.equipmentBand, actor.droneBay, actor.pilotSkills]);
      if (!fits.has(signature)) { result.distinctFits++; fits.set(signature, d.resolveFit(actor)); }
      return fits.get(signature);
    }
    for (const demand of requests) {
      if (!demand.miningRefit) continue;
      const id = String(demand.actorID);
      serials.set(id, Math.max(serials.get(id) || 0, positive(demand.miningRefit.serial)));
      if (demand.status === "pending" || demand.status === "fulfilled" && !(demand.stockCreditedAtMs > 0)) byActor.set(id, demand);
    }
    function close(demand, reason) {
      // Return only goods the normal replacement path already staged. The same
      // replacement custody receipt fences the return; no item is created.
      demand.requirements = (demand.requirements || []).map(item => ({ ...item,
        quantity: positive(demand.fulfilledQuantities?.[item.typeID]) })).filter(item => item.quantity);
      demand.status = "fulfilled";
      demand.fulfilledAtMs ||= nowMs;
      demand.miningRefit.closedReason = reason;
      changed.add(demand.demandID);
      // Freeze the smaller return bill before its independent stock commit.
      // A crash after credit must replay exactly the same custody receipt.
      d.mark(demand.demandID);
      if (demand.requirements.length) persist(nowMs);
      if (demand.requirements.length && !d.credit(demand, nowMs) && !(demand.stockCreditedAtMs > 0)) {
        throw waitOrFail(demand, "MINING_REFIT_STAGED_STOCK_RETURN_PENDING");
      }
      demand.status = "cancelled"; demand.cancelledAtMs = nowMs;
      result.closed++;
    }
    // A request itself carries the intent if its population checkpoint was
    // interrupted. Retirement and a new issued ship close the old request.
    for (const [id, demand] of byActor) {
      // A debit may be durable before its request checkpoint. Recover its
      // current staging receipt before changing or closing the bill, so even
      // a retired pilot returns precisely what the stock ledger actually spent.
      const recovery = demand.status === "pending" ? d.recover?.(demand, nowMs) : null;
      result.receiptChecks += positive(recovery?.lookups);
      if (positive(recovery?.units)) {
        result.recovered += recovery.units; changed.add(demand.demandID); d.mark(demand.demandID);
      }
      const actor = actorByID.get(id);
      if (!actor || actor.retiredAtMs || actor.retirementOperationID || demand.miningRefit.closedReason ||
          actor.stockReservationID !== demand.miningRefit.issueToken) {
        close(demand, demand.miningRefit.closedReason || "pilot-or-issued-fit-changed"); byActor.delete(id);
      } else if (demand.status === "fulfilled") {
        if (!d.credit(demand, nowMs) && !(demand.stockCreditedAtMs > 0)) throw waitOrFail(demand, "MINING_REFIT_DELIVERY_PENDING");
        changed.add(demand.demandID); byActor.delete(id);
      }
    }
    let scanned = 0;
    for (const actor of actors) {
      if (++scanned % 256 === 0) await workBudget?.checkpoint();
      let demand = byActor.get(String(actor.actorID));
      const need = actor.miningRefitNeed || demand?.miningRefit;
      if (!need || actor.retiredAtMs || actor.retirementOperationID || !["miner", "mining_support"].includes(actor.role)) continue;
      const next = fitActor(actor, need.family), employer = d.employer(actor.corporationID);
      const issue = actor.stockReservationID && ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
      const valid = next && employer && Number(employer.factionID) === Number(actor.factionID) &&
        actor.stockReservationID === need.issueToken && issue?.status === "issued" && issue.actorID === actor.actorID &&
        Number(issue.shipTypeID) === Number(actor.shipTypeID) && next.doctrineID !== actor.doctrineID;
      if (!valid) { if (demand) close(demand, "assigned-fit-no-longer-needed"); continue; }
      if (demand && (demand.miningRefit.family !== need.family || demand.miningRefit.doctrineID !== next.doctrineID ||
          Number(demand.stationID) !== Number(need.stationID))) { close(demand, "assigned-fit-changed"); demand = null; }
      const fit = resolveFit(next); result.fits++;
      if (!fit) { if (demand) close(demand, "assigned-fit-not-valid"); continue; }
      const items = difference(fit.items, issue.items).filter(item => d.isModule(item.typeID));
      if (!items.length) { if (demand) close(demand, "no-missing-modules"); continue; }
      const row = { actor, next, need, demand, items, factionID: Number(employer.factionID), stationID: Number(need.stationID) };
      active.push(row); factions.add(row.factionID); for (const item of items) types.add(Number(item.typeID));
    }
    if (!active.length) {
      for (const id of changed) d.mark(id);
      if (changed.size) { d.notify(); persist(nowMs); }
      protectedLocal = new Map(); reviewedState = state;
      nextReviewAtMs = nowMs + REVIEW_MS;
      return result;
    }
    const protection = new Map();
    const protect = (factionID, stationID, items) => {
      for (const item of items || []) if (types.has(Number(item.typeID))) {
        const id = key(factionID, stationID, item.typeID);
        protection.set(id, (protection.get(id) || 0) + positive(item.quantity));
      }
    };
    // Match Logistics' finite fit protection: the configured complete spares, inactive
    // mining sets, an unissued pilot's boarding fit and the tier-upgrade fit.
    const { copiesPerPilot } = require("./pilotFitRecovery");
    const depth = d.reserveDepth();
    for (const actor of actors) {
      if (++scanned % 256 === 0) await workBudget?.checkpoint();
      const employer = d.employer(actor.corporationID);
      if (!employer || !factions.has(Number(employer.factionID))) continue;
      const issue = actor.stockReservationID && ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
      if (actor.miningFits) protect(employer.factionID, actor.homeStationID, reserveItems(actor, resolveFit, depth));
      else {
        const current = actor.stockDrawn === true && ["issued", "reserved"].includes(issue?.status) &&
          Number(issue.shipTypeID) === Number(actor.shipTypeID) && String(actor.stockReservationID).endsWith(`:${actor.doctrineID}`);
        const fit = current ? issue : resolveFit(actor);
        protect(employer.factionID, actor.homeStationID || issue?.stationID,
          fit?.items.map(item => ({ ...item, quantity: item.quantity * (actor.stockDrawn === true ? depth : copiesPerPilot(depth)) })));
      }
    }
    for (const requirement of d.requirements()) {
      const employer = d.employer(requirement.corporationID);
      if (employer && factions.has(Number(employer.factionID))) protect(employer.factionID, requirement.stationID,
        [{ typeID: requirement.typeID, quantity: requirement.remainingQuantity }]);
    }
    const local = new Map(), remote = new Map(), inbound = new Map(), routes = new Map();
    for (const balance of pool.listBalances()) {
      result.balancesRead++;
      if (!types.has(Number(balance.typeID)) || !factions.has(Number(balance.factionID))) continue;
      const id = key(balance.factionID, balance.stationID, balance.typeID);
      local.set(id, positive(balance.available));
      remote.set(id, { ...balance, remaining: Math.max(0, positive(balance.available) - (protection.get(id) || 0)) });
    }
    for (const job of Object.values(state.jobs || {})) {
      if (!job.factionLogistics || !["reserving", "in_transit", "delivery_pending"].includes(job.status) || !types.has(Number(job.typeID))) continue;
      const operation = pool.getOperation(job.corporationID, job.jobID);
      if (operation?.status !== "in-transit") continue;
      const quantity = (operation.items || []).filter(item => Number(item.typeID) === Number(job.typeID))
        .reduce((sum, item) => sum + positive(item.quantity), 0);
      const id = key(job.factionID, job.destinationStationID, job.typeID);
      inbound.set(id, (inbound.get(id) || 0) + quantity);
    }
    const take = (map, id, need) => {
      const quantity = Math.min(need, map.get(id) || 0);
      map.set(id, (map.get(id) || 0) - quantity); return quantity;
    };
    const victims = [], localClaims = new Map();
    // Provisional owner detail: first failed refit, then actor ID. Keep the
    // order stable when a request opens/closes, so the same partial stock does
    // not bounce between pilots and churn unchanged missing sets.
    active.sort((a, b) => Number(a.need.recordedAtMs || a.demand?.createdAtMs || nowMs) -
      Number(b.need.recordedAtMs || b.demand?.createdAtMs || nowMs) || String(a.actor.actorID).localeCompare(String(b.actor.actorID)));
    for (const row of active) {
      const missing = [];
      for (const item of row.items) {
        const id = key(row.factionID, row.stationID, item.typeID);
        let quantity = Math.max(0, item.quantity - positive(row.demand?.fulfilledQuantities?.[item.typeID]));
        const localTaken = take(local, id, quantity);
        localClaims.set(id, (localClaims.get(id) || 0) + localTaken);
        quantity -= localTaken;
        if (remote.has(id)) remote.get(id).remaining = Math.max(0, remote.get(id).remaining - localTaken);
        quantity -= take(inbound, id, quantity);
        for (const [sourceID, source] of remote) {
          if (!quantity) break;
          if (Number(source.factionID) !== row.factionID || Number(source.typeID) !== item.typeID ||
              Number(source.stationID) === row.stationID || !source.remaining) continue;
          const routeID = `${row.factionID}:${source.stationID}:${row.stationID}`;
          if (!routes.has(routeID)) {
            result.routes++; routes.set(routeID, d.reachable(row.actor.corporationID, source.stationID, row.stationID));
          }
          if (!routes.get(routeID)) continue;
          const taken = Math.min(quantity, source.remaining); quantity -= taken; source.remaining -= taken;
          // The same source may also house a waiting pilot later in this review.
          local.set(sourceID, Math.max(0, (local.get(sourceID) || 0) - taken));
        }
        if (quantity) missing.push({ typeID: item.typeID, quantity });
      }
      if (row.demand) {
        const wanted = new Map(missing.map(item => [item.typeID, item.quantity]));
        const old = new Map(row.demand.requirements.map(item => [item.typeID, item]));
        const requirements = [...new Set([...old.keys(), ...wanted.keys()])].map(typeID => ({
          ...(old.get(typeID) || d.requirement(typeID)), typeID,
          quantity: positive(row.demand.fulfilledQuantities?.[typeID]) + (wanted.get(typeID) || 0),
        })).filter(item => item.quantity).sort((a, b) => a.typeID - b.typeID);
        if (!requirements.length) { close(row.demand, "modules-available-or-awaiting-hauling"); continue; }
        if (requirements.some((item, i) => item.typeID !== row.demand.requirements[i]?.typeID || item.quantity !== row.demand.requirements[i]?.quantity) || requirements.length !== row.demand.requirements.length) {
          row.demand.requirements = requirements;
          row.demand.requestedUnits = requirements.reduce((sum, item) => sum + item.quantity, 0);
          row.demand.valueISK = requirements.reduce((sum, item) => sum + item.quantity * Number(item.unitValueISK || 0), 0);
          changed.add(row.demand.demandID); result.updated++;
        }
      } else if (missing.length) {
        const serial = (serials.get(String(row.actor.actorID)) || 0) + 1;
        victims.push({ ...row.actor, ...row.next, homeStationID: row.stationID, deploymentItems: missing,
          miningRefit: { family: row.need.family, stationID: row.stationID, issueToken: row.actor.stockReservationID,
            doctrineID: row.next.doctrineID, recordedAtMs: row.need.recordedAtMs || nowMs,
            serial, requestID: `mining-refit:v1:${row.actor.actorID}:${row.actor.stockReservationID}:${row.next.doctrineID}:${serial}` } });
      }
    }
    if (victims.length) result.created = d.register({ replacementKind: "rearm", victims, nowMs }).length;
    for (const id of changed) d.mark(id);
    if (changed.size || victims.length) { d.notify(); persist(nowMs); }
    protectedLocal = localClaims; reviewedState = state;
    nextReviewAtMs = nowMs + REVIEW_MS;
    return result;
  }
  function availableForDemand(demand, typeID, available) {
    if (!demand.miningRefit) return available;
    // A missing-only bill must not stage pre-existing modules already counted
    // towards these pilots' fits. A cold/refused review waits. Normal lost-ship
    // requests retain their existing priority and stock rules.
    if (reviewedState !== d.state()) return 0;
    const factionID = d.employer(demand.corporationID)?.factionID;
    return Math.max(0, available - (protectedLocal.get(key(factionID, demand.stationID, typeID)) || 0));
  }
  return { review, availableForDemand };
}

module.exports = { recordMiningRefitNeed, createMiningRefitRequests, REVIEW_MS };
