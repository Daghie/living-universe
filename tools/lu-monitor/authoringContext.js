"use strict";
/**
 * What the Author tab is allowed to draw, answered by the server's own authority.
 *
 * THE PROBLEM THIS SOLVES
 *
 * The editor refuses an illegal pick rather than drawing it and marking it. That decision is
 * worth having -- a saved document is always one the server will accept -- and it has one obvious
 * failure mode: the browser reimplementing the security band, the exclusions and two breadth-first
 * searches, and drifting from the module that owns them. Then the editor refuses things the
 * server allows, allows things the server refuses, and nobody notices until a world reset.
 *
 * So nothing is reimplemented. This file builds a duck-typed world out of `map.json` -- the same
 * shape `livingLowsecCorridors.createAuthority` already takes from every fast-lane fixture -- and
 * runs the real authority over it. The answer the browser paints with is the same derivation the
 * world build will run, off the same code, and the reasons it prints are that code's own strings.
 *
 * THE TRICK
 *
 * The admission loop only walks candidates, and candidates come from the corridor's declared
 * regions. An author has to be able to paint outside those. So the authority is run once with a
 * probe document that offers *every system on the map* to every corridor as an authored hunting
 * ground: `admitted` then is exactly the set that may legally be drawn, and `rejected` carries the
 * refusal reason for everything else. The editor's legality is the server's, by construction.
 *
 * WHAT map.json CANNOT SUPPLY
 *
 * Stations, so staging is not derived here and the Author tab does not offer it. And, on a
 * `map.json` built before this change, `factionID` -- one of the four exclusion rules consults it.
 * The payload says which of the two it is in `factionIDs`, so the tab can tell the operator to
 * rebuild rather than silently offering a handful of systems the server will refuse.
 *
 * Stations are also why **the bases layer is not paintable**. The check that decides a base is
 * `livingEmpireBasePolicy.stationPermitted`, and half of it is "which faction owns this station",
 * answered by the affiliation registry out of the game database -- not by anything derivable from
 * a star map. An editor offering a bases brush here could not refuse an illegal pick, and a layer
 * that refuses nothing is the one thing the "refuse rather than mark" decision rules out. The
 * bases layer is instead checked where the check lives: the empire planner reports every authored
 * placement it refused, by station and by reason, in the corporate territory audit.
 *
 * Territory, by contrast, is answerable from here in full. A claim is legal on a highsec system
 * and nowhere else, `map.json` carries the security status and the region, and the band itself is
 * asked of `livingEmpireTerritory.highsec` rather than compared against a number written out
 * again in this file.
 */

const path = require("node:path");

const TREE_ROOT = path.resolve(__dirname, "..", "..");
const AMBIENT = path.join(TREE_ROOT, "server", "src", "space", "npc", "ambientTraffic");
const corridors = require(path.join(AMBIENT, "livingLowsecCorridors.js"));
const authoredMap = require(path.join(AMBIENT, "authoredMap.js"));
const empireTerritory = require(path.join(AMBIENT, "livingEmpireTerritory.js"));
const empireAuthority = require(path.join(AMBIENT, "empireTerritoryAuthority.json"));
// The employer roster, for the four empires' names and IDs. Required rather than transcribed: a
// fifth faction, or a renamed one, would otherwise be a string in this file disagreeing with the
// table the world build plans from. It is a static module -- no game database behind it.
const empireEmployers = require(path.join(TREE_ROOT, "server", "src", "services", "corporation", "empireEmployers.js"));

// Raw map.json row layout, from build_map.js. Not describeMap's: this side wants factionID,
// which describeMap moves, and does not want names, which it adds.
const RAW_ID = 0, RAW_SEC = 3, RAW_REGION = 4, RAW_FACTION = 6;

/**
 * A read-only world over the star map: the three methods the corridor authority calls, and
 * nothing else. `getStations` is deliberately empty rather than guessed -- a staging station the
 * panel invented would be a legality answer nobody could check.
 */
function worldFromMap(payload) {
  const systems = payload.systems.map((row) => ({
    solarSystemID: Number(row[RAW_ID]),
    solarSystemName: null,
    regionID: Number(row[RAW_REGION]),
    security: Number(row[RAW_SEC]),
    factionID: Number(row[RAW_FACTION]) || 0,
  }));
  const neighbours = new Map(systems.map((system) => [system.solarSystemID, []]));
  for (const [from, to] of payload.edges) {
    const a = payload.systems[from];
    const b = payload.systems[to];
    if (!a || !b) continue;
    // map.json carries one entry per gate *pair*, so both directions are added here. That is
    // also what makes every edge reciprocal, which is the property the authority filters on --
    // a one-way gate cannot be expressed in this cache and so cannot be drawn either.
    neighbours.get(Number(a[RAW_ID])).push(Number(b[RAW_ID]));
    neighbours.get(Number(b[RAW_ID])).push(Number(a[RAW_ID]));
  }
  return {
    getSolarSystems: () => systems,
    getStargatesForSystem: (id) => (neighbours.get(Number(id)) || [])
      .map((destinationSolarSystemID) => ({ destinationSolarSystemID })),
    getStations: () => [],
    getStationFactionID: () => 0,
  };
}

/**
 * What each corridor works today, so the Author tab can start from it rather than from nothing.
 *
 * This is a *second* run of the same authority, and the two answer different questions. The probe
 * run below offers every system to every corridor and so reports what may legally be drawn. This
 * one offers nothing, and so reports what the derivation produces on its own -- the corridor's
 * region-derived hunting grounds and the gates off them. That is the state a world reset lands on
 * with an empty document, which is what "seed from the current universe" has to mean.
 *
 * Deliberately not the on-disk document: seeding from a derivation that already folded in the
 * author's own drawing would hand them back their own edits as if they were the world's.
 *
 * Only the boundary gates are offered. Every gate off an admitted system is a camp location in
 * this derivation, and the interior ones -- both ends inside the corridor -- are four out of every
 * five. A seed is a starting point somebody edits, and 118 rows nobody would hand-author is not
 * one; the interior gates stay one click away on the layer that draws them.
 */
function derivedPlan(world) {
  const authority = corridors.createAuthority({ world, authored: authoredMap.EMPTY_DOCUMENT });
  return new Map(authority.corridors.map((corridor) => [corridor.corridorID, {
    systemIDs: corridor.admitted.map((row) => row.systemID).sort((a, b) => a - b),
    camps: corridor.camps
      .filter((camp) => camp.boundary !== "interior")
      .map((camp) => ({ systemID: camp.systemID, gateToSystemID: camp.gateToSystemID }))
      .sort((a, b) => a.systemID - b.systemID || a.gateToSystemID - b.gateToSystemID),
  }]));
}

/**
 * Every system offered to every corridor, so the admission loop covers the whole cluster.
 * Never written anywhere: it exists for the length of one derivation.
 */
function probeDocument(systemIDs) {
  return {
    ...authoredMap.EMPTY_DOCUMENT,
    huntingGrounds: corridors.policy.corridors.map((corridor) => ({
      corridorID: corridor.corridorID,
      systemIDs,
    })),
  };
}

/**
 * What a faction claim may legally cover, and what the generated audit already says.
 *
 * Two lists, for two different questions the author asks. `admitted` is where a claim is legal at
 * all -- highsec, asked of the server's own band check rather than against a number copied into
 * this file -- and `refusedBy` is why each of the rest is not. `auditedBy` is separate and is not
 * a legality answer: it is the reviewed derivation the overlay sits on top of, so the tab can
 * show an author that the system they are about to claim for Amarr is one CCP's own export gives
 * to Gallente. Painting it anyway is allowed and is reported at world build as a reassignment;
 * painting it *unknowingly* is what this list exists to prevent.
 */
function territoryContext(mapPayload) {
  const regionOnMap = new Map(mapPayload.systems.map((row) => [Number(row[RAW_ID]), Number(row[RAW_REGION])]));
  const admitted = [];
  const refusedBy = {};
  for (const row of mapPayload.systems) {
    const systemID = Number(row[RAW_ID]);
    // The shape `highsec` reads, and only the field it reads. A fuller stand-in would invite the
    // next question to be answered from a made-up system rather than from the map.
    if (empireTerritory.highsec({ security: Number(row[RAW_SEC]) })) admitted.push(systemID);
    else (refusedBy["not-highsec"] = refusedBy["not-highsec"] || []).push(systemID);
  }
  const auditedBy = {};
  for (const [systemID, factionID, regionID] of empireAuthority.systems) {
    // The audit's region has to be the map's or the row counts for nothing, which is exactly the
    // rule `owner()` applies. A pairing that disagrees here would be a claim the tab drew over
    // something it said was already owned, against a row that owns nothing.
    if (regionOnMap.get(Number(systemID)) !== Number(regionID)) continue;
    (auditedBy[String(factionID)] = auditedBy[String(factionID)] || []).push(Number(systemID));
  }
  return {
    revision: empireTerritory.revision,
    factions: empireEmployers.EMPIRES.map((empire) => ({
      factionID: empire.factionID,
      factionName: empire.factionName,
      auditedSystemCount: (auditedBy[String(empire.factionID)] || []).length,
    })),
    admitted,
    refusedBy,
    auditedBy,
  };
}

/**
 * The context the Author tab paints against, or an unavailable envelope saying why.
 *
 * Refusal reasons are grouped by reason rather than listed per system: there are five corridors
 * and five and a half thousand systems, and a flat map of one string per pair is most of a
 * megabyte of the same six strings. Grouped it is the system IDs and six keys.
 */
function buildContext(mapPayload) {
  if (!mapPayload || !Array.isArray(mapPayload.systems) || !mapPayload.systems.length) {
    return {
      available: false,
      message: "map.json is missing. Build it with: node build_map.js map.json",
      corridors: [],
    };
  }

  const world = worldFromMap(mapPayload);
  const systemIDs = mapPayload.systems.map((row) => Number(row[RAW_ID]));
  const authority = corridors.createAuthority({ world, authored: probeDocument(systemIDs) });
  const derived = derivedPlan(world);

  return {
    available: true,
    message: null,
    schema: authoredMap.SCHEMA,
    policyRevision: corridors.revision,
    policyBuild: corridors.policy.build,
    sdeBuild: Number(mapPayload.sdeBuild) || 0,
    // Whether map.json is new enough to carry the field one of the exclusion rules reads. Said
    // out loud rather than assumed: the alternative is an editor that quietly offers a handful
    // of systems the server will refuse, which is the exact failure refusing was chosen to avoid.
    factionIDs: mapPayload.systems.some((row) => Number(row[RAW_FACTION]) > 0)
      ? "present"
      : "absent",
    territory: territoryContext(mapPayload),
    // Said out loud rather than left to be discovered: the tab greys the layer out and prints
    // this, so an author looking for the bases brush is told where the check lives instead of
    // concluding the feature is broken.
    bases: {
      paintable: false,
      message: "Bases are not drawn here. Whether a station may host a base is answered by the " +
        "affiliation registry out of the game database, which this panel does not read, so the " +
        "editor could not refuse an illegal placement. Hand-write the bases layer and read the " +
        "refusals in the corporate territory audit after a world reset.",
    },
    corridors: authority.corridors.map((corridor) => ({
      corridorID: corridor.corridorID,
      pirateFactionKey: corridor.pirateFactionKey,
      pirateFactionID: corridor.pirateFactionID,
      homeRegionIDs: corridor.homeRegionIDs,
      lowsecRegionIDs: corridor.lowsecRegionIDs,
      empireFactionIDs: corridor.empireFactionIDs,
      limits: corridor.limits,
      // Every system this corridor may legally work, whether or not its region declares it.
      admitted: corridor.admitted.map((row) => row.systemID),
      // Why each of the rest cannot be, in the authority's own words.
      refusedBy: corridor.rejected.reduce((grouped, row) => {
        (grouped[row.reason] = grouped[row.reason] || []).push(row.systemID);
        return grouped;
      }, {}),
      // What it works today with nothing hand-drawn, for the tab's seed button.
      derived: derived.get(corridor.corridorID) || { systemIDs: [], camps: [] },
    })),
  };
}

module.exports = { buildContext, derivedPlan, territoryContext, worldFromMap, probeDocument,
  RAW_FACTION, RAW_ID, RAW_REGION, RAW_SEC };
