"use strict";
const path = require("path");
const corridors = require(path.join(__dirname, "livingLowsecCorridors"));
const reach = require(path.join(__dirname, "territoryReach"));
// Derived membership lives only as long as its corridor authority.
const homeSystems = new WeakMap();

// These paths are assignments from a real supply berth. The ordinary deployment
// ledger still has to issue the hull and fit before a flight may leave it.
function routesFor(authority, corporation, station, traffic = new Map()) {
  const corridor = authority.corridors.find(c => c.pirateFactionKey === corporation.pirateFactionKey);
  if (!corridor || !corridor.homeSystemIDs.includes(Number(station.solarSystemID))) return [];
  const start = Number(station.solarSystemID);
  // Staging walks out of the pirate home on the corridor's own pricing: low and null
  // cost one, highsec costs highsecJumpCost, so the cheapest route to a work system
  // avoids empire space wherever it can and crosses it where it cannot. The budget is
  // spent, not counted in jumps.
  const step = id => authority.classify(id) === "highsec" ? corridor.limits.highsecJumpCost : 1;
  // Walk once, then build a path only for the work systems. Materialising one for every
  // system the walk reached is most of known space per station, and this runs for every
  // station a pirate corporation is scored against, not just the one it picks.
  const found = reach.reachCost(authority.graph, [start],
    id => !authority.excludes?.(id) && authority.classify(id) != null,
    corridor.limits.maxStagingJumps, step);
  const workSystemIDs = corridor.admitted.map(row => row.systemID);
  const regionOf = new Map(corridor.admitted.map(row => [row.systemID, row.regionID]));
  return workSystemIDs.filter(id => found.has(id)).map(id => {
    const outward = reach.pathTo(found, id);
    const firstWork = outward.findIndex(systemID => workSystemIDs.includes(systemID));
    return {
      routeID: `lowsec_patrol_${station.stationID}_${id}`, kind: "network",
      systemIDs: [...outward, ...outward.slice(0, -1).reverse()],
      endpointStationIDs: [Number(station.stationID), Number(station.stationID)],
      territorialPatrol: true, corridorID: corridor.corridorID,
      lowsecPolicyRevision: authority.revision,
      deploymentSystemIDs: outward.slice(0, firstWork + 1),
      workSystemIDs: outward.slice(firstWork).filter(systemID => workSystemIDs.includes(systemID)),
      offensiveSystemIDs: workSystemIDs,
      // Where this route's own work is, which is what the population balances on. The
      // offensive set is the whole corridor and says nothing about one gang's posting.
      workRegionID: regionOf.get(id) || null,
      campLocations: (corridor.camps || []).filter(c => outward.includes(c.systemID)),
      trafficWeight: outward.reduce((sum, systemID) => sum + (traffic.get(systemID) || 0), 0),
      stagingJumps: firstWork, riskBand: "lowsec", routeClass: "frontier",
      lowSecurity: true, allowedLogisticsClasses: [], dynamic: true,
    };
  });
}

// #329: a pirate faction's police must be able to answer an attack on its own workers at home. A help call reaches only wings within
// this many jumps of the attack (= _secondary/livingCombatPilots/callPlan PLAN.huntJumps; a test holds the two equal).
const HOME_GUARD_JUMPS = 5;

// The one extra patrol route that keeps a guard on station near a production home that no route of the faction reaches: out from this
// supply berth to that home (the same priced staging walk as routesFor) and back. Null when the home cannot be walked to.
function homeGuardRoute(authority, corporation, station, homeSystemID, traffic = new Map()) {
  const corridor = authority.corridors.find(c => c.pirateFactionKey === corporation.pirateFactionKey);
  const home = Number(homeSystemID);
  if (!corridor || !(home > 0)) return null;
  const start = Number(station.solarSystemID);
  const step = id => authority.classify(id) === "highsec" ? corridor.limits.highsecJumpCost : 1;
  const found = reach.reachCost(authority.graph, [start],
    id => !authority.excludes?.(id) && authority.classify(id) != null, corridor.limits.maxStagingJumps, step);
  if (!found.has(home)) return null;
  const outward = reach.pathTo(found, home);
  const ring = reach.jumps(reach.reach(authority.graph, [home], () => true, HOME_GUARD_JUMPS));
  const guarded = outward.filter(id => ring.has(Number(id)));
  return {
    routeID: `lowsec_patrol_${station.stationID}_home_${home}`, kind: "network",
    systemIDs: [...outward, ...outward.slice(0, -1).reverse()],
    endpointStationIDs: [Number(station.stationID), Number(station.stationID)],
    territorialPatrol: true, homeGuard: true, homeGuardSystemID: home, corridorID: corridor.corridorID,
    lowsecPolicyRevision: authority.revision,
    deploymentSystemIDs: outward.slice(0, Math.max(0, outward.findIndex(id => ring.has(Number(id))) + 1)),
    workSystemIDs: guarded, offensiveSystemIDs: guarded, workRegionID: null,
    campLocations: (corridor.camps || []).filter(c => outward.includes(c.systemID)),
    trafficWeight: outward.reduce((sum, systemID) => sum + (traffic.get(systemID) || 0), 0),
    stagingJumps: Math.max(0, outward.findIndex(id => ring.has(Number(id)))), riskBand: "lowsec", routeClass: "frontier",
    lowSecurity: true, allowedLogisticsClasses: [], dynamic: true,
  };
}

// #329: for every pirate corporation (planner entry with bases), one home-guard route to each home -- the base system of another
// corporation of the same faction -- that none of its own patrol routes comes within HOME_GUARD_JUMPS of. Routes are returned with the
// entry they belong to; the caller registers them. A home already covered adds nothing (Guristas, Angels, Blood, Serpentis unchanged).
function addHomeGuardRoutes(authority, entries, byStation, graph, orderedRoutes, traffic = new Map()) {
  const pirates = entries.filter(e => e.pirateFactionKey && e.bases.length);
  const added = [];
  for (const entry of pirates) {
    const own = entry.bases[0];
    const covered = new Set(entry.bases.flatMap(b => b.routeIDs).map(id => orderedRoutes.find(r => r.routeID === id))
      .filter(r => r && r.territorialPatrol).flatMap(r => r.systemIDs).map(Number));
    const homes = [...new Set(pirates.filter(o => o !== entry && o.pirateFactionKey === entry.pirateFactionKey)
      .flatMap(o => o.bases.map(b => b.systemID)))].sort((a, b) => a - b);
    for (const home of homes) {
      const ring = reach.jumps(reach.reach(graph, [home], () => true, HOME_GUARD_JUMPS));
      if ([...ring.keys()].some(id => covered.has(Number(id)))) continue;
      const route = module.exports.homeGuardRoute(authority, { pirateFactionKey: entry.pirateFactionKey },
        byStation.get(own.stationID), home, traffic);
      if (!route || added.some(row => row.route.routeID === route.routeID)) continue;
      added.push({ route, entry });
      for (const id of route.systemIDs) covered.add(Number(id));
    }
  }
  return added;
}

function permitsHunt(flight, systemID, world, homeOnly = false) {
  if (flight?.family !== "pirate") return true;
  // Saved journeys keep their policy until reconciliation; new intel asks for strict home geography.
  if (!homeOnly && !flight.dynamicRouteSpec?.lowsecPolicyRevision) return true;
  if (!flight.doctrineFactionKey) return false;
  const authority = corridors.forWorld(world);
  const id = Number(systemID);
  if (!homeSystems.has(authority)) homeSystems.set(authority, new Map(authority.corridors
    .map(c => [c.pirateFactionKey, new Set(c.homeSystemIDs)])));
  return authority.corridorsFor(id).some(c => c.pirateFactionKey === flight.doctrineFactionKey) ||
    homeSystems.get(authority).get(flight.doctrineFactionKey)?.has(id) === true;
}

// A pirate may cross empire highsec to reach work -- it is priced, not forbidden. What it
// may never route through is the space the corridor policy excludes outright: Pochven,
// Zarzakh, wormholes and the developer regions. Scout patrols ask here rather than reading
// security, because security is the preference and this is the refusal.
function transitBlocked(systemID, world) {
  return corridors.forWorld(world).excludes(systemID);
}

module.exports = { routesFor, homeGuardRoute, addHomeGuardRoutes, HOME_GUARD_JUMPS, permitsHunt, transitBlocked };
