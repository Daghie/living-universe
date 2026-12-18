"use strict";

// Which sites each Sov Hub upgrade supplies. Every rule is keyed by the
// upgrade's type ID and names the exact client dungeons it may spawn, so the
// spawner filters by rule and never guesses from site names.
//
// Prospecting arrays. Evidence:
// - Tier gives size, one size only: the client names the array types
//   typeZydrineProspectingSmall (82585, array 1), ...Medium (82584, array 2)
//   and ...Large (87708, array 3), the same for every mineral
//   (inventorycommon/const.py, sovereignty/client/sovHub/hubConst.py).
// - Mineral gives ore: CCP's "Sovereignty Updates: Transition & Upgrades"
//   (2024-06-26) lists Tritanium -> Veldspar, Pyerite -> Mordunium,
//   Mexallon -> Kylixium, Isogen -> Griemeer, Nocxium -> Nocxite,
//   Zydrine -> Hezorime, Megacyte -> Ueganite. The SDE reprocessing yields
//   agree (Mordunium is pure Pyerite, Griemeer gives Isogen, and so on).
// - Dungeon IDs are the client's "<Size> <Ore> Deposit" dungeons. The client
//   has two plain "Veldspar Deposit" dungeons with the same ores (10778 and
//   13440); either may be the medium site.

const PROSPECTING_ORE_DUNGEONS = Object.freeze({
  //            Small    Medium (plain name)      Large
  tritanium: Object.freeze({ ore: "Veldspar", 1: [12245], 2: [10778, 13440], 3: [12982] }),
  pyerite: Object.freeze({ ore: "Mordunium", 1: [12246], 2: [10828], 3: [12985] }),
  mexallon: Object.freeze({ ore: "Kylixium", 1: [12247], 2: [10829], 3: [12990] }),
  isogen: Object.freeze({ ore: "Griemeer", 1: [12248], 2: [10832], 3: [12991] }),
  nocxium: Object.freeze({ ore: "Nocxite", 1: [12249], 2: [10833], 3: [12999] }),
  zydrine: Object.freeze({ ore: "Hezorime", 1: [12250], 2: [10834], 3: [13001] }),
  megacyte: Object.freeze({ ore: "Ueganite", 1: [12251], 2: [10882], 3: [13002] }),
});

const PROSPECTING_UPGRADE_TYPE_IDS = Object.freeze({
  tritanium: Object.freeze({ 1: 82579, 2: 82592, 3: 87702 }),
  pyerite: Object.freeze({ 1: 82589, 2: 82588, 3: 87704 }),
  mexallon: Object.freeze({ 1: 82591, 2: 82590, 3: 87705 }),
  isogen: Object.freeze({ 1: 82581, 2: 82580, 3: 87706 }),
  nocxium: Object.freeze({ 1: 82583, 2: 82582, 3: 87707 }),
  zydrine: Object.freeze({ 1: 82585, 2: 82584, 3: 87708 }),
  megacyte: Object.freeze({ 1: 82587, 2: 82586, 3: 87709 }),
});

const SIZE_BY_TIER = Object.freeze({ 1: "small", 2: "medium", 3: "large" });

// Mercoxit from prospecting arrays, in the array's system. Evidence:
// - Patch notes 22.01: the tier 1 arrays never spawn Mercoxit.
// - Revenant patch notes (2025-03-12): tier 2 gives "a guaranteed Large
//   Mercoxit Deposit" and a chance at an Average one; tier 3 gives "a
//   guaranteed Enormous Mercoxit Deposit" and a chance at a Large one.
// - Patch notes 23.01 (2025-06-24): chance respawns 155 minutes (Average)
//   and 240 minutes (Large).
// CCP publishes no chance figure. The emulator rolls CHANCE once per chance
// respawn time while no chance site is up. The guaranteed sites rotate like
// the array's ore site; their respawn times (670 and 1150 minutes) are not
// modelled, as no Sov Hub site's respawn time is.
const MERCOXIT_DUNGEONS = Object.freeze({
  average: Object.freeze([1557]), // Average Mercoxit Deposit
  large: Object.freeze([1556]), // Large Mercoxit Deposit
  enormous: Object.freeze([12986]), // Enormous Mercoxit Deposit
});
const MERCOXIT_CHANCE = 0.5; // Assumed: no CCP figure.
const MERCOXIT_BY_TIER = Object.freeze({
  1: Object.freeze([]),
  2: Object.freeze([
    Object.freeze({ role: "guaranteed", size: "large", dungeonIDs: MERCOXIT_DUNGEONS.large }),
    Object.freeze({
      role: "chance",
      size: "average",
      dungeonIDs: MERCOXIT_DUNGEONS.average,
      chance: MERCOXIT_CHANCE,
      rollWindowMs: 155 * 60 * 1000,
    }),
  ]),
  3: Object.freeze([
    Object.freeze({ role: "guaranteed", size: "enormous", dungeonIDs: MERCOXIT_DUNGEONS.enormous }),
    Object.freeze({
      role: "chance",
      size: "large",
      dungeonIDs: MERCOXIT_DUNGEONS.large,
      chance: MERCOXIT_CHANCE,
      rollWindowMs: 240 * 60 * 1000,
    }),
  ]),
});

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function buildProspectingRules() {
  const rules = [];
  for (const [mineral, typeIDs] of Object.entries(PROSPECTING_UPGRADE_TYPE_IDS)) {
    const dungeons = PROSPECTING_ORE_DUNGEONS[mineral];
    for (const tier of [1, 2, 3]) {
      rules.push(Object.freeze({
        category: "prospecting",
        typeID: typeIDs[tier],
        typeName: `${capitalize(mineral)} Prospecting Array ${tier}`,
        mineral,
        tier,
        size: SIZE_BY_TIER[tier],
        ore: dungeons.ore,
        dungeonIDs: Object.freeze([...dungeons[tier]]),
        mercoxit: MERCOXIT_BY_TIER[tier],
      }));
    }
  }
  return Object.freeze(rules);
}

const PROSPECTING_RULES = buildProspectingRules();

// Threat Detection Arrays. One Minor and one Major may run in a system; each
// supplies the sites THREAT_DETECTION_TABLE lists for its kind and tier.
const THREAT_DETECTION_RULES = Object.freeze([
  [82499, "minor", 1], [82500, "minor", 2], [82492, "minor", 3],
  [82496, "major", 1], [82497, "major", 2], [82498, "major", 3],
].map(([typeID, kind, tier]) => Object.freeze({
  category: "threat_detection",
  typeID,
  typeName: `${capitalize(kind)} Threat Detection Array ${tier}`,
  kind,
  tier,
})));

// Exploration Detectors. Each tier supplies that many signatures within five
// jumps (EXPLORATION_DETECTOR_FAMILY_SEQUENCE gives each slot's family). The
// count and the families are the emulator's assumption; no CCP source gives
// them.
const EXPLORATION_DETECTOR_RULES = Object.freeze([
  [87948, 1], [87953, 2], [87954, 3],
].map(([typeID, tier]) => Object.freeze({
  category: "exploration_detector",
  typeID,
  typeName: `Exploration Detector ${tier}`,
  kind: "exploration_detector",
  tier,
  signatureCount: tier,
  maxJumps: 5,
})));

const ALL_RULES = Object.freeze([
  ...PROSPECTING_RULES,
  ...THREAT_DETECTION_RULES,
  ...EXPLORATION_DETECTOR_RULES,
]);
const RULES_BY_TYPE_ID = new Map(ALL_RULES.map((rule) => [rule.typeID, rule]));
const RULES_BY_TYPE_NAME = new Map(ALL_RULES.map((rule) => [
  rule.typeName.toLowerCase(),
  rule,
]));

// The rule for an online upgrade: by type ID, else by its exact type name
// (older hub records carry only the name).
function findUpgradeRule(upgrade) {
  if (!upgrade || typeof upgrade !== "object") {
    return null;
  }
  const typeID = Number(upgrade.typeID);
  if (Number.isSafeInteger(typeID) && typeID > 0 && RULES_BY_TYPE_ID.has(typeID)) {
    return RULES_BY_TYPE_ID.get(typeID);
  }
  const name = String(upgrade.name || upgrade.typeName || "").trim().toLowerCase();
  return RULES_BY_TYPE_NAME.get(name) || null;
}

function findProspectingRule(upgrade) {
  const rule = findUpgradeRule(upgrade);
  return rule && rule.category === "prospecting" ? rule : null;
}

function findUpgradeRuleInCategory(upgrade, category) {
  const rule = findUpgradeRule(upgrade);
  return rule && rule.category === category ? rule : null;
}

function findProspectingRuleFor(mineral, tier) {
  const typeIDs = PROSPECTING_UPGRADE_TYPE_IDS[String(mineral || "").trim().toLowerCase()];
  const typeID = typeIDs && typeIDs[Number(tier)];
  return typeID ? RULES_BY_TYPE_ID.get(typeID) || null : null;
}

// Threat Detection Arrays: combat anomaly counts by security bracket, array
// kind and tier (CCP: Sovereignty Hub Combat Anomalies).
// Needs checking: CCP's 2024-06-26 news article shows slightly different
// Major counts in two brackets (for example Major 1 at -0.85 to -1.0 with
// Forsaken Hub 2 and Forlorn Hub 1). The support article, which these rows
// follow, may be the newer source.
const THREAT_DETECTION_TABLE = Object.freeze({
  pirate: Object.freeze([
    Object.freeze({
      key: "0.0_to_-0.25",
      minSecurity: -0.25,
      maxSecurity: 0,
      minor: Object.freeze({
        1: Object.freeze([["Refuge", 2], ["Den", 2], ["Hidden Den", 1]]),
        2: Object.freeze([["Refuge", 1], ["Den", 3], ["Hidden Den", 1], ["Forsaken Den", 1], ["Forlorn Den", 1], ["Rally Point", 2], ["Hidden Rally Point", 1]]),
        3: Object.freeze([["Refuge", 2], ["Den", 4], ["Hidden Den", 3], ["Forsaken Den", 2], ["Forlorn Den", 1], ["Rally Point", 2], ["Hidden Rally Point", 1]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Hub", 2], ["Hidden Hub", 3], ["Forsaken Hub", 2]]),
        2: Object.freeze([["Hub", 3], ["Hidden Hub", 3], ["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 1]]),
        3: Object.freeze([["Hub", 4], ["Hidden Hub", 3], ["Forsaken Hub", 3], ["Forlorn Hub", 3], ["Haven", 2]]),
      }),
    }),
    Object.freeze({
      key: "-0.25_to_-0.45",
      minSecurity: -0.45,
      maxSecurity: -0.25,
      minor: Object.freeze({
        1: Object.freeze([["Refuge", 1], ["Den", 2], ["Hidden Den", 1], ["Forsaken Den", 1]]),
        2: Object.freeze([["Refuge", 1], ["Den", 3], ["Hidden Den", 2], ["Forsaken Den", 1], ["Forlorn Den", 1], ["Rally Point", 2], ["Hidden Rally Point", 1]]),
        3: Object.freeze([["Refuge", 2], ["Den", 4], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 1], ["Rally Point", 2], ["Hidden Rally Point", 2], ["Forsaken Rally Point", 1]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Hub", 2], ["Hidden Hub", 2], ["Forsaken Hub", 2], ["Forlorn Hub", 1]]),
        2: Object.freeze([["Hub", 2], ["Hidden Hub", 3], ["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 2]]),
        3: Object.freeze([["Hub", 2], ["Hidden Hub", 3], ["Forsaken Hub", 3], ["Forlorn Hub", 3], ["Haven", 4], ["Sanctum", 1]]),
      }),
    }),
    Object.freeze({
      key: "-0.45_to_-0.65",
      minSecurity: -0.65,
      maxSecurity: -0.45,
      minor: Object.freeze({
        1: Object.freeze([["Refuge", 1], ["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 1]]),
        2: Object.freeze([["Refuge", 1], ["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 1], ["Rally Point", 2], ["Hidden Rally Point", 1]]),
        3: Object.freeze([["Refuge", 1], ["Den", 4], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 2], ["Rally Point", 2], ["Hidden Rally Point", 1], ["Forsaken Rally Point", 2], ["Forlorn Rally Point", 1]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Hidden Hub", 2], ["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 1]]),
        2: Object.freeze([["Hidden Hub", 3], ["Forsaken Hub", 3], ["Forlorn Hub", 3], ["Haven", 3]]),
        3: Object.freeze([["Hidden Hub", 3], ["Forsaken Hub", 3], ["Forlorn Hub", 3], ["Haven", 6], ["Sanctum", 2]]),
      }),
    }),
    Object.freeze({
      key: "-0.65_to_-0.85",
      minSecurity: -0.85,
      maxSecurity: -0.65,
      minor: Object.freeze({
        1: Object.freeze([["Den", 2], ["Hidden Den", 1], ["Forsaken Den", 2], ["Forlorn Den", 1]]),
        2: Object.freeze([["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 2], ["Rally Point", 3], ["Hidden Rally Point", 1]]),
        3: Object.freeze([["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 2], ["Rally Point", 4], ["Hidden Rally Point", 2], ["Forsaken Rally Point", 2], ["Forlorn Rally Point", 2]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Hidden Hub", 2], ["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 2]]),
        2: Object.freeze([["Hidden Hub", 2], ["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 4], ["Sanctum", 2]]),
        3: Object.freeze([["Hidden Hub", 2], ["Forsaken Hub", 3], ["Forlorn Hub", 2], ["Haven", 7], ["Sanctum", 3], ["Forsaken Sanctum", 1]]),
      }),
    }),
    Object.freeze({
      key: "-0.85_to_-1.0",
      minSecurity: -1,
      maxSecurity: -0.85,
      minor: Object.freeze({
        1: Object.freeze([["Den", 2], ["Hidden Den", 1], ["Forsaken Den", 2], ["Forlorn Den", 2]]),
        2: Object.freeze([["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 2], ["Rally Point", 2], ["Hidden Rally Point", 1], ["Forsaken Rally Point", 2]]),
        3: Object.freeze([["Den", 2], ["Hidden Den", 2], ["Forsaken Den", 2], ["Forlorn Den", 2], ["Rally Point", 2], ["Hidden Rally Point", 3], ["Forsaken Rally Point", 3], ["Forlorn Rally Point", 3]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Forsaken Hub", 3], ["Forlorn Hub", 2], ["Haven", 2], ["Sanctum", 1]]),
        2: Object.freeze([["Forsaken Hub", 3], ["Forlorn Hub", 3], ["Haven", 5], ["Sanctum", 2]]),
        3: Object.freeze([["Forsaken Hub", 2], ["Forlorn Hub", 2], ["Haven", 8], ["Sanctum", 4], ["Forsaken Sanctum", 3]]),
      }),
    }),
  ]),
  drone: Object.freeze([
    Object.freeze({
      key: "0.0_to_-0.25",
      minSecurity: -0.25,
      maxSecurity: 0,
      minor: Object.freeze({
        1: Object.freeze([["Drone Assembly", 4], ["Drone Gathering", 1]]),
        2: Object.freeze([["Drone Assembly", 5], ["Drone Gathering", 2], ["Drone Surveillance", 2], ["Drone Menagerie", 2], ["Drone Herd", 1]]),
        3: Object.freeze([["Drone Assembly", 5], ["Drone Gathering", 3], ["Drone Surveillance", 2], ["Drone Menagerie", 3], ["Drone Herd", 2], ["Drone Squad", 1]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 2]]),
        2: Object.freeze([["Drone Patrol", 3], ["Drone Horde", 3], ["Teeming Drone Horde", 1]]),
        3: Object.freeze([["Drone Patrol", 4], ["Drone Horde", 4], ["Teeming Drone Horde", 2]]),
      }),
    }),
    Object.freeze({
      key: "-0.25_to_-0.45",
      minSecurity: -0.45,
      maxSecurity: -0.25,
      minor: Object.freeze({
        1: Object.freeze([["Drone Assembly", 3], ["Drone Gathering", 2]]),
        2: Object.freeze([["Drone Assembly", 5], ["Drone Gathering", 2], ["Drone Surveillance", 2], ["Drone Menagerie", 3], ["Drone Herd", 2]]),
        3: Object.freeze([["Drone Assembly", 5], ["Drone Gathering", 3], ["Drone Surveillance", 3], ["Drone Menagerie", 3], ["Drone Herd", 3], ["Drone Squad", 1]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 3]]),
        2: Object.freeze([["Drone Patrol", 3], ["Drone Horde", 3], ["Teeming Drone Horde", 2]]),
        3: Object.freeze([["Drone Patrol", 4], ["Drone Horde", 4], ["Teeming Drone Horde", 3]]),
      }),
    }),
    Object.freeze({
      key: "-0.45_to_-0.65",
      minSecurity: -0.65,
      maxSecurity: -0.45,
      minor: Object.freeze({
        1: Object.freeze([["Drone Assembly", 2], ["Drone Gathering", 3]]),
        2: Object.freeze([["Drone Assembly", 4], ["Drone Gathering", 3], ["Drone Surveillance", 3], ["Drone Menagerie", 3], ["Drone Herd", 2]]),
        3: Object.freeze([["Drone Assembly", 5], ["Drone Gathering", 3], ["Drone Surveillance", 3], ["Drone Menagerie", 4], ["Drone Herd", 3], ["Drone Squad", 2]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Drone Patrol", 1], ["Drone Horde", 4]]),
        2: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 3], ["Teeming Drone Horde", 3]]),
        3: Object.freeze([["Drone Patrol", 3], ["Drone Horde", 4], ["Teeming Drone Horde", 4]]),
      }),
    }),
    Object.freeze({
      key: "-0.65_to_-0.85",
      minSecurity: -0.85,
      maxSecurity: -0.65,
      minor: Object.freeze({
        1: Object.freeze([["Drone Assembly", 1], ["Drone Gathering", 4]]),
        2: Object.freeze([["Drone Assembly", 3], ["Drone Gathering", 3], ["Drone Surveillance", 4], ["Drone Menagerie", 3], ["Drone Herd", 3]]),
        3: Object.freeze([["Drone Assembly", 4], ["Drone Gathering", 3], ["Drone Surveillance", 3], ["Drone Menagerie", 5], ["Drone Herd", 3], ["Drone Squad", 3]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Drone Horde", 4], ["Teeming Drone Horde", 2]]),
        2: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 2], ["Teeming Drone Horde", 4]]),
        3: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 3], ["Teeming Drone Horde", 5]]),
      }),
    }),
    Object.freeze({
      key: "-0.85_to_-1.0",
      minSecurity: -1,
      maxSecurity: -0.85,
      minor: Object.freeze({
        1: Object.freeze([["Drone Gathering", 4], ["Drone Surveillance", 1]]),
        2: Object.freeze([["Drone Assembly", 2], ["Drone Gathering", 3], ["Drone Surveillance", 3], ["Drone Menagerie", 4], ["Drone Herd", 4]]),
        3: Object.freeze([["Drone Assembly", 3], ["Drone Gathering", 4], ["Drone Surveillance", 3], ["Drone Menagerie", 4], ["Drone Herd", 4], ["Drone Squad", 4]]),
      }),
      major: Object.freeze({
        1: Object.freeze([["Drone Horde", 4], ["Teeming Drone Horde", 3]]),
        2: Object.freeze([["Drone Patrol", 1], ["Drone Horde", 2], ["Teeming Drone Horde", 5]]),
        3: Object.freeze([["Drone Patrol", 2], ["Drone Horde", 2], ["Teeming Drone Horde", 6]]),
      }),
    }),
  ]),
});

// Exploration Detectors: the signature family of each detector slot in turn.
const EXPLORATION_DETECTOR_FAMILY_SEQUENCE = Object.freeze([
  "data",
  "relic",
  "combat_hacking",
]);

module.exports = {
  EXPLORATION_DETECTOR_FAMILY_SEQUENCE,
  THREAT_DETECTION_TABLE,
  EXPLORATION_DETECTOR_RULES,
  PROSPECTING_RULES,
  THREAT_DETECTION_RULES,
  findUpgradeRule,
  findUpgradeRuleInCategory,
  findProspectingRule,
  findProspectingRuleFor,
};
