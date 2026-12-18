"use strict";
const { ordinaryOrderBlocker } = require("../../../_secondary/miningMissions/miningOrderOwnership");
const { isPirateIceRequest } = require("../../../_secondary/miningMissions/pirateIceTrip");

function text(value, maximum = 160) {
  return String(value === undefined || value === null ? "" : value)
    .trim()
    .slice(0, maximum);
}

function positive(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function createKnownSpaceIceEligibility(d = {}) {
  const family = d.resourceFamily || "ice";
  const operationKey = family === "gas" ? "gasExpedition" : "knownSpaceIceExpedition";
  const code = value => family === "ice" ? value : value.replaceAll("ICE", "GAS");
  const state = () => d.state && d.state();

  // Can this actor's hull and fit harvest ice at all? The answer depends only on
  // hull, fit and pilot skills, and building the yield snapshots is the expensive
  // part, so a scope shared across one listing builds it once per distinct
  // hull+fit+skills rather than once per miner. The scope dies with the listing,
  // so nothing is retained between planning calls.
  function iceCapable(actor, scope) {
    const profile = d.profile?.(actor.profileID) || {};
    const loadout = d.loadout?.(profile.loadoutID) || {};
    const shipTypeID = d.shipTypeID?.(actor) || positive(actor.shipTypeID, positive(profile.shipTypeID, 0));
    const skillMap = d.skillMap?.(actor) || new Map();
    const droneBay = actor.droneBay || loadout.droneBay;
    let key = null;
    if (scope) {
      key = JSON.stringify([
        shipTypeID, profile.loadoutID || null, loadout.modules, droneBay,
        [...skillMap.entries()].sort((left, right) => Number(left[0]) - Number(right[0])),
      ]);
      if (scope.has(key)) return scope.get(key);
    }
    const snapshots = d.buildSnapshots?.({
      shipTypeID, modules: loadout.modules, droneBay, skillMap, resourceFamily: family,
    });
    const capable = Array.isArray(snapshots) && snapshots.length > 0;
    if (scope) scope.set(key, capable);
    return capable;
  }

  function qualify(flight, request = {}, scope = null) {
    if (!flight || flight.family !== "miner") {
      return { success: false, errorMsg: "MINER_FLIGHT_NOT_FOUND" };
    }
    const ownerID = text(request.ownerID || request.missionID, 120);
    const activeOperation = flight[operationKey];
    const assignedToRequest = Boolean(activeOperation && activeOperation.ownerID === ownerID);
    const orderBlocker = ordinaryOrderBlocker(flight, ownerID);
    if (!assignedToRequest && orderBlocker && !(family === "ice" && isPirateIceRequest(flight, request))) {
      return { success: false, errorMsg: orderBlocker };
    }
    if (flight.retirementOperationID && !assignedToRequest) {
      return { success: false, errorMsg: code("ICE_FLEET_RETIRING") };
    }
    if (!assignedToRequest && (
      flight.missionID && text(flight.missionID, 120) !== ownerID ||
      flight.missionJourney ||
      flight[operationKey] || flight.lowsecExpedition && !["complete", "lost", "cancelled"].includes(flight.lowsecExpedition.status) ||
      (family === "gas" ? flight.knownSpaceIceExpedition : flight.gasExpedition)
    )) {
      return { success: false, errorMsg: "MINER_ALREADY_CLAIMED" };
    }
    if (!d.authorizeDestination?.(request, flight)) {
      return { success: false, errorMsg: "DESTINATION_NOT_AUTHORIZED" };
    }
    const actors = d.actors?.(flight) || [];
    const roles = actors.map(actor => text(actor && (actor.role || actor.roleAssignment)).toLowerCase());
    if (actors.length <= 0 || roles.some(role => !["miner", "mining_support"].includes(role)) ||
        !roles.includes("miner")) {
      return { success: false, errorMsg: "MIXED_OR_NON_MINING_FLIGHT" };
    }
    const contractBlocker = d.departureBlocker?.({ flight, actors });
    if (contractBlocker) return { success: false, errorMsg: text(contractBlocker) };
    let refitRequired = false;
    if (actors.some((actor, index) => roles[index] === "miner" && !iceCapable(actor, scope))) {
      if (assignedToRequest || !d.refitReady) return { success: false, errorMsg: code("NO_ICE_HARVESTING_CAPABILITY") };
      const ready = d.refitReady(flight, family);
      if (!ready.success) return { success: false, errorMsg: ready.errorMsg };
      if (ready.rows.some(row => row.actor.role === "miner" && !iceCapable(row.next, scope))) {
        return { success: false, errorMsg: code("NO_ICE_HARVESTING_CAPABILITY") };
      }
      refitRequired = ready.refitRequired;
    }
    if (!assignedToRequest && d.supplied && !d.supplied(flight)) {
      return { success: false, errorMsg: code("ICE_FLEET_NOT_SUPPLIED") };
    }
    return refitRequired ? { success: true, refitRequired: true } : { success: true };
  }

  function list(request = {}) {
    const fleets = [];
    const rejections = [];
    const capabilityScope = new Map();
    for (const flight of Object.values(state()?.flights || {})) {
      if (!flight || flight.family !== "miner") continue;
      // Foreign wings cannot supply this faction's order. Their berth refusal
      // says nothing about whether its own miners are busy or denied access.
      if (family === "ice" && positive(request.factionID) && positive(flight.homeFactionID) &&
          positive(flight.homeFactionID) !== positive(request.factionID)) continue;
      let reason = null;
      if (flight.retirementOperationID) {
        reason = code("ICE_FLEET_RETIRING");
      } else if (flight.phase !== "docked" || flight.materialized === true ||
          flight.missionID || flight.missionJourney || flight[operationKey] ||
          flight.lowsecExpedition && !["complete", "lost", "cancelled"].includes(flight.lowsecExpedition.status) ||
          (family === "gas" ? flight.knownSpaceIceExpedition : flight.gasExpedition) ||
          positive(d.holdUnits?.(flight), 0) > 0) {
        reason = code("ICE_FLEET_NOT_AVAILABLE");
      } else {
        const qualified = qualify(flight, request, capabilityScope);
        if (!qualified.success) reason = qualified.errorMsg;
      }
      if (reason) {
        rejections.push({ flightID: flight.flightID, reason });
        continue;
      }
      fleets.push({
        flightID: flight.flightID,
        systemID: positive(flight.currentSystemID, 0),
        corporationID: positive(flight.homeCorporationID, 0),
        factionID: positive(flight.homeFactionID, 0),
        operationalBaseStationID: positive(flight.operationalBaseStationID, 0),
      });
    }
    fleets.sort((left, right) => text(left.flightID).localeCompare(text(right.flightID)));
    rejections.sort((left, right) => text(left.flightID).localeCompare(text(right.flightID)));
    return { fleets, rejections };
  }

  return { qualify, list };
}

module.exports = { createKnownSpaceIceEligibility };
