"use strict";
const { settleAbandonedHop } = require("./miningHopSettlement");

const terminalDeposit = status => ["delivered", "credited", "empty", "lost"].includes(status);
function routeForCurrentSite(route, flight) {
  const manifest = flight?.miningManifest;
  // An ore anomaly has no belt baseline to seed: its rocks live in the site ledger. Every other
  // site (lowsec expedition sites included) keeps the route's own setting, as before.
  const merged = (site) => ({ ...route, ...site, station: route.station, stationID: route.stationID,
    yieldTypeIDs: route.yieldTypeIDs, seedBaselines: site.oreAnomaly === true ? false : route.seedBaselines });
  if (route && manifest?.currentSite && !manifest.depositedAtMs && !terminalDeposit(manifest.depositStatus)) {
    return merged(manifest.currentSite);
  }
  // Ore anomalies: a trip planned at the dock but not started (no manifest yet) already
  // aims at its reserved anomaly, so the undock warp and travel estimate go to the right place.
  const reserved = flight?.miningBeltReservation;
  if (route && reserved?.site && reserved.routeID === route.routeID &&
      (!manifest || manifest.depositedAtMs || terminalDeposit(manifest.depositStatus))) {
    return merged(reserved.site);
  }
  return route;
}

// Persist only the current destination, not a growing list of visited sites or
// surveyed rocks. The quantity ledger and cumulative manifest own ore custody.
function savedSite(site) {
  const result = {};
  for (const key of ["systemID", "siteID", "anchorID", "dutyAnchorID", "beltID", "instanceID",
    "rotationIndex", "generation", "generatedResourceSite", "oreAnomaly", "resourceFamily", "kind",
    "entityIDs", "position", "dutyAnchor", "typeID"]) {
    if (site[key] !== undefined) result[key] = structuredClone(site[key]);
  }
  return result;
}
function distanceSquared(a, b) {
  return ["x", "y", "z"].reduce((sum, axis) => sum +
    ((Number(a?.[axis]) || 0) - (Number(b?.[axis]) || 0)) ** 2, 0);
}

function createMiningSiteContinuation(d) {
  // b30 item 1 step 0 (measure only): names the parts of a site hop in the tick profile.
  const profile = d.profile || ((_label, run) => run());
  function resume(flight, nowMs) {
    const pending = flight.miningSiteTransition;
    if (!pending) return false;
    if (d.expired?.(flight, nowMs)) {
      settleAbandonedHop(flight, nowMs); // the timed-out hop must not leave the record reopened
      delete flight.miningSiteTransition;
      delete flight.miningManifest?.siteTravelPending;
      d.search?.clear(flight);
      d.mark(flight);
      return false; // Let the existing trip owner enforce its original deadline.
    }
    if (nowMs < (pending.retryAtMs || 0)) return true;
    const fenced = d.checkpoint(nowMs, flight);
    if (fenced !== true) {
      // A deferred fence names its next slot; a failed one backs off.
      const slot = Number(fenced && fenced.retryAtMs);
      pending.retryAtMs = slot > nowMs ? slot : nowMs + 15_000;
      d.mark(flight);
      return true;
    }
    // The saved phase/order already describes the new destination. Physical
    // travel starts only after that destination and the settled holds are durable.
    if (pending.moving && d.travel(flight, pending, nowMs) === false) {
      pending.retryAtMs = nowMs + 15_000;
      d.mark(flight);
      return true;
    }
    delete flight.miningSiteTransition;
    d.mark(flight);
    return true;
  }

  function continueMining(flight, route, nowMs) {
    if (flight.family !== "miner" || !flight.miningManifest) return false;
    if (flight.miningSiteTransition) return resume(flight, nowMs);
    if (d.expired?.(flight, nowMs)) {
      d.search?.clear(flight);
      return false;
    }
    const manifest = flight.miningManifest;
    let previous = { ...routeForCurrentSite(route, flight),
      dutyAnchorID: manifest.beltID || route.dutyAnchorID };
    return d.dispatch.use(pass => {
      const work = d.work?.(flight, route, pass);
      if (!d.hasRoom(flight, route, pass, work)) {
        d.search?.clear(flight);
        return false;
      }
      previous = d.locate ? d.locate(previous, pass) : previous;
      const current = d.current(flight, previous, nowMs);
      let next = previous;
      if (!d.canWork(flight, current, route, pass, work)) {
        // Mining changed this system's quantities during this same pass. Other
        // systems keep their compact survey, and no other wing is revisited.
        pass.invalidate(previous.systemID);
        const candidates = profile("livingUniverse.miningSite.candidates", () => d.candidates(flight, previous, nowMs, pass))
          .filter(site => Number(site.systemID) === Number(previous.systemID) &&
            pass.key(site, flight) !== pass.key(previous, flight) && pass.canUse(site, flight))
          .sort((a, b) => distanceSquared(previous.position || previous.dutyAnchor?.position, a.position) -
            distanceSquared(previous.position || previous.dutyAnchor?.position, b.position) ||
            Number(a.dutyAnchorID || a.siteID || a.anchorID) - Number(b.dutyAnchorID || b.siteID || b.anchorID));
        next = profile("livingUniverse.miningSite.nearby", () =>
          candidates.find(site => d.canWork(flight, d.survey(site, nowMs, pass), route, pass, work)));
        if (!next && d.search) {
          const found = profile("livingUniverse.miningSite.search", () => d.search.find(flight, previous, route, nowMs, pass,
            site => d.canWork(flight, d.survey(site, nowMs, pass), route, pass, work)));
          if (found.pending) {
            flight.nextTransitionAtMs = nowMs + 1000;
            d.mark(flight);
            return true; // Stay at the depleted anchor, with cargo and escort.
          }
          next = found.site;
        }
        if (!next) return false; // Existing owner chooses its partial-load return.
        d.search?.clear(flight);
        if (profile("livingUniverse.miningSite.seed", () => d.seed(next, nowMs)) === false) return false;
        d.stop(flight, previous);
        if (!pass.transfer(flight, previous, next)) return false;
      }
      const moving = next !== previous;
      if (!moving) d.search?.clear(flight);
      manifest.currentSite = savedSite(next);
      manifest.systemID = Number(next.systemID);
      manifest.beltID = Number(next.dutyAnchorID || next.siteID || next.anchorID);
      manifest.completedAtMs = 0;
      manifest.depositStatus = null;
      manifest.lastError = null;
      delete manifest.simulatedDurationMs;
      manifest.virtualCheckpointAtMs = nowMs;
      if (moving) {
        manifest.siteSequence = (Number(manifest.siteSequence) || 0) + 1;
        manifest.siteTravelPending = true;
      }
      flight.miningSiteTransition = {
        moving, previous: savedSite(previous), site: savedSite(next), atMs: nowMs,
      };
      profile("livingUniverse.miningSite.prepare", () => d.prepare(flight, next, previous, nowMs, moving));
      d.mark(flight);
      return profile("livingUniverse.miningSite.resume", () => resume(flight, nowMs));
    });
  }
  return { continueMining, resume };
}

// Between sites, finish only work belonging to the old rocks and this wing's
// bursts. Combat locks/effects remain under the existing player-presence owner.
function releaseMiningSiteWork(d) {
  if (!d.scene) return;
  const quiet = { notifySelf: false, notifyTarget: false, reason: null };
  for (const entity of d.entities) {
    for (const effect of [...(entity.activeModuleEffects?.values() || [])]) {
      if ((d.isMiningEffect(effect) && d.isOldRock(Number(effect.targetID))) || effect.commandBurstEffect === true)
        d.port.deactivateGenericModule(entity, effect.moduleID, { reason: "mining_site_departure", deferUntilCycle: false });
    }
    for (const targetID of d.scene.getTargetsForEntity(entity) || []) {
      if (d.isOldRock(Number(targetID))) d.scene.removeLockedTarget(entity, targetID, quiet);
    }
    for (const lock of d.scene.getSortedPendingTargetLocks(entity) || []) {
      if (d.isOldRock(Number(lock.targetID))) d.scene.cancelPendingTargetLock(entity, lock.targetID, quiet);
    }
  }
}

module.exports = { createMiningSiteContinuation, routeForCurrentSite, releaseMiningSiteWork };
