"use strict";
const path = require("path");
const corridors = require(path.join(__dirname, "livingLowsecCorridors"));
const empire = require(path.join(__dirname, "livingEmpireTerritory"));
const reach = require(path.join(__dirname, "territoryReach"));
const { routeEntersBlocked } = require("../../../_secondary/livingIncursionAvoid");

// Plans are keyed by faction x home x target x reach, so the key space grows with
// the map. Each world keeps the most recent MAX_CACHED_PLANS answers (a null answer
// is a real, cached "not permitted"); the oldest is dropped to admit a new one.
const MAX_CACHED_PLANS = 4096;
const MAX_CACHED_REACHES = 64;
const cached = new WeakMap();
function createPlanIndex(derive, limit = MAX_CACHED_PLANS) {
  const index = new Map();
  return {
    get(key, ...args) {
      if (index.has(key)) return index.get(key);
      const found = derive(...args);
      if (index.size >= limit) index.delete(index.keys().next().value);
      index.set(key, found);
      return found;
    },
    size: () => index.size,
  };
}
// anyTarget (b25 draft B, police responses only): the target need not be on an own corridor.
function plan(world, factionID, home, target, maximum = 32, typeID = 0, anyTarget = false) {
  maximum = Math.min(32, Math.max(0, Number(maximum) || 32));
  const moon = Boolean(require("../../../_secondary/moonBeltPolicy").ore(typeID));
  if (!cached.has(world)) {
    const trees = createPlanIndex((...args) => deriveReach(world, ...args), MAX_CACHED_REACHES);
    cached.set(world, createPlanIndex((...args) => derivePlan(world, trees, ...args)));
  }
  const key = `${factionID}:${home}:${target}:${maximum}:${moon}${anyTarget === true ? ":any" : ""}`;
  const found = cached.get(world).get(key, factionID, home, target, maximum, moon, anyTarget === true);
  return found ? [...found] : null;
}
// #510: plan() for a pick that must not choose a live Incursion system (an expedition target or a request's road).
// The cached answer is unchanged (it is not keyed on the blocked set); a road that enters an Incursion system is
// dropped here, so the pick moves on instead of being refused by journeys.assign and retried. Police responses keep
// calling plan() itself: they still go to a player in need. Switch off / no Incursion: identical to plan().
function planAvoidingIncursion(...args) {
  const found = plan(...args);
  return found && !routeEntersBlocked(found) ? found : null;
}
function derivePlan(world, trees, factionID, home, target, maximum, moon = false, anyTarget = false) {
  const authority = corridors.forWorld(world);
  if (!empire.forWorld(world).permits(factionID, home) || (!moon && !anyTarget &&
      !authority.corridorsFor(target).some(c => c.entries.some(e => e.factionID === factionID)))) return null;
  const found = trees.get(`${factionID}:${home}:${maximum}:${moon}`, factionID, home, maximum, moon);
  return found.has(target) ? reach.pathTo(found, target) : null;
}
function deriveReach(world, factionID, home, maximum, moon) {
  const authority = corridors.forWorld(world), rights = empire.forWorld(world);
  const allowed = id => !corridors.isExcludedSystem(world.getSolarSystemByID(id)) &&
    (authority.classify(id) === "highsec" ? rights.permits(factionID, id)
      : authority.classify(id) === "lowsec" || (moon && authority.classify(id) === "nullsec"));
  return reach.reach(authority.graph, [home], allowed, maximum);
}

function owned(flight) {
  const operation = flight?.lowsecExpedition;
  return operation && !["complete", "lost"].includes(operation.status) &&
    !(operation.empireRequest && operation.status === "cancelled") &&
    (!flight.missionJourney || flight.missionJourney.ownerID === operation.ownerID ||
      operation.empireRequest && operation.status === "rendezvous" && flight.missionJourney.kind === "security_standby" &&
      flight.missionJourney.ownerID === operation.rendezvousHandoffOwnerID) ? operation : null;
}

function route(flight, source, target) {
  const operation = owned(flight);
  if (!operation) return null;
  // Once the wing has saved a hop, its saved site legs own the journey; the meeting road only governs
  // form-up and the escort's own way home.
  const hopped = operation.miningSiteRoutes && !operation.escortHomebound && !["rendezvous", "forming"].includes(operation.status);
  if (operation.empireRequest && operation.rendezvousSystemIDs && !hopped) return require("../../../_secondary/empireMiningRendezvous")
    .route(operation, Number(source), Number(target));
  if (operation.miningSiteRoutes) return require("../../../_secondary/miningSitePermissions")
    .savedMiningSiteRoute(operation, Number(source), Number(target));
  if (operation.rendezvousSystemIDs) return require("../../../_secondary/pirateMiningRendezvous")
    .route(operation, Number(source), Number(target));
  const a = operation.systemIDs.indexOf(Number(source)), b = operation.systemIDs.indexOf(Number(target));
  if (a < 0 || b < 0) return null;
  return a <= b ? operation.systemIDs.slice(a, b + 1) : operation.systemIDs.slice(b, a + 1).reverse();
}

function permits(flight, systemIDs, world) {
  // A completed escort is available in native standby at the VIP's home.
  // Authorize that stationary row without retaining the old trip's routing
  // authority for a subsequent owner.
  if (require("../../../_secondary/empireMiningRendezvous").standby(flight))
    return Array.isArray(systemIDs) && systemIDs.length === 1 && systemIDs[0] === Number(flight.currentSystemID);
  const operation = owned(flight);
  if (!operation || !Array.isArray(systemIDs) || !systemIDs.length) return false;
  const expected = route(flight, systemIDs[0], systemIDs.at(-1));
  const authority = corridors.forWorld(world);
  return expected?.length === systemIDs.length && systemIDs.every((id, i) => id === expected[i] &&
    (i === 0 || authority.graph.get(systemIDs[i - 1])?.includes(id)));
}

module.exports = { plan, planAvoidingIncursion, owned, route, permits, MAX_CACHED_PLANS, MAX_CACHED_REACHES, _testing: { createPlanIndex } };
