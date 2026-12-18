"use strict";

const { fitActor, difference } = require("./multiRoleMiningFits");

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../modApi").livingSimClock.simNow();
const copy = value => JSON.parse(JSON.stringify(value));
const fail = errorMsg => ({ success: false, errorMsg });

// Event-driven, at an actual home berth. A saved intent owns all crew tokens
// until both stock and actor projections agree; neither a stock reply nor an
// in-memory fit change alone permits departure. No new hull or item is granted.
function createMiningRefits(d) {
  function candidates(actors, family) {
    const rows = [];
    for (const actor of actors) {
      const next = fitActor(actor, family);
      if (!next) return fail(`NO_${family.toUpperCase()}_HARVESTING_CAPABILITY`);
      if (family !== "ore" && Number(next.shipTypeID) !== Number(actor.shipTypeID)) return fail("MINING_TIER_HULL_NOT_SUPPLIED");
      if (actor.primaryDoctrineID || actor.fetch || actor.pendingIceDestruction || actor.gasCargoReceipt ||
          actor.retirementOperationID || Number(actor.liveEntityID) > 0) return fail("MINING_REFIT_CUSTODY_BUSY");
      const fit = d.resolveFit(next);
      if (!fit || d.skillTierAllowed?.(actor, next) === false) return fail("MINING_REFIT_FIT_NOT_LEGAL");
      rows.push({ actor, next, fit });
    }
    return { success: true, rows };
  }

  function available(ledger, actor, stationID, typeID, scope) {
    if (ledger.factionResources) return ledger.factionResources.available(Number(actor.factionID), typeID, stationID);
    const id = String(actor.corporationID);
    if (!scope.has(id)) scope.set(id, ledger.deployments.get(actor.corporationID));
    return Number(scope.get(id).bases?.[stationID]?.[typeID] || 0);
  }

  function check(actors, stationID, family, nowMs = simNow()) {
    if (!actors.length || !(stationID > 0)) return fail("MINING_REFIT_HOME_REQUIRED");
    const selected = candidates(actors, family);
    if (!selected.success) return selected;
    const ledger = d.ledger(), needs = new Map(), scope = new Map();
    for (const row of selected.rows) {
      const { actor, next, fit } = row;
      // A replacement boards at its frozen clone home even if its employer
      // moved the pilot's future home after the loss.
      const boarding = d.isBoarding?.(actor) === true;
      const home = boarding ? actor.capsuleerRecovery.homeStationID : actor.homeStationID;
      if (Number(home) !== Number(stationID) || Number(actor.stockLocationStationID || stationID) !== Number(stationID)) {
        return fail("MINING_REFIT_HOME_REQUIRED");
      }
      if (actor.capsuleerRecovery && !boarding) return fail("MINING_REFIT_CUSTODY_BUSY");
      const issue = actor.stockReservationID && ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
      if (!issue || issue.status !== "issued" || issue.actorID !== actor.actorID || Number(issue.shipTypeID) !== Number(actor.shipTypeID)) {
        return fail("MINING_REFIT_ISSUED_FIT_REQUIRED");
      }
      if (d.healthy?.(actor) === false) return fail("MINING_REFIT_REPAIR_OR_REARM_REQUIRED");
      for (const item of difference(fit.items, issue.items)) {
        const owner = ledger.factionResources ? Number(actor.factionID) : Number(actor.corporationID);
        const id = `${owner}:${item.typeID}`;
        const old = needs.get(id);
        needs.set(id, { actor, typeID: item.typeID, quantity: (old?.quantity || 0) + item.quantity });
      }
      row.issue = issue;
      row.changed = next.doctrineID !== actor.doctrineID;
    }
    for (const need of needs.values()) {
      if (available(ledger, need.actor, stationID, need.typeID, scope) < need.quantity) {
        d.noteMissing?.(selected.rows, stationID, family, nowMs);
        return fail(family === "ice" ? "ICE_KIT_NOT_IN_STOCK" : family === "gas" ? "GAS_KIT_NOT_IN_STOCK" : "MINING_ORE_FIT_NOT_IN_STOCK");
      }
    }
    return { ...selected, refitRequired: selected.rows.some(row => row.changed) };
  }

  function applyIntent(holder, nowMs) {
    const intent = holder.miningRefitIntent;
    if (!intent) return { success: true, changed: false };
    // W89 (R31 N1): a retained in-memory intent must be durable before any
    // replay can move stock; a crash before the exchange then replays it once.
    if (d.checkpoint(nowMs) !== true) return fail("MINING_REFIT_INTENT_PENDING");
    if (intent.rows.some(row => {
      const actor = d.actor(row.actorID);
      return !actor || Number(actor.corporationID) !== row.corporationID ||
        ![row.oldToken, row.newToken].includes(actor.stockReservationID);
    })) return fail("MINING_REFIT_PILOT_IDENTITY_CHANGED");
    const ledger = d.ledger();
    try {
      const run = () => ledger.deployments.batch(() => {
        // Return all held packages first. Reserving the same packages then nets
        // the hull, tank, drones and shared modules to zero. The transaction
        // rolls every member back if even the last member cannot reserve.
        for (const row of intent.rows) {
          const result = ledger.deployments.returnFit({ corporationID: row.corporationID,
            token: row.oldToken, actorID: row.actorID, stationID: intent.stationID,
            remainingItems: row.oldItems, operationID: intent.id, flightID: intent.flightID, nowMs });
          if (!result.success) throw Error(result.errorMsg);
        }
        for (const row of intent.rows) {
          const details = { corporationID: row.corporationID, actorID: row.actorID,
            stationID: intent.stationID, shipTypeID: row.next.shipTypeID,
            token: row.newToken, items: row.items, skillTier: row.skillTier, nowMs };
          const reserved = ledger.deployments.reserve(details);
          if (!reserved.success) throw Error(reserved.errorMsg);
          const issued = ledger.deployments.issue(details);
          if (!issued.success) throw Error(issued.errorMsg);
        }
      });
      if (ledger.factionResources) ledger.factionResources.transaction(run); else run();
    } catch (error) {
      return fail(error.message || "MINING_REFIT_STOCK_PENDING");
    }
    for (const row of intent.rows) {
      const actor = d.actor(row.actorID);
      if (!actor || Number(actor.corporationID) !== row.corporationID) return fail("MINING_REFIT_PILOT_IDENTITY_CHANGED");
      Object.assign(actor, copy(row.next), { miningFitRole: intent.family, stockReservationID: row.newToken,
        stockGeneration: row.generation, stockBaseStationID: intent.stationID,
        stockLocationStationID: intent.stationID, stockDrawn: true, awaitingStockShipTypeID: 0,
        shipCondition: null, shipEquipment: null, remainingDroneBay: null, repairReadyAtMs: 0 });
      delete actor.miningRefitNeed;
      d.markActor(actor);
      d.notifyFit?.(actor);
    }
    if (intent.flightID) {
      const flight = d.flight?.(intent.flightID);
      if (flight) {
        flight.miningFitRole = intent.family;
        flight.miningRefitBlocker = null;
        delete flight.journeyHullState;
        d.refreshWork?.(flight, intent.family);
        d.markFlight(flight);
      }
    }
    // Persist the new projections with the intent still present. Clearing an
    // intent before this fence would orphan the new issues on the next boot.
    if (d.checkpoint(nowMs) !== true) return fail("MINING_REFIT_PROJECTION_PENDING");
    delete holder.miningRefitIntent;
    if (holder.actorID) d.markActor(holder); else d.markFlight(holder);
    if (d.checkpoint(nowMs) !== true) {
      holder.miningRefitIntent = intent;
      if (holder.actorID) d.markActor(holder); else d.markFlight(holder);
      return fail("MINING_REFIT_COMPLETION_PENDING");
    }
    return { success: true, changed: true };
  }

  function refit(holder, actors, stationID, family, nowMs, flightID = "") {
    if (holder.miningRefitIntent) {
      const replay = applyIntent(holder, nowMs);
      if (!replay.success) return replay;
    }
    const ready = check(actors, stationID, family, nowMs);
    if (!ready.success || !ready.refitRequired) return ready;
    const rows = ready.rows.filter(row => row.changed).map(({ actor, next, fit, issue }) => {
      const generation = (Number(actor.stockGeneration) || 0) + 1;
      return { actorID: actor.actorID, corporationID: Number(actor.corporationID), generation,
        skillTier: actor.skillTier, oldToken: actor.stockReservationID, oldItems: issue.items,
        newToken: `${actor.actorID}:${generation}:${next.doctrineID}`, items: fit.items,
        next: copy(actor.miningFits[family]) };
    });
    holder.miningRefitIntent = { revision: 1, family, stationID, flightID, rows,
      id: `mining-refit:${rows.map(row => row.newToken).join("|")}` };
    if (holder.actorID) d.markActor(holder); else d.markFlight(holder);
    if (d.checkpoint(nowMs) !== true) return fail("MINING_REFIT_INTENT_PENDING");
    return applyIntent(holder, nowMs);
  }

  function refitWing(flight, family, nowMs = simNow(), ownerID = "") {
    if (flight.miningRefitIntent) {
      const replay = applyIntent(flight, nowMs);
      if (!replay.success) return replay;
    }
    if (flight.family !== "miner" || flight.phase !== "docked" || flight.materialized ||
        flight.missionID && flight.missionID !== ownerID || flight.missionJourney || flight.knownSpaceIceExpedition ||
        flight.gasExpedition && !["complete", "failed", "lost", "cancelled"].includes(flight.gasExpedition.status) ||
        flight.lowsecExpedition && !["complete", "failed", "lost", "cancelled"].includes(flight.lowsecExpedition.status) ||
        d.holdUnits?.(flight) > 0) return fail("MINING_REFIT_WING_NOT_AT_HOME");
    const stationID = d.berth(flight);
    return refit(flight, d.actors(flight), stationID, family, nowMs, flight.flightID);
  }
  function refitPilot(actor, stationID, family, nowMs) {
    return refit(actor, [actor], stationID, family, nowMs);
  }
  return { check, refitWing, refitPilot, applyIntent };
}

module.exports = { createMiningRefits };
