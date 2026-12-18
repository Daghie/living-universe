#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifest for the ghost sites (Lesser, Standard,
// Improved and Superior Covert Research Facilities of the five pirate
// factions) from the lossless client extraction.
//
// Selection is by explicit evidence, never by archetype alone: a record is a
// target only when its resolved en-us name is exactly one of the twenty tier
// names, its archetype is the ghost-site archetype (39), its client factionID
// agrees with the faction in the name, its entry object is the deadspace
// signature beacon, it is not referenced by any mission, it is not part of the
// reviewed resource manifest, and it carries the response-fleet anchor. The
// two remaining archetype-39 records (a TEST copy of the Besieged event site
// and a Contested Guristas stub) are listed as excluded with a category.

const path = require("node:path");

const {
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");
const combatManifest = require("./build-combat-anomaly-target-manifest");

const FAMILY = "ghost";
const PACK_ID = "evejs.ghost-sites";
const GHOST_SITE_ARCHETYPE_ID = 39;
// Ghost sites are cosmic signatures; their entry object is the deadspace signature beacon.
const DEADSPACE_SIGNATURE_ENTRY_TYPE_ID = 19728;
const DEFAULT_OUTPUT = path.join(MANIFESTS_ROOT, "ghost-sites-3475087.json");

// The reviewed content boundary. A record must match one of these exactly.
const FACTIONS = Object.freeze([
  { namePrefixes: ["Angel"], factionID: 500011, factionKey: "angels" },
  { namePrefixes: ["Blood Raider"], factionID: 500012, factionKey: "blood" },
  { namePrefixes: ["Guristas"], factionID: 500010, factionKey: "guristas" },
  { namePrefixes: ["Sansha"], factionID: 500019, factionKey: "sanshas" },
  { namePrefixes: ["Serpentis"], factionID: 500020, factionKey: "serpentis" },
]);
const VARIANTS = Object.freeze([{ key: "base", namePart: "" }]);
// The client difficulty field is 3 on every ghost site; the tier (and so the
// security band) is carried by the name alone.
const TIERS = Object.freeze([
  { key: "lesser", name: "Lesser", band: "highsec", expectedDifficulty: 3 },
  { key: "standard", name: "Standard", band: "lowsec", expectedDifficulty: 3 },
  { key: "improved", name: "Improved", band: "nullsec", expectedDifficulty: 3 },
  { key: "superior", name: "Superior", band: "wormhole", expectedDifficulty: 3 },
]);

// Reviewed counts. The build fails if the source drifts away from them.
const EXPECTED_TARGET_COUNT = 20;
const EXPECTED_TARGET_COUNT_BY_FACTION = Object.freeze({
  angels: 4,
  blood: 4,
  guristas: 4,
  sanshas: 4,
  serpentis: 4,
});

const EXCLUSION_RULES = Object.freeze([
  { category: "ghost_site_test_or_event", pattern: /\b(test|contested|besieged)\b/i },
  ...combatManifest.EXCLUSION_RULES,
]);

function buildTargetNameIndex() {
  const byName = new Map();
  for (const faction of FACTIONS) {
    for (const prefix of faction.namePrefixes) {
      for (const variant of VARIANTS) {
        for (const tier of TIERS) {
          byName.set(`${tier.name} ${variant.namePart}${prefix} Covert Research Facility`, {
            factionID: faction.factionID,
            factionKey: faction.factionKey,
            factionNamePrefix: prefix,
            variant: variant.key,
            tier: tier.key,
            tierName: tier.name,
            band: tier.band,
            expectedDifficulty: tier.expectedDifficulty,
          });
        }
      }
    }
  }
  return byName;
}

const builder = createTargetManifestBuilder({
  FAMILY,
  PACK_ID,
  SITE_FAMILY: "ghost",
  SITE_KIND: "signature",
  archetypeID: GHOST_SITE_ARCHETYPE_ID,
  archetypeLabel: "ghost-site",
  entryTypeID: DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
  DEFAULT_OUTPUT,
  distributionTarget: "content-packs/build/ghostSites-3475087.json",
  scriptPath: "tools/ClientDungeonCompiler/build-ghost-site-target-manifest.js",
  EXPECTED_TARGET_COUNT,
  countGroupField: "factionKey",
  summaryCountKey: "targetCountByFaction",
  expectedCountsByGroup: EXPECTED_TARGET_COUNT_BY_FACTION,
  buildTargetNameIndex,
  factionMismatchReason(dungeon, evidence) {
    const factionID = Number.isFinite(Number(dungeon.factionID)) ? Math.trunc(Number(dungeon.factionID)) : 0;
    return factionID !== evidence.factionID
      ? `client factionID ${factionID} disagrees with the ${evidence.factionKey} name`
      : null;
  },
  exclusionRules: EXCLUSION_RULES,
  unclassifiedCategory: "unclassified_ghost_site_archetype",
  excludedReason: "name is not a reviewed ghost site tier",
  buildScope(archetypesByID) {
    return {
      archetypeID: GHOST_SITE_ARCHETYPE_ID,
      archetypeContentTags: archetypesByID.get(GHOST_SITE_ARCHETYPE_ID) && archetypesByID.get(GHOST_SITE_ARCHETYPE_ID).contentTags || [],
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      factions: FACTIONS.map((faction) => ({ ...faction })),
      variants: VARIANTS.map((variant) => variant.key),
      tiers: TIERS.map((tier) => ({ ...tier })),
      selectionRules: [
        `archetypeID must be ${GHOST_SITE_ARCHETYPE_ID}`,
        "resolved en-us dungeon name must be exactly '<Lesser|Standard|Improved|Superior> <Faction> Covert Research Facility'",
        "client factionID must match the faction named in the dungeon name",
        `entryTypeID must be the deadspace signature beacon (${DEADSPACE_SIGNATURE_ENTRY_TYPE_ID})`,
        "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
        "dungeon must not be in the reviewed resource manifest",
        "dungeon must have rooms, objects, and at least one NPC entity anchor (the response fleet spawner)",
      ],
      reviewNotes: [
        "Every ghost site carries client difficulty 3; the tier name alone decides the security band (Lesser high-sec, Standard low-sec, Improved null-sec, Superior wormholes).",
        "Every site has one trigger-spawn anchor on its entry beacon: the response fleet. The compiler turns it into a single visible-countdown encounter instead of an on-load wave.",
        "The research caches are client objects of the Spawn Container group: four main caches in a square on the site plane, plus, in the Lesser and Standard layouts only, a bonus cache hanging about 15-19 km above the warp-in. Improved and Superior layouts carry four caches.",
        "TEST Besieged Covert Research Facility (5580) and Contested Guristas Covert Research Facility (5581) are excluded with the ghost_site_test_or_event category.",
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
  DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
  EXCLUSION_RULES,
  EXPECTED_TARGET_COUNT,
  FACTIONS,
  FAMILY,
  GHOST_SITE_ARCHETYPE_ID,
  PACK_ID,
  TIERS,
  VARIANTS,
  buildManifest: builder.buildManifest,
  buildTargetNameIndex,
  classifyExcludedName: builder.classifyExcludedName,
  collectDungeonReferences,
  parseArgs: builder.parseArgs,
  serializeManifest,
};
