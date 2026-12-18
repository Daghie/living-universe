#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifest for the ordinary rogue drone combat
// anomalies (Drone Cluster, Collection, Assembly, Gathering, Surveillance,
// Menagerie, Herd, Squad, Patrol, Horde) from the lossless client extraction.
//
// Selection is by explicit evidence, never by archetype alone: a record is a
// target only when its resolved en-us name is exactly one of the ten tier
// names, its archetype is the combat-anomaly archetype, its client factionID is
// a rogue drone faction, it is not referenced by any mission, it is not part of
// the reviewed resource manifest, and it is not a "Mission Specific" archetype.
// Escalation-grade drone sites (Outgrowth Hive, Asteroid Infestation, Nursery
// Grove, Teeming Drone Horde and the like) are listed as excluded with a
// category, never silently dropped.

const path = require("node:path");

const {
  COMBAT_ANOMALY_ARCHETYPE_ID,
  COSMIC_ANOMALY_ENTRY_TYPE_ID,
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  collectDungeonReferences,
  createTargetManifestBuilder,
  serializeManifest,
} = require("./lib/targetManifestBuilder");
const combatManifest = require("./build-combat-anomaly-target-manifest");

const FAMILY = "drone_anomaly";
const PACK_ID = "evejs.drone-anomalies";
const DEFAULT_OUTPUT = path.join(MANIFESTS_ROOT, "drone-anomalies-3475087.json");

// The reviewed content boundary. Both rogue drone faction identifiers occur in
// the client records (500021 on the original band, 500025 on the 14215/14216
// Drone Cluster copies); the engine maps both to rogue_drones.
const FACTION = Object.freeze({
  factionKey: "rogue_drones",
  factionIDs: Object.freeze([500021, 500025]),
});
const VARIANTS = Object.freeze([{ key: "base", namePart: "" }]);
// expectedDifficulty is evidence for the review, not a selector: the client
// difficulty field is what the pack carries.
const TIERS = Object.freeze([
  { key: "cluster", name: "Drone Cluster", expectedDifficulty: 1 },
  { key: "collection", name: "Drone Collection", expectedDifficulty: 1 },
  { key: "assembly", name: "Drone Assembly", expectedDifficulty: 2 },
  { key: "gathering", name: "Drone Gathering", expectedDifficulty: 2 },
  { key: "surveillance", name: "Drone Surveillance", expectedDifficulty: 3 },
  { key: "menagerie", name: "Drone Menagerie", expectedDifficulty: 3 },
  { key: "herd", name: "Drone Herd", expectedDifficulty: 4 },
  { key: "squad", name: "Drone Squad", expectedDifficulty: 4 },
  { key: "patrol", name: "Drone Patrol", expectedDifficulty: 5 },
  { key: "horde", name: "Drone Horde", expectedDifficulty: 5 },
]);

// Reviewed counts. The build fails if the source drifts away from them.
const EXPECTED_TARGET_COUNT = 22;
const EXPECTED_TARGET_COUNT_BY_TIER = Object.freeze({
  cluster: 4,
  collection: 2,
  assembly: 2,
  gathering: 2,
  surveillance: 2,
  menagerie: 2,
  herd: 2,
  squad: 2,
  patrol: 2,
  horde: 2,
});

// Reasons for archetype-24 records that are not ordinary drone anomalies. The
// pirate tier names belong to the combat pack; special drone sites are
// escalation or event grade; everything else reuses the pirate manifest's rules.
const EXCLUSION_RULES = Object.freeze([
  { category: "pirate_combat_anomaly_owned_by_combat_pack", names: new Set(combatManifest.buildTargetNameIndex().keys()) },
  { category: "rogue_drone_special_or_escalation", pattern: /\b(teeming|overmind|infestation|outgrowth|hegemonising|insomnolent|fabricator|drone swarm|drifter hive|drone emergence)\b/i },
  ...combatManifest.EXCLUSION_RULES.filter((rule) => rule.category !== "rogue_drone_anomaly"),
]);

function buildTargetNameIndex() {
  const byName = new Map();
  for (const variant of VARIANTS) {
    for (const tier of TIERS) {
      byName.set(`${variant.namePart}${tier.name}`, {
        factionIDs: [...FACTION.factionIDs],
        factionKey: FACTION.factionKey,
        variant: variant.key,
        tier: tier.key,
        tierName: tier.name,
        expectedDifficulty: tier.expectedDifficulty,
      });
    }
  }
  return byName;
}

const builder = createTargetManifestBuilder({
  FAMILY,
  PACK_ID,
  SITE_FAMILY: "combat",
  SITE_KIND: "anomaly",
  DEFAULT_OUTPUT,
  distributionTarget: "content-packs/build/droneAnomalies-3475087.json",
  scriptPath: "tools/ClientDungeonCompiler/build-drone-anomaly-target-manifest.js",
  EXPECTED_TARGET_COUNT,
  countGroupField: "siteTier",
  summaryCountKey: "targetCountByTier",
  expectedCountsByGroup: EXPECTED_TARGET_COUNT_BY_TIER,
  buildTargetNameIndex,
  factionMismatchReason(dungeon, evidence) {
    const factionID = Number.isFinite(Number(dungeon.factionID)) ? Math.trunc(Number(dungeon.factionID)) : 0;
    return evidence.factionIDs.includes(factionID)
      ? null
      : `client factionID ${factionID} is not a rogue drone faction (${evidence.factionIDs.join("/")})`;
  },
  exclusionRules: EXCLUSION_RULES,
  unclassifiedCategory: "unclassified_combat_anomaly_archetype",
  excludedReason: "name is not a reviewed ordinary rogue drone anomaly tier",
  buildScope(archetypesByID) {
    return {
      archetypeID: COMBAT_ANOMALY_ARCHETYPE_ID,
      archetypeContentTags: archetypesByID.get(COMBAT_ANOMALY_ARCHETYPE_ID) && archetypesByID.get(COMBAT_ANOMALY_ARCHETYPE_ID).contentTags || [],
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      faction: { factionKey: FACTION.factionKey, factionIDs: [...FACTION.factionIDs] },
      variants: VARIANTS.map((variant) => variant.key),
      tiers: TIERS.map((tier) => ({ ...tier })),
      selectionRules: [
        `archetypeID must be ${COMBAT_ANOMALY_ARCHETYPE_ID}`,
        "resolved en-us dungeon name must be exactly 'Drone <Tier>'",
        "client factionID must be a rogue drone faction (500021 or 500025)",
        `entryTypeID must be the cosmic anomaly beacon (${COSMIC_ANOMALY_ENTRY_TYPE_ID})`,
        "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
        "dungeon must not be in the reviewed resource manifest",
        "dungeon must have rooms, objects, and at least one NPC entity anchor",
      ],
      reviewNotes: [
        "Every tier ships two client layouts (for example Drone Cluster with a habitation module or a shuttle wreck); both are included. Records 14215 and 14216 are the later Drone Cluster copies carrying factionID 500025 and are included on review.",
        "Drone Patrol 2347 has every anchor trigger-spawn, and Drone Surveillance 2355's only load-time anchor sits on a trigger-spawn neutralizer sentry; the compiler promotes their first deferred group to the initial wave and marks it reconstructed.",
        "Advanced Drone Outgrowth Colony, Outgrowth Rogue Drone Hive, Rogue Drone Asteroid Infestation, Overmind Nursery Grove, Rampant Drone Fabricator, Hegemonising Drone Swarm, Insomnolent Drifter Hive, Rogue Drone Infestation Sprout, Rogue Drone Outgrowth Colony and Teeming Drone Horde (11067) are escalation or event grade and are excluded with the rogue_drone_special_or_escalation category.",
        "Drone anomalies have no Hidden, Forsaken or Forlorn variants; where they spawn is decided by the pack's spawn profile (any region, densest in the eight drone regions), see manifests/ROGUE_DRONE_ANOMALIES_RESEARCH.md.",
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
  COMBAT_ANOMALY_ARCHETYPE_ID,
  EXCLUSION_RULES,
  EXPECTED_TARGET_COUNT,
  EXPECTED_TARGET_COUNT_BY_TIER,
  FACTION,
  FAMILY,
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
