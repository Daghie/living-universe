"use strict";

// Regional living-universe traffic uses player hulls and real player modules.
// Keep the catalog compact by generating the repeated role/tier combinations
// from racial equipment families rather than hand-authoring every spawn row.

const path = require("path");

const {
  getShipBaseAttributeValue,
  getTypeAttributeValue,
  isChargeCompatibleWithModule,
  typeHasEffectName,
} = require(path.join(__dirname, "../../../services/fitting/liveFittingState"));
const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry"));
const {
  defineDoctrine,
  itemTypeIDByName,
  resolveChargeLoadQuantity,
} = require(path.join(__dirname, "./doctrineAuthoring"));
const {
  resolveRealFitModules,
} = require(path.join(__dirname, "./realFitLibrary"));

// Owner choice B: the frozen 3 Nov gun-hull additions, selected at catalog load.
const GUN_HULL_DRONES = Object.freeze({
  "regional_caldari_policestandard_a_v1": [
    "Hornet I x2"
  ],
  "regional_caldari_policestandard_b_v1": [
    "Hornet I x3"
  ],
  "regional_caldari_policestandard_support_v1": [
    "Hornet I x4"
  ],
  "regional_caldari_policeelite_a_v1": [
    "Hornet II x5"
  ],
  "regional_caldari_policeelite_b_v1": [
    "Hornet II x2"
  ],
  "regional_caldari_policeelite_c_v1": [
    "Hornet II x3"
  ],
  "regional_caldari_policecommand_command_v1": [
    "Vespa II x5"
  ],
  "regional_caldari_policecommand_guard_v1": [
    "Hornet II x5"
  ],
  "regional_caldari_policecommand_support_v1": [
    "Hornet II x4"
  ],
  "regional_minmatar_policestandard_a_v1": [
    "Warrior I x5"
  ],
  "regional_minmatar_policestandard_b_v1": [
    "Warrior I x5"
  ],
  "regional_minmatar_policestandard_support_v1": [
    "Warrior I x5"
  ],
  "regional_minmatar_policeelite_a_v1": [
    "Valkyrie II x5"
  ],
  "regional_minmatar_policeelite_b_v1": [
    "Warrior II x5"
  ],
  "regional_minmatar_policeelite_c_v1": [
    "Warrior II x5"
  ],
  "regional_minmatar_policecommand_command_v1": [
    "Valkyrie II x5"
  ],
  "regional_minmatar_policecommand_guard_v1": [
    "Warrior II x5"
  ],
  "regional_minmatar_policecommand_support_v1": [
    "Warrior II x5"
  ],
  "regional_amarr_policestandard_a_v1": [
    "Acolyte I x5"
  ],
  "regional_amarr_policestandard_b_v1": [
    "Acolyte I x3"
  ],
  "regional_amarr_policestandard_support_v1": [
    "Acolyte I x4"
  ],
  "regional_amarr_policeelite_a_v1": [
    "Infiltrator II x5"
  ],
  "regional_amarr_policeelite_b_v1": [
    "Acolyte II x5"
  ],
  "regional_amarr_policeelite_c_v1": [
    "Acolyte II x3"
  ],
  "regional_amarr_policecommand_command_v1": [
    "Infiltrator II x5"
  ],
  "regional_amarr_policecommand_guard_v1": [
    "Infiltrator II x5"
  ],
  "regional_amarr_policecommand_support_v1": [
    "Acolyte II x4"
  ],
  "regional_angels_piratestandard_1_v1": [
    "Warrior I x3"
  ],
  "regional_angels_piratestandard_2_v1": [
    "Warrior I x3"
  ],
  "regional_angels_piratestandard_3_v1": [
    "Warrior I x3"
  ],
  "regional_angels_piratestandard_4_v1": [
    "Warrior I x3"
  ],
  "regional_angels_pirateveteran_1_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateveteran_2_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateveteran_3_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateveteran_4_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateelite_1_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateelite_2_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateelite_3_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_pirateelite_4_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_piratecommand_1_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_piratecommand_2_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_piratecommand_3_v1": [
    "Valkyrie II x5"
  ],
  "regional_angels_piratecommand_4_v1": [
    "Valkyrie II x5"
  ],
  "regional_blood_piratestandard_1_v1": [
    "Acolyte I x2"
  ],
  "regional_blood_piratestandard_2_v1": [
    "Acolyte I x2"
  ],
  "regional_blood_piratestandard_3_v1": [
    "Acolyte I x2"
  ],
  "regional_blood_piratestandard_4_v1": [
    "Acolyte I x2"
  ],
  "regional_blood_pirateveteran_1_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateveteran_2_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateveteran_3_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateveteran_4_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateelite_1_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateelite_2_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateelite_3_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_pirateelite_4_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_piratecommand_1_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_piratecommand_2_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_piratecommand_3_v1": [
    "Infiltrator II x5"
  ],
  "regional_blood_piratecommand_4_v1": [
    "Infiltrator II x5"
  ],
  "regional_sanshas_pirateveteran_1_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateveteran_2_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateveteran_3_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateveteran_4_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateelite_1_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateelite_2_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateelite_3_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_pirateelite_4_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_piratecommand_1_v1": [
    "Infiltrator II x5"
  ],
  "regional_sanshas_piratecommand_2_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_piratecommand_3_v1": [
    "Acolyte II x3"
  ],
  "regional_sanshas_piratecommand_4_v1": [
    "Acolyte II x3"
  ]
});

const DOCTRINE_REVISION = 8;

// How many of this drone the hull can actually carry and control. Bay volume
// and bandwidth are both hard limits in validateDoctrine, so a doctrine that
// exceeds either is a spawn that never happens.
//
// Takes names, because the catalog above it is authored in names -- the two
// numbers it needs are its own business and are resolved here.
function clampDronesToHull(hullName, requestedQuantity, droneName) {
  if (requestedQuantity <= 0) {
    return 0;
  }
  const shipTypeID = itemTypeIDByName(hullName, "regional drone clamp hull");
  const droneTypeID = itemTypeIDByName(droneName, "regional drone clamp drone");
  const droneType = resolveItemByTypeID(droneTypeID);
  if (!droneType) {
    return 0;
  }

  const bayCapacityM3 = Math.max(
    0,
    Number(getShipBaseAttributeValue(shipTypeID, "droneCapacity")) || 0,
  );
  const droneVolumeM3 = Math.max(0, Number(droneType.volume) || 0);
  const byVolume = droneVolumeM3 > 0
    ? Math.floor(bayCapacityM3 / droneVolumeM3)
    : 0;

  const bandwidth = Math.max(
    0,
    Number(getShipBaseAttributeValue(shipTypeID, "droneBandwidth")) || 0,
  );
  const bandwidthPerDrone = Math.max(
    0,
    Number(getTypeAttributeValue(droneTypeID, "droneBandwidthUsed")) || 0,
  );
  const byBandwidth = bandwidthPerDrone > 0
    ? Math.floor(bandwidth / bandwidthPerDrone)
    : byVolume;

  return Math.max(0, Math.min(requestedQuantity, byVolume, byBandwidth));
}

const GROUP_KEYS = Object.freeze({
  shuttle: "shuttle",
  haulerCivilian: "haulerCivilian",
  haulerStandard: "haulerStandard",
  haulerBulk: "haulerBulk",
  haulerSecure: "haulerSecure",
  haulerTrunk: "haulerTrunk",
  convoySecure: "convoySecure",
  policeRookie: "policeRookie",
  policeStandard: "policeStandard",
  policeElite: "policeElite",
  policeCommand: "policeCommand",
  pirateStandard: "pirateStandard",
  pirateVeteran: "pirateVeteran",
  pirateElite: "pirateElite",
  pirateCommand: "pirateCommand",
});

// Every hull, gun, round and module below is an item name. It used to be a type
// ID, and the pilot skill tables that sat beside them -- `racialSkills` and
// `weaponSkills`, forty more hand-typed numbers -- are gone: nothing had read
// them since `derivePilotSkills` started deriving the closure from the fit, and
// a dead table of numbers is the worst kind to keep, because nothing ever
// disagrees with it loudly enough to be noticed.
//
// `shuttle` names an actual shuttle in all four empires, which it did not until
// 2026-09-01. Minmatar flew the Reaper and Amarr the Impairor -- both rookie
// frigates, both 588/596 rather than the 672-series shuttle siblings. Nobody
// wrote "Impairor" under a field called `shuttle` on purpose; the type IDs had
// said it for four years and the by-name conversion is what made it legible.
// Corrected deliberately, as a gameplay change rather than a rename, because
// four regional doctrines change hull with it.
const EMPIRE_DEFINITIONS = Object.freeze({
  caldari: Object.freeze({
    key: "caldari",
    raceID: 1,
    factionID: 500001,
    factionName: "Caldari State",
    corporationID: 1000035,
    corporationName: "Caldari Navy",
    shuttle: "Caldari Shuttle",
    haulers: Object.freeze(["Badger", "Tayra", "Tayra", "Bustard", "Charon"]),
    hulls: Object.freeze({
      small: Object.freeze(["Kestrel", "Merlin", "Cormorant"]),
      medium: Object.freeze(["Caracal", "Moa", "Osprey"]),
      battlecruiser: Object.freeze(["Drake", "Ferox"]),
      battleship: Object.freeze(["Raven", "Rokh"]),
    }),
    weapons: Object.freeze({
      small: "Light Missile Launcher I",
      medium: "Heavy Missile Launcher I",
      large: "Cruise Missile Launcher I",
    }),
    charges: Object.freeze({
      small: "Scourge Light Missile",
      medium: "Scourge Heavy Missile",
      large: "Scourge Cruise Missile",
    }),
    tankStyle: "shield",
    damageModule: "Ballistic Control System I",
    supportModule: "Medium Remote Shield Booster I",
  }),
  minmatar: Object.freeze({
    key: "minmatar",
    raceID: 2,
    factionID: 500002,
    factionName: "Minmatar Republic",
    corporationID: 1000051,
    corporationName: "Republic Fleet",
    shuttle: "Minmatar Shuttle",
    haulers: Object.freeze(["Wreathe", "Mammoth", "Mammoth", "Prowler", "Fenrir"]),
    hulls: Object.freeze({
      small: Object.freeze(["Slasher", "Rifter", "Thrasher"]),
      medium: Object.freeze(["Stabber", "Rupture", "Scythe"]),
      battlecruiser: Object.freeze(["Cyclone", "Hurricane"]),
      battleship: Object.freeze(["Maelstrom", "Tempest"]),
    }),
    weapons: Object.freeze({
      small: "200mm AutoCannon I",
      medium: "425mm AutoCannon I",
      large: "800mm Repeating Cannon I",
    }),
    charges: Object.freeze({ small: "EMP S", medium: "EMP M", large: "EMP L" }),
    tankStyle: "shield",
    damageModule: "Gyrostabilizer I",
    supportModule: "Medium Remote Shield Booster I",
  }),
  amarr: Object.freeze({
    key: "amarr",
    raceID: 4,
    factionID: 500003,
    factionName: "Amarr Empire",
    corporationID: 1000084,
    corporationName: "Imperial Navy",
    shuttle: "Amarr Shuttle",
    haulers: Object.freeze(["Sigil", "Bestower", "Bestower", "Impel", "Providence"]),
    hulls: Object.freeze({
      small: Object.freeze(["Executioner", "Punisher", "Coercer"]),
      medium: Object.freeze(["Omen", "Maller", "Augoror"]),
      battlecruiser: Object.freeze(["Harbinger", "Prophecy"]),
      battleship: Object.freeze(["Abaddon", "Apocalypse"]),
    }),
    weapons: Object.freeze({
      small: "Small Focused Pulse Laser I",
      medium: "Heavy Pulse Laser I",
      large: "Mega Pulse Laser I",
    }),
    charges: Object.freeze({
      small: "Multifrequency S",
      medium: "Multifrequency M",
      large: "Multifrequency L",
    }),
    tankStyle: "armor",
    damageModule: "Heat Sink I",
    supportModule: "Medium Remote Armor Repairer I",
  }),
  gallente: Object.freeze({
    key: "gallente",
    raceID: 8,
    factionID: 500004,
    factionName: "Gallente Federation",
    corporationID: 1000120,
    corporationName: "Federation Navy",
    shuttle: "Gallente Shuttle",
    haulers: Object.freeze([
      "Nereus", "Iteron Mark V", "Iteron Mark V", "Occator", "Obelisk",
    ]),
    hulls: Object.freeze({
      small: Object.freeze(["Tristan", "Incursus", "Catalyst"]),
      medium: Object.freeze(["Vexor", "Thorax", "Exequror"]),
      battlecruiser: Object.freeze(["Myrmidon", "Brutix"]),
      battleship: Object.freeze(["Hyperion", "Megathron"]),
    }),
    weapons: Object.freeze({
      small: "125mm Railgun I",
      medium: "200mm Railgun I",
      large: "350mm Railgun I",
    }),
    charges: Object.freeze({
      small: "Antimatter Charge S",
      medium: "Antimatter Charge M",
      large: "Antimatter Charge L",
    }),
    tankStyle: "armor",
    damageModule: "Magnetic Field Stabilizer I",
    supportModule: "Medium Remote Armor Repairer I",
  }),
});

// `skillRaceKeys` went the same way as the empire skill tables: it was already
// documented as descriptive-only, and nothing read it.
const PIRATE_DEFINITIONS = Object.freeze({
  guristas: Object.freeze({
    key: "guristas", factionID: 500010, factionName: "Guristas Pirates",
    corporationID: 1000127, corporationName: "Guristas", raceKey: "caldari",
    utilityModule: "Multispectral ECM I",
    hulls: Object.freeze({ small: "Worm", medium: "Gila", battleship: "Rattlesnake" }),
    droneName: "Hornet I",
  }),
  angels: Object.freeze({
    key: "angels", factionID: 500011, factionName: "Angel Cartel",
    corporationID: 1000138, corporationName: "Dominations", raceKey: "minmatar",
    utilityModule: "Warp Disruptor I",
    hulls: Object.freeze({ small: "Dramiel", medium: "Cynabal", battleship: "Machariel" }),
  }),
  blood: Object.freeze({
    key: "blood", factionID: 500012, factionName: "Blood Raider Covenant",
    corporationID: 1000134, corporationName: "Blood Raiders", raceKey: "amarr",
    utilityModule: "Medium Energy Neutralizer I",
    hulls: Object.freeze({ small: "Cruor", medium: "Ashimmu", battleship: "Bhaalgorn" }),
  }),
  sanshas: Object.freeze({
    key: "sanshas", factionID: 500019, factionName: "Sansha's Nation",
    corporationID: 1000162, corporationName: "True Power", raceKey: "amarr", tankStyle: "shield",
    utilityModule: "Tracking Disruptor I",
    hulls: Object.freeze({ small: "Succubus", medium: "Phantasm", battleship: "Nightmare" }),
  }),
  serpentis: Object.freeze({
    key: "serpentis", factionID: 500020, factionName: "Serpentis",
    corporationID: 1000135, corporationName: "Serpentis Corporation", raceKey: "gallente",
    utilityModule: "Stasis Webifier I",
    hulls: Object.freeze({ small: "Daredevil", medium: "Vigilant", battleship: "Vindicator" }),
    droneName: "Hobgoblin I",
  }),
});

// Minor empires and pirate-owned civilian stations generally procure ships
// from their closest allied hull line. This also prevents bloodline race data
// (notably Ammatar) from overriding the faction's actual military alignment.
const EMPIRE_KEY_BY_FACTION_ID = Object.freeze({
  500001: "caldari",
  500002: "minmatar",
  500003: "amarr",
  500004: "gallente",
  500007: "amarr", // Ammatar Mandate
  500008: "amarr", // Khanid Kingdom
  500009: "gallente", // Intaki Syndicate
  500010: "caldari", // Guristas civilian/logistics procurement
  500011: "minmatar", // Angel Cartel civilian/logistics procurement
  500012: "amarr", // Blood Raiders civilian/logistics procurement
  500014: "gallente", // ORE industrial procurement
  500015: "minmatar", // Thukker Tribe
  500016: "gallente", // Sisters of EVE
  500018: "caldari", // Mordu's Legion
  500019: "amarr", // Sansha civilian/logistics procurement
  500020: "gallente", // Serpentis civilian/logistics procurement
});

function recoveryPolicy({ pirate = false, police = false, band = "standard" } = {}) {
  if (police) {
    return {
      procurementPolicy: "corporation_issued",
      recoverabilityPolicyID: "regional_state_service_nonrecoverable",
      fittedModuleDropChance: 0,
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
      cargoSurvivalChance: 0.25,
      bonusLootTableID: null,
    };
  }
  const pirateDrop = band === "standard" ? 0.35 : band === "veteran" ? 0.4 : 0.35;
  return {
    procurementPolicy: "corporation_issued",
    recoverabilityPolicyID: pirate ? `regional_${band}_pirate` : "regional_corporate_default",
    fittedModuleDropChance: 0,
    fittedModuleDropChances: {
      techOne: pirate ? pirateDrop : 0.25,
      techTwo: pirate && band !== "standard" ? 0.08 : 0.03,
      specialGrade: 0,
    },
    cargoSurvivalChance: pirate ? 0.45 : 0.5,
    bonusLootTableID: pirate ? `phase3_highsec_pirate_${band === "standard" ? "common" : band}` : null,
  };
}

function tankModules(tankStyle, size, hardened = false) {
  if (tankStyle === "armor") {
    const repairer = size === "large"
      ? "Large Armor Repairer I"
      : size === "medium" ? "Medium Armor Repairer I" : "Small Armor Repairer I";
    return [
      repairer,
      ...(hardened && size !== "small" ? ["Multispectrum Energized Membrane I"] : []),
    ];
  }
  const extender = size === "large"
    ? "Large Shield Extender I"
    : size === "medium" ? "Medium Shield Extender I" : "Small Shield Extender I";
  const booster = size === "large"
    ? "Large Shield Booster I"
    : size === "medium" ? "Medium Shield Booster I" : "Small Shield Booster I";
  return [
    extender,
    ...(hardened && size !== "small" ? [booster] : []),
  ];
}

// `combatSkills` used to build the pilot skill list here, and every name it
// produced was invented rather than looked up: "Caldari State cruiser",
// "caldari weapon specialization". None of those are skills. It also gave a
// mixed-equipment pirate faction both races' *ship* skills, which a pilot in
// one hull does not need -- the cross-race part of a Guristas fit is its
// weapons, and weapon skills come from the modules.
//
// The closure derived in doctrineAuthoring.js covers all of it from the hull
// and the modules, with names read from the item registry, so the function is
// gone. `skillRaceKeys` on the pirate definitions below is descriptive only;
// nothing reads it for skills any more.

// The Caldari hulls that mount hybrids rather than launchers. Keyed on the name
// rather than on a type ID with the hull name in a trailing comment, so the
// comment is the key.
//
// This sat beside a second table naming the three hulls with fewer hardpoints
// than their class implies. That one is gone: `makeCombatDoctrine` reads the
// hardpoint count off the hull now, and the hull agreed with all three rows.
const CALDARI_HYBRID_HULLS = Object.freeze(new Set([
  "Merlin", "Cormorant", "Moa", "Ferox", "Rokh",
]));

// A WEAPON IS A TURRET OR A LAUNCHER, ASKED OF THE SDE RATHER THAN GUESSED.
//
// The tempting shortcut is "a high slot that takes a charge", and it is wrong in
// both directions: it declines a Gallente police command guard over its Armor
// Command Burst, which takes charges and is not a gun. `turretFitted` and
// `useMissiles` are the same effects `weaponDogma.resolveWeaponFamily`
// classifies on, so a module counts as a weapon here exactly when it will count
// as one at fire time.
function isWeaponModuleType(moduleTypeID) {
  return typeHasEffectName(moduleTypeID, "turretFitted") ||
    typeHasEffectName(moduleTypeID, "useMissiles");
}

function isDryWeapon(entry, chargeTypeID) {
  const moduleTypeID = itemTypeIDByName(entry.name, "regional real fit module");
  if (!isWeaponModuleType(moduleTypeID)) {
    return false;
  }
  return !isChargeCompatibleWithModule(moduleTypeID, chargeTypeID);
}

function makeCombatDoctrine({
  doctrineID,
  meta,
  empire,
  role,
  band,
  hullName,
  shipClass,
  support = false,
  combatPower = 1,
  pirate = false,
  utilityModule = "",
}) {
  const size = shipClass === "battleship" ? "large" : shipClass === "battlecruiser" || shipClass === "medium" ? "medium" : "small";
  const weaponEmpire = empire.key === "caldari" && CALDARI_HYBRID_HULLS.has(hullName)
    ? EMPIRE_DEFINITIONS.gallente
    : empire;
  // Mount the hardpoints the hull has, rather than a count guessed from its
  // class. The guess was three for anything medium, so a Caracal with five
  // launcher hardpoints flew three and left two bare -- and the escort wings
  // that convoys actually get were the most visible case of it.
  //
  // `HARDPOINT_LIMITED_COUNT_BY_HULL` was the hand-maintained half of the same
  // question: three hulls whose hardpoints are fewer than their class implies.
  // The hull attribute agrees with all three of its rows -- Cyclone 2,
  // Bhaalgorn 4, Nightmare 4 -- so asking the hull answers both the cap and the
  // count, and the table is gone rather than left to drift against the data it
  // duplicates.
  //
  // Which of the two hardpoint families to read is not sniffed off the module
  // name: `weaponEmpire` is already the empire whose weapons this hull mounts,
  // and Caldari is the missile empire. `CALDARI_HYBRID_HULLS` has remapped the
  // rail-mounting Caldari hulls to Gallente above, so by here the key is exact.
  const hardpointAttribute = weaponEmpire.key === "caldari"
    ? "launcherSlotsLeft"
    : "turretSlotsLeft";
  const hardpoints = Math.max(0, Math.trunc(
    Number(getShipBaseAttributeValue(
      itemTypeIDByName(hullName, "regional combat hull"), hardpointAttribute,
    )) || 0,
  ));
  const weaponCount = support
    ? 1
    : size === "large"
      ? 5
      : shipClass === "battlecruiser"
        ? 4
        : size === "medium"
          ? 3
          : shipClass === "destroyer"
            ? 4
            : 2;
  // A support hull carries its single weapon for show and needs its highs for
  // the remote repper, so it keeps the count of one it was given.
  const fittedWeaponCount = support || hardpoints <= 0
    ? weaponCount
    : hardpoints;
  const tankStyle = meta.tankStyle || empire.tankStyle;
  const fittedUtilityModule = meta.key === "blood" && size === "small"
    ? "Small Energy Neutralizer I"
    : utilityModule;
  const omitPropulsion = Boolean(fittedUtilityModule) && tankStyle === "shield";
  const propulsion = size === "large"
    ? "100MN Afterburner I"
    : size === "medium" ? "10MN Afterburner I" : "1MN Afterburner I";
  const weaponName = weaponEmpire.weapons[size];
  const modules = [
    `${weaponName} x${fittedWeaponCount}`,
    ...(!omitPropulsion ? [propulsion] : []),
    ...tankModules(tankStyle, size, band !== "standard"),
    ...(!support ? [weaponEmpire.damageModule] : []),
  ];
  // A support hull carries the small remote repper matching its empire's tank,
  // not the medium one the empire definition names for its own line ships.
  if (support) {
    modules.push(empire.tankStyle === "shield"
      ? "Small Remote Shield Booster I"
      : "Small Remote Armor Repairer I");
  }
  if (fittedUtilityModule) modules.push(fittedUtilityModule);
  // Everything above is this file reasoning about what a hull of this class,
  // empire and band ought to carry. A killmail does not have to reason: it is
  // what somebody flew. So the library answers first wherever it covers the
  // hull, and the generated fit stays as the fallback -- which is what still
  // dresses the hulls nobody loses often enough to have taught the corpus.
  //
  // A support hull keeps its generated fit either way. Its remote repper is the
  // reason it is in the wing at all, and no solo killmail is going to carry one.
  const realModules = support
    ? null
    : resolveRealFitModules({ hullName, equipmentBand: band, role });

  // The ammo is keyed by the module it loads into, and a real fit does not
  // necessarily mount the gun this file would have chosen -- a Caracal off a
  // killmail carries Rapid Light Missile Launchers where the generator wanted
  // Heavy Missile Launchers. So the holder is *found* in the adopted fit rather
  // than assumed, by asking which of its modules the charge actually fits.
  //
  // A real fit that will not take this empire's ammo is declined rather than
  // patched. Guessing a different charge is how a sniper doctrine quietly
  // becomes a brawler, which the fit review already exists to catch.
  const chargeName = weaponEmpire.charges[size];
  const chargeTypeID = itemTypeIDByName(chargeName, "regional charge");
  const realChargeHolder = realModules
    ? (realModules.find((entry) => isChargeCompatibleWithModule(
        itemTypeIDByName(entry.name, "regional real fit module"), chargeTypeID,
      )) || null)
    : null;
  // ONE HOLDER IS NOT THE SAME AS EVERY GUN LOADED.
  //
  // The charge is keyed to a single module name, and a real fit may mount two
  // weapon families: four Angel autocannons and a Rocket Launcher I in the fifth
  // high. The projectile ammo selects the autocannons, the launcher selects
  // nothing, and the hull flew with an empty tube -- silently, because
  // `buildNativeCargoRecords` skips a module no charge selects rather than
  // refusing the spawn.
  //
  // The rule for this is already written and this is the second half of it: a
  // fit that will not take the declared ammo is declined whole rather than
  // adopted with a gun empty. Declining costs the generated fit, which mounts
  // one weapon family and loads all of it.
  const adoptedModules = realModules && realChargeHolder &&
    !realModules.some((entry) => isDryWeapon(entry, chargeTypeID))
    ? realModules
    : null;
  const chargeHolderName = adoptedModules ? realChargeHolder.name : weaponName;
  const droneName = meta.droneName || "Hobgoblin I";
  const droneEnabled = empire.key === "gallente" || Boolean(meta.droneName);
  const requestedDroneQuantity = droneEnabled
    ? (size === "large" ? 5 : size === "medium" ? 4 : 2)
    : 0;
  // Drones follow the faction, but a drone bay follows the hull, and the two
  // disagree. Serpentis is a Gallente-equipment faction flying the Daredevil,
  // which has no drone bay at all -- so all four Daredevil doctrines shipped
  // two Hobgoblins each, failed NPC_DOCTRINE_DRONE_BAY_CAPACITY_EXCEEDED at
  // spawn, and those Serpentis raiders never materialized in any region.
  // Ask the hull instead of the faction.
  const droneQuantity = clampDronesToHull(hullName, requestedDroneQuantity, droneName);
  return defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION,
    doctrineID,
    role,
    equipmentBand: band,
    hull: hullName,
    modules: Object.freeze(adoptedModules || modules),
    // The selector says which module the ammo goes in. Keying the charge by the
    // holder's name *is* the selector, so there is nothing left to repeat.
    // The magazine size for a gun that eats its ammo. A laser does not, so the
    // count goes through resolveChargeLoadQuantity, which returns a spare set of
    // crystals instead — without it every Amarr hull in the population flew with
    // a hundred frequency crystals and dropped them in its wreck.
    charges: Object.freeze({
      [chargeHolderName]: `${chargeName} x${resolveChargeLoadQuantity(
        chargeName,
        size === "large" ? 120 : 100,
        { large: size === "large" },
      )}`,
    }),
    drones: Object.freeze(GUN_HULL_DRONES[doctrineID] ||
      (droneQuantity > 0 ? [`${droneName} x${droneQuantity}`] : [])),
    survivabilityProfile: Object.freeze({
      profileID: `${meta.key}_${band}_${role}_v1`,
      virtualLossWeight: Math.max(0.2, 1.25 - (combatPower * 0.14)),
      casualtyChanceMultiplier: Math.max(0.4, 1.1 - (combatPower * 0.08)),
      combatPower,
    }),
    recoveryPolicy: Object.freeze(recoveryPolicy({ pirate, police: role === "police", band })),
    factionKey: meta.key,
    raceID: empire.raceID,
    factionID: meta.factionID,
    factionName: meta.factionName,
    corporationID: meta.corporationID,
    corporationName: meta.corporationName,
    shipNameTemplate: `${meta.corporationName} ${pirate ? "Raider" : role === "police" ? "Patrol" : "Escort"}`,
    bounty: pirate ? Math.round(45_000 * Math.max(1, combatPower)) : 0,
    securityStatus: pirate ? -Math.min(10, Math.max(2, combatPower + 1)) : 0,
  });
}

const LOGISTICS_PROFILES = Object.freeze({
  haulerCivilian: Object.freeze({ logisticsClass: "feeder", capacityM3: 4_500, shipmentMultiplier: 1, maximumCargoValueISK: 25_000_000, lowSecurityAccess: false }),
  haulerStandard: Object.freeze({ logisticsClass: "regional", capacityM3: 12_000, shipmentMultiplier: 3, maximumCargoValueISK: 100_000_000, lowSecurityAccess: false }),
  haulerBulk: Object.freeze({ logisticsClass: "bulk", capacityM3: 24_000, shipmentMultiplier: 8, maximumCargoValueISK: 250_000_000, lowSecurityAccess: false }),
  haulerSecure: Object.freeze({ logisticsClass: "secure", capacityM3: 18_000, shipmentMultiplier: 4, maximumCargoValueISK: 500_000_000, lowSecurityAccess: true }),
  convoySecure: Object.freeze({ logisticsClass: "secure", capacityM3: 60_000, shipmentMultiplier: 4, maximumCargoValueISK: 1_000_000_000, lowSecurityAccess: true }),
  haulerTrunk: Object.freeze({ logisticsClass: "trunk", capacityM3: 650_000, shipmentMultiplier: 50, maximumCargoValueISK: 2_500_000_000, lowSecurityAccess: false }),
});

// How many slots of each family the hull actually has.
//
// The hauler fits below are budgeted against these rather than written out per
// hull, because the hulls in one group disagree: `haulerstandard` is a Tayra
// with four lows and a Bestower with six, and a fixed list long enough for the
// Bestower is a fit the Tayra cannot legally carry.
function hullSlots(hullName) {
  const shipTypeID = itemTypeIDByName(hullName, "regional hauler hull");
  const count = (attribute) => Math.max(
    0,
    Math.trunc(Number(getShipBaseAttributeValue(shipTypeID, attribute)) || 0),
  );
  return {
    mid: count("medSlots"),
    low: count("lowSlots"),
    rig: count("rigSlots"),
  };
}

// What a hauler carries.
//
// The four civilian doctrines shipped one Expanded Cargohold I in twelve slots,
// and the standard and bulk ones three or four cargo expanders and nothing at
// all besides -- no propulsion, no tank, no rigs. That is not a cheap fit, it is
// an unfinished one, and a census of a default 400-pilot population had 68
// pilots flying it.
//
// The shape is taken from the imported `Transporter` packages rather than
// invented. They cover these exact hulls -- Badger, Tayra, Wreathe, Mammoth,
// Nereus, Iteron Mark V, Sigil, Bestower -- and they pass the same strict
// validation this file does, so the arrangement is known to fit rather than
// hoped to. A hauler's business is cargo, so the lows fill with expanders behind
// a Damage Control, the mids take propulsion and a buffer, and the highs stay
// empty because an industrial has nothing worth mounting in them.
function haulerModules(hullName, index, tankStyle) {
  // A freighter is 0H/0M/3L with no rig slots, so three Expanded Cargohold II is
  // already the whole fit and every rule below would have nowhere to put its
  // module. Answered first rather than clamped to zero four times over.
  if (index === 4) {
    return ["Expanded Cargohold II x3"];
  }

  const slots = hullSlots(hullName);
  const mid = [];
  const low = [];
  const used = (list) => list.reduce((total, entry) => total + entry.quantity, 0);
  const put = (list, name, quantity, capacity) => {
    const room = Math.min(quantity, capacity - used(list));
    if (room > 0) {
      list.push({ name, quantity: room });
    }
  };

  // `validateDoctrine` allows an industrial no Tech II modules at all below the
  // elite band -- NPC_DOCTRINE_T2_LIMIT_EXCEEDED, maximum 0 -- which is why the
  // civilian and standard groups stay on Tech I meta and the two elite groups do
  // not. Read off the band rather than off the group, because the band is the
  // thing the rule is actually written against.
  const techTwo = index >= 2;
  const secure = index === 3;
  if (secure) {
    // The secure transports keep the tank they were authored with, placed before
    // anything else so a tight hull drops the addition rather than the point of
    // the group: a Prowler has three mids, which is exactly the shield tank, and
    // it should lose the afterburner instead.
    put(low, "Damage Control I", 1, slots.low);
    if (tankStyle === "armor") {
      put(low, "Medium Armor Repairer I", 1, slots.low);
      put(low, "Multispectrum Energized Membrane I", 1, slots.low);
    } else {
      put(mid, "Medium Shield Extender I", 2, slots.mid);
      put(mid, "Multispectrum Shield Hardener I", 1, slots.mid);
    }
    put(mid, "10MN Monopropellant Enduring Afterburner", 1, slots.mid);
  } else {
    put(low, "IFFA Compact Damage Control", 1, slots.low);
    // Propulsion before buffer: a hauler that cannot pull off a gate is a hauler
    // that dies with a full hold.
    put(mid, "10MN Monopropellant Enduring Afterburner", 1, slots.mid);
    put(mid, "Medium F-S9 Regolith Compact Shield Extender", 1, slots.mid);
    // Only the feeder aligns. Standard and bulk spend that low on another
    // expander instead, which is the whole difference between the civilian group
    // and the standard one now that the band rule holds both to Tech I meta --
    // without it the Badger and the Tayra carry the same eight modules and the
    // groups differ by hull alone.
    if (index === 0) {
      put(low, "Inertial Stabilizers I", 1, slots.low);
    }
  }

  // Cargo takes every low that is left, which is what the role is for.
  put(low, techTwo ? "Expanded Cargohold II" : "Expanded Cargohold I", slots.low, slots.low);

  const line = (entry) => (entry.quantity > 1 ? `${entry.name} x${entry.quantity}` : entry.name);
  return [
    ...mid.map(line),
    ...low.map(line),
    ...(slots.rig >= 2 ? ["Medium Cargohold Optimization I x2"] : []),
  ];
}

function makeHaulerDoctrine(empire, groupKey, hullName, variant = "") {
  const index = [GROUP_KEYS.haulerCivilian, GROUP_KEYS.haulerStandard, GROUP_KEYS.haulerBulk, GROUP_KEYS.haulerSecure, GROUP_KEYS.haulerTrunk].indexOf(groupKey);
  const band = index <= 0 ? "civilian" : index === 1 ? "standard" : "elite";
  // A real hauler off a killmail beats one this file reasoned its way to, so the
  // library answers first and `haulerModules` is the fallback for a hull it does
  // not cover. Freighters are the case that matters: 0H/0M/3L with no rigs, and
  // nobody loses one often enough to have taught the corpus much.
  const realModules = resolveRealFitModules({ hullName, equipmentBand: band, role: "hauler" });
  const modules = realModules || haulerModules(hullName, index, empire.tankStyle);
  // The racial hauler skill used to be named `${empire.factionName} Hauler`,
  // which spells the Caldari one "Caldari State Hauler". The skill is "Caldari
  // Hauler", so all twenty-four Caldari hauler doctrines carried a name that
  // did not match their own type ID. Names come from the registry now.
  return defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION,
    doctrineID: `regional_${empire.key}_${groupKey.toLowerCase()}${variant ? `_${variant}` : ""}_v1`,
    role: "hauler",
    equipmentBand: band,
    hull: hullName,
    modules: Object.freeze(modules),
    charges: Object.freeze({}),
    drones: Object.freeze([]),
    logisticsProfile: variant === "convoy"
      ? LOGISTICS_PROFILES.convoySecure
      : LOGISTICS_PROFILES[groupKey],
    survivabilityProfile: groupKey === GROUP_KEYS.haulerSecure ? Object.freeze({
      profileID: `${empire.key}_frontier_transport_v1`,
      virtualLossWeight: 0.25,
      casualtyChanceMultiplier: 0.55,
      combatPower: 1.2,
    }) : null,
    recoveryPolicy: Object.freeze(recoveryPolicy({ band })),
    factionKey: empire.key,
    raceID: empire.raceID,
    factionID: empire.factionID,
    factionName: empire.factionName,
    corporationID: empire.corporationID,
    corporationName: empire.corporationName,
    shipNameTemplate: `${empire.factionName} Freight Vessel`,
    bounty: 0,
    pilotSkills: {
      // A secure frontier transport is meant to be *skilled*, not merely
      // qualified: Transport Ships V rather than the level the hull requires.
      // That is real intent, so it is stated by name here instead of being
      // buried in a hand-written skill list.
      extra: {
        ...(groupKey === GROUP_KEYS.haulerSecure ? { "Transport Ships": 5 } : {}),
      },
    },
  });
}

function makeShuttleDoctrine(empire) {
  // An empty skill list is why every shuttle failed strict validation: a
  // shuttle still requires Spaceship Command to fly.
  return defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION,
    doctrineID: `regional_${empire.key}_shuttle_v1`,
    role: "shuttle",
    equipmentBand: "civilian",
    hull: empire.shuttle,
    modules: Object.freeze([]),
    charges: Object.freeze({}),
    drones: Object.freeze([]),
    recoveryPolicy: Object.freeze(recoveryPolicy({ band: "civilian" })),
    factionKey: empire.key,
    raceID: empire.raceID,
    factionID: empire.factionID,
    factionName: empire.factionName,
    corporationID: empire.corporationID,
    corporationName: empire.corporationName,
    shipNameTemplate: `${empire.factionName} Shuttle`,
    bounty: 0,
  });
}

// Built on first read, not at require time, for the reason
// allianceWarDoctrineCatalog.js gives: `npcData` requires this file
// unconditionally, and the hundred and fifty-two fits below each resolve item
// names and run full strict validation. Anything that reaches the catalog --
// the spawn groups, a group ID lookup, the doctrine list -- builds it; merely
// requiring the module does not.
const doctrines = [];
const spawnGroups = [];
const empireGroupIDs = {};
const pirateGroupIDs = {};
let catalogBuilt = false;

// A freight wing is three freighters. How many of them actually sail is decided
// per shipment from the cargo volume; the rest stay docked.
const FREIGHT_WING_HULLS = 3;

function registerGroup(scope, key, groupKey, name, groupDoctrines, count = 1) {
  const spawnGroupID = `living_regional_${scope}_${key}_${groupKey.toLowerCase()}`;
  const entries = [];
  for (const doctrine of groupDoctrines) {
    doctrines.push(doctrine);
    entries.push(Object.freeze({ doctrineID: doctrine.doctrineID, count }));
  }
  spawnGroups.push(Object.freeze({ spawnGroupID, name, entries: Object.freeze(entries) }));
  return spawnGroupID;
}

function empireCombatDoctrine(empire, groupKey, slot, role, band, shipClass, hullIndex, power, support = false) {
  const hulls = empire.hulls[shipClass === "destroyer" ? "small" : shipClass];
  const hullName = shipClass === "destroyer" ? empire.hulls.small[2] : hulls[hullIndex % hulls.length];
  return makeCombatDoctrine({
    doctrineID: `regional_${empire.key}_${groupKey.toLowerCase()}_${slot}_v1`,
    meta: empire,
    empire,
    role,
    band,
    hullName,
    shipClass,
    support,
    combatPower: power,
  });
}

function buildRegionalCatalog() {
  if (catalogBuilt) {
    return;
  }
  catalogBuilt = true;

for (const empire of Object.values(EMPIRE_DEFINITIONS)) {
  const groups = {};
  groups[GROUP_KEYS.shuttle] = registerGroup("empire", empire.key, GROUP_KEYS.shuttle, `${empire.factionName} Shuttle`, [makeShuttleDoctrine(empire)]);
  const haulerKeys = [GROUP_KEYS.haulerCivilian, GROUP_KEYS.haulerStandard, GROUP_KEYS.haulerBulk, GROUP_KEYS.haulerSecure, GROUP_KEYS.haulerTrunk];
  // Freight flies as freighters only; escorts are reserved per shipment against
  // cargo value and route risk rather than riding along permanently.
  haulerKeys.forEach((groupKey, index) => {
    groups[groupKey] = registerGroup("empire", empire.key, groupKey, `${empire.factionName} ${groupKey}`, [
      makeHaulerDoctrine(empire, groupKey, empire.haulers[index]),
    ], FREIGHT_WING_HULLS);
  });
  groups[GROUP_KEYS.convoySecure] = registerGroup("empire", empire.key, GROUP_KEYS.convoySecure, `${empire.factionName} Frontier Convoy`, [
    makeHaulerDoctrine(empire, GROUP_KEYS.haulerSecure, empire.haulers[3], "convoy"),
  ], FREIGHT_WING_HULLS);
  // The ladder's bottom rung: three of the empire's own small hulls, including
  // its destroyer, which is what `empireCombatDoctrine` reaches through the
  // "destroyer" ship class.
  groups[GROUP_KEYS.policeRookie] = registerGroup("empire", empire.key, GROUP_KEYS.policeRookie, `${empire.factionName} Rookie Patrol`, [
    empireCombatDoctrine(empire, GROUP_KEYS.policeRookie, "a", "police", "standard", "destroyer", 0, 1.2),
    empireCombatDoctrine(empire, GROUP_KEYS.policeRookie, "b", "police", "standard", "small", 0, 0.9),
    empireCombatDoctrine(empire, GROUP_KEYS.policeRookie, "support", "police", "standard", "small", 1, 0.8, true),
  ]);
  groups[GROUP_KEYS.policeStandard] = registerGroup("empire", empire.key, GROUP_KEYS.policeStandard, `${empire.factionName} Standard Patrol`, [
    empireCombatDoctrine(empire, GROUP_KEYS.policeStandard, "a", "police", "standard", "medium", 0, 2.4),
    empireCombatDoctrine(empire, GROUP_KEYS.policeStandard, "b", "police", "standard", "medium", 1, 2.6),
    empireCombatDoctrine(empire, GROUP_KEYS.policeStandard, "support", "police", "standard", "medium", 2, 2.1, true),
  ]);
  groups[GROUP_KEYS.policeElite] = registerGroup("empire", empire.key, GROUP_KEYS.policeElite, `${empire.factionName} Veteran Patrol`, [
    empireCombatDoctrine(empire, GROUP_KEYS.policeElite, "a", "police", "elite", "battlecruiser", 0, 4.6),
    empireCombatDoctrine(empire, GROUP_KEYS.policeElite, "b", "police", "elite", "medium", 0, 3.0),
    empireCombatDoctrine(empire, GROUP_KEYS.policeElite, "c", "police", "elite", "medium", 1, 3.1),
  ]);
  groups[GROUP_KEYS.policeCommand] = registerGroup("empire", empire.key, GROUP_KEYS.policeCommand, `${empire.factionName} Command Patrol`, [
    empireCombatDoctrine(empire, GROUP_KEYS.policeCommand, "command", "police", "elite", "battleship", 0, 7.8),
    empireCombatDoctrine(empire, GROUP_KEYS.policeCommand, "guard", "police", "elite", "battlecruiser", 1, 4.8),
    empireCombatDoctrine(empire, GROUP_KEYS.policeCommand, "support", "police", "elite", "medium", 2, 2.8, true),
  ]);
  empireGroupIDs[empire.key] = Object.freeze(groups);
}

const PIRATE_TIER_SPECS = Object.freeze({
  pirateStandard: Object.freeze({ band: "standard", rows: Object.freeze([
    ["small", 0.8], ["small", 0.9], ["small", 1.1], ["small", 1.1],
  ]) }),
  pirateVeteran: Object.freeze({ band: "veteran", rows: Object.freeze([
    ["medium", 2.0], ["medium", 2.2], ["medium", 2.4], ["medium", 2.4],
  ]) }),
  pirateElite: Object.freeze({ band: "elite", rows: Object.freeze([
    ["medium", 4.0], ["medium", 3.8], ["medium", 3.6], ["medium", 3.4],
  ]) }),
  pirateCommand: Object.freeze({ band: "elite", rows: Object.freeze([
    ["battleship", 7.0], ["medium", 4.2], ["medium", 3.0], ["medium", 3.0],
  ]) }),
});

for (const pirate of Object.values(PIRATE_DEFINITIONS)) {
  const empire = EMPIRE_DEFINITIONS[pirate.raceKey];
  const groups = {};
  groups.pirateScout = registerGroup("pirate", pirate.key, "pirateScout", `${pirate.factionName} Scout`, [
    defineDoctrine({
      doctrineID: `regional_${pirate.key}_piratescout_v1`, doctrineRevision: DOCTRINE_REVISION,
      role: "highsec_pirate", fleetRole: "tackle", equipmentBand: "standard",
      hull: "Slasher",
      modules: ["5MN Microwarpdrive I", "Warp Disruptor I", "Stasis Webifier I",
        "Small Shield Extender I", "Nanofiber Internal Structure I", "Damage Control I",
        "150mm Light AutoCannon I x2"],
      charges: { "150mm Light AutoCannon I": "EMP S x200" },
      recoveryPolicy: recoveryPolicy({ pirate: true }),
    }),
  ]);
  for (const [groupKey, tier] of Object.entries(PIRATE_TIER_SPECS)) {
    const groupDoctrines = tier.rows.map(([shipClass, power], index) => {
      const hullName = pirate.hulls[shipClass];
      return makeCombatDoctrine({
        doctrineID: `regional_${pirate.key}_${groupKey.toLowerCase()}_${index + 1}_v1`,
        meta: pirate,
        empire,
        role: "highsec_pirate",
        band: tier.band,
        hullName,
        shipClass,
        support: index === tier.rows.length - 1 && groupKey !== GROUP_KEYS.pirateStandard,
        combatPower: power,
        pirate: true,
        utilityModule: pirate.utilityModule,
      });
    });
    groups[groupKey] = registerGroup("pirate", pirate.key, groupKey, `${pirate.factionName} ${groupKey}`, groupDoctrines);
  }
  pirateGroupIDs[pirate.key] = Object.freeze(groups);
}
}

function getRegionalTrafficDoctrines() {
  buildRegionalCatalog();
  return Object.freeze(doctrines);
}

function getRegionalSpawnGroupDefinitions() {
  buildRegionalCatalog();
  return Object.freeze(spawnGroups);
}

function getEmpireKeyForRaceID(raceID) {
  const numeric = Number(raceID);
  const empire = Object.values(EMPIRE_DEFINITIONS).find((entry) => entry.raceID === numeric);
  return empire ? empire.key : "caldari";
}

function getEmpireKeyForAffiliation(factionID, raceID) {
  return EMPIRE_KEY_BY_FACTION_ID[Number(factionID)] || getEmpireKeyForRaceID(raceID);
}

function getEmpireGroupID(raceID, groupKey, factionID = 0) {
  buildRegionalCatalog();
  const empireKey = getEmpireKeyForAffiliation(factionID, raceID);
  return empireGroupIDs[empireKey] && empireGroupIDs[empireKey][groupKey] || null;
}

function getPirateGroupID(factionKey, groupKey) {
  buildRegionalCatalog();
  const normalized = String(factionKey || "").trim().toLowerCase();
  return pirateGroupIDs[normalized] && pirateGroupIDs[normalized][groupKey] || null;
}

module.exports = {
  DOCTRINE_REVISION,
  EMPIRE_DEFINITIONS,
  GROUP_KEYS,
  PIRATE_DEFINITIONS,
  getEmpireGroupID,
  getEmpireKeyForAffiliation,
  getEmpireKeyForRaceID,
  getPirateGroupID,
  getRegionalSpawnGroupDefinitions,
  getRegionalTrafficDoctrines,
};

// Both stay readable as properties so no caller has to change; reading either
// is what builds the catalog.
Object.defineProperty(module.exports, "REGIONAL_SPAWN_GROUP_DEFINITIONS", {
  enumerable: true,
  get: getRegionalSpawnGroupDefinitions,
});
Object.defineProperty(module.exports, "REGIONAL_TRAFFIC_DOCTRINES", {
  enumerable: true,
  get: getRegionalTrafficDoctrines,
});
