#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifests for the booster (drug) production
// sites, one manifest per family.
//
//   booster_lab       16 low-sec sites: a Chemical Lab or Gas Processing Site
//                     per faction and a Distribution Base per booster line
//   booster_facility  16 null-sec sites: a Production Facility per booster
//                     line and the eight five-room Digital complexes
//
// Selection is by exact name. The archetypes are mixed (45 for the labs, gas
// processing sites and Digital complexes, 29 for the distribution bases and
// production facilities), so the name and the client factionID carry the
// boundary rather than the archetype.

const path = require("node:path");

const {
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");
const combatManifest = require("./build-combat-anomaly-target-manifest");
const composition = require("./spec/boosterSiteComposition");

const PACK_ID = "evejs.booster-production";
const ARCHETYPE_IDS = Object.freeze([29, 45]);
const DEADSPACE_SIGNATURE_ENTRY_TYPE_ID = 19728;

const FACTION_BY_KEY = Object.freeze({
  angels: { namePart: "Angel", factionID: 500011 },
  blood: { namePart: "Blood Raider", factionID: 500012 },
  guristas: { namePart: "Guristas", factionID: 500010 },
  sanshas: { namePart: "Sansha", factionID: 500019 },
  serpentis: { namePart: "Serpentis", factionID: 500020 },
});

// The client carries a Chemical Lab for four factions and a Gas Processing
// Site for four; Sansha has no Chemical Lab and Blood Raiders no Gas
// Processing Site.
const CHEMICAL_LAB_FACTIONS = Object.freeze(["angels", "blood", "guristas", "serpentis"]);
const GAS_PROCESSING_FACTIONS = Object.freeze(["angels", "guristas", "sanshas", "serpentis"]);

function labEntries() {
  const entries = [];
  for (const factionKey of CHEMICAL_LAB_FACTIONS) {
    entries.push({
      name: `${FACTION_BY_KEY[factionKey].namePart} Chemical Lab`,
      tier: "chemical_lab",
      factionKey,
      boosterLine: "",
      expectedDifficulty: 3,
    });
  }
  for (const factionKey of GAS_PROCESSING_FACTIONS) {
    entries.push({
      name: `${FACTION_BY_KEY[factionKey].namePart} Gas Processing Site`,
      tier: "gas_processing_site",
      factionKey,
      boosterLine: "",
      expectedDifficulty: 3,
    });
  }
  for (const line of composition.BOOSTER_LINES) {
    // The Serpentis Drop line's base is named "... Drop Distribution" in the client.
    const name = line.key === "drop" ? `${line.namePart} Distribution` : `${line.namePart} Distribution Base`;
    entries.push({
      name,
      tier: "distribution_base",
      factionKey: line.factionKey,
      boosterLine: line.key,
      expectedDifficulty: 4,
    });
  }
  return entries;
}

function facilityEntries() {
  const entries = [];
  for (const line of composition.BOOSTER_LINES) {
    entries.push({
      name: `${line.namePart} Production Facility`,
      tier: "production_facility",
      factionKey: line.factionKey,
      boosterLine: line.key,
      expectedDifficulty: 4,
    });
    entries.push({
      name: line.digital,
      tier: "digital_complex",
      factionKey: line.factionKey,
      boosterLine: line.key,
      expectedDifficulty: 4,
    });
  }
  return entries;
}

function buildNameIndex(entries) {
  const byName = new Map();
  for (const entry of entries) {
    byName.set(entry.name, {
      factionID: FACTION_BY_KEY[entry.factionKey].factionID,
      factionKey: entry.factionKey,
      variant: "base",
      tier: entry.tier,
      tierName: composition.TIERS[entry.tier].label,
      boosterLine: entry.boosterLine,
      band: composition.TIERS[entry.tier].securityBands[0],
      expectedDifficulty: entry.expectedDifficulty,
    });
  }
  return byName;
}

function expectedCountsByTier(entries) {
  const counts = {};
  for (const entry of entries) {
    counts[entry.tier] = (counts[entry.tier] || 0) + 1;
  }
  return counts;
}

const EXCLUSION_RULES = Object.freeze([
  { category: "edencom_or_triglavian_facility", pattern: /^(EDENCOM|Triglavian) /i },
  { category: "pirate_exploration_site", pattern: /^(Crumbling|Decayed|Ruined|Local|Regional|Central|Looted|Ransacked|Pristine) / },
  { category: "sovereignty_detected_exploration_site", pattern: /^Detected / },
  { category: "drone_region_data_site", pattern: /^(Abandoned|Derelict) Research Complex/ },
  { category: "sleeper_wormhole_site", pattern: /^(Unsecured|Forgotten) (Perimeter|Frontier|Core) |Sleeper Cache/ },
  { category: "training_or_event_site", pattern: /\b(training site|warpath|conduit|crimson harvest|operations? cent(er|re)|impound|air |guri malakim|smuggler)\b/i },
  ...combatManifest.EXCLUSION_RULES,
]);

function factionMismatchReason(dungeon, evidence) {
  const factionID = Number.isFinite(Number(dungeon.factionID)) ? Math.trunc(Number(dungeon.factionID)) : 0;
  return factionID !== evidence.factionID
    ? `client factionID ${factionID} disagrees with the ${evidence.factionKey} site name`
    : null;
}

function extraTargetFields(dungeon, evidence) {
  return {
    boosterLine: evidence.boosterLine,
    securityBands: [...composition.TIERS[evidence.tier].securityBands],
    boosterTiers: [...composition.TIERS[evidence.tier].boosterTiers],
  };
}

function createFamilyBuilder(familySpec) {
  const entries = familySpec.entries();
  return createTargetManifestBuilder({
    FAMILY: familySpec.family,
    PACK_ID,
    SITE_FAMILY: "combat_hacking",
    SITE_KIND: "signature",
    archetypeIDs: [...ARCHETYPE_IDS],
    archetypeID: ARCHETYPE_IDS[0],
    archetypeLabel: "booster-production",
    entryTypeID: DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
    DEFAULT_OUTPUT: familySpec.output,
    distributionTarget: familySpec.distributionTarget,
    scriptPath: "tools/ClientDungeonCompiler/build-booster-site-target-manifests.js",
    EXPECTED_TARGET_COUNT: entries.length,
    countGroupField: "siteTier",
    summaryCountKey: "targetCountByTier",
    expectedCountsByGroup: expectedCountsByTier(entries),
    buildTargetNameIndex: () => buildNameIndex(entries),
    factionMismatchReason,
    extraTargetFields,
    exclusionRules: EXCLUSION_RULES,
    unclassifiedCategory: familySpec.unclassifiedCategory,
    excludedReason: "name is not a reviewed booster production site of this family",
    buildScope: () => ({
      archetypeID: ARCHETYPE_IDS[0],
      archetypeIDs: [...ARCHETYPE_IDS],
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      factions: Object.entries(FACTION_BY_KEY).map(([factionKey, faction]) => ({ factionKey, ...faction })),
      variants: ["base"],
      boosterLines: composition.BOOSTER_LINES.map((line) => ({ ...line })),
      tiers: Object.entries(composition.TIERS)
        .filter(([, tier]) => tier.family === familySpec.family)
        .map(([key, tier]) => ({ key, label: tier.label, securityBands: [...tier.securityBands], boosterTiers: [...tier.boosterTiers] })),
      selectionRules: [
        `archetypeID must be one of ${ARCHETYPE_IDS.join(", ")}`,
        "resolved en-us dungeon name must be exactly one of the reviewed booster site names",
        "client factionID must match the pirate faction that runs the booster line",
        `entryTypeID must be the deadspace signature beacon (${DEADSPACE_SIGNATURE_ENTRY_TYPE_ID})`,
        "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
        "dungeon must not be in the reviewed resource manifest",
        "dungeon must have rooms, objects and NPC entity anchors",
      ],
      reviewNotes: [
        "The probe scanner shows these as gas signatures (the Digital complexes as combat), but they hold no harvestable gas: they are combat and hacking sites and the pack keeps them in the combat_hacking family.",
        "The archetype does not separate them: the labs, gas processing sites and Digital complexes are archetype 45 and the distribution bases and production facilities archetype 29, so the name and factionID carry the boundary.",
        ...familySpec.reviewNotes,
      ],
    }),
  });
}

const FAMILY_SPECS = Object.freeze({
  booster_lab: Object.freeze({
    family: "booster_lab",
    entries: labEntries,
    output: path.join(MANIFESTS_ROOT, "booster-lab-3475087.json"),
    distributionTarget: "content-packs/build/boosterLab-3475087.json",
    unclassifiedCategory: "unclassified_booster_lab_archetype",
    reviewNotes: [
      "The client carries a Chemical Lab for the Angel, Blood Raider, Guristas and Serpentis factions and a Gas Processing Site for Angel, Guristas, Sansha and Serpentis; a Sansha Chemical Lab and a Blood Raider Gas Processing Site do not exist as client records.",
      "The Serpentis Drop line's low-sec site is named Core Runner Drop Distribution, without the word Base.",
    ],
  }),
  booster_facility: Object.freeze({
    family: "booster_facility",
    entries: facilityEntries,
    output: path.join(MANIFESTS_ROOT, "booster-facility-3475087.json"),
    distributionTarget: "content-packs/build/boosterFacility-3475087.json",
    unclassifiedCategory: "unclassified_booster_facility_archetype",
    reviewNotes: [
      "The eight Digital complexes are five rooms behind acceleration gates; every other booster site is a single room.",
      "EDENCOM Production Facility shares the words but is an archetype-43 faction site with no pirate faction and is excluded with the edencom_or_triglavian_facility category.",
    ],
  }),
});

const builders = Object.freeze(Object.fromEntries(
  Object.entries(FAMILY_SPECS).map(([family, familySpec]) => [family, createFamilyBuilder(familySpec)]),
));

async function main(argv = process.argv.slice(2)) {
  const familyArgIndex = argv.indexOf("--family");
  const families = familyArgIndex >= 0 ? [argv[familyArgIndex + 1]] : Object.keys(FAMILY_SPECS);
  const passThrough = familyArgIndex >= 0
    ? [...argv.slice(0, familyArgIndex), ...argv.slice(familyArgIndex + 2)]
    : argv;
  for (const family of families) {
    if (!builders[family]) {
      throw new Error(`Unknown booster site family: ${family}`);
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
  ARCHETYPE_IDS,
  EXCLUSION_RULES,
  FACTION_BY_KEY,
  FAMILY_SPECS,
  PACK_ID,
  buildManifest: (family, options) => builders[family].buildManifest(options),
  buildNameIndex,
  builders,
  collectDungeonReferences,
  facilityEntries,
  labEntries,
  main,
  serializeManifest,
};
