"use strict";
// Lowsec corridor authority: which lowsec systems sit between a pirate home and an
// empire's own highsec, where the boundary camps go, and which pirate stations may
// stage a deployment. Everything is derived once per world from reciprocal stargates
// and the authored policy beside this file, then cached; nothing here runs on the
// 100 ms tick. See docs/LOWSEC-RESOURCE-POLICY.md.
const path = require("path");
const territory = require(path.join(__dirname, "livingEmpireTerritory"));
const securityBands = require(path.join(__dirname, "../../securityBands"));
const authoredMap = require(path.join(__dirname, "authoredMap"));

const POLICY_PATH = path.join(__dirname, "lowsecCorridorPolicy.json");
const SCHEMA = "x-eve.living-universe.lowsec-corridor-policy.v1";
const PIRATE_FACTION_IDS = Object.freeze({ guristas: 500010, angels: 500011, blood: 500012, sanshas: 500019, serpentis: 500020 });
const { HIGHSEC, LOWSEC, NULLSEC } = securityBands.SECURITY_BAND;
const BANDS = Object.freeze({ HIGHSEC, LOWSEC, NULLSEC });
const cached = new WeakMap();

// Every tunable a corridor may override, and the floor each one has to clear. Spacing is
// the only one a policy may switch off, and zero is how it does that.
const LIMIT_KEYS = Object.freeze(["maxJumpsFromPirateHome", "maxLowsecJumpsFromEmpireHighsec",
  "maxStagingJumps", "highsecJumpCost", "maxSystemsPerRegion", "minimumSystemSpacing",
  "enrichedSystemsPerRegion"]);
const LIMIT_FLOOR = Object.freeze({ minimumSystemSpacing: 0, enrichedSystemsPerRegion: 0 });

function isInt(value, minimum = 1) {
  return Number.isInteger(value) && value >= minimum;
}

function validatePolicy(doc) {
  const errors = [];
  const fail = message => errors.push(message);
  if (!doc || typeof doc !== "object") return { valid: false, errors: ["policy document missing"] };
  if (doc.schema !== SCHEMA) fail(`schema must be ${SCHEMA}`);
  if (!isInt(doc.revision)) fail("revision must be a positive integer");
  if (!isInt(doc.build)) fail("build must be a positive integer");
  // The bands are space/securityBands', not this document's. A policy that restates them is
  // the second threshold this consolidation removed, growing back.
  if (doc.security !== undefined) fail("security thresholds belong to space/securityBands, not this policy");
  for (const key of ["regionIDs", "systemFactionIDs"]) {
    if (!Array.isArray(doc.exclusions?.[key]) || !doc.exclusions[key].every(id => isInt(id))) fail(`exclusions.${key} must list integers`);
  }
  if (!isInt(doc.exclusions?.specialRegionFloor) || !isInt(doc.exclusions?.wormholeSystemFloor)) fail("exclusions floors must be positive integers");
  if (!Array.isArray(doc.empireFactionIDs) || !doc.empireFactionIDs.length || !doc.empireFactionIDs.every(id => isInt(id))) fail("empireFactionIDs must list integers");
  for (const key of LIMIT_KEYS) {
    if (!isInt(doc.defaults?.[key], LIMIT_FLOOR[key] ?? 1)) fail(`defaults.${key} must be an integer >= ${LIMIT_FLOOR[key] ?? 1}`);
  }
  if (!Array.isArray(doc.corridors) || !doc.corridors.length) fail("corridors must be a non-empty array");
  const seen = new Set();
  for (const corridor of Array.isArray(doc.corridors) ? doc.corridors : []) {
    const id = String(corridor?.corridorID || "");
    if (!id) { fail("corridor without corridorID"); continue; }
    if (seen.has(id)) fail(`duplicate corridorID ${id}`);
    seen.add(id);
    if (PIRATE_FACTION_IDS[corridor.pirateFactionKey] == null) fail(`${id}: unknown pirateFactionKey ${corridor.pirateFactionKey}`);
    else if (PIRATE_FACTION_IDS[corridor.pirateFactionKey] !== corridor.pirateFactionID) fail(`${id}: pirateFactionID does not match ${corridor.pirateFactionKey}`);
    for (const key of ["homeRegionIDs", "lowsecRegionIDs", "empireFactionIDs"]) {
      if (!Array.isArray(corridor[key]) || !corridor[key].length || !corridor[key].every(v => isInt(v))) fail(`${id}: ${key} must list integers`);
    }
    if (Array.isArray(corridor.homeRegionIDs) && Array.isArray(corridor.lowsecRegionIDs) &&
        corridor.homeRegionIDs.some(r => corridor.lowsecRegionIDs.includes(r))) fail(`${id}: home regions must stay distinct from the lowsec catchment`);
    if (Array.isArray(corridor.empireFactionIDs) && Array.isArray(doc.empireFactionIDs) &&
        corridor.empireFactionIDs.some(f => !doc.empireFactionIDs.includes(f))) fail(`${id}: empireFactionIDs must be audited empires`);
    for (const key of LIMIT_KEYS) {
      if (corridor[key] != null && !isInt(corridor[key], LIMIT_FLOOR[key] ?? 1)) fail(`${id}: ${key} must be an integer >= ${LIMIT_FLOOR[key] ?? 1}`);
    }
  }
  for (const host of Array.isArray(doc.hosting) ? doc.hosting : []) {
    if (!seen.has(String(host?.corridorID)) || !isInt(host?.stationID) || !String(host?.reason || "").trim()) {
      fail("hosting entries need a known corridorID, stationID and reason");
    }
  }
  return { valid: !errors.length, errors };
}

function loadPolicy(doc = require(POLICY_PATH)) {
  const result = validatePolicy(doc);
  if (!result.valid) throw new Error(`LOWSEC_CORRIDOR_POLICY_INVALID: ${result.errors.join("; ")}`);
  return doc;
}

const policy = loadPolicy();

// One security rule for every consumer, and it is not this module's: space/securityBands is
// the single derivation, at 0.45, shared with the engagement policy, the territory maps and
// the conflict tables. Kept as a named re-export because the corridor callers reach for it.
function classifySecurity(security) {
  return securityBands.classifySecurityStatus(security);
}

function isExcludedSystem(system, rules = policy) {
  const id = Number(system?.solarSystemID), regionID = Number(system?.regionID);
  return !system || !Number.isFinite(id) || id >= rules.exclusions.wormholeSystemFloor ||
    regionID >= rules.exclusions.specialRegionFloor || rules.exclusions.regionIDs.includes(regionID) ||
    rules.exclusions.systemFactionIDs.includes(Number(system.factionID));
}

// The search this file used to carry is territoryReach's now, unchanged -- it was
// the one the other four copies were lined up against. `searchCost` is the same walk
// with a price on each jump, which is how a deployment prefers low and null space.
const { reach: search, reachCost: searchCost, pathTo: pathFrom } = require(path.join(__dirname, "territoryReach"));

// One region's share of a corridor's work, chosen so the fleets that get sent there are
// not all sent to the same pocket.
//
// A hand-drawn system is kept on top of the quota rather than out of it, and whatever
// the spacing says. The author already walked every filter to get it admitted; the quota
// is a rule about how much *derived* geography to keep, not a second opinion about their
// map -- and drawing one system must not silently delete another.
//
// Then two rules, in this order. Cheapest first: a system the deployment can reach
// without spending the budget is worth more than one it can barely get to. Then spacing:
// once a system is taken, everything within `spacing` jumps of it steps aside while any
// untaken, unspaced candidate remains. A region too small to fill its quota at that
// spacing finishes on the cheap-first order rather than leaving the quota unused --
// otherwise a tight region like Molden Heath would be the one place pirates stopped
// going, which is the opposite of the point.
function shareRegion({ pool, quota, spacing, graph, passable }) {
  const ordered = [...pool].sort((a, b) => a.pirateCost - b.pirateCost ||
    a.empireJumps - b.empireJumps || a.systemID - b.systemID);
  const chosen = ordered.filter(row => row.authored), crowded = new Set();
  const taken = new Set(chosen.map(row => row.systemID));
  for (const row of chosen) {
    if (spacing > 0) for (const id of search(graph, [row.systemID], passable, spacing).keys()) crowded.add(id);
  }
  const authored = chosen.length;
  while (chosen.length - authored < quota) {
    const next = ordered.find(row => !taken.has(row.systemID) && !crowded.has(row.systemID)) ||
      ordered.find(row => !taken.has(row.systemID));
    if (!next) break;
    chosen.push(next);
    taken.add(next.systemID);
    if (spacing > 0) for (const id of search(graph, [next.systemID], passable, spacing).keys()) crowded.add(id);
  }
  return { chosen, dropped: ordered.filter(row => !taken.has(row.systemID)) };
}

// The hand-authored map, merged here and nowhere else.
//
// Two rules make this safe to hand somebody a paintbrush for. An authored hunting-ground system
// is *added to the candidate set*, never to the admitted set: it walks the same loop a
// region-derived candidate does, so the security band, the exclusions, the route from the pirate
// home and the route from the owning empire's own highsec all still have to hold. And a system
// the filters reject is recorded in `rejected` carrying `authored: true` rather than dropped,
// so an author who painted a system into highsec is told which one and why.
//
// Camps are the same discipline one level down: an authored camp only survives if its system was
// admitted *and* the gate it names is a real reciprocal stargate off it. Everything else lands in
// `campsRejected`.
function mergeAuthored({ corridor, authored, systems, graph, admittedIDs, camps, drawn }) {
  const authoredSystemIDs = [...drawn].sort((a, b) => a - b);
  const authoredCamps = authoredMap.campsFor(authored, corridor.corridorID);
  const campsRejected = [];
  const describe = id => ({ systemID: id, systemName: systems.get(id)?.solarSystemName || null });

  // Mark a derived camp the author also drew rather than pushing a second copy of it: the
  // deployment reads this list as locations, and one gate named twice is one camp counted twice.
  const index = new Map(camps.map((camp, at) => [`${camp.systemID}:${camp.gateToSystemID}`, at]));
  for (const camp of authoredCamps) {
    if (!admittedIDs.has(camp.systemID)) {
      campsRejected.push({ ...camp, ...describe(camp.systemID), reason: "system-not-admitted" });
      continue;
    }
    if (!(graph.get(camp.systemID) || []).includes(camp.gateToSystemID)) {
      campsRejected.push({ ...camp, ...describe(camp.systemID), reason: "no-reciprocal-gate" });
      continue;
    }
    const key = `${camp.systemID}:${camp.gateToSystemID}`;
    const at = index.get(key);
    if (at === undefined) {
      // Unreachable on today's derivation -- every gate off an admitted system is already a
      // camp location -- but the derivation is allowed to narrow, and an authored camp that
      // quietly stopped being drawn is exactly the failure this whole document exists to avoid.
      camps.push({ systemID: camp.systemID, gateToSystemID: camp.gateToSystemID,
        boundary: admittedIDs.has(camp.gateToSystemID) ? "interior" : "unknown", authored: true });
      index.set(key, camps.length - 1);
      continue;
    }
    camps[at] = { ...camps[at], authored: true };
  }
  return { authoredSystemIDs, campsRejected };
}

function createAuthority({ world, rules = policy, getStationFactionID, authored = authoredMap.document } = {}) {
  // Station ownership resolves lazily so a world with no stations (every fast-lane fixture)
  // never loads the affiliation registry and its gameStore dependency.
  let resolver = getStationFactionID || world.getStationFactionID || null;
  const stationFaction = station => {
    if (!resolver) resolver = require(path.join(__dirname, "livingUniverseAffiliations")).getStationFactionID;
    return resolver(station);
  };
  const systems = new Map(world.getSolarSystems().map(s => [Number(s.solarSystemID), s]));
  // The reciprocal-stargate graph is livingEmpireTerritory's, memoised per world.
  // This file built a byte-identical second copy of it while already requiring
  // the module that owns the first.
  const graph = territory.forWorld(world).graph;
  const band = id => classifySecurity(systems.get(id)?.security);
  const excluded = id => isExcludedSystem(systems.get(id), rules);
  const usable = id => !excluded(id) && band(id) != null;
  const lowsecOnly = id => usable(id) && band(id) === BANDS.LOWSEC;
  const ownedHighsec = (factionID, id) => band(id) === BANDS.HIGHSEC && !excluded(id) &&
    territory.owner(systems.get(id)) === Number(factionID);
  const stations = (world.getStations?.() || []).map(s => ({ ...s, stationID: Number(s.stationID),
    solarSystemID: Number(s.solarSystemID), ownerCorporationID: Number(s.corporationID || s.ownerID) || 0 }));
  const describe = id => {
    const s = systems.get(id);
    return { systemID: id, systemName: s?.solarSystemName || null, regionID: Number(s?.regionID) || null,
      security: s?.security == null ? null : Number(s.security), band: band(id) };
  };
  const limit = (corridor, key) => corridor[key] ?? rules.defaults[key];

  const corridors = rules.corridors.map(corridor => {
    const home = [...systems.keys()].filter(id => corridor.homeRegionIDs.includes(Number(systems.get(id).regionID)) &&
      band(id) === BANDS.NULLSEC && !excluded(id)).sort((a, b) => a - b);
    // Highsec is passable and expensive. A route that stays in low and null always costs
    // less per jump, so it wins wherever one exists inside the budget; a crossing happens
    // only where it is the way through. Camps and work systems are still lowsec-only --
    // this prices the road, not the destination.
    const step = id => band(id) === BANDS.HIGHSEC ? limit(corridor, "highsecJumpCost") : 1;
    const fromHome = searchCost(graph, home, usable, limit(corridor, "maxJumpsFromPirateHome"), step);
    const fromEmpire = new Map(corridor.empireFactionIDs.map(factionID => [factionID,
      search(graph, [...systems.keys()].filter(id => ownedHighsec(factionID, id)).sort((a, b) => a - b),
        lowsecOnly, limit(corridor, "maxLowsecJumpsFromEmpireHighsec"))]));
    // The authored hunting grounds widen the candidate set and nothing else. A system the author
    // drew that this world has never heard of is reported here rather than silently absent from
    // a set it was never in -- that is the difference between a typo and a missing region.
    const drawn = new Set(authoredMap.huntingGroundsFor(authored, corridor.corridorID));
    const unknownAuthored = [...drawn].filter(id => !systems.has(id)).sort((a, b) => a - b);
    const candidates = [...new Set([
      ...[...systems.keys()].filter(id => corridor.lowsecRegionIDs.includes(Number(systems.get(id).regionID))),
      ...[...drawn].filter(id => systems.has(id)),
    ])].sort((a, b) => a - b);
    const admitted = [], rejected = [];
    for (const id of unknownAuthored) {
      rejected.push({ systemID: id, systemName: null, regionID: null, security: null, band: null,
        authored: true, reason: "unknown-system" });
    }
    for (const id of candidates) {
      const row = { ...describe(id), ...(drawn.has(id) ? { authored: true } : {}) };
      if (excluded(id)) { rejected.push({ ...row, reason: "excluded-space" }); continue; }
      if (row.band !== BANDS.LOWSEC) { rejected.push({ ...row, reason: row.band ? `not-lowsec:${row.band}` : "unknown-security" }); continue; }
      const pirate = fromHome.get(id);
      if (!pirate) { rejected.push({ ...row, reason: "pirate-home-unreachable" }); continue; }
      const entries = [];
      for (const [factionID, found] of fromEmpire) {
        const hit = found.get(id);
        if (hit) entries.push({ factionID, jumps: hit.jumps, entrySystemID: pathFrom(found, id)[0] });
      }
      if (!entries.length) { rejected.push({ ...row, reason: "empire-highsec-unreachable" }); continue; }
      entries.sort((a, b) => a.jumps - b.jumps || a.factionID - b.factionID);
      const deploymentPath = pathFrom(fromHome, id);
      admitted.push({ ...row, pirateJumps: pirate.jumps, pirateCost: pirate.cost, deploymentPath,
        highsecJumps: deploymentPath.filter(hop => band(hop) === BANDS.HIGHSEC).length,
        empireJumps: entries[0].jumps, entries });
    }
    // Each region gets the same quota, so a faction works its whole theatre instead of
    // filling up on whichever region its home happens to border. A hand-drawn system in
    // some region the corridor never named is kept whole: somebody meant that one.
    const quota = limit(corridor, "maxSystemsPerRegion");
    const spacing = limit(corridor, "minimumSystemSpacing");
    // Where a pirate works and where the ore worth stealing is are two questions, and
    // they used to have one answer: the advanced families and the moon fields followed
    // the hunting ground exactly. That was survivable while the hunting ground was 53
    // systems. It is not the rule to inherit when it becomes 152 -- widening the
    // theatres would have tripled lowsec's rich supply as a side effect of moving the
    // pirates. The first `enrichedSystemsPerRegion` of each region's picks carry the
    // band; the rest are ordinary lowsec that pirates still roam.
    const enrichedQuota = limit(corridor, "enrichedSystemsPerRegion");
    const shared = admitted.filter(row => !corridor.lowsecRegionIDs.includes(row.regionID));
    for (const regionID of corridor.lowsecRegionIDs) {
      const { chosen, dropped } = shareRegion({ pool: admitted.filter(row => row.regionID === regionID),
        quota, spacing, graph, passable: usable });
      // Taken in pick order, so the enriched half is the spaced, cheap-first half rather
      // than a cluster: the ore is spread across the region the same way the patrols are.
      for (let at = 0; at < Math.min(enrichedQuota, chosen.length); at++) chosen[at].enriched = true;
      shared.push(...chosen);
      for (const row of dropped) rejected.push({ ...describe(row.systemID), ...(drawn.has(row.systemID) ? { authored: true } : {}), reason: "region-quota" });
    }
    admitted.length = 0;
    admitted.push(...shared.sort((a, b) => a.systemID - b.systemID));
    const admittedIDs = new Set(admitted.map(a => a.systemID));
    const camps = [];
    for (const id of admittedIDs) {
      for (const next of graph.get(id) || []) {
        camps.push({ systemID: id, gateToSystemID: next, boundary: admittedIDs.has(next) ? "interior" : (band(next) || "unknown") });
      }
    }
    const { authoredSystemIDs, campsRejected } =
      mergeAuthored({ corridor, authored, systems, graph, admittedIDs, camps, drawn });
    const toLowsec = searchCost(graph, [...admittedIDs], usable, limit(corridor, "maxStagingJumps"), step);
    const hosted = new Map(rules.hosting.filter(h => h.corridorID === corridor.corridorID).map(h => [Number(h.stationID), h.reason]));
    const staging = [], stagingRejected = [];
    for (const station of stations.filter(s => corridor.homeRegionIDs.includes(Number(systems.get(s.solarSystemID)?.regionID)))
      .sort((a, b) => a.stationID - b.stationID)) {
      const owned = Number(stationFaction(station)) === corridor.pirateFactionID;
      const row = { stationID: station.stationID, stationName: station.stationName || null, systemID: station.solarSystemID,
        systemName: systems.get(station.solarSystemID)?.solarSystemName || null, ownerCorporationID: station.ownerCorporationID,
        permission: owned ? "owned" : hosted.has(station.stationID) ? "explicit-hosting" : null, hostingReason: hosted.get(station.stationID) || null };
      if (!row.permission) { stagingRejected.push({ ...row, reason: "not-owned-or-hosted" }); continue; }
      if (band(station.solarSystemID) !== BANDS.NULLSEC || excluded(station.solarSystemID)) { stagingRejected.push({ ...row, reason: "not-nullsec-home" }); continue; }
      const reach = toLowsec.get(station.solarSystemID);
      if (!reach) { stagingRejected.push({ ...row, reason: "lowsec-unreachable-within-budget" }); continue; }
      staging.push({ ...row, jumps: reach.jumps, cost: reach.cost, path: pathFrom(toLowsec, station.solarSystemID).reverse() });
    }
    staging.sort((a, b) => a.cost - b.cost || a.jumps - b.jumps || a.stationID - b.stationID);
    const warnings = [];
    if (!home.length) warnings.push("no nullsec home systems in the configured home regions");
    if (!admitted.length) warnings.push("no lowsec system admitted");
    if (!staging.length) warnings.push("no legal staging station within the travel budget");
    // Authored refusals are warnings rather than errors, and they are counted out loud: a
    // hand-drawn map whose systems half fail the filters is a map that reads as working.
    const refusedAuthored = rejected.filter(r => r.authored).length;
    if (refusedAuthored) warnings.push(`${refusedAuthored} authored system(s) rejected by the filters`);
    if (campsRejected.length) warnings.push(`${campsRejected.length} authored camp gate(s) rejected`);
    return { corridorID: corridor.corridorID, pirateFactionKey: corridor.pirateFactionKey, pirateFactionID: corridor.pirateFactionID,
      authoredSystemIDs, campsRejected,
      empireFactionIDs: [...corridor.empireFactionIDs], homeRegionIDs: [...corridor.homeRegionIDs], lowsecRegionIDs: [...corridor.lowsecRegionIDs],
      limits: Object.fromEntries(LIMIT_KEYS.map(key => [key, limit(corridor, key)])),
      homeSystemIDs: home, admitted, rejected, camps, staging, stagingRejected, warnings };
  });

  const index = new Map();
  const enriched = new Set();
  for (const corridor of corridors) for (const row of corridor.admitted) {
    if (row.enriched) enriched.add(row.systemID);
    if (!index.has(row.systemID)) index.set(row.systemID, { ...describe(row.systemID), corridors: [] });
    index.get(row.systemID).corridors.push({ corridorID: corridor.corridorID, pirateFactionKey: corridor.pirateFactionKey,
      pirateFactionID: corridor.pirateFactionID, pirateJumps: row.pirateJumps, empireJumps: row.empireJumps, entries: row.entries });
  }

  // C32 (owner 21 Dec): no pirate-faction pilot enters empire high-sec. ONE predicate and ONE road
  // finder; every pirate path rule asks here. Only low and null space, never excluded space.
  const pirateMayEnter = id => { const n = Number(id); return !excluded(n) && (band(n) === BANDS.LOWSEC || band(n) === BANDS.NULLSEC); };
  const pirateRoads = new Map();
  // Shortest gate road whose every system (both ends too) passes pirateMayEnter; null when none.
  // Memoised per authority (one authority per world), same shape as requiredIceRoutes.
  function piratePath(from, to) {
    const source = Number(from), target = Number(to);
    const key = `${source}:${target}`;
    if (pirateRoads.has(key)) return pirateRoads.get(key);
    let found = null;
    if (pirateMayEnter(source) && pirateMayEnter(target)) {
      if (source === target) found = [source];
      else {
        const parent = new Map([[source, null]]), queue = [source];
        for (let at = 0; at < queue.length && !parent.has(target); at++) {
          for (const next of graph.get(queue[at]) || []) {
            if (parent.has(next) || !pirateMayEnter(next)) continue;
            parent.set(next, queue[at]); queue.push(next);
          }
        }
        if (parent.has(target)) {
          found = [];
          for (let id = target; id != null; id = parent.get(id)) found.push(id);
          found.reverse();
        }
      }
    }
    if (pirateRoads.size >= 4096) pirateRoads.clear();
    pirateRoads.set(key, found);
    return found;
  }

  return Object.freeze({
    pirateMayEnter, piratePath,
    revision: rules.revision, build: rules.build, graph, corridors,
    authoredRevision: authored?.revision || 0,
    band, classify: id => band(Number(id)),
    excludes: id => excluded(Number(id)),
    admits: id => index.has(Number(id)),
    // Admitted is "a pirate works here". Enriched is "the advanced families and the moon
    // fields are here". The resource policy asks the second question; hunt permission,
    // camps and deployment ask the first.
    enriches: id => enriched.has(Number(id)),
    enrichedSystemIDs: () => [...enriched].sort((a, b) => a - b),
    corridorsFor: id => index.get(Number(id))?.corridors || [],
    admittedSystemIDs: () => [...index.keys()].sort((a, b) => a - b),
    corridor: corridorID => corridors.find(c => c.corridorID === corridorID) || null,
    campLocations: corridorID => corridors.filter(c => !corridorID || c.corridorID === corridorID)
      .flatMap(c => c.camps.map(camp => ({ ...camp, corridorID: c.corridorID }))),
    stagingStations: corridorID => corridors.filter(c => !corridorID || c.corridorID === corridorID)
      .flatMap(c => c.staging.map(s => ({ ...s, corridorID: c.corridorID }))),
    audit: () => ({ schema: rules.schema, revision: rules.revision, build: rules.build,
      authored: { schema: authoredMap.SCHEMA, revision: authored?.revision || 0 },
      security: { highsecMinimum: securityBands.HIGHSEC_MINIMUM_SECURITY,
        lowsecMinimumExclusive: securityBands.NULLSEC_MAXIMUM_SECURITY }, systemCount: systems.size,
      admittedSystemCount: index.size, enrichedSystemCount: enriched.size, corridors: corridors.map(c => ({ ...c, homeSystemCount: c.homeSystemIDs.length,
        admittedCount: c.admitted.length, rejectedByReason: c.rejected.reduce((acc, r) => ({ ...acc, [r.reason]: (acc[r.reason] || 0) + 1 }), {}),
        // Whether the spread actually happened, and how much of it is bought with a
        // highsec crossing. A corridor that names four regions and works one is a
        // corridor whose budget is too small, and this is the line that says so.
        admittedByRegion: c.admitted.reduce((acc, a) => ({ ...acc, [a.regionID]: (acc[a.regionID] || 0) + 1 }), {}),
        highsecCrossingCount: c.admitted.filter(a => a.highsecJumps > 0).length,
        enrichedCount: c.admitted.filter(a => a.enriched).length,
        // The two lines an author reads: how much of what was drawn survived the filters, and
        // how much did not. A drawn count with no admitted count beside it says nothing.
        authoredCount: c.authoredSystemIDs.length,
        authoredAdmittedCount: c.admitted.filter(a => a.authored).length,
        authoredRejectedByReason: c.rejected.filter(r => r.authored)
          .reduce((acc, r) => ({ ...acc, [r.reason]: (acc[r.reason] || 0) + 1 }), {}),
        authoredCampCount: c.camps.filter(x => x.authored).length,
        campsRejectedByReason: c.campsRejected.reduce((acc, r) => ({ ...acc, [r.reason]: (acc[r.reason] || 0) + 1 }), {}),
        campCount: c.camps.filter(x => x.boundary !== "interior").length, stagingCount: c.staging.length })) }),
  });
}

function forWorld(world, deps = {}) {
  if (!cached.has(world)) cached.set(world, createAuthority({ world, getStationFactionID: deps.getStationFactionID }));
  return cached.get(world);
}

module.exports = { SCHEMA, BANDS, PIRATE_FACTION_IDS, policy, revision: policy.revision, authoredMap,
  validatePolicy, loadPolicy, classifySecurity, isExcludedSystem, createAuthority, forWorld };
// Deferred for the same reason authoredMap defers its own: reading this must not be what loads
// the authored document, or requiring this module is what refuses a broken one.
Object.defineProperty(module.exports, "authoredRevision",
  { enumerable: true, get: () => authoredMap.revision });
