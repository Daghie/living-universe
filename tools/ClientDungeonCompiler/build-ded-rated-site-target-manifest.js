#!/usr/bin/env node
"use strict";

// Reviewed build-3475087 boundary for DED-rated combat complexes. Selection is
// by client dungeon ID plus the exact localized name/faction recorded here. The
// client archetype is supporting evidence only: archetype 24 also contains many
// ordinary anomalies, expeditions, landmarks, tests, and seasonal sites.

const path = require("node:path");

const {
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");

const FAMILY = "ded_rated";
const PACK_ID = "evejs.ded-rated-sites";
const DEFAULT_OUTPUT = path.join(MANIFESTS_ROOT, "ded-rated-sites-3475087.json");

const FACTION_IDS = Object.freeze({
  angels: 500011,
  blood: 500012,
  guristas: 500010,
  sanshas: 500019,
  serpentis: 500020,
  rogue_drones: 500021,
});

// This is the reviewed immutable selection ledger. The names are copied from
// localization_fsd_en-us.jsonl and are checked on every rebuild. Ratings come
// from client DED threat-assessment text where present and a reviewed DED site
// catalogue for the few records whose current client description is blank.
const REVIEWED_SITES = Object.freeze([
  [178, "Minmatar Contracted Bio-Farm", "angels", 1],
  [150, "Angel Creo-Corp Mining", "angels", 2],
  [5278, "Angel Repurposed Outpost", "angels", 3],
  [5275, "Angel Cartel Occupied Mining Colony", "angels", 4],
  [2264, "Angel's Red Light District", "angels", 5],
  [2477, "Angel Mineral Acquisition Outpost", "angels", 6],
  [2246, "Angel Military Operations Complex", "angels", 7],
  [2261, "Cartel Prisoner Retention", "angels", 8],
  [2256, "Angel Cartel Naval Shipyard", "angels", 10],

  [179, "Old Meanie - Cultivation Center", "blood", 1],
  [5317, "Blood Raider Human Farm", "blood", 2],
  [5279, "Blood Raider Intelligence Collection Point", "blood", 3],
  [2254, "Mul-Zatah Monastery", "blood", 4],
  [5240, "Blood Raider Psychotropics Depot", "blood", 5],
  [2245, "Crimson Hand Supply Depot", "blood", 6],
  [5237, "Blood Raider Coordination Center", "blood", 7],
  [5221, "Blood Raider Prison Camp", "blood", 8],
  [2260, "Blood Raider Naval Shipyard", "blood", 10],

  [149, "Pith-Robux Asteroid Mining Co.", "guristas", 1],
  [43, "Pith Merchant Depot", "guristas", 2],
  [5302, "Guristas Guerilla Grounds", "guristas", 3],
  [2249, "Guristas Scout Outpost", "guristas", 4],
  [5242, "Guristas Hallucinogen Supply Waypoint", "guristas", 5],
  [2265, "Guristas Troop Reinvigoration Camp", "guristas", 6],
  [5233, "Gurista Military Operations Complex", "guristas", 7],
  [2262, "Pith's Penal Complex", "guristas", 8],
  [2257, "The Maze", "guristas", 10],

  [2250, "Sansha Military Outpost", "sanshas", 1],
  [5469, "Sansha Acclimatization Facility", "sanshas", 2],
  [2251, "Sansha's Command Relay Outpost", "sanshas", 3],
  [5276, "Sansha's Nation Occupied Mining Colony", "sanshas", 4],
  [5261, "Sansha's Nation Neural Paralytic Facility", "sanshas", 5],
  [2243, "Sansha War Supply Complex", "sanshas", 6],
  [5239, "Sansha Military Operations Complex", "sanshas", 7],
  [5235, "Sansha Prison Camp", "sanshas", 8],
  [2258, "Centus Assembly T.P. Co.", "sanshas", 10],

  [116, "Serpentis Drug Outlet", "serpentis", 1],
  [5470, "Serpentis Live Cargo Distribution Facilities", "serpentis", 2],
  [2244, "Serpentis Narcotic Warehouses", "serpentis", 3],
  [2253, "Serpentis Phi-Outpost", "serpentis", 4],
  [5269, "Serpentis Corporation Hydroponics Site", "serpentis", 5],
  [2455, "Serpentis Logistical Outpost", "serpentis", 6],
  [5238, "Serpentis Paramilitary Complex", "serpentis", 7],
  [5236, "Serpentis Prison Camp", "serpentis", 8],
  [2259, "Serpentis Fleet Shipyard", "serpentis", 10],

  [120, "Rogue Drone Infestation Sprout", "rogue_drones", 2],
  [2255, "Rogue Drone Asteroid Infestation", "rogue_drones", 3],
  [10977, "Drone Infested Mine", "rogue_drones", 4, "escalation"],
  [2247, "Outgrowth Rogue Drone Hive", "rogue_drones", 5],
  [2413, "Outgrowth Rogue Drone Hive", "rogue_drones", 10, "escalation"],
]);

const REVIEWED_BY_ID = new Map(REVIEWED_SITES.map(([sourceDungeonID, resolvedName, factionKey, rating, siteKind = "signature"]) => [
  sourceDungeonID,
  Object.freeze({
    sourceDungeonID,
    resolvedName,
    factionKey,
    factionID: FACTION_IDS[factionKey],
    rating,
    tier: `ded_${rating}`,
    variant: "rated",
    expectedDifficulty: Math.min(5, rating),
    siteKind,
  }),
]));

const EXPECTED_TARGET_COUNT_BY_FACTION = Object.freeze({
  angels: 9,
  blood: 9,
  guristas: 9,
  sanshas: 9,
  serpentis: 9,
  rogue_drones: 5,
});

const EXCLUSION_RULES = Object.freeze([
  { category: "internal_test_placeholder_or_translation_master", pattern: /\b(do not translate|test|qa|placeholder|scratch|unused|master dungeon|demo)\b/i },
  { category: "mission_or_tutorial", pattern: /\b(mission|tutorial|career|npe|epic arc|storyline)\b/i },
  { category: "seasonal_or_event", pattern: /\b(crimson|harvest|guardian'?s gala|yoiul|festival|union day|event|wightstorm|frostline|tetrimon|purity)\b/i },
  { category: "abyssal_or_voidspace", pattern: /\b(abyss|voidspace|proving ground|triglavian)\b/i },
  { category: "operation_or_special_system", pattern: /\b(operation|fleet staging|observatory|invasion|incursion|sov |faction warfare)\b/i },
  { category: "landmark_or_static_special", pattern: /\b(landmark|monument|beacon|cosmos|static)\b/i },
  { category: "resource_site", pattern: /\b(ore|ice|gas|mining|harvestable|reservoir|nebula)\b/i },
  { category: "unrated_combat_or_expedition", pattern: /\b(hideaway|burrow|refuge|den|yard|rally point|port|hub|haven|sanctum|annex|lookout|watch|vigil|hideout|expedition)\b/i },
  { category: "legacy_or_alternate_ded_copy", pattern: /\b(cultivation|creo-corp|human farm|acclimatization|live cargo|guerilla|repurposed|occupied mining colony|hallucinogen|psychotropics|paralytic|hydroponics|red light|penal|prison camp|naval shipyard|fleet shipyard|the maze|outgrowth)\b/i },
]);

function shipRestrictionForRating(rating) {
  if (rating === 1) return "frigate";
  if (rating === 2) return "destroyer_including_t3_destroyer";
  if (rating === 3) return "cruiser_excluding_t3_cruiser";
  if (rating === 4) return "battlecruiser_excluding_t3_cruiser";
  return "battleship_and_t3_cruiser";
}

function securityBandsForRating(rating) {
  if (rating <= 4) return ["highsec", "lowsec"];
  if (rating === 5) return ["lowsec"];
  if (rating === 6) return ["lowsec", "nullsec"];
  return ["nullsec"];
}

function buildTargetNameIndex() {
  return new Map(REVIEWED_SITES.map(([, name, factionKey, rating, siteKind = "signature"]) => [name, {
    factionKey,
    factionID: FACTION_IDS[factionKey],
    rating,
    siteKind,
  }]));
}

const builder = createTargetManifestBuilder({
  FAMILY,
  PACK_ID,
  SITE_FAMILY: "combat",
  SITE_KIND: "signature",
  archetypeIDs: [24, 31],
  archetypeLabel: "reviewed DED-complex",
  entryTypeIDs: [19728, 28356, 10124],
  DEFAULT_OUTPUT,
  distributionTarget: "content-packs/build/dedRatedSites-3475087.json",
  scriptPath: "tools/ClientDungeonCompiler/build-ded-rated-site-target-manifest.js",
  EXPECTED_TARGET_COUNT: REVIEWED_SITES.length,
  countGroupField: "factionKey",
  summaryCountKey: "targetCountByFaction",
  expectedCountsByGroup: EXPECTED_TARGET_COUNT_BY_FACTION,
  buildTargetNameIndex,
  resolveTargetEvidence({ sourceDungeonID, resolvedName }) {
    const evidence = REVIEWED_BY_ID.get(sourceDungeonID);
    if (!evidence) return null;
    if (resolvedName !== evidence.resolvedName) {
      return { ...evidence, resolvedNameMismatch: true };
    }
    return evidence;
  },
  factionMismatchReason(dungeon, evidence) {
    if (evidence.resolvedNameMismatch) {
      return `localized name changed; expected \"${evidence.resolvedName}\"`;
    }
    const factionID = Number(dungeon.factionID) || 0;
    return factionID === evidence.factionID
      ? null
      : `client factionID ${factionID} disagrees with reviewed ${evidence.factionKey} factionID ${evidence.factionID}`;
  },
  extraTargetFields(dungeon, evidence) {
    return {
      dedRating: evidence.rating,
      siteKind: evidence.siteKind,
      randomSpawnEligible: evidence.siteKind === "signature",
      securityBands: securityBandsForRating(evidence.rating),
      shipClassRestriction: shipRestrictionForRating(evidence.rating),
      factionScope: evidence.factionKey === "rogue_drones" ? "anywhere" : "local_pirate_region",
      ratingEvidence: dungeon.descriptionID
        ? "client_description_or_reviewed_catalogue"
        : "reviewed_catalogue",
    };
  },
  exclusionRules: EXCLUSION_RULES,
  unclassifiedCategory: "unclassified_non_target_record",
  excludedReason({ category, inMissions, inResources }) {
    if (inMissions) return "referenced by missions.jsonl/objectives.jsonl";
    if (inResources) return "owned by the reviewed resource-dungeon manifest";
    return `not a reviewed canonical DED-rated record (${category})`;
  },
  detailedExclusions: true,
  buildScope(archetypesByID) {
    return {
      archetypeIDs: [24, 31],
      archetypeContentTags: [24, 31].map((id) => ({ id, contentTags: archetypesByID.get(id)?.contentTags || [] })),
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      reviewedSourceDungeonIDs: [...REVIEWED_BY_ID.keys()].sort((a, b) => a - b),
      ratings: [1, 2, 3, 4, 5, 6, 7, 8, 10],
      selectionRules: [
        "sourceDungeonID, localized name, factionID, DED rating, and signature/escalation status must match the committed review ledger",
        "mission references are collected recursively from missions.jsonl and objectives.jsonl",
        "resource-manifest IDs and Mission Specific archetypes 20/21 are excluded",
        "archetype 24 or 31 alone never selects a record",
        "records outside the exact ledger are excluded and individually accounted for",
      ],
      reviewNotes: [
        "There is no DED 9/10 tier.",
        "Drone Infested Mine (10977) and the 10/10 Outgrowth Rogue Drone Hive (2413) are escalation-only templates and are not scheduled as random signatures.",
        "Legacy, static, expedition, and duplicate records are not substituted for a reviewed canonical ID.",
      ],
    };
  },
});

if (require.main === module) {
  builder.main().catch((error) => {
    process.stderr.write(`${error && error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_OUTPUT,
  EXCLUSION_RULES,
  FAMILY,
  PACK_ID,
  REVIEWED_BY_ID,
  REVIEWED_SITES,
  buildManifest: builder.buildManifest,
  buildTargetNameIndex,
  collectDungeonReferences,
  parseArgs: builder.parseArgs,
  securityBandsForRating,
  serializeManifest,
  shipRestrictionForRating,
};
