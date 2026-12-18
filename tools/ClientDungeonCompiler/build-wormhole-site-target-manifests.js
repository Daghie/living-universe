#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifests for the Sleeper wormhole sites from
// the lossless client extraction: one manifest per family.
//
//   wormhole_anomaly  24 combat anomalies (archetype 24, cosmic anomaly beacon)
//   wormhole_data     12 Unsecured data signatures (archetype 45, plus the
//                     archetype-24 Transponder Farm; deadspace signature beacon)
//   wormhole_relic    12 Forgotten relic signatures (archetype 44)
//
// Selection is by explicit evidence: a record is a target only when its
// resolved en-us name is exactly one of the documented site names, its
// archetype is one of the family's archetypes, its client factionID is the
// Sleeper faction (500021), its entry object is the family's beacon, it is
// not referenced by any mission, it is not part of the reviewed resource
// manifest, and it carries NPC anchors. The site's wormhole class comes from
// the documented site tables (the same tables the engine's wormhole class
// rule uses; a test keeps them equal).

const path = require("node:path");

const {
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");
const combatManifest = require("./build-combat-anomaly-target-manifest");

const PACK_ID = "evejs.wormhole-sites";
const SLEEPER_FACTION_ID = 500021;
const SLEEPER_FACTION_KEY = "sleepers";
const COMBAT_ANOMALY_ARCHETYPE_ID = 24;
const RELIC_SITE_ARCHETYPE_ID = 44;
const DATA_SITE_ARCHETYPE_ID = 45;
const COSMIC_ANOMALY_ENTRY_TYPE_ID = 28356;
const DEADSPACE_SIGNATURE_ENTRY_TYPE_ID = 19728;

// Documented site classes (EVE University: Wormhole space; see
// manifests/WORMHOLE_SITE_SPAWNS_RESEARCH.md). The client difficulty encodes
// the class band: 3 for classes 1-2, 4 for classes 3-4, 5 for classes 5-6.
const ANOMALY_CLASSES_BY_NAME = Object.freeze({
  "Perimeter Ambush Point": 1,
  "Perimeter Camp": 1,
  "Phase Catalyst Node": 1,
  "The Line": 1,
  "Perimeter Checkpoint": 2,
  "Perimeter Hangar": 2,
  "The Ruins of Enclave Cohort 27": 2,
  "Sleeper Data Sanctuary": 2,
  "Fortification Frontier Stronghold": 3,
  "Outpost Frontier Stronghold": 3,
  "Solar Cell": 3,
  "The Oruze Construct": 3,
  "Frontier Barracks": 4,
  "Frontier Command Post": 4,
  "Integrated Terminus": 4,
  "Sleeper Information Sanctum": 4,
  "Core Garrison": 5,
  "Core Stronghold": 5,
  "Oruze Osobnyk": 5,
  "Quarantine Area": 5,
  "Core Citadel": 6,
  "Core Bastion": 6,
  "Strange Energy Readings": 6,
  "The Mirror": 6,
});

const DATA_CLASSES_BY_NAME = Object.freeze({
  "Unsecured Perimeter Amplifier": 1,
  "Unsecured Perimeter Information Center": 1,
  "Unsecured Perimeter Comms Relay": 2,
  "Unsecured Perimeter Transponder Farm": 2,
  "Unsecured Frontier Database": 3,
  "Unsecured Frontier Receiver": 3,
  "Unsecured Frontier Digital Nexus": 4,
  "Unsecured Frontier Trinary Hub": 4,
  "Unsecured Frontier Enclave Relay": 5,
  "Unsecured Frontier Server Bank": 5,
  "Unsecured Core Backup Array": 6,
  "Unsecured Core Emergence": 6,
});

const RELIC_CLASSES_BY_NAME = Object.freeze({
  "Forgotten Perimeter Coronation Platform": 1,
  "Forgotten Perimeter Power Array": 1,
  "Forgotten Perimeter Gateway": 2,
  "Forgotten Perimeter Habitation Coils": 2,
  "Forgotten Frontier Quarantine Outpost": 3,
  "Forgotten Frontier Recursive Depot": 3,
  "Forgotten Frontier Conversion Module": 4,
  "Forgotten Frontier Evacuation Center": 4,
  "Forgotten Core Data Field": 5,
  "Forgotten Core Information Pen": 5,
  "Forgotten Core Assembly Hall": 6,
  "Forgotten Core Circuitry Disassembler": 6,
});

const EXPECTED_DIFFICULTY_BY_CLASS = Object.freeze({ 1: 3, 2: 3, 3: 4, 4: 4, 5: 5, 6: 5 });
const CLASS_IDS = Object.freeze([1, 2, 3, 4, 5, 6]);
const TIERS = Object.freeze(CLASS_IDS.map((classID) => ({
  key: `c${classID}`,
  classID,
  name: `Class ${classID}`,
  band: "wormhole",
  expectedDifficulty: EXPECTED_DIFFICULTY_BY_CLASS[classID],
})));

const EXCLUSION_RULES = Object.freeze([
  { category: "sleeper_site_undocumented", pattern: /^(Unsecured|Forgotten) (Perimeter|Frontier|Core) / },
  { category: "sleeper_cache", pattern: /\bSleeper Cache\b/i },
  { category: "pirate_or_drone_exploration_site", pattern: /^(Local |Regional |Central |Crumbling |Decayed |Ruined |Looted |Pristine |Abandoned Research Complex|Detected )/ },
  { category: "training_or_event_site", pattern: /\b(training site|warpath|drifter hive|drone swarm|smuggler|conduit|biocybernetic|dojo|escalation test|test dungeon|scratch|safe spot)\b/i },
  ...combatManifest.EXCLUSION_RULES,
]);

function buildNameIndex(classesByName) {
  const byName = new Map();
  for (const [name, classID] of Object.entries(classesByName)) {
    byName.set(name, {
      factionID: SLEEPER_FACTION_ID,
      factionKey: SLEEPER_FACTION_KEY,
      variant: "base",
      tier: `c${classID}`,
      tierName: `Class ${classID}`,
      classID,
      band: "wormhole",
      expectedDifficulty: EXPECTED_DIFFICULTY_BY_CLASS[classID],
    });
  }
  return byName;
}

function expectedCountsByTier(classesByName) {
  const counts = {};
  for (const classID of Object.values(classesByName)) {
    counts[`c${classID}`] = (counts[`c${classID}`] || 0) + 1;
  }
  return counts;
}

function factionMismatchReason(dungeon) {
  const factionID = Number.isFinite(Number(dungeon.factionID)) ? Math.trunc(Number(dungeon.factionID)) : 0;
  return factionID !== SLEEPER_FACTION_ID
    ? `client factionID ${factionID} is not the Sleeper faction ${SLEEPER_FACTION_ID}`
    : null;
}

function extraTargetFields(dungeon, evidence) {
  return {
    wormholeClassID: evidence.classID,
    wormholeClasses: [evidence.classID],
  };
}

function buildScopeFor(familySpec) {
  return (archetypesByID) => ({
    archetypeIDs: [...familySpec.archetypeIDs],
    archetypeContentTags: Object.fromEntries(familySpec.archetypeIDs.map((archetypeID) => [
      String(archetypeID),
      archetypesByID.get(archetypeID) && archetypesByID.get(archetypeID).contentTags || [],
    ])),
    missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
    factions: [{ namePrefixes: [], factionID: SLEEPER_FACTION_ID, factionKey: SLEEPER_FACTION_KEY }],
    variants: ["base"],
    tiers: TIERS.map((tier) => ({ ...tier })),
    siteClassesByName: { ...familySpec.classesByName },
    selectionRules: [
      `archetypeID must be one of ${familySpec.archetypeIDs.join(", ")}`,
      "resolved en-us dungeon name must be exactly one of the documented Sleeper site names of this family",
      `client factionID must be the Sleeper faction (${SLEEPER_FACTION_ID})`,
      `entryTypeID must be ${familySpec.entryTypeID}`,
      "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
      "dungeon must not be in the reviewed resource manifest",
      "dungeon must have rooms, objects, and at least one NPC entity anchor",
    ],
    reviewNotes: [
      "The client difficulty encodes the class band (3 for classes 1-2, 4 for classes 3-4, 5 for classes 5-6); the exact class comes from the documented site tables and is written on every target as wormholeClassID/wormholeClasses.",
      "The client trigger flags do not carry the documented wave structure (a Core Citadel has twelve on-load anchors and one deferred anchor while it runs four waves); the compiler reconstructs waves from the class profile.",
      ...familySpec.reviewNotes,
    ],
  });
}

function createFamilyBuilder(familySpec) {
  return createTargetManifestBuilder({
    FAMILY: familySpec.family,
    PACK_ID,
    SITE_FAMILY: familySpec.siteFamily,
    SITE_KIND: familySpec.siteKind,
    archetypeIDs: familySpec.archetypeIDs,
    archetypeID: familySpec.archetypeIDs[0],
    archetypeLabel: familySpec.archetypeLabel,
    entryTypeID: familySpec.entryTypeID,
    DEFAULT_OUTPUT: familySpec.output,
    distributionTarget: familySpec.distributionTarget,
    scriptPath: "tools/ClientDungeonCompiler/build-wormhole-site-target-manifests.js",
    EXPECTED_TARGET_COUNT: Object.keys(familySpec.classesByName).length,
    countGroupField: "siteTier",
    summaryCountKey: "targetCountByTier",
    expectedCountsByGroup: expectedCountsByTier(familySpec.classesByName),
    buildTargetNameIndex: () => buildNameIndex(familySpec.classesByName),
    factionMismatchReason,
    extraTargetFields,
    exclusionRules: EXCLUSION_RULES,
    unclassifiedCategory: familySpec.unclassifiedCategory,
    excludedReason: "name is not a documented Sleeper wormhole site of this family",
    buildScope: buildScopeFor(familySpec),
  });
}

const FAMILY_SPECS = Object.freeze({
  wormhole_anomaly: Object.freeze({
    family: "wormhole_anomaly",
    siteFamily: "combat",
    siteKind: "anomaly",
    archetypeIDs: [COMBAT_ANOMALY_ARCHETYPE_ID],
    archetypeLabel: "combat-anomaly",
    entryTypeID: COSMIC_ANOMALY_ENTRY_TYPE_ID,
    classesByName: ANOMALY_CLASSES_BY_NAME,
    output: path.join(MANIFESTS_ROOT, "wormhole-anomalies-3475087.json"),
    distributionTarget: "content-packs/build/wormholeAnomalies-3475087.json",
    unclassifiedCategory: "unclassified_combat_anomaly_archetype",
    reviewNotes: [
      "The 24 Sleeper anomalies are the only Sleeper-faction archetype-24 records with the cosmic anomaly beacon apart from the drone anomalies (owned by evejs.drone-anomalies) and test or event records.",
    ],
  }),
  wormhole_data: Object.freeze({
    family: "wormhole_data",
    siteFamily: "data",
    siteKind: "signature",
    archetypeIDs: [DATA_SITE_ARCHETYPE_ID, COMBAT_ANOMALY_ARCHETYPE_ID],
    archetypeLabel: "data-site",
    entryTypeID: DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
    classesByName: DATA_CLASSES_BY_NAME,
    output: path.join(MANIFESTS_ROOT, "wormhole-data-3475087.json"),
    distributionTarget: "content-packs/build/wormholeData-3475087.json",
    unclassifiedCategory: "unclassified_data_site_archetype",
    reviewNotes: [
      "Unsecured Perimeter Transponder Farm (3752) is filed under archetype 24 in the client while the other eleven data sites are archetype 45; its deadspace signature beacon and name make it a data site.",
      "Unsecured Perimeter Information Nexus (3757, difficulty 2) is not a documented site and is excluded with the sleeper_site_undocumented category.",
    ],
  }),
  wormhole_relic: Object.freeze({
    family: "wormhole_relic",
    siteFamily: "relic",
    siteKind: "signature",
    archetypeIDs: [RELIC_SITE_ARCHETYPE_ID],
    archetypeLabel: "relic-site",
    entryTypeID: DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
    classesByName: RELIC_CLASSES_BY_NAME,
    output: path.join(MANIFESTS_ROOT, "wormhole-relic-3475087.json"),
    distributionTarget: "content-packs/build/wormholeRelic-3475087.json",
    unclassifiedCategory: "unclassified_relic_site_archetype",
    reviewNotes: [
      "The twelve Forgotten relic sites are the only Sleeper-faction archetype-44 records with the documented names; the rogue drone relic sites of the same archetype stay in the base.",
    ],
  }),
});

const builders = Object.freeze(Object.fromEntries(
  Object.entries(FAMILY_SPECS).map(([family, familySpec]) => [family, createFamilyBuilder(familySpec)]),
));

async function main(argv = process.argv.slice(2)) {
  const familyArgIndex = argv.indexOf("--family");
  const families = familyArgIndex >= 0 ? [argv[familyArgIndex + 1]] : Object.keys(FAMILY_SPECS);
  const passThrough = familyArgIndex >= 0 ? [...argv.slice(0, familyArgIndex), ...argv.slice(familyArgIndex + 2)] : argv;
  for (const family of families) {
    if (!builders[family]) {
      throw new Error(`Unknown wormhole site family: ${family}`);
    }
    await builders[family].main(passThrough);
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  ANOMALY_CLASSES_BY_NAME,
  CLASS_IDS,
  DATA_CLASSES_BY_NAME,
  EXCLUSION_RULES,
  EXPECTED_DIFFICULTY_BY_CLASS,
  FAMILY_SPECS,
  PACK_ID,
  RELIC_CLASSES_BY_NAME,
  SLEEPER_FACTION_ID,
  SLEEPER_FACTION_KEY,
  TIERS,
  buildManifest: (family, options) => builders[family].buildManifest(options),
  builders,
  buildNameIndex,
  collectDungeonReferences,
  main,
  serializeManifest,
};
