"use strict";
// Read-only band policy for the star map. This shows eligible geography, not
// current deposits: no scenes, mining rows or game-store world are opened.

const path = require("node:path");

const TREE_ROOT = path.resolve(__dirname, "..", "..");
const AMBIENT = path.join(TREE_ROOT, "server", "src", "space", "npc", "ambientTraffic");
const corridors = require(path.join(AMBIENT, "livingLowsecCorridors.js"));
const policy = require(path.join(TREE_ROOT, "server", "src", "services", "mining", "lowsecResourcePolicy.js"));
const authoringContext = require("./authoringContext.js");

// The two tiers the overlay calls high-end. Named off the policy's own tier table rather than
// listed by hand, so a family promoted into `advanced` shows up here without a second edit.
const HIGH_END_TIERS = [policy.TIERS.ADVANCED, policy.TIERS.DEEP];

// Ordinary ore pools and independently tiered moon geology share one tooltip.
function describeBand(band) {
  const belt = policy.allowedFamilies(band) || Object.keys(policy.FAMILIES);
  const families = [...new Set([...belt, ...policy.anomalyFamilies(band)])]
    .sort((a, b) => a.localeCompare(b));
  return {
    band,
    families,
    highEnd: families.filter((name) => HIGH_END_TIERS.includes(policy.FAMILIES[name].tier)),
    moonTiers: policy.moonBelts.tiers(band),
    moonDeposit: { beltChance: policy.moonBelts.PRESENCE, maxRocks: 2,
      capM3: policy.moonBelts.CAP_M3[band] || 0, // Real (wall-clock) hours since 13 Oct 2026: time the server is off counts (moonBeltDeposits.js).
      renewalHours: policy.moonBelts.RENEWAL_MS / 3_600_000,
      gradeOdds: [...policy.moonBelts.GRADE_WEIGHTS] },
  };
}

// Eligible k-space systems, excluding wormholes and special regions.
function bandSystems(mapPayload) {
  const world = authoringContext.worldFromMap(mapPayload);
  const authority = corridors.createAuthority({ world });
  const corridorIDs = [];
  const lowsecIDs = [];
  const highsecIDs = [], nullsecIDs = [];
  for (const system of world.getSolarSystems()) {
    if (corridors.isExcludedSystem(system)) continue;
    const systemID = Number(system.solarSystemID);
    const band = policy.resolveResourceBand({
      security: system.security,
      // The rich half, not the whole hunting ground: the button haloes where the ore is.
      corridor: authority.enriches(systemID),
    });
    if (band === policy.BANDS.CORRIDOR) corridorIDs.push(systemID);
    else if (band === policy.BANDS.LOWSEC) lowsecIDs.push(systemID);
    else if (band === policy.BANDS.HIGHSEC) highsecIDs.push(systemID);
    else if (band === policy.BANDS.NULLSEC) nullsecIDs.push(systemID);
  }
  const ascending = (a, b) => a - b;
  return { highsec: highsecIDs.sort(ascending), corridor: corridorIDs.sort(ascending), lowsec: lowsecIDs.sort(ascending), nullsec: nullsecIDs.sort(ascending) };
}

// Group by band once; the painter uses fixed sets rather than per-star reads.
function buildResourceContext(mapPayload) {
  if (!mapPayload || !Array.isArray(mapPayload.systems) || !mapPayload.systems.length) {
    return {
      available: false,
      message: "map.json is missing. Build it with: node build_map.js map.json",
      systemIDs: { highsec: [], corridor: [], lowsec: [], nullsec: [] },
      supplies: {},
    };
  }
  const systemIDs = bandSystems(mapPayload);
  return {
    available: true,
    message: null,
    policyVersion: policy.POLICY_VERSION,
    policyRevision: corridors.revision,
    authoredRevision: corridors.authoredMap.document.revision || 0,
    sdeBuild: Number(mapPayload.sdeBuild) || 0,
    systemIDs,
    supplies: {
      [policy.BANDS.HIGHSEC]: describeBand(policy.BANDS.HIGHSEC),
      [policy.BANDS.NULLSEC]: describeBand(policy.BANDS.NULLSEC),
      [policy.BANDS.CORRIDOR]: describeBand(policy.BANDS.CORRIDOR),
      [policy.BANDS.LOWSEC]: describeBand(policy.BANDS.LOWSEC),
    },
  };
}

module.exports = { buildResourceContext, bandSystems, describeBand, HIGH_END_TIERS };
