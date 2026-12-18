"use strict";

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../modApi").livingSimClock.simNow();

function gasField(site) {
  return { ...site, rotationIndex: site.generation, anchorID: site.siteID,
    resourceFamily: "gas", knownSpace: true,
    members: site.clouds.map(cloud => ({ entityID: Number(cloud.cloudID), yieldTypeID: cloud.typeID,
      remainingQuantity: cloud.remainingQuantity, unitVolume: cloud.unitVolumeM3 })),
    resourceTypeIDs: [...new Set(site.clouds.map(cloud => cloud.typeID))] };
}

// Composition uses the existing finite expedition/travel/recovery owner. The
// active index is rebuilt once on load; ordinary ticks visit only gas trips.
function createGasHarvesting(d) {
  let indexedState, nextDispatchAtMs = 0, clock = simNow();
  const active = new Set();
  function flights() {
    const state = d.state();
    if (state !== indexedState) {
      indexedState = state; active.clear();
      for (const flight of Object.values(state?.flights || {})) if (flight.gasExpedition) active.add(flight.flightID);
    }
    return [...active].map(id => state?.flights?.[id]).filter(Boolean);
  }
  const core = d.createExpeditions({ ...d.ports, state: d.state, resourceFamily: "gas", flights,
    candidateSystems: () => d.systems(), ensureSystem: () => ({ success: true }),
    listFields: id => d.sites.findGasSites(id).filter(site =>
      !(Number(site.expiresAtMs) > 0 && Number(site.expiresAtMs) <= clock)).map(gasField),
    fieldBlocker: field => !field ? "GAS_SITE_GENERATION_CHANGED"
      : field.defendersPresent ? "GAS_SITE_DEFENDERS_ACTIVE" : null });
  function plan(request) { clock = Number(request.nowMs) || simNow(); return core.plan(request); }
  function claim(request) {
    clock = Number(request.nowMs) || simNow();
    const result = core.claim(request);
    const id = request.gasPlan?.flightID;
    if (d.state()?.flights?.[id]?.gasExpedition) active.add(id);
    return result;
  }
  function dispatch(now) {
    if (now < nextDispatchAtMs || d.enabled?.() === false) return;
    nextDispatchAtMs = now + 60_000;
    const demands = d.shortfalls();
    if (!demands.length) return;
    // Hold and request identity survives choosing another wing or a site
    // rotation. A death cannot evade its hour by manufacturing another task ID.
    const busy = new Set(flights().map(f => f.gasExpedition?.ownerID));
    let launched = 0;
    for (const demand of demands.slice(0, 16)) {
      if (launched >= 2) break;
      const missionID = `gas-demand:${demand.factionID}:${demand.stationID}:${demand.typeID}`;
      if (busy.has(missionID) || d.held?.(`gas:${missionID}`)) continue;
      const request = { ...demand, missionID, destinationStationID: demand.stationID,
        requestedUnits: Math.max(1, Math.min(demand.requestedUnits,
          Math.floor(6000 / Math.max(0.000001, d.volume(demand.typeID))))), nowMs: now, resourceFamily: "gas" };
      const selected = plan(request);
      if (!selected.success) { d.blocker?.(demand, selected.errorMsg); continue; }
      const result = claim({ ...request, gasPlan: selected.data, gasClaim: selected.data.claim });
      if (result.success) { busy.add(missionID); launched++; }
      else d.blocker?.(demand, result.errorMsg);
    }
  }
  function tick(now) {
    clock = now;
    // Calls made before startup simply have no active index yet.
    flights(); core.tick(now);
    for (const flight of flights()) {
      const operation = flight.gasExpedition;
      if (!operation) { active.delete(flight.flightID); continue; }
      if (!["complete", "failed", "lost", "cancelled"].includes(operation.status) || flight.missionJourney) continue;
      const report = core.report(flight.flightID)?.data;
      if (report?.custodyPending) continue;
      if (core.release(flight.flightID, operation.ownerID, now) === true) {
        active.delete(flight.flightID); d.finished?.(flight, now);
      }
    }
    dispatch(now);
  }
  return { plan, claim, tick, release: core.release, report: core.report, currentField: core.currentField };
}

module.exports = { createGasHarvesting, gasField };
