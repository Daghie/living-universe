"use strict";
const path = require("path");
const securityBands = require(path.join(__dirname, "../../securityBands"));
const empireTerritory = require(path.join(__dirname, "livingEmpireTerritory"));
const reach = require(path.join(__dirname, "territoryReach"));

// Placement is computed at planning time, never on the space tick. Hosting is
// permission at a named station, not inferred from shared faction membership.
const DEFAULT_POLICY = Object.freeze({ radius: 4, outpostDistance: 6, maxOutposts: 2,
  hosting: [], exceptions: [] });

function endpoints(route) {
  if (route.kind === "duty" || route.stationID) {
    return [{ stationID: Number(route.stationID), systemID: Number(route.systemID), nodeIndex: 0 }];
  }
  return (route.endpointStationIDs || []).map((stationID, i) => ({
    stationID: Number(stationID),
    systemID: Number(route.systemIDs[i === 0 ? 0 : route.systemIDs.length - 1]),
    nodeIndex: i === 0 ? 0 : route.systemIDs.length - 1,
  }));
}

// A duty route is a belt in a system, not a berth at one station. The economy
// catalog keeps a single station per system and anchors that system's mining
// route to it, whoever happens to own it -- so requiring the anchor to be the
// corporation's own station would move two thirds of the empires out of their
// registered home systems over a neighbour's name. Any station in the system
// can work the belt; the anchor stays the place the ore is delivered.
function servesStation(route, stationID, systemID) {
  if (route.kind === "duty") return Number(route.systemID) === systemID;
  return endpoints(route).some(e => e.stationID === stationID && e.systemID === systemID);
}

// The regional-faction planner: a corporation bases where its own faction holds
// the surrounding space, and patrols outward from there. It plans whoever it is
// handed. Deciding *which* corporations that is -- and running the empire
// planner over the rest -- belongs to livingTerritoryPlan, which is where the
// two planners are composed. This function used to make that decision itself, by
// calling the planner that replaced it and passing itself back in as a callback.
function createTerritories({ corporations, routes, worldData, getRegionalFaction,
  registeredHQ = () => null, policy = DEFAULT_POLICY }) {
  const rules = { ...DEFAULT_POLICY, ...policy };
  const hostingByStation = new Map(rules.hosting.filter(h => String(h.reason || "").trim())
    .map(h => [`${h.corporationID}:${h.stationID}:${h.ownerCorporationID}`, h]));
  for (const [key, maximum] of [["radius", 8], ["outpostDistance", 12], ["maxOutposts", 2]]) {
    if (!Number.isInteger(rules[key]) || rules[key] < (key === "maxOutposts" ? 0 : 1) || rules[key] > maximum) {
      throw new Error(`Invalid corporate territory policy: ${key}`);
    }
  }
  let orderedRoutes = [...routes].sort((a, b) => a.routeID.localeCompare(b.routeID));
  const stations = worldData.getStations();
  const byStation = new Map(stations.map(s => [Number(s.stationID), s]));
  // Only real, reciprocal gate edges are traversable -- and that graph is
  // livingEmpireTerritory's, built once per world and shared. It carries no
  // security or ownership filter of its own, which is why the pirate rule below
  // can still walk it.
  const graph = empireTerritory.forWorld(worldData).graph;
  const rejectedRoutes = [];
  orderedRoutes = orderedRoutes.filter(route => {
    const valid = Array.isArray(route.systemIDs) && route.systemIDs.length > 0 &&
      endpoints(route).length === (route.kind === "duty" ? 1 : 2) &&
      endpoints(route).every(e => Number(byStation.get(e.stationID)?.solarSystemID) === e.systemID) &&
      route.systemIDs.every((id, i) => graph.has(Number(id)) &&
        (i === 0 || (graph.get(Number(route.systemIDs[i - 1])) || []).includes(Number(id))));
    if (!valid) rejectedRoutes.push({ routeID: route.routeID, reason: "Invalid station endpoint or gate path" });
    return valid;
  });
  // A pirate never bases or patrols through highsec, so its reach stops at the
  // first high-security gate. An empire corporation's reach is plain geography.
  function distances(start, maximum, pirate) {
    const passable = pirate ? id => {
      const security = Number(worldData.getSolarSystemByID(id)?.security ?? 1);
      return Number.isFinite(security) && !securityBands.isHighsecSecurityStatus(security);
    } : () => true;
    return reach.jumps(reach.reach(graph, [start], passable, maximum));
  }
  const entries = [];
  const placements = new Map();
  const patrolRoutes = [];
  const traffic = new Map();
  const lowsec = rules.lowsecDeploymentRevision
    ? require(path.join(__dirname, "livingLowsecCorridors")).forWorld(worldData) : null;
  for (const route of orderedRoutes) for (const id of new Set(route.systemIDs)) {
    traffic.set(Number(id), (traffic.get(Number(id)) || 0) + 1);
  }
  function patrols(stationID, systemID, area) {
    // Unbounded within the area, because the area is already the radius.
    const paths = reach.paths(reach.reach(graph, [systemID], id => area.has(id), Infinity));
    return [...paths].filter(([id]) => id !== systemID).map(([id, outward]) => ({
      routeID: `territorial_patrol_${stationID}_${id}`, kind: "network",
      // Both ends are the legal supply berth. The turning point need not have
      // a station, and every leg uses a real reciprocal gate inside the radius.
      systemIDs: [...outward, ...outward.slice(0, -1).reverse()],
      endpointStationIDs: [stationID, stationID], territorialPatrol: true,
      trafficWeight: outward.reduce((sum, id) => sum + (traffic.get(id) || 0), 0),
      riskBand: "lowsec", routeClass: "frontier", lowSecurity: true,
      allowedLogisticsClasses: [], dynamic: true,
    }));
  }
  for (const corporation of [...corporations].sort((a, b) => a.corporationID - b.corporationID)) {
    const corpID = corporation.corporationID;
    const pirate = Boolean(corporation.pirateFactionKey);
    const registeredStationID = Number(registeredHQ(corpID)) || null;
    const rejected = [];
    const candidates = [];
    for (const station of stations) {
      const stationID = Number(station.stationID);
      const ownerID = Number(station.corporationID || station.ownerID);
      const host = hostingByStation.get(`${corpID}:${stationID}:${ownerID}`);
      const exception = rules.exceptions.find(e => e.corporationID === corpID && e.stationID === stationID &&
        String(e.reason || "").trim());
      if (ownerID !== corpID && !host) continue;
      const systemID = Number(station.solarSystemID);
      const system = worldData.getSolarSystemByID(systemID);
      const faction = getRegionalFaction(station, system);
      if (!system || (pirate && (!Number.isFinite(Number(system.security)) ||
            securityBands.isHighsecSecurityStatus(system.security ?? 1))) ||
          (!exception && !pirate && faction?.factionID !== corporation.factionID)) {
        rejected.push({ stationID, reason: "Unsuitable faction geography or security" });
        continue;
      }
      const area = distances(systemID, rules.radius, pirate);
      const localRoutes = orderedRoutes.filter(r => !r.territorialPatrol && servesStation(r, stationID, systemID) &&
        r.systemIDs.every(id => area.has(Number(id))) &&
        r.systemIDs.every((id, i) => i === 0 || (graph.get(Number(r.systemIDs[i - 1])) || []).includes(Number(id))));
      const mining = localRoutes.filter(r => r.kind === "duty").length;
      const hauling = localRoutes.filter(r => r.kind === "network").length;
      const combatRoutes = pirate ? (lowsec
        ? require(path.join(__dirname, "livingLowsecDeployments")).routesFor(lowsec, corporation, station, traffic)
        : patrols(stationID, systemID, area)) : [];
      const stagingJumps = combatRoutes.length ? Math.min(...combatRoutes.map(r => r.stagingJumps ?? rules.radius)) : Infinity;
      const combatRegions = new Set(combatRoutes.map(r => r.workRegionID).filter(Boolean)).size;
      if (pirate && lowsec && !combatRoutes.length) {
        rejected.push({ stationID, reason: "No lowsec offensive route within staging budget" });
        continue;
      }
      if (!localRoutes.length && !combatRoutes.length) {
        rejected.push({ stationID, reason: "No usable local operating route" });
        continue;
      }
      candidates.push({ stationID, stationName: station.stationName, systemID, systemName: system.solarSystemName,
        ownerCorporationID: ownerID,
        permission: ownerID === corpID ? "owned" : "explicit-allied-hosting",
        hostingReason: host?.reason || null, exceptionReason: exception?.reason || null,
        score: (mining > 0 ? 40 : 0) + Math.min(hauling, 4) * 10 + (ownerID === corpID ? 5 : 0),
        reason: `${mining} resource routes, ${hauling} hauling routes, ${combatRoutes.length} patrol destinations within ${rules.radius} jumps`,
        stagingJumps, combatRegions,
        operatingSystemIDs: [...new Set([...area.keys(), ...combatRoutes.flatMap(r => r.systemIDs)])].sort((a, b) => a - b),
        routeIDs: localRoutes.map(r => r.routeID),
        combatRoutes,
        preferred: exception?.operationalHQ === true,
      });
    }
    // A pirate stronghold is chosen for how much of the corridor it can reach before how
    // near it is. Nearest-first put every Sansha corporation in the same two systems: the
    // station beside Tash-Murkon wins every comparison, so the other half of the theatre
    // had no berth that could post a gang to it at all.
    candidates.sort((a, b) => Number(b.preferred) - Number(a.preferred) ||
      (pirate && lowsec ? b.combatRegions - a.combatRegions || a.stagingJumps - b.stagingJumps : 0) ||
      b.score - a.score || a.stationID - b.stationID);
    const hq = candidates[0] || null;
    const bases = hq ? [{ ...hq, kind: "headquarters", supportStationID: null, supportPath: [] }] : [];
    if (hq && !pirate) {
      const supportReach = distances(hq.systemID, rules.outpostDistance, pirate);
      for (const candidate of candidates.slice(1)) {
        if (bases.length > rules.maxOutposts) break;
        if (!supportReach.has(candidate.systemID) || bases.some(b => b.systemID === candidate.systemID)) continue;
        // An outpost must have an actual freight connection to an established base.
        const support = orderedRoutes.find(r => r.kind === "network" &&
          hq.routeIDs.includes(r.routeID) &&
          r.systemIDs.length - 1 <= rules.outpostDistance &&
          endpoints(r).some(e => e.stationID === candidate.stationID) &&
          endpoints(r).some(e => e.stationID === hq.stationID) &&
          r.systemIDs.every(id => supportReach.has(Number(id))));
        if (!support) continue;
        bases.push({ ...candidate, kind: "outpost", supportStationID: hq.stationID,
          supportRouteID: support.routeID, supportPath: [...support.systemIDs],
          supplyStatus: "planned-connection", deploymentFlightIDs: [] });
      }
    }
    for (const base of bases) {
      for (const route of base.combatRoutes) if (!patrolRoutes.some(r => r.routeID === route.routeID)) {
        patrolRoutes.push(route);
        orderedRoutes.push(route);
      }
      base.routeIDs.push(...base.combatRoutes.map(r => r.routeID));
      delete base.combatRoutes;
    }
    const entry = { corporationID: corpID, corporationName: corporation.corporationName,
      factionID: corporation.factionID, factionName: corporation.factionName, pirateFactionKey: corporation.pirateFactionKey,
      specialty: corporation.specialty || null,
      registeredHQStationID: registeredStationID, operationalHQStationID: hq?.stationID || null,
      headquartersReason: !hq ? "No suitable owned or explicitly hosted local base" :
        hq.preferred ? `Authored HQ preference: ${hq.exceptionReason}` :
        registeredStationID === hq.stationID ? "Registered HQ supports local operations" :
          registeredStationID ? (candidates.some(c => c.stationID === registeredStationID)
            ? "Operational HQ scores higher for legal local resource and hauling access"
            : "Registered HQ has no suitable legal local operating route") :
            "Registered HQ unavailable; operational HQ selected from legal local bases",
      bases, rejected, unselectedStationIDs: candidates.filter(c => !bases.some(b => b.stationID === c.stationID)).map(c => c.stationID) };
    // What a pirate holds, kept apart from where it works. Every other
    // corporation on this audit works the space it holds, so a base's operating
    // area is its claim -- a pirate's is not: it holds a pocket of nullsec and
    // deploys into somebody else's lowsec, up to the staging budget away. Read
    // as a claim, that made the Cartel the largest territorial power in the
    // cluster out of ground it only passes through. The claim is the corridor's
    // own nullsec home region; everything else its bases may fly is the hunting
    // ground, and the two are reported separately rather than summed.
    const corridor = pirate && lowsec
      ? lowsec.corridors.find(c => c.pirateFactionKey === corporation.pirateFactionKey) || null
      : null;
    if (corridor) {
      const claimed = new Set(corridor.homeSystemIDs.map(Number));
      entry.pirateTerritory = { corridorID: corridor.corridorID,
        homeRegionIDs: [...corridor.homeRegionIDs],
        claimedSystemIDs: [...claimed].sort((a, b) => a - b),
        huntingSystemIDs: [...new Set(bases.flatMap(b => b.operatingSystemIDs).map(Number))]
          .filter(id => !claimed.has(id)).sort((a, b) => a - b) };
    }
    entries.push(entry);
    for (const base of bases) {
      for (const routeID of base.routeIDs) {
        const route = orderedRoutes.find(r => r.routeID === routeID);
        const endpoint = route.kind === "duty"
          ? (Number(route.systemID) === base.systemID ? { nodeIndex: 0 } : null)
          : endpoints(route).find(e => e.stationID === base.stationID);
        if (!byStation.has(base.stationID) || !endpoint) throw new Error("Impossible corporate origin");
        if (!placements.has(routeID)) placements.set(routeID, []);
        placements.get(routeID).push({ corporation, base, homeNodeIndex: endpoint.nodeIndex });
      }
    }
  }
  // #329: pirate guard patrols near sister-corporation homes that none of the corporation's patrol routes reaches (logic: livingLowsecDeployments).
  if (lowsec) {
    for (const { route, entry } of require(path.join(__dirname, "livingLowsecDeployments"))
      .addHomeGuardRoutes(lowsec, entries, byStation, graph, orderedRoutes, traffic)) {
      patrolRoutes.push(route); orderedRoutes.push(route); entry.bases[0].routeIDs.push(route.routeID);
      entry.bases[0].operatingSystemIDs = [...new Set([...entry.bases[0].operatingSystemIDs, ...route.systemIDs])].sort((a, b) => a - b);
      placements.set(route.routeID, [{ corporation: corporations.find(c => c.corporationID === entry.corporationID),
        base: entry.bases[0], homeNodeIndex: 0 }]);
    }
  }
  function choices(family, pool, corporationID = 0) {
    const result = [];
    for (const route of [...(family === "pirate" ? patrolRoutes : pool)].sort((a, b) => a.routeID.localeCompare(b.routeID))) {
      for (const placement of placements.get(route.routeID) || []) {
        if (corporationID && placement.corporation.corporationID !== corporationID) continue;
        if (!placement.corporation.families.includes(family)) continue;
        // Guards protect bases with actual economic work. A pirate deployment
        // needs a legal stronghold; it does not need a paired police flight.
        if (family === "police" && !placement.base.routeIDs.some(id => {
          const r = orderedRoutes.find(row => row.routeID === id);
          return r.kind === "duty" || r.kind === "network";
        })) continue;
        result.push({ route, ...placement });
      }
    }
    return result;
  }
  return { audit: { version: 1, rules, rejectedRoutes, corporations: entries }, choices, patrolRoutes };
}

module.exports = { DEFAULT_POLICY, createTerritories, endpoints };
