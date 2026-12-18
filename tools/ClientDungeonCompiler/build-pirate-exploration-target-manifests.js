#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifests for the pirate relic and data cosmic
// signatures, one manifest per family.
//
//   pirate_relic  archetype 44: Crumbling (high-sec), Decayed (low-sec) and
//                 Ruined (null-sec and wormhole classes 1-3) sites
//   pirate_data   archetype 45: Local (high-sec), Regional (low-sec) and
//                 Central (null-sec and wormhole classes 1-3) sites
//
// Selection is by exact name: "<Tier> <Faction> <Suffix>", where the tier and
// suffix lists come from EVE University's list of data and relic sites and the
// faction is the client factionID. Everything else of the two archetypes is
// listed with the reason it was left out. Three whole prefixes are excluded on
// purpose: Looted, Ransacked and Pristine were the pre-Odyssey salvaging
// sites, removed from Tranquility on 4 June 2013 ("Salvaging sites have been
// removed", Odyssey patch notes) and left behind in the client data.

const path = require("node:path");

const {
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");
const combatManifest = require("./build-combat-anomaly-target-manifest");
const composition = require("./spec/pirateExplorationComposition");

const PACK_ID = "evejs.pirate-exploration";
const RELIC_ARCHETYPE_ID = 44;
const DATA_ARCHETYPE_ID = 45;
const DEADSPACE_SIGNATURE_ENTRY_TYPE_ID = 19728;

// The five pirate factions plus the rogue drones, whose four Ruined relic
// sites were added in the Revenant expansion (12 November 2024).
const PIRATE_FACTIONS = Object.freeze([
  { namePart: "Angel", factionID: 500011, factionKey: "angels" },
  { namePart: "Blood Raider", factionID: 500012, factionKey: "blood" },
  { namePart: "Guristas", factionID: 500010, factionKey: "guristas" },
  { namePart: "Sansha", factionID: 500019, factionKey: "sanshas" },
  { namePart: "Serpentis", factionID: 500020, factionKey: "serpentis" },
]);
const ROGUE_DRONE_FACTION = Object.freeze({
  namePart: "Rogue Drone",
  factionID: 500021,
  factionKey: "rogue_drones",
});

// Tier -> suffixes, from EVE University's list of data and relic sites. The
// spellings are the client's (Rock Formations is plural there).
const RELIC_TIERS = Object.freeze([
  {
    key: "crumbling",
    namePart: "Crumbling",
    band: "highsec",
    expectedDifficulty: 2,
    factions: PIRATE_FACTIONS,
    suffixes: [
      "Antiquated Outpost", "Excavation", "Crystal Quarry", "Solar Harvesters",
      "Explosive Debris", "Stone Formation", "Abandoned Colony", "Mining Installation",
    ],
  },
  {
    key: "decayed",
    namePart: "Decayed",
    band: "lowsec",
    expectedDifficulty: 3,
    factions: PIRATE_FACTIONS,
    suffixes: [
      "Excavation", "Particle Accelerator", "Collision Site", "Mass Grave",
      "Lone Vessel", "Rock Formations", "Mining Installation", "Quarry",
    ],
  },
  {
    key: "ruined",
    namePart: "Ruined",
    band: "nullsec",
    expectedDifficulty: 4,
    factions: [...PIRATE_FACTIONS, ROGUE_DRONE_FACTION],
    suffixes: ["Monument Site", "Temple Site", "Science Outpost", "Crystal Quarry"],
  },
]);

const DATA_TIERS = Object.freeze([
  {
    key: "local",
    namePart: "Local",
    band: "highsec",
    expectedDifficulty: 2,
    factions: PIRATE_FACTIONS,
    suffixes: [
      "Mainframe", "Virus Test Site", "Data Processing Center", "Shattered Life-Support Unit",
      "Data Terminal", "Production Installation", "Backup Server", "Minor Shipyard",
    ],
  },
  {
    key: "regional",
    namePart: "Regional",
    band: "lowsec",
    expectedDifficulty: 3,
    factions: PIRATE_FACTIONS,
    suffixes: [
      "Data Fortress", "Mainframe", "Command Center", "Data Processing Center",
      "Data Mining Site", "Data Terminal", "Backup Server", "Secure Server",
    ],
  },
  {
    key: "central",
    namePart: "Central",
    band: "nullsec",
    expectedDifficulty: 4,
    factions: PIRATE_FACTIONS,
    suffixes: ["Sparking Transmitter", "Survey Site", "Command Center", "Data Mining Site"],
  },
]);

const EXCLUSION_RULES = Object.freeze([
  {
    category: "legacy_salvaging_site_removed_by_odyssey",
    pattern: /^(Looted|Ransacked|Pristine) /,
  },
  {
    category: "sovereignty_detected_exploration_site",
    pattern: /^Detected /,
  },
  {
    category: "drone_region_data_site",
    pattern: /^(Abandoned|Derelict) Research Complex/,
  },
  {
    category: "sleeper_wormhole_site",
    pattern: /^(Unsecured|Forgotten) (Perimeter|Frontier|Core) |Sleeper Cache/,
  },
  {
    category: "booster_production_site",
    pattern: /(Chemical Lab|Gas Processing Site|Distribution Base|Drop Distribution|Production Facility)$|^Digital /,
  },
  {
    category: "combat_relic_ruins_site",
    // "Crumbling Ruins" and its siblings are null-sec combat sites that share
    // a prefix with the high-sec relic tier but carry no faction in the name.
    pattern: /^(Ancient|Bloated|Crumbling|Festering|Forgotten|Hidden|Murky|Wispy) Ruins$/,
  },
  {
    category: "training_or_event_site",
    pattern: /\b(training site|warpath|conduit|crimson harvest|operations? cent(er|re)|impound|air |guri malakim|smuggler)\b/i,
  },
  ...combatManifest.EXCLUSION_RULES,
]);

function buildNameIndex(tiers) {
  const byName = new Map();
  for (const tier of tiers) {
    for (const faction of tier.factions) {
      for (const suffix of tier.suffixes) {
        byName.set(`${tier.namePart} ${faction.namePart} ${suffix}`, {
          factionID: faction.factionID,
          factionKey: faction.factionKey,
          variant: "base",
          tier: tier.key,
          tierName: tier.namePart,
          band: tier.band,
          suffix,
          expectedDifficulty: tier.expectedDifficulty,
        });
      }
    }
  }
  return byName;
}

function expectedCountsByTier(tiers) {
  return Object.fromEntries(tiers.map((tier) => [tier.key, tier.factions.length * tier.suffixes.length]));
}

function factionMismatchReason(dungeon, evidence) {
  const factionID = Number.isFinite(Number(dungeon.factionID)) ? Math.trunc(Number(dungeon.factionID)) : 0;
  return factionID !== evidence.factionID
    ? `client factionID ${factionID} disagrees with the ${evidence.factionKey} name`
    : null;
}

function extraTargetFields(dungeon, evidence) {
  const wormholeClasses = composition.resolveWormholeClasses(evidence.tier);
  return {
    securityBands: composition.resolveSecurityBands(evidence.tier),
    siteSuffix: evidence.suffix,
    ...(wormholeClasses ? { wormholeClasses, wormholeShatteredAlso: true } : {}),
  };
}

function createFamilyBuilder(familySpec) {
  return createTargetManifestBuilder({
    FAMILY: familySpec.family,
    PACK_ID,
    SITE_FAMILY: familySpec.siteFamily,
    SITE_KIND: "signature",
    archetypeIDs: [familySpec.archetypeID],
    archetypeID: familySpec.archetypeID,
    archetypeLabel: familySpec.archetypeLabel,
    entryTypeID: DEADSPACE_SIGNATURE_ENTRY_TYPE_ID,
    DEFAULT_OUTPUT: familySpec.output,
    distributionTarget: familySpec.distributionTarget,
    scriptPath: "tools/ClientDungeonCompiler/build-pirate-exploration-target-manifests.js",
    EXPECTED_TARGET_COUNT: Object.values(expectedCountsByTier(familySpec.tiers)).reduce((sum, count) => sum + count, 0),
    countGroupField: "siteTier",
    summaryCountKey: "targetCountByTier",
    expectedCountsByGroup: expectedCountsByTier(familySpec.tiers),
    buildTargetNameIndex: () => buildNameIndex(familySpec.tiers),
    factionMismatchReason,
    extraTargetFields,
    dedupeByResolvedName: true,
    // Odyssey removed every NPC from relic and data sites.
    requireEntityAnchors: false,
    exclusionRules: EXCLUSION_RULES,
    unclassifiedCategory: familySpec.unclassifiedCategory,
    excludedReason: "name is not a documented pirate exploration site of this family",
    buildScope: (archetypesByID) => ({
      archetypeID: familySpec.archetypeID,
      archetypeIDs: [familySpec.archetypeID],
      archetypeContentTags: (archetypesByID.get(familySpec.archetypeID) || {}).contentTags || [],
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      factions: familySpec.tiers[0].factions.map((faction) => ({ ...faction })),
      variants: ["base"],
      tiers: familySpec.tiers.map((tier) => ({
        key: tier.key,
        name: tier.namePart,
        band: tier.band,
        expectedDifficulty: tier.expectedDifficulty,
        suffixCount: tier.suffixes.length,
        factionCount: tier.factions.length,
        securityBands: composition.resolveSecurityBands(tier.key),
        wormholeClasses: composition.resolveWormholeClasses(tier.key),
      })),
      selectionRules: [
        `archetypeID must be ${familySpec.archetypeID}`,
        `resolved en-us dungeon name must be exactly "<${familySpec.tiers.map((tier) => tier.namePart).join("|")}> <Faction> <Suffix>" from the reviewed suffix lists`,
        "client factionID must match the faction named in the dungeon name",
        `entryTypeID must be the deadspace signature beacon (${DEADSPACE_SIGNATURE_ENTRY_TYPE_ID})`,
        "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
        "dungeon must not be in the reviewed resource manifest",
        "dungeon must have rooms and objects",
        "where two client records share a name the lower dungeon ID is the target and the other is quarantined",
      ],
      reviewNotes: [
        "The site's name tier is its security band: Crumbling and Local are high-sec, Decayed and Regional low-sec, Ruined and Central null-sec plus wormhole classes 1 to 3. The client difficulty only tracks the tier and cannot express it.",
        "These sites hold no NPCs. Odyssey removed every spawn from relic and data sites and the client records carry no entity anchors.",
        "Looted, Ransacked and Pristine records are the pre-Odyssey salvaging sites (they needed a Salvager, not an Analyzer) and were removed from the game on 4 June 2013; they are excluded with the legacy_salvaging_site_removed_by_odyssey category.",
        ...familySpec.reviewNotes,
      ],
    }),
  });
}

const FAMILY_SPECS = Object.freeze({
  pirate_relic: Object.freeze({
    family: "pirate_relic",
    siteFamily: "relic",
    archetypeID: RELIC_ARCHETYPE_ID,
    archetypeLabel: "relic-site",
    tiers: RELIC_TIERS,
    output: path.join(MANIFESTS_ROOT, "pirate-relic-3475087.json"),
    distributionTarget: "content-packs/build/pirateRelic-3475087.json",
    unclassifiedCategory: "unclassified_relic_site_archetype",
    reviewNotes: [
      "The four Ruined Rogue Drone sites are part of the Ruined tier; they were added in the Revenant expansion on 12 November 2024 and reach the eight drone regions through the local pirate faction rule.",
      "Crumbling Ruins and its siblings (Ancient, Bloated, Festering, Forgotten, Hidden, Murky, Wispy Ruins) are null-sec combat sites that carry no faction in the name and are excluded with the combat_relic_ruins_site category.",
    ],
  }),
  pirate_data: Object.freeze({
    family: "pirate_data",
    siteFamily: "data",
    archetypeID: DATA_ARCHETYPE_ID,
    archetypeLabel: "data-site",
    tiers: DATA_TIERS,
    output: path.join(MANIFESTS_ROOT, "pirate-data-3475087.json"),
    distributionTarget: "content-packs/build/pirateData-3475087.json",
    unclassifiedCategory: "unclassified_data_site_archetype",
    reviewNotes: [
      "The drone-region Abandoned Research Complex data sites are a separate content set and stay in the base with the drone_region_data_site category.",
      "The booster production sites (Chemical Lab, Gas Processing Site, Distribution Base, Production Facility and the Digital sites) share this archetype and are excluded for the booster pack.",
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
      throw new Error(`Unknown pirate exploration family: ${family}`);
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
  DATA_TIERS,
  EXCLUSION_RULES,
  FAMILY_SPECS,
  PACK_ID,
  PIRATE_FACTIONS,
  RELIC_TIERS,
  ROGUE_DRONE_FACTION,
  buildManifest: (family, options) => builders[family].buildManifest(options),
  buildNameIndex,
  builders,
  collectDungeonReferences,
  main,
  serializeManifest,
};
