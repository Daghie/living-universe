"use strict";

// The rules behind the LU special mission loot tables (b29, owner order 18 Nov 2026).
//
// 110 stock NPC profiles ("Mission Special Entity Hostiles") point at one empty table,
// parity_mission_special_entities_pending_loot, so their wrecks held nothing. This file is the
// only hand-authored source for what they drop instead. tools/lu-mission-loot/build.js reads it,
// resolves every item NAME against the static item data (a miss fails the build) and writes
// server/src/_secondary/missionLoot/generated.json, which is committed and never edited by hand.
//
// A profile's table comes from its hull's GROUP (family x size, the stock group name carries
// both), with a short per-hull override list for the odd ones out. Groups not listed in
// GROUP_RULES stay empty: the build fails if a profile's group is not listed at all, so a new
// stock profile can never fall through unnoticed.

const SOURCE_TABLE_ID = "parity_mission_special_entities_pending_loot";

// Rare items are authored by exact name. A selector's pool is checked at build time to be
// exactly these items (no blueprint, no extra substring match).
const KHANID_NAVY = Object.freeze({
  small: [
    "Khanid Navy Small Armor Repairer",
    "Khanid Navy Small EMP Smartbomb",
    "Khanid Navy Rocket Launcher",
    "Khanid Navy Cap Recharger",
    "Khanid Navy Co-Processor",
  ],
  medium: [
    "Khanid Navy Medium Armor Repairer",
    "Khanid Navy Medium EMP Smartbomb",
    "Khanid Navy Heavy Assault Missile Launcher",
    "Khanid Navy Ballistic Control System",
    "Khanid Navy Capacitor Power Relay",
    "Khanid Navy EM Coating",
    "Khanid Navy Explosive Coating",
    "Khanid Navy Kinetic Coating",
    "Khanid Navy Thermal Coating",
  ],
  large: [
    "Khanid Navy Large Armor Repairer",
    "Khanid Navy Large EMP Smartbomb",
    "Khanid Navy Torpedo Launcher",
    "Khanid Navy Multispectrum Coating",
    "Khanid Navy EM Armor Hardener",
    "Khanid Navy Explosive Armor Hardener",
    "Khanid Navy Kinetic Armor Hardener",
    "Khanid Navy Thermal Armor Hardener",
    "Khanid Navy Multispectrum Energized Membrane",
  ],
});

const THUKKER = Object.freeze({
  small: ["Thukker Small Shield Extender", "Thukker Micro Auxiliary Power Core"],
  medium: ["Thukker Medium Shield Extender", "Thukker Power Diagnostic System"],
  // The one Thukker commodity; faction-flagged by name, so it needs the faction grade too.
  loot: ["Thukker Loot"],
});

// Paper prices for the rare items (ISK). The static data prices most of them at 0 or at a
// base price far from the market, so the value check (server/tests/missionSpecialLootValue.test.js)
// uses these and they are deliberately generous: a rare drop must never be undervalued.
const PAPER_PRICE_ISK = Object.freeze({
  small: 1500000,
  medium: 5000000,
  large: 15000000,
  thukkerLoot: 58624,
});

// Belt-style ammo/module/utility/trash selectors, the same shapes as loot_belt_normal_*.
// Weights are x10 where a rare selector sits beside them so a weight-1 step is a 1-in-100 chance.
function beltSelectors(size, scale, boost = {}) {
  const ammo = {
    small: { weight: 6, quantityMin: 15, quantityMax: 60 },
    medium: { weight: 6, quantityMin: 25, quantityMax: 100 },
    large: { weight: 6, quantityMin: 50, quantityMax: 200 },
  }[size];
  const module = { small: 2, medium: 3, large: 4 }[size];
  const utility = { small: 2, medium: 2, large: 3 }[size];
  const trash = {
    small: { weight: 1, quantityMin: 1, quantityMax: 3 },
    medium: { weight: 1, quantityMin: 1, quantityMax: 4 },
    large: { weight: 2, quantityMin: 1, quantityMax: 6 },
  }[size];
  return [
    { kind: "ammo", tier: "low", sizeBand: size, ...ammo, weight: ammo.weight * scale },
    { kind: "module", tier: "low", sizeBand: size, weight: (module + (boost.module || 0)) * scale },
    { kind: "utility", tier: "low", sizeBand: size, weight: (utility + (boost.utility || 0)) * scale },
    { kind: "trash", tier: "low", ...trash, weight: trash.weight * scale },
  ];
}

const SIZE_LABEL = Object.freeze({ small: "Small", medium: "Medium", large: "Large" });
const SIZE_HULLS = Object.freeze({
  small: "frigate and destroyer", medium: "cruiser and battlecruiser", large: "battleship",
});

// emptyChance and entry counts follow the belt tables; Mordu's Legion mercenaries carry a little
// more (fewer empty wrecks, a little more module weight). Still T1 and meta items only: the
// belt selectors exclude faction, deadspace and officer items by their own filters.
const MORDU = Object.freeze({
  small: { minEntries: 1, maxEntries: 3, emptyChance: 0.12 },
  medium: { minEntries: 1, maxEntries: 3, emptyChance: 0.10 },
  large: { minEntries: 2, maxEntries: 4, emptyChance: 0.05 },
});

const KHANID_BASE = Object.freeze({
  small: { minEntries: 1, maxEntries: 3, emptyChance: 0.20 },
  medium: { minEntries: 1, maxEntries: 3, emptyChance: 0.16 },
  large: { minEntries: 1, maxEntries: 4, emptyChance: 0.07 },
});
// 3-4 in ~113-130 per pick: about 2-3% an entry, 4-8% a wreck. Large is 3 (not 5) so the table stays under 1.6x belt_large at paper prices.
const KHANID_RARE_WEIGHT = Object.freeze({ small: 3, medium: 4, large: 3 });

function exactNames(names) {
  return { nameIncludes: names.slice(), grade: "faction" };
}

function buildTableRules() {
  const tables = [];
  for (const size of ["small", "medium", "large"]) {
    tables.push({
      lootTableID: `loot_lu_mission_mordu_${size}`,
      name: `LU Mission Loot - Mordu's Legion ${SIZE_LABEL[size]} Hulls`,
      description: `Rule-backed T1 and meta loot for Mordu's Legion ${SIZE_HULLS[size]} mission hostiles. A little richer than belt loot, no faction, deadspace or officer items.`,
      mode: "rule",
      ...MORDU[size],
      allowDuplicates: false,
      selectors: beltSelectors(size, 1, { module: 1 }),
    });
  }
  for (const size of ["small", "medium", "large"]) {
    tables.push({
      lootTableID: `loot_lu_mission_khanid_${size}`,
      name: `LU Mission Loot - Khanid ${SIZE_LABEL[size]} Hulls`,
      description: `Rule-backed loot for Khanid ${SIZE_HULLS[size]} mission hostiles: ordinary T1 and meta loot, and now and then a Khanid Navy module.`,
      mode: "rule",
      ...KHANID_BASE[size],
      allowDuplicates: false,
      selectors: [
        ...beltSelectors(size, 10),
        { kind: "any", ...exactNames(KHANID_NAVY[size]), weight: KHANID_RARE_WEIGHT[size] },
      ],
    });
  }
  for (const size of ["small", "medium"]) {
    tables.push({
      lootTableID: `loot_lu_mission_thukker_${size}`,
      name: `LU Mission Loot - Thukker ${SIZE_LABEL[size]} Hulls`,
      description: `Rule-backed loot for Thukker mercenary ${SIZE_HULLS[size]} mission hostiles: ordinary T1 and meta loot, tribe loot now and then, and rarely a Thukker module.`,
      mode: "rule",
      minEntries: 1,
      maxEntries: size === "small" ? 2 : 3,
      emptyChance: size === "small" ? 0.20 : 0.16,
      allowDuplicates: false,
      selectors: [
        ...beltSelectors(size, 10),
        { kind: "any", ...exactNames(THUKKER.loot), weight: 8, quantityMin: 1, quantityMax: size === "small" ? 2 : 4 },
        { kind: "any", ...exactNames(THUKKER[size]), weight: size === "small" ? 3 : 4 },
      ],
    });
  }
  const mineral = (names, weight, quantityMin, quantityMax) => ({
    kind: "cargo", groupNames: ["Mineral"], nameIncludes: names, weight, quantityMin, quantityMax,
  });
  const ordinaryOre = (weight, quantityMin, quantityMax) => ({
    kind: "ore",
    categoryIDs: [25],
    nameIncludes: ["Veldspar", "Scordite", "Pyroxeres", "Plagioclase", "Omber", "Kernite"],
    // Banidine, Augumene, Mercium and Lyavite sit in the ordinary ore groups but are rare ores
    // priced like their group per unit; "0-Grade" is the starter variant.
    nameExcludes: ["Compressed", "II-Grade", "III-Grade", "IV-Grade", "Asteroid Mining Crystal",
      "Banidine", "Augumene", "Mercium", "Lyavite"],
    weight, quantityMin, quantityMax,
  });
  const iceProducts = (weight, quantityMin, quantityMax) => ({
    kind: "cargo", groupNames: ["Ice Product"], weight, quantityMin, quantityMax,
  });
  const filler = (weight, quantityMax) => ({
    kind: "cargo",
    groupNames: ["Commodities"],
    nameIncludes: ["Metal Scraps", "Construction Tools", "Excavation Equipment"],
    weight, quantityMin: 1, quantityMax,
  });
  tables.push({
    lootTableID: "loot_lu_mission_hauler_cargo",
    name: "LU Mission Loot - Hauler Cargo",
    description: "Cargo-style loot for mission haulers, transports and supply freighters: minerals, ordinary ore, ice products and light industrial filler. No combat modules and no rare ore.",
    mode: "rule",
    minEntries: 2,
    maxEntries: 4,
    emptyChance: 0.10,
    allowDuplicates: false,
    selectors: [
      mineral(["Tritanium", "Pyerite", "Mexallon", "Isogen"], 6, 500, 5000),
      mineral(["Nocxium", "Zydrine"], 1, 30, 200),
      ordinaryOre(4, 100, 1200),
      iceProducts(1, 50, 400),
      filler(1, 20),
    ],
  });
  tables.push({
    lootTableID: "loot_lu_mission_freighter_cargo",
    name: "LU Mission Loot - Freighter Cargo",
    description: "Cargo-style loot for mission freighters and Orcas: bigger stacks of minerals and ordinary ore than the hauler table, a few high-end minerals, and ice products.",
    mode: "rule",
    minEntries: 3,
    maxEntries: 5,
    emptyChance: 0.05,
    allowDuplicates: false,
    selectors: [
      mineral(["Tritanium", "Pyerite", "Mexallon", "Isogen"], 6, 1500, 10000),
      mineral(["Nocxium", "Zydrine", "Megacyte"], 1, 50, 400),
      ordinaryOre(4, 300, 3000),
      iceProducts(2, 100, 800),
      filler(1, 40),
    ],
  });
  tables.push({
    lootTableID: "loot_lu_mission_drone_salvage",
    name: "LU Mission Loot - Drone and Fighter Salvage",
    description: "Salvage only: a stack of salvaged materials or metal scraps now and then. Drones, fighters and civilians carry no modules or cargo.",
    mode: "rule",
    minEntries: 1,
    maxEntries: 2,
    emptyChance: 0.35,
    allowDuplicates: false,
    selectors: [{ kind: "trash", tier: "low", weight: 1, quantityMin: 1, quantityMax: 3 }],
  });
  return tables;
}

// Stock group name -> table ID, or null to keep the profile empty. The owner question on
// CONCORD/DED, empire navy ("Vessel") hulls and the capsule is open (18 Nov): they stay empty.
const GROUP_RULES = Object.freeze({
  "Mission Mordu Frigate": "loot_lu_mission_mordu_small",
  "Mission Mordu Cruiser": "loot_lu_mission_mordu_medium",
  "Mission Mordu Battleship": "loot_lu_mission_mordu_large",
  "Mission Khanid Frigate": "loot_lu_mission_khanid_small",
  "Mission Khanid Cruiser": "loot_lu_mission_khanid_medium",
  "Mission Khanid Battleship": "loot_lu_mission_khanid_large",
  "Mission Thukker Frigate": "loot_lu_mission_thukker_small",
  "Mission Thukker Cruiser": "loot_lu_mission_thukker_medium",
  "Mission Faction Haulers": "loot_lu_mission_hauler_cargo",
  "Mission Faction Transports": "loot_lu_mission_freighter_cargo",
  "Mission Drone": "loot_lu_mission_drone_salvage",
  "Mission Fighter Drone": "loot_lu_mission_drone_salvage",
  // Empty for now (owner question pending).
  "Mission CONCORD Frigate": null,
  "Mission CONCORD Cruiser": null,
  "Mission CONCORD Battleship": null,
  "Mission Faction Frigate": null,
  "Mission Faction Cruiser": null,
  "Mission Faction Battleship": null,
  "Mission Generic Capsules": null,
});

// Per-hull exceptions to the group rule, by profile name (checked at build time). The two freight
// hulls sit in the "Mission Drone" group but are cargo ships. The CONCORD surveillance drone is
// CONCORD (owner: CONCORD/DED stay empty) and the four empire fighters are empire navy (coordinator
// ruling 18 Nov: they count as empire navy ships), so all five stay empty; the Gallente Federation Civilians (a civilian ship in the fighter-drone group, review nit 2) stay empty too.
const HULL_OVERRIDES = Object.freeze({
  "Construction Freight": "loot_lu_mission_hauler_cargo",
  "Ore Supply Freight": "loot_lu_mission_hauler_cargo",
  "CONCORD Surveillance Drone": null,
  "Imperial Fighter": null,
  "State Fighter": null,
  "Federation Fighter": null,
  "Republic Fighter": null,
  "Gallente Federation Civilians": null, // review nit 2: civilians, not combat rats
});

module.exports = {
  SOURCE_TABLE_ID,
  KHANID_NAVY,
  THUKKER,
  PAPER_PRICE_ISK,
  GROUP_RULES,
  HULL_OVERRIDES,
  buildTableRules,
};
