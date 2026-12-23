"use strict";
const { activeMiningOperation } = require("./miningOperation");

// Saved legs are bounded by the existing trip's geography. Keep the previous
// return and the new outward/home legs, rather than accumulating an itinerary.
function savedMiningSiteRoute(operation, source, target) {
  const routes = operation?.miningSiteRoutes;
  if (!routes) return null;
  const graph = new Map();
  for (const leg of [routes.systemIDs || [], routes.homeSystemIDs || [], routes.deliverySystemIDs || [],
    routes.previousHomeSystemIDs || [], operation.rendezvousSystemIDs || [], operation.escortHomeSystemIDs || []]) {
    for (const id of leg) if (!graph.has(id)) graph.set(id, []);
    for (let i = 1; i < leg.length; i++) {
      graph.get(leg[i - 1]).push(leg[i]); graph.get(leg[i]).push(leg[i - 1]);
    }
  }
  if (!graph.has(source) || !graph.has(target)) return null;
  const queue = [source], parents = new Map([[source, null]]);
  for (let i = 0; i < queue.length && !parents.has(target); i++) {
    for (const next of graph.get(queue[i])) if (!parents.has(next)) { parents.set(next, queue[i]); queue.push(next); }
  }
  if (!parents.has(target)) return null;
  const result = [];
  for (let id = target; id != null; id = parents.get(id)) result.push(id);
  return result.reverse();
}

function createMiningSitePermissions(d) {
  function context(flight, route, pass) {
    const active = activeMiningOperation(flight);
    const op = active === flight.lowsecExpedition ? active : null, alternate = op ? null : active;
    const plan = d.territories.forState(d.state()), base = plan.baseFor(flight);
    const factionID = Number(flight.homeFactionID || op?.factionID);
    const authority = d.corridors.forWorld(d.world), graph = authority.graph;
    const home = Number(d.world.getStationByID(op?.homeStationID || flight.operationalBaseStationID || route.stationID)
      ?.solarSystemID || flight.homeSystemID || route.systemID);
    let maximum = Infinity, outwardMaximum = Infinity, delivery, passable, target, key;
    if (op?.pirate) {
      const corridor = authority.corridors.find(row => row.pirateFactionID === factionID);
      if (!corridor) return null;
      const homes = pass.catalog(`site-permission:${factionID}:homes`, () => new Set(corridor.homeSystemIDs));
      const admitted = pass.catalog(`site-permission:${factionID}:admitted`, () =>
        new Set(corridor.admitted.map(row => row.systemID)));
      const moon = flight.pirateMining?.resource === "moon";
      const escorted = Boolean(op.escortFlightID);
      if (moon || op.supply) {
        maximum = corridor.limits.maxStagingJumps;
        passable = id => !authority.excludes(id) && authority.classify(id) !== "highsec";
        target = id => moon ? admitted.has(id) : homes.has(id) || escorted && admitted.has(id);
      } else {
        passable = id => !authority.excludes(id) && (homes.has(id) || admitted.has(id));
        target = id => homes.has(id);
      }
      key = `pirate:${factionID}:${moon}:${op.supply}:${escorted}:${maximum}`;
    } else if (op) {
      const empire = d.territories.authority(d.world), moon = d.moon(op.typeID);
      maximum = Number(op.maxJumps) || (op.idle ? 5 : 32);
      maximum = Math.max(0, Math.min(op.idle ? 5 : 32, maximum));
      passable = id => !authority.excludes(id) && (authority.classify(id) === "highsec"
        ? empire.permits(factionID, id) : authority.classify(id) === "lowsec" ||
          moon && authority.classify(id) === "nullsec");
      target = id => moon || authority.corridorsFor(id).some(c => c.entries.some(e => e.factionID === factionID));
      key = `expedition:${factionID}:${moon}:${maximum}`;
    } else if (alternate === flight.knownSpaceIceExpedition && alternate?.requiredIceSupply === true && d.requiredIce) {
      const ice = d.requiredIce();
      passable = id => ice.passable(factionID, id);
      target = id => ice.canMine(factionID, id);
      delivery = Number(alternate.destinationSystemID ||
        d.world.getStationByID(alternate.destinationStationID)?.solarSystemID || home);
      key = `required-ice:${factionID}:${plan.empireRevision()}:${delivery}`;
    } else {
      // Ordinary ore/ice duties and empire ice/gas trips retain their recorded
      // base area and own highsec. A legacy row without that area gains no space.
      const area = pass.catalog(`site-permission:${flight.homeCorporationID}:${base?.stationID || route.routeID}`, () =>
        new Set(base?.operatingSystemIDs || route.systemIDs || [route.systemID]));
      const empire = plan.empireCorporation(flight.homeCorporationID) && d.territories.authority(d.world);
      passable = id => !authority.excludes(id) && area.has(id) && (!empire || empire.permits(factionID, id));
      // Pirate alternate-fit trips already use known-space routes without an
      // empire base restriction. Preserve that existing distinction.
      if (alternate && !empire) passable = id => !authority.excludes(id);
      // C32 r1-2: a pirate-faction alternate (gas/ice) trip never enters high-sec; decided at its source.
      if (alternate && !empire && (authority.corridors || []).some(c => c.pirateFactionID === factionID))
        passable = id => !authority.excludes(id) && authority.classify(id) !== "highsec";
      if (alternate) delivery = Number(alternate.destinationSystemID ||
        d.world.getStationByID(alternate.destinationStationID)?.solarSystemID || home);
      if (alternate && alternate === flight.gasExpedition) {
        // Gas admission already limits both departure and agreed delivery to
        // 32 jumps. A continuation cannot evade either leg's reach check.
        maximum = outwardMaximum = 32;
      }
      target = passable;
      key = `base:${flight.homeCorporationID}:${flight.operationalBaseStationID}:${plan.empireRevision()}:${maximum}:${delivery}`;
    }
    const homeSystemIDs = op?.miningSiteRoutes?.homeSystemIDs || op?.systemIDs ||
      flight.miningSiteJourney?.miningSiteRoutes?.homeSystemIDs || [home];
    const valid = ids => ids.length > 0 && ids.length - 1 <= outwardMaximum && ids.every((id, i) => passable(id) &&
      (!i || graph.get(ids[i - 1])?.includes(id)));
    return { key, home, maximum, outwardMaximum, delivery, graph, passable, target, valid, homeSystemIDs };
  }
  return { context };
}

module.exports = { createMiningSitePermissions, savedMiningSiteRoute };
