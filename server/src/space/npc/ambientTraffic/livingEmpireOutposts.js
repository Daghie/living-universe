"use strict";
const path = require("path");
const territory = require(path.join(__dirname, "livingEmpireTerritory"));
const basePolicy = require(path.join(__dirname, "livingEmpireBasePolicy"));
const authoredMap = require(path.join(__dirname, "authoredMap"));
const DEFAULT_BASE_BUDGET = 12;

// ---- who gets the good system ----
//
// Every specialty used to be planned on its own, in corporation-ID order, against a world none of
// them could see the others in. They all scored the same geography by nearly the same rule, so they
// all wanted the same handful of systems, and the map came out with four outposts stacked on the
// one hub and nothing anywhere else.
//
// Two rules fix that, and they only mean anything together. A system holds at most
// `MAX_BASES_PER_SYSTEM` empire bases, so the stacking is simply not expressible; and the
// specialties are planned in a fixed order, so when the cap bites it is always the same side that
// yields. Defence goes first because it is the only specialty whose work is fixed to the ground --
// a border is where it is. Mining follows its belts, escort follows whatever mining and freight
// ended up where, and industry is last because it is the one that can be moved without losing
// anything, which is also why it is the one with a depth preference of its own.
const SPECIALTY_PRIORITY = ["defence", "mining", "escort", "industry"];
const MAX_BASES_PER_SYSTEM = 2;
// Jumps from a border at which a system stops counting as frontline for industry. It is a
// threshold rather than a gradient on purpose: four jumps back is no safer than two, and a factory
// that chased the deepest pocket on the map would abandon the coverage its own freight depends on.
const INDUSTRY_SAFE_DEPTH = 2;
const priorityOf = specialty => {
  const rank = SPECIALTY_PRIORITY.indexOf(specialty);
  return rank < 0 ? SPECIALTY_PRIORITY.length : rank;
};

// ---- hand-authored placement ----
//
// `createOutposts` scores candidate stations and picks them under a coverage budget. An authored
// base skips that competition and nothing else: it is a *choice*, never a permission.
//
// So the branch below takes the station as given and still runs every check a scored one runs --
// hosting authorization, audited faction ownership of the system, the highsec band, the station's
// own faction, and whether there is any work of its specialty within reach. A placement that
// fails one of those is refused **by name and by reason**, and the planner does not quietly fall
// back to scoring in its place. That is the whole difference between an editor and a suggestion
// box: an author who drew a base somewhere illegal is told which base and why, rather than
// finding a base somewhere else at the next world reset and having to work out who moved it.
//
// Budget is shared, not extra. Authored placements are taken first and count against
// `empireBaseBudget`; scoring fills whatever is left. A document that draws more bases than the
// budget allows has its tail refused with the budget named, rather than silently raising it.

// The empire planner. It plans the specialty corporations it is handed and
// merges the regional planner's result for everyone else, which livingTerritoryPlan
// has already built and passes in. It used to be handed a callback that built
// that result by re-entering the regional planner, so the composition read as a
// recursion from either end.
function createOutposts({ corporations, routes, worldData, registeredHQ = () => null, policy, regional,
  authored = authoredMap.document }) {
  const authority = territory.forWorld(worldData);
  const radius = policy.radius ?? 4;
  const budget = policy.empireBaseBudget ?? DEFAULT_BASE_BUDGET;
  if (!Number.isInteger(radius) || radius < 1 || radius > 8 ||
      !Number.isInteger(budget) || budget < 1 || budget > 64) throw new Error("Invalid empire territory coverage budget or radius");
  const stations = [...worldData.getStations()].sort((a, b) => a.stationID - b.stationID);
  const stationByID = new Map(stations.map(s => [Number(s.stationID), s]));
  const permissions = new Set((policy.hosting || []).filter(h => String(h.reason || "").trim())
    .map(h => `${h.corporationID}:${h.stationID}:${h.ownerCorporationID}`));
  const rejectedRoutes = [];
  const validRoutes = routes.filter(route => !route.territorialTransport && !route.territorialPatrol).filter(route => {
    const ids = route.systemIDs || [];
    const endpointIDs = route.kind === "duty" ? [route.stationID] : route.endpointStationIDs || [];
    const valid = ids.length && endpointIDs.length === (route.kind === "duty" ? 1 : 2) &&
      endpointIDs.every((id, i) => Number(stationByID.get(Number(id))?.solarSystemID) === Number(ids[i ? ids.length - 1 : 0])) &&
      ids.every((id, i) => authority.graph.has(Number(id)) && (!i || authority.graph.get(Number(ids[i - 1])).includes(Number(id))));
    if (!valid) rejectedRoutes.push({ routeID: route.routeID, reason: "Invalid station endpoint or gate path" });
    return valid;
  }).sort((a, b) => a.routeID.localeCompare(b.routeID));
  const generated = [...regional.patrolRoutes], entries = [...regional.audit.corporations], placements = [];
  const reachCache = new Map();
  const factionStations = new Map();
  // How many empire bases each system is already carrying, across every corporation planned so
  // far. The per-corporation `bases` list never showed this: two corporations could each hold the
  // only base they had in a system and between them stack four.
  const systemBases = new Map();
  const systemLoad = systemID => systemBases.get(Number(systemID)) || 0;
  const systemFull = systemID => systemLoad(systemID) >= MAX_BASES_PER_SYSTEM;
  const planning = corporations.filter(c => c.specialty).sort((a, b) =>
    priorityOf(a.specialty) - priorityOf(b.specialty) || a.corporationID - b.corporationID);
  let authoredPlaced = 0;
  // A base drawn for a corporation this planner never sees is a base nothing will ever stand up.
  // The regional planner owns the pirates and everyone without a specialty, and it has no
  // authored placement rule at all -- so the row is not wrong so much as addressed to nobody, and
  // saying so here is the only place it can be said. Silence is what the document exists to end.
  const plannedIDs = new Set(planning.map(c => Number(c.corporationID)));
  const regionalIDs = new Set(regional.audit.corporations.map(c => Number(c.corporationID)));
  const authoredRefusals = (authored?.bases || [])
    .filter(row => !plannedIDs.has(Number(row.corporationID)))
    .map(row => ({ ...row, reason: regionalIDs.has(Number(row.corporationID))
      ? "Planned by the regional planner, which honours no authored placement"
      : "No corporation with that ID in this population" }));
  for (const corporation of planning) {
    const factionID = corporation.factionID, corpID = corporation.corporationID;
    if (!factionStations.has(factionID)) factionStations.set(factionID,
      stations.filter(s => basePolicy.stationPermitted(factionID, s, worldData)));
    const factionRoutes = validRoutes.filter(r => authority.allows(factionID, r));
    // Drawn for this corporation, headquarters first. A drawn station enters the candidate loop
    // whether or not the policy hosts it there -- the document naming the corporation and the
    // station *is* the hosting grant, which is the seam `policy.hosting` already was. Every check
    // after that one still runs.
    const drawn = authoredMap.basesFor(authored, corpID);
    const drawnByStation = new Map(drawn.map(row => [row.stationID, row]));
    const candidates = [], rejected = [];
    for (const station of stations) {
      const stationID = Number(station.stationID), systemID = Number(station.solarSystemID);
      const ownerID = Number(station.corporationID || station.ownerID);
      const drawnRow = drawnByStation.get(stationID) || null;
      if (!drawnRow && !permissions.has(`${corpID}:${stationID}:${ownerID}`) && ownerID !== corpID) continue;
      if (!basePolicy.stationPermitted(factionID, station, worldData)) {
        rejected.push({ stationID, ...(drawnRow ? { authored: true } : {}),
          reason: "Outside audited faction territory; hosting cannot change ownership" }); continue;
      }
      const key = `${factionID}:${systemID}`;
      if (!reachCache.has(key)) reachCache.set(key, authority.area(factionID, systemID, radius));
      const paths = reachCache.get(key), area = new Set(paths.keys());
      const local = factionRoutes.filter(r => r.systemIDs.every(id => area.has(Number(id))) &&
        (r.kind === "duty" ? Number(r.systemID) === systemID : r.endpointStationIDs.includes(stationID)));
      // Public hub routes may cross lowsec or another empire. Industry still
      // needs local transport between legal highsec stations in its cluster.
      if (corporation.specialty === "industry" && !local.some(r => r.kind === "network")) {
        const destinations = new Set();
        for (const destination of factionStations.get(factionID)) {
          const target = Number(destination.solarSystemID), route = paths.get(target);
          if (target === systemID || !route || destinations.has(target)) continue;
          destinations.add(target);
          local.push({ routeID: `empire_transport_${corpID}_${stationID}_${destination.stationID}`,
            kind: "network", systemIDs: [...route], endpointStationIDs: [stationID, Number(destination.stationID)],
            territorialTransport: true, riskBand: "highsec", lowSecurity: false, routeClass: "feeder",
            allowedLogisticsClasses: ["feeder", "regional", "bulk", "secure", "trunk"], dynamic: true });
          if (destinations.size === 4) break;
        }
      }
      const mining = local.filter(r => r.kind === "duty").length;
      const freight = local.filter(r => r.kind === "network").length;
      const borders = [...area].filter(id => authority.border(factionID, id)).length;
      const gates = paths.size - 1;
      // Jumps from this station to the nearest system the faction does not hold all the way
      // round. A factory wants to be behind the line it is supplying, not standing on it, so this
      // is the one geographic quantity industry scores on that the others do not -- and it is a
      // distance rather than the `borders` count, because a base one jump from a single border is
      // more exposed than one four jumps from three.
      const borderDepths = [...paths].filter(([id]) => authority.border(factionID, Number(id)))
        .map(([, outward]) => outward.length - 1);
      const depth = borderDepths.length ? Math.min(...borderDepths) : radius + 1;
      // An authored outpost may name its own specialty -- that is the "and its specialty" the
      // layer was drawn for -- and then it is that specialty's work the station is judged on,
      // not the corporation's. A base scored for mining and staffed for industry would be a base
      // `basePolicy.supports` answers about one way and the planner picked the other.
      const specialty = drawnRow?.specialty || corporation.specialty;
      const suitable = specialty === "mining" ? mining > 0 : specialty === "industry" ? freight > 0 :
        specialty === "defence" ? borders > 0 && gates > 0 : specialty === "escort" ? (mining + freight > 0 && gates > 0) : gates > 0;
      if (!suitable) {
        rejected.push({ stationID, ...(drawnRow ? { authored: true } : {}),
          reason: `No suitable ${specialty} work: ${mining} resource routes, ${freight} freight routes, ${borders} border systems, ${gates} gate destinations` }); continue;
      }
      const score = specialty === "mining" ? mining * 40 : specialty === "industry" ? freight * 10 + depth * 20 :
        specialty === "defence" ? borders * 20 : specialty === "escort" ? mining * 40 + freight * 10 : gates + borders * 5;
      candidates.push({ stationID, stationName: station.stationName, systemID,
        systemName: worldData.getSolarSystemByID(systemID).solarSystemName,
        ownerCorporationID: ownerID,
        permission: ownerID === corpID ? "owned"
          : drawnRow && !permissions.has(`${corpID}:${stationID}:${ownerID}`) ? "authored-hosting"
          : "explicit-allied-hosting",
        hostingReason: drawnRow ? drawnRow.reason : "Same-faction station access", specialty, score, depth,
        reason: `${specialty}: ${mining} resource routes, ${freight} freight routes, ${borders} border systems, ${depth} jumps behind the border`,
        operatingSystemIDs: [...area].sort((a, b) => a - b), paths, local, drawnRow });
    }
    const bases = [], covered = new Set();
    // One placement body, so a hand-authored base and a scored one become the same kind of base.
    // Two copies of these twenty-five lines is how an authored base would end up without the
    // patrol routes, or without a cluster ID, and pass every test that only reads the scored path.
    const place = (candidate, kind) => {
      const { paths, local, uncovered, drawnRow, ...base } = candidate;
      base.kind = kind;
      base.clusterID = `empire_${factionID}_${base.systemID}`;
      base.supportStationID = null; base.supportPath = [];
      base.supplyStatus = "local-deployment-stock";
      base.deploymentFlightIDs = [];
      if (drawnRow) { base.authored = true; base.authoredReason = drawnRow.reason; }
      const operationalRoutes = [...local];
      generated.push(...local.filter(r => r.territorialTransport));
      if (["defence", "escort", "patrol"].includes(corporation.specialty)) {
        for (const [destination, outward] of paths) {
          if (destination === base.systemID) continue;
          const systemIDs = [...outward, ...outward.slice(0, -1).reverse()];
          const minimumSecurity = Math.min(...systemIDs.map(id => Number(worldData.getSolarSystemByID(id).security)));
          const route = { routeID: `empire_patrol_${corpID}_${base.stationID}_${destination}`, kind: "network",
            systemIDs, endpointStationIDs: [base.stationID, base.stationID], territorialPatrol: true,
            riskBand: minimumSecurity >= 0.45 ? "highsec" : minimumSecurity > 0 ? "lowsec" : "nullsec",
            lowSecurity: minimumSecurity < 0.45, routeClass: "frontier", allowedLogisticsClasses: [], dynamic: true };
          generated.push(route); operationalRoutes.push(route);
        }
      }
      base.routeIDs = operationalRoutes.map(r => r.routeID);
      for (const route of operationalRoutes) placements.push({ route, corporation, base,
        homeNodeIndex: route.kind === "duty" || route.endpointStationIDs[0] === base.stationID ? 0 : route.systemIDs.length - 1 });
      bases.push(base); for (const id of base.operatingSystemIDs) covered.add(id);
      systemBases.set(base.systemID, systemLoad(base.systemID) + 1);
    };

    // The drawn bases, taken as given and in the order the document meant, before anything is
    // scored. Each refusal names the station the author drew and the reason the world gave.
    const authoredRejected = [];
    for (const row of drawn) {
      const station = stationByID.get(row.stationID);
      if (!station) {
        authoredRejected.push({ ...row, reason: "No station with that ID in this world" }); continue;
      }
      // A document is reviewed as a diff and consumed months later. The system travels beside the
      // station so a row that has gone stale says so here rather than placing a base in a system
      // nobody drew.
      if (Number(station.solarSystemID) !== row.systemID) {
        authoredRejected.push({ ...row,
          reason: `Station ${row.stationID} is in system ${Number(station.solarSystemID)}, not the drawn ${row.systemID}` }); continue;
      }
      if (bases.length >= budget) {
        authoredRejected.push({ ...row, reason: `Base budget of ${budget} is already full` }); continue;
      }
      const candidate = candidates.find(c => c.stationID === row.stationID);
      if (!candidate) {
        authoredRejected.push({ ...row,
          reason: rejected.find(r => r.stationID === row.stationID)?.reason || "Not an eligible station" }); continue;
      }
      if (bases.some(b => b.systemID === candidate.systemID)) {
        authoredRejected.push({ ...row, reason: "This corporation already has a drawn base in that system" }); continue;
      }
      // The per-system cap holds against the document too. An author who draws a third base into a
      // system is told which row and which system rather than getting the stack back by hand --
      // and a refusal here is cheap to act on, because the neighbouring systems are still open.
      if (systemFull(candidate.systemID)) {
        authoredRejected.push({ ...row,
          reason: `System ${candidate.systemID} already holds ${MAX_BASES_PER_SYSTEM} empire bases` }); continue;
      }
      place(candidate, row.role);
    }

    while (bases.length < budget) {
      for (const candidate of candidates) candidate.uncovered = candidate.operatingSystemIDs.filter(id => !covered.has(id)).length;
      // Industry asks whether a system is behind the line before it asks how much new ground the
      // system covers; everyone else is coverage first, as they always were. Defence cannot take
      // this preference -- its work *is* the border -- and mining goes where the belts are, so
      // industry is the only specialty free to be fussy about where it stands.
      const interior = c => (c.depth >= INDUSTRY_SAFE_DEPTH ? 1 : 0);
      const coverageFirst = (a, b) => b.uncovered - a.uncovered || b.score - a.score || a.stationID - b.stationID;
      const ranked = candidates.filter(c => !bases.some(b => b.systemID === c.systemID))
        .sort(corporation.specialty === "industry"
          ? (a, b) => interior(b) - interior(a) || coverageFirst(a, b)
          : coverageFirst);
      // The system this corporation would take if nobody else had planned, named before the cap is
      // consulted, because it is what "adjacent" is adjacent *to*. Displaced to a neighbour the
      // corporation keeps the ground it wanted -- its routes still reach, its cluster still holds
      // together. Displaced to the next-best system on the list it could end up a region away,
      // which is the same crowding problem turned inside out.
      const ideal = ranked[0];
      if (!ideal) break;
      let next = ideal;
      if (systemFull(ideal.systemID)) {
        const neighbours = new Set((authority.graph.get(ideal.systemID) || []).map(Number));
        const open = ranked.filter(c => !systemFull(c.systemID));
        next = open.find(c => neighbours.has(c.systemID)) || open[0];
      }
      if (!next || (bases.length && next.operatingSystemIDs.every(id => covered.has(id)))) break;
      // Asked of the bases rather than counted, because an authored outpost may already be
      // standing: with nothing authored `bases` is empty and this is the rule it always was.
      place(next, bases.some(b => b.kind === "headquarters") ? "outpost" : "headquarters");
    }
    const headquarters = bases.find(b => b.kind === "headquarters") || bases[0] || null;
    authoredPlaced += bases.filter(b => b.authored).length;
    authoredRefusals.push(...authoredRejected.map(row => ({ ...row, corporationID: corpID })));
    entries.push({ corporationID: corpID, corporationName: corporation.corporationName,
      factionID, factionName: corporation.factionName, specialty: corporation.specialty,
      registeredHQStationID: Number(registeredHQ(corpID)) || null,
      operationalHQStationID: headquarters?.stationID || null,
      headquartersReason: headquarters?.authored ? "Hand-authored headquarters, legality checked"
        : bases.length ? "Specialty work and bounded territorial coverage" : "No authorized base with suitable specialty work",
      bases, rejected, unselectedStationIDs: candidates.filter(c => !bases.some(b => b.stationID === c.stationID)).map(c => c.stationID),
      // The two lines an author reads: how many of the bases drawn for this corporation stand,
      // and which ones do not and why. A placed count with no refusal list beside it says nothing.
      authoredBaseCount: bases.filter(b => b.authored).length, authoredRejected,
      geography: { claimedSystemIDs: authority.systems(factionID), plannedSystemIDs: [...covered].sort((a, b) => a - b),
        baseBudget: budget, eligibleStations: candidates.length } });
  }
  return { audit: { version: 1, rules: { ...policy, radius, empireBaseBudget: budget,
      basesPerSystem: MAX_BASES_PER_SYSTEM, specialtyPriority: [...SPECIALTY_PRIORITY] },
    rejectedRoutes, corporations: entries.sort((a, b) => a.corporationID - b.corporationID),
    // The authored layers, in one place a reviewer can read without walking twenty corporations:
    // which revision was consumed, how much of it stands, and every refusal with its reason.
    authoredBases: { schema: authoredMap.SCHEMA, revision: authored?.revision || 0,
      drawn: (authored?.bases || []).length, placed: authoredPlaced,
      rejected: authoredRefusals.sort((a, b) => a.corporationID - b.corporationID || a.stationID - b.stationID) },
    // The territory overlay actually in force, which is not necessarily the document handed in
    // here: `owner()` takes one system and answers from a module-level table, so the claims this
    // plan was built under are that table's and reporting any other document would be a lie.
    authoredTerritory: territory.authoredAudit(worldData) }, patrolRoutes: generated,
    choices(family, pool, corporationID = 0) {
      const allowedIDs = new Set(pool.map(r => r.routeID));
      return [...regional.choices(family, pool, corporationID), ...placements.filter(p =>
        (!corporationID || p.corporation.corporationID === corporationID) && p.corporation.families.includes(family) &&
        (allowedIDs.has(p.route.routeID) || (family === "salvage" && p.route.kind === "duty") || (["shuttle", "hauler"].includes(family) && p.route.territorialTransport) ||
          (["police", "defence", "escort", "salvage"].includes(family) && p.route.territorialPatrol)))];
    } };
}
module.exports = { createOutposts, DEFAULT_BASE_BUDGET, SPECIALTY_PRIORITY, MAX_BASES_PER_SYSTEM };
