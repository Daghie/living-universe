#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifest for the ordinary pirate combat anomalies
// (Hideaway/Burrow, Refuge, Den, Yard, Rally Point, Port, Hub, Haven, Sanctum and
// their Hidden/Forsaken/Forlorn variants) from the lossless client extraction.
//
// Selection is by explicit evidence, never by archetype alone: a record is a
// target only when its resolved en-us name is one of the reviewed tier names, its
// archetype is the combat-anomaly archetype, its client factionID agrees with the
// faction in the name, it is not referenced by any mission, it is not part of the
// reviewed resource manifest, and it is not a "Mission Specific" archetype. The
// shared evidence work lives in lib/targetManifestBuilder.js; this file is the
// pirate content boundary.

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

const FAMILY = "combat_anomaly";
const PACK_ID = "evejs.combat-anomalies";
const DEFAULT_OUTPUT = path.join(MANIFESTS_ROOT, "combat-anomalies-3475087.json");

// The reviewed content boundary. A record must match one of these exactly.
const FACTIONS = Object.freeze([
  { namePrefixes: ["Angel"], factionID: 500011, factionKey: "angels" },
  { namePrefixes: ["Blood", "Blood Raider"], factionID: 500012, factionKey: "blood" },
  { namePrefixes: ["Guristas"], factionID: 500010, factionKey: "guristas" },
  { namePrefixes: ["Sansha"], factionID: 500019, factionKey: "sanshas" },
  { namePrefixes: ["Serpentis"], factionID: 500020, factionKey: "serpentis" },
]);
const VARIANTS = Object.freeze([
  { key: "base", namePart: "" },
  { key: "hidden", namePart: "Hidden " },
  { key: "forsaken", namePart: "Forsaken " },
  { key: "forlorn", namePart: "Forlorn " },
]);
// expectedDifficulty is evidence for the review, not a selector: the client
// difficulty field is what the pack carries.
const TIERS = Object.freeze([
  { key: "hideaway", name: "Hideaway", expectedDifficulty: 1 },
  { key: "burrow", name: "Burrow", expectedDifficulty: 1 },
  { key: "refuge", name: "Refuge", expectedDifficulty: 2 },
  { key: "den", name: "Den", expectedDifficulty: 2 },
  { key: "yard", name: "Yard", expectedDifficulty: 3 },
  { key: "rally_point", name: "Rally Point", expectedDifficulty: 3 },
  { key: "port", name: "Port", expectedDifficulty: 4 },
  { key: "hub", name: "Hub", expectedDifficulty: 4 },
  { key: "haven", name: "Haven", expectedDifficulty: 5 },
  { key: "sanctum", name: "Sanctum", expectedDifficulty: 5 },
]);

// Reviewed counts. The build fails if the source drifts away from them.
const EXPECTED_TARGET_COUNT = 176;
const EXPECTED_TARGET_COUNT_BY_FACTION = Object.freeze({
  angels: 35,
  blood: 35,
  guristas: 35,
  sanshas: 36,
  serpentis: 35,
});

// Reasons for archetype-24 records that are not ordinary pirate anomalies. The
// first matching rule wins; anything left over is reported as
// "unclassified_combat_anomaly_archetype" so it can be reviewed by hand.
const EXCLUSION_RULES = Object.freeze([
  { category: "internal_placeholder_or_test", pattern: /\b(do not translate|test|qa |placeholder|dirty site|hs\/ns combat site|combat site|scratch dungeon|spawntest|dojo dungeon|safe spot|unused|a demonstration|air npe|air mining|air epic)\b|^dungeon$/i },
  { category: "rogue_drone_anomaly", pattern: /^drone |\brogue drone|\bdrone (cluster|collection|assembly|gathering|surveillance|menagerie|herd|squad|patrol|horde|swarm|fabricator)\b|overmind|drifter hive/i },
  { category: "triglavian_or_edencom_invasion", pattern: /\b(emerging conduit|conduit|edencom|triglavian|stellar|minor conduit|major conduit)\b/i },
  { category: "sleeper_drifter_or_wormhole", pattern: /\b(sleeper|drifter|oruze|perimeter|frontier|core (citadel|garrison|bastion|stronghold)|integrated terminus|solar cell|quarantine area|strange energy|enclave cohort|jove observatory|the line|the mirror|phase catalyst|unsecured)\b/i },
  { category: "seasonal_or_event", pattern: /\b(crimson|reenactment|auner|deathless|resource wars|gauntlet|tetrimon|holiday|yoiul|festival|memorial|guardians gala|union day|wightstorm|frostline|crisis|reckoning|wrath|warpath|biocybernetic|harvest zombie|accelerator flashpoint|make space great again|purity of the throne|waylaid|soct|poi:|aegis|upwell|hegemonising|nemesis|dragonaurs|guri malakim|eom rogue|scc secure|besieged|smuggler|desolate|haunted|chemical yard|rogue trial yard|drifting cask|yamia mida|pirate expedition|independence|radiance|hierarchy|ruins|mining co\.|creo-corp|altar)\b/i },
  { category: "escalation_expedition_or_faction_special", pattern: /\b(annex|provincial hq|fleet staging|sortie|mobilization|red light district|prisoner retention|troop reinvigoration|narcotic|monastery|the maze|assembly t\.p\.|battlestation|coordination center|supply waypoint|hydroponics|intelligence collection|guerilla grounds|live cargo|information relay|assembly point|roaming site|capital forge|tactical response|paralytic|acclimatization|psychotropics|human farm|mining colony|repurposed|research bunker|mining outpost|transportation facility|shipyard and research|covert research|prison camp|paramilitary|military operations|penal|logistical|mineral acquisition|temple complex|naval shipyard|fleet shipyard|command relay|scout outpost|phi-outpost|war supply|supply depot|military complex|hunt outpost|huntmaster)\b/i },
  { category: "ded_rated_or_unrated_complex", pattern: /\b(hideout|watch|lookout|vigil|outpost|fortress|base|complex|depot|headquarters|station|installation|prison|colony|facility|mine|nursery|shipyard|logistics|forward post|watchpost|survey|cultivation|excavation|farm|storage|trade|laboratory|refinery|hangar|harvester|reef|drug outlet|pleasure gardens|pit|research|stargate)\b/i },
  { category: "faction_warfare_or_special_system", pattern: /\b(imperial|state|federal|federation|republic|navy|militia|frontline|battlefield|caldari|gallente|amarr|minmatar)\b/i },
]);

function buildTargetNameIndex() {
  const byName = new Map();
  for (const faction of FACTIONS) {
    for (const prefix of faction.namePrefixes) {
      for (const variant of VARIANTS) {
        for (const tier of TIERS) {
          byName.set(`${prefix} ${variant.namePart}${tier.name}`, {
            factionID: faction.factionID,
            factionKey: faction.factionKey,
            factionNamePrefix: prefix,
            variant: variant.key,
            tier: tier.key,
            tierName: tier.name,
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
  SITE_FAMILY: "combat",
  SITE_KIND: "anomaly",
  DEFAULT_OUTPUT,
  distributionTarget: "content-packs/build/combatAnomalies-3475087.json",
  scriptPath: "tools/ClientDungeonCompiler/build-combat-anomaly-target-manifest.js",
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
  unclassifiedCategory: "unclassified_combat_anomaly_archetype",
  excludedReason: "name is not a reviewed ordinary pirate anomaly tier",
  buildScope(archetypesByID) {
    return {
      archetypeID: COMBAT_ANOMALY_ARCHETYPE_ID,
      archetypeContentTags: archetypesByID.get(COMBAT_ANOMALY_ARCHETYPE_ID) && archetypesByID.get(COMBAT_ANOMALY_ARCHETYPE_ID).contentTags || [],
      missionSpecificArchetypeIDs: [...MISSION_SPECIFIC_ARCHETYPE_IDS],
      factions: FACTIONS.map((faction) => ({ ...faction })),
      variants: VARIANTS.map((variant) => variant.key),
      tiers: TIERS.map((tier) => ({ ...tier })),
      selectionRules: [
        `archetypeID must be ${COMBAT_ANOMALY_ARCHETYPE_ID}`,
        "resolved en-us dungeon name must be exactly '<Faction> [Hidden|Forsaken|Forlorn ]<Tier>'",
        "client factionID must match the faction named in the dungeon name",
        `entryTypeID must be the cosmic anomaly beacon (${COSMIC_ANOMALY_ENTRY_TYPE_ID})`,
        "dungeon must not be referenced by missions.jsonl or objectives.jsonl (deep key walk for dungeonID/dungeonIDs)",
        "dungeon must not be in the reviewed resource manifest",
        "dungeon must have rooms, objects, and at least one NPC entity anchor",
      ],
      reviewNotes: [
        "Records 5466, 5638, 5639, 5640 and 14205-14214 are extra copies of tier names in separate ID bands. They are included on review; any special placement for them is an engine concern, not a pack concern.",
        "Sites whose anchors are all trigger-spawn (Ports, Havens, Sanctums) are included; the compiler promotes their first deferred group to the initial wave and marks it reconstructed.",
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
  FACTIONS,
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
