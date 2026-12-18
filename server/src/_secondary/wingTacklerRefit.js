"use strict";

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../modApi").livingSimClock.simNow();

// Owner, 28 Oct 2026 (fights-tackle-refit): an existing world's wings were
// issued their fits before the wing tackler existed, so they tackle with the
// rung's disruptor. At boot -- and for a wing away from home then, the first
// time it is docked at its base -- the wing's tackler pilot (the smallest hull,
// first on a tie: the pick the population ladder makes) is refit to its rung's
// `_tackler` fit, if its faction has the scram (and the web the variant adds)
// in stock at that base. Otherwise it keeps the fit it has. A role pack's or
// coverage wing's Merlin becomes its tackle Merlin the same way (coordinator,
// 28 Oct), in a wing of more than one hull, as a fresh world flies them.
//
// Nothing is granted. The old fit goes back to the base's stock and the variant
// is reserved and issued from it, in one ledger transaction, so the hull, tank
// and guns net to zero and the replaced disruptor sits on the shelf. A saved
// intent owns both tokens until the pilot's projection agrees, as the mining
// refit's does (multiRoleMiningRefits.js); a crash between the ledger and the
// actor save is finished from the ledger at the next boot.

const { isPending } = require("./persistencePending");
const copy = value => JSON.parse(JSON.stringify(value));
const fail = reason => ({ status: "unchanged", reason });

function difference(left, right) {
  const other = new Map((right || []).map(item => [Number(item.typeID), Number(item.quantity)]));
  return (left || []).map(item => ({ typeID: Number(item.typeID),
    quantity: Math.max(0, Number(item.quantity) - (other.get(Number(item.typeID)) || 0)) })).filter(item => item.quantity > 0);
}
const sameItems = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);

function createWingTacklerRefit(d) {
  // `d.variants()`: every tackler fit with the fit it replaces in `tacklerOf`:
  // the ladder rungs' `_tackler` variants and the role packs' tackle Merlins.
  let variantByRung = null, variantIDs = null;
  function variantFor(doctrineID) {
    variantByRung ||= new Map(d.variants().map(variant => [String(variant.tacklerOf), variant]));
    return variantByRung.get(String(doctrineID || "")) || null;
  }
  const isVariant = actor => {
    variantIDs ||= new Set(d.variants().map(variant => String(variant.doctrineID)));
    return variantIDs.has(String(actor && actor.doctrineID || ""));
  };
  // Flights settled for this process: refit, nothing to do, or no stock. A wing
  // whose pilot is away or busy is tried again the next time it is docked.
  const settled = new Set();

  // The wing's tackler among pilots already flying an issued rung fit; null when
  // the wing already has one, or has no rung that carries a tackler variant.
  function pick(flight) {
    const actors = d.actors(flight);
    if (actors.some(isVariant)) return null;
    let best = null;
    for (const actor of actors) {
      const variant = actor && variantFor(actor.doctrineID);
      if (!variant || actor.primaryDoctrineID || actor.stockDrawn !== true || !actor.stockReservationID ||
          actors.length < Number(variant.minWing || 1)) continue;
      const mass = d.hullMass(actor.shipTypeID);
      if (!best || mass < best.mass) best = { actor, mass };
    }
    return best ? best.actor : null;
  }

  // As the mining refit reads it: the faction's shelf, else the corporation's row.
  function available(ledger, actor, stationID, typeID) {
    if (ledger.factionResources) {
      return Number(ledger.factionResources.available(Number(actor.factionID), typeID, stationID) || 0);
    }
    return Number(ledger.deployments.get(actor.corporationID).bases?.[stationID]?.[typeID] || 0);
  }

  function checkpoint(nowMs) {
    try { return d.checkpoint(nowMs) === true; } catch (_error) { return false; }
  }

  function project(actor, intent, nowMs) {
    const variant = d.variants().find(entry => entry.doctrineID === intent.doctrineID);
    if (!variant) return fail("TACKLER_VARIANT_MISSING");
    d.assignDoctrine(actor, variant, { profileID: intent.profileID, fallbackDoctrineID: d.fallbackDoctrineID(variant.doctrineID) });
    Object.assign(actor, { stockReservationID: intent.newToken, stockGeneration: intent.generation,
      stockBaseStationID: intent.stationID, stockDrawn: true, awaitingStockShipTypeID: 0,
      shipCondition: null, shipEquipment: null, remainingDroneBay: null, launchedDroneTypes: {} });
    d.markActor(actor);
    d.notifyFit?.(actor);
    // Save the new projection with the intent still present; clearing it first
    // would leave the new issue to the orphan return at the next boot.
    if (!checkpoint(nowMs)) return { status: "pending", reason: "TACKLER_REFIT_PROJECTION_PENDING" };
    delete actor.tacklerRefitIntent;
    d.markActor(actor);
    checkpoint(nowMs);
    d.refit?.(actor, intent);
    return { status: "refit" };
  }

  // Finish or drop a saved intent. Called at boot before orphaned issues are
  // returned, and before any new refit of the same pilot.
  function applyIntent(actor, nowMs) {
    const intent = actor.tacklerRefitIntent;
    if (!intent) return { status: "none" };
    const ledger = d.ledger();
    const old = ledger.deployments.getIssue(intent.corporationID, intent.oldToken);
    const next = ledger.deployments.getIssue(intent.corporationID, intent.newToken);
    const returned = old?.status === "returned" && old.returnSettlement?.operationID === intent.id;
    const issued = next?.status === "issued" && next.actorID === actor.actorID && sameItems(next.items, intent.items);
    if (returned && issued) return project(actor, intent, nowMs);
    if (old?.status === "issued" && !["reserved", "issued"].includes(next?.status) &&
        actor.stockReservationID === intent.oldToken) {
      try {
        const run = () => ledger.deployments.batch(() => {
          const result = ledger.deployments.returnFit({ corporationID: intent.corporationID, token: intent.oldToken,
            actorID: actor.actorID, stationID: intent.stationID, remainingItems: intent.oldItems,
            operationID: intent.id, flightID: actor.flightID, nowMs });
          if (!result.success) throw Error(result.errorMsg);
          const details = { corporationID: intent.corporationID, actorID: actor.actorID, stationID: intent.stationID,
            shipTypeID: intent.shipTypeID, token: intent.newToken, items: intent.items, skillTier: actor.skillTier, nowMs };
          const reserved = ledger.deployments.reserve(details);
          if (!reserved.success) throw Error(reserved.errorMsg || "TACKLER_REFIT_STOCK_UNAVAILABLE");
          const issue = ledger.deployments.issue(details);
          if (!issue.success) throw Error(issue.errorMsg || "TACKLER_REFIT_ISSUE_FAILED");
        });
        if (ledger.factionResources) ledger.factionResources.transaction(run); else run();
      } catch (error) {
        // b31 P3b F2 (R18): a PENDING fence is not a rollback. The batch is committed in the cache (or was refused before
        // staging) and the intent owns both tokens; dropping it would leave the new issue to the orphan return. Keep it:
        // the next call replays through the ledger state above (returned+issued -> project; old issued -> run again).
        if (isPending(error)) return { status: "pending", reason: "TACKLER_REFIT_STOCK_PENDING" };
        // Rolled back whole: the old fit is still issued and the pilot keeps it.
        delete actor.tacklerRefitIntent;
        d.markActor(actor);
        checkpoint(nowMs);
        return fail(error.message || "TACKLER_REFIT_STOCK_UNAVAILABLE");
      }
      return project(actor, intent, nowMs);
    }
    // Custody moved on under another owner (a loss, a retirement): the intent
    // no longer describes this pilot.
    delete actor.tacklerRefitIntent;
    d.markActor(actor);
    checkpoint(nowMs);
    return fail("TACKLER_REFIT_CUSTODY_CHANGED");
  }

  function refitWing(flight, nowMs = simNow()) {
    if (!flight || settled.has(flight.flightID)) return fail("SETTLED");
    if (flight.pirateRole === "scout") { settled.add(flight.flightID); return fail("SCOUT"); }
    const actor = pick(flight);
    if (!actor) { settled.add(flight.flightID); return fail("NO_TACKLER_NEEDED"); }
    if (actor.tacklerRefitIntent) {
      const replay = applyIntent(actor, nowMs);
      if (replay.status === "refit") settled.add(flight.flightID);
      return replay;
    }
    // Never under a flying ship: docked at the base its fit was issued at,
    // repaired and rearmed, with nobody else holding the pilot.
    const ledger = d.ledger();
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    if (!issue || issue.status !== "issued" || issue.actorID !== actor.actorID ||
        Number(issue.shipTypeID) !== Number(actor.shipTypeID)) return fail("ISSUED_FIT_REQUIRED");
    const stationID = Number(issue.stationID);
    if (flight.phase !== "docked" || flight.materialized || Number(actor.liveEntityID) > 0 ||
        Number(d.berth(flight)) !== stationID || d.busy(actor, flight) || d.healthy(actor) !== true) {
      return fail("PILOT_NOT_DOCKED_AT_BASE");
    }
    const variant = variantFor(actor.doctrineID);
    const profileID = d.profileID(variant.doctrineID);
    const fit = profileID && d.resolveFit({ ...actor, doctrineID: variant.doctrineID, profileID });
    if (!fit || Number(fit.shipTypeID || actor.shipTypeID) !== Number(actor.shipTypeID) ||
        d.skillTierAllowed?.(actor, variant) === false) {
      settled.add(flight.flightID);
      return fail("TACKLER_FIT_NOT_FLYABLE");
    }
    // The scram (and the web the variant adds) must already be at this base.
    // The replaced disruptor comes back, so it does not count against it.
    for (const need of difference(fit.items, issue.items)) {
      if (available(ledger, actor, stationID, need.typeID) < need.quantity) {
        settled.add(flight.flightID);
        return fail("TACKLER_MODULES_NOT_IN_STOCK");
      }
    }
    const generation = (Number(actor.stockGeneration) || 0) + 1;
    const newToken = `${actor.actorID}:${generation}:${variant.doctrineID}`;
    actor.tacklerRefitIntent = { revision: 1, id: `tackler-refit:${newToken}`,
      corporationID: Number(actor.corporationID), stationID, shipTypeID: Number(actor.shipTypeID),
      oldToken: actor.stockReservationID, oldItems: copy(issue.items), newToken, generation,
      doctrineID: variant.doctrineID, profileID, items: copy(fit.items) };
    d.markActor(actor);
    if (!checkpoint(nowMs)) {
      delete actor.tacklerRefitIntent;
      d.markActor(actor);
      return { status: "pending", reason: "TACKLER_REFIT_INTENT_PENDING" };
    }
    const outcome = applyIntent(actor, nowMs);
    if (outcome.status !== "pending") settled.add(flight.flightID);
    return outcome;
  }

  // Boot: every wing once. A wing away from home is left for its first docked
  // hold (shouldHoldFlightAwaitingStock).
  function reconcile(state, nowMs = simNow()) {
    const counts = { refit: 0, unchanged: 0, waiting: 0 };
    for (const flight of Object.values(state && state.flights || {})) {
      const outcome = refitWing(flight, nowMs);
      if (outcome.status === "refit") counts.refit += 1;
      else if (settled.has(flight.flightID)) counts.unchanged += 1;
      else counts.waiting += 1;
    }
    return counts;
  }

  return { pick, refitWing, reconcile, applyIntent, settled: id => settled.has(id), reset: () => settled.clear() };
}

module.exports = { createWingTacklerRefit, difference };
