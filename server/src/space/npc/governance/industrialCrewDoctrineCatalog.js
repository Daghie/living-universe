"use strict";

const path = require("path");

const {
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../../services/inventory/itemTypeRegistry"));
const {
  defineLazyTypes,
  finalizeDoctrine, parseQuantifiedName, itemTypeIDByName,
} = require("./doctrineAuthoring");

const INDUSTRIAL_CREW_DOCTRINE_REVISION = 1;
const INDUSTRIAL_CREW_VALIDATION_PROFILE = "industrial_crew_strict_v1";

const PROFILE_IDS = Object.freeze({
  VENTURE: "industrial_crew_venture",
  RETRIEVER: "industrial_crew_retriever",
  SKIFF: "industrial_crew_skiff",
  HULK: "industrial_crew_hulk",
  PORPOISE: "industrial_crew_porpoise",
  ORCA: "industrial_crew_orca",
  MIASMOS: "industrial_crew_miasmos",
  BUSTARD: "industrial_crew_bustard",
  RORQUAL: "industrial_crew_rorqual",
  MERLIN: "industrial_crew_merlin",
  CARACAL: "industrial_crew_caracal",
  MOA: "industrial_crew_moa",
  // A hired gas crew's miners: the Venture and Retriever ore fits with the
  // mining modules swapped for gas ones.
  VENTURE_GAS: "industrial_crew_venture_gas",
  RETRIEVER_GAS: "industrial_crew_retriever_gas",
});

const LOADOUT_IDS = Object.freeze(
  Object.fromEntries(
    Object.entries(PROFILE_IDS).map(([key, profileID]) => [
      key,
      `${profileID}_v1`,
    ]),
  ),
);

// The hundred and one items this catalog fits, by name.
//
// These were hand-typed numbers until 2026-08-28, guarded only by a test that
// asserted each constant's *identifier* described the item its number resolved
// to. That is a weaker guarantee than it sounds: it catches a number naming the
// wrong item, and cannot catch a number naming nothing, because the identifier
// was checked against the number's item rather than against the item meant. The
// registry is the authority now, and three of these were being read under a
// name they did not have -- 60281 is the "Simple Asteroid Mining Crystal Type A
// II", 42829 the "Mining Laser Field Enhancement Charge", 8517 the "Medium F-S9
// Regolith Compact Shield Extender".
//
// Resolved on first read rather than at require time: this file is on
// `npcData`'s require path and its doctrines already build lazily, and a
// process with no generated static data still has to be able to load it.
const TYPE = defineLazyTypes(Object.freeze({
  VENTURE: "Venture",
  RETRIEVER: "Retriever",
  SKIFF: "Skiff",
  HULK: "Hulk",
  PORPOISE: "Porpoise",
  ORCA: "Orca",
  MIASMOS: "Miasmos",
  BUSTARD: "Bustard",
  RORQUAL: "Rorqual",
  MERLIN: "Merlin",
  CARACAL: "Caracal",
  MOA: "Moa",

  // Combat escort armament. The first version of this block named frigate
  // weapons after cruiser ones, so the escort wings flew with light launchers
  // and small railguns on cruiser hulls. A name cannot do that silently.
  RAILGUN_125MM_I: "125mm Railgun I",
  RAILGUN_125MM_II: "125mm Railgun II",
  RAILGUN_150MM_II: "150mm Railgun II",
  RAILGUN_200MM_II: "200mm Railgun II",
  RAILGUN_250MM_II: "250mm Railgun II",
  ANTIMATTER_CHARGE_S: "Antimatter Charge S",
  ANTIMATTER_CHARGE_M: "Antimatter Charge M",
  HEAVY_MISSILE_LAUNCHER_II: "Heavy Missile Launcher II",
  SCOURGE_HEAVY_MISSILE: "Scourge Heavy Missile",
  BALLISTIC_CONTROL_SYSTEM_II: "Ballistic Control System II",
  MAGNETIC_FIELD_STABILIZER_II: "Magnetic Field Stabilizer II",
  SMALL_SHIELD_EXTENDER_I: "Small Shield Extender I",
  ONE_MN_AFTERBURNER_I: "1MN Afterburner I",
  DAMAGE_CONTROL_I: "Damage Control I",

  MINER_II: "Miner II",
  STRIP_MINER_I: "Strip Miner I",
  GAS_CLOUD_SCOOP_I: "Gas Cloud Scoop I",
  GAS_CLOUD_HARVESTER_I: "Gas Cloud Harvester I",
  MODULATED_STRIP_MINER_II: "Modulated Strip Miner II",
  SIMPLE_ASTEROID_CRYSTAL_A_II: "Simple Asteroid Mining Crystal Type A II",
  MINING_LASER_UPGRADE_II: "Mining Laser Upgrade II",
  MINING_FOREMAN_BURST_II: "Mining Foreman Burst II",
  // A hired crew's Orca and Rorqual compress their miners' ore
  // (services/mining/crewOreCompression).
  LARGE_ASTEROID_ORE_COMPRESSOR_I: "Large Asteroid Ore Compressor I",
  CAPITAL_ASTEROID_ORE_COMPRESSOR_I: "Capital Asteroid Ore Compressor I",
  MINING_FIELD_ENHANCEMENT_CHARGE: "Mining Laser Field Enhancement Charge",
  MINING_LASER_OPTIMIZATION_CHARGE: "Mining Laser Optimization Charge",
  MINING_EQUIPMENT_PRESERVATION_CHARGE: "Mining Equipment Preservation Charge",
  SMALL_TRACTOR_BEAM_I: "Small Tractor Beam I",
  DRONE_LINK_AUGMENTOR_II: "Drone Link Augmentor II",
  MEDIUM_REMOTE_SHIELD_BOOSTER_II: "Medium Remote Shield Booster II",
  LARGE_REMOTE_SHIELD_BOOSTER_II: "Large Remote Shield Booster II",
  CAPITAL_REMOTE_SHIELD_BOOSTER_I: "Capital Remote Shield Booster I",
  CAPITAL_TRACTOR_BEAM_I: "Capital Tractor Beam I",

  ONE_MN_AFTERBURNER_II: "1MN Afterburner II",
  TEN_MN_AFTERBURNER_II: "10MN Afterburner II",
  ONE_HUNDRED_MN_AFTERBURNER_II: "100MN Afterburner II",
  SMALL_SHIELD_EXTENDER_II: "Small Shield Extender II",
  MEDIUM_SHIELD_EXTENDER_II: "Medium Shield Extender II",
  MEDIUM_COMPACT_SHIELD_EXTENDER: "Medium F-S9 Regolith Compact Shield Extender",
  LARGE_SHIELD_EXTENDER_II: "Large Shield Extender II",
  MULTISPECTRUM_SHIELD_HARDENER_II: "Multispectrum Shield Hardener II",
  COMPACT_MULTISPECTRUM_SHIELD_HARDENER: "Compact Multispectrum Shield Hardener",
  EM_SHIELD_HARDENER_I: "EM Shield Hardener I",
  THERMAL_SHIELD_HARDENER_I: "Thermal Shield Hardener I",
  EM_SHIELD_HARDENER_II: "EM Shield Hardener II",
  EXPLOSIVE_SHIELD_HARDENER_II: "Explosive Shield Hardener II",
  KINETIC_SHIELD_HARDENER_II: "Kinetic Shield Hardener II",
  THERMAL_SHIELD_HARDENER_II: "Thermal Shield Hardener II",
  CAPITAL_SHIELD_BOOSTER_I: "Capital Shield Booster I",
  CAPITAL_CAP_BATTERY_I: "Capital Cap Battery I",
  SHIELD_BOOST_AMPLIFIER_II: "Shield Boost Amplifier II",

  DAMAGE_CONTROL_II: "Damage Control II",
  DRONE_DAMAGE_AMPLIFIER_II: "Drone Damage Amplifier II",
  EXPANDED_CARGOHOLD_II: "Expanded Cargohold II",
  INERTIAL_STABILIZERS_II: "Inertial Stabilizers II",

  SMALL_CORE_DEFENSE_FIELD_EXTENDER_I: "Small Core Defense Field Extender I",
  MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I: "Medium Core Defense Field Extender I",
  MEDIUM_PROCESSOR_OVERCLOCKING_UNIT_I: "Medium Processor Overclocking Unit I",
  LARGE_CORE_DEFENSE_FIELD_EXTENDER_I: "Large Core Defense Field Extender I",
  CAPITAL_CORE_DEFENSE_FIELD_EXTENDER_I: "Capital Core Defense Field Extender I",
  MEDIUM_CARGOHOLD_OPTIMIZATION_I: "Medium Cargohold Optimization I",
  CAPITAL_CAPACITOR_CONTROL_CIRCUIT_I: "Capital Capacitor Control Circuit I",

  ACOLYTE_II: "Acolyte II",
  HOBGOBLIN_II: "Hobgoblin II",
  HORNET_II: "Hornet II",
  WARRIOR_II: "Warrior II",
  HAMMERHEAD_II: "Hammerhead II",
  INFILTRATOR_II: "Infiltrator II",
  VESPA_II: "Vespa II",
  VALKYRIE_II: "Valkyrie II",
  PRAETOR_II: "Praetor II",
  OGRE_II: "Ogre II",
  WASP_II: "Wasp II",
  BERSERKER_II: "Berserker II",

  SPACESHIP_COMMAND: "Spaceship Command",
  CPU_MANAGEMENT: "CPU Management",
  POWER_GRID_MANAGEMENT: "Power Grid Management",
  CAPACITOR_MANAGEMENT: "Capacitor Management",
  CAPACITOR_SYSTEMS_OPERATION: "Capacitor Systems Operation",
  SHIELD_OPERATION: "Shield Operation",
  SHIELD_MANAGEMENT: "Shield Management",
  TACTICAL_SHIELD_MANIPULATION: "Tactical Shield Manipulation",
  NAVIGATION: "Navigation",
  EVASIVE_MANEUVERING: "Evasive Maneuvering",
  DRONES: "Drones",
  DRONE_INTERFACING: "Drone Interfacing",
  DRONE_DURABILITY: "Drone Durability",
  DRONE_NAVIGATION: "Drone Navigation",
  LIGHT_DRONE_OPERATION: "Light Drone Operation",
  MEDIUM_DRONE_OPERATION: "Medium Drone Operation",
  HEAVY_DRONE_OPERATION: "Heavy Drone Operation",
  MINING_FOREMAN: "Mining Foreman",
  MINING_DIRECTOR: "Mining Director",
}), "industrialCrewDoctrineCatalog");

// The common-skill table, the drone-skill table, the fallback-name table and
// the `buildPilotSkills` that walked them all lived here, a second copy of
// what `doctrineAuthoring.derivePilotSkills` does. Two copies of the closure
// meant two places for the support skills every fit needs and no module
// declares -- and this one resolved skill names against a table typed by hand,
// which is the drift the shared path exists to prevent. They are gone;
// `finalizeDoctrine` derives the list.

function cloneValue(value) {
  return JSON.parse(JSON.stringify(value));
}

function defenseDrone(typeID, quantity) {
  const itemType = resolveItemByTypeID(typeID);
  return Object.freeze({
    typeID,
    quantity,
    name: String(itemType && itemType.name || `Drone ${typeID}`),
    role: "defense",
  });
}

function defenseFlight(
  flightID,
  droneTypeID,
  launchCount,
  priority,
  targetSizeClasses,
) {
  return Object.freeze({
    flightID,
    droneTypeID,
    launchCount,
    priority,
    targetSizeClasses: Object.freeze([...targetSizeClasses]),
  });
}

// Which drone answers which damage profile, at each of the three sizes.
//
// The constant names come from `TYPE`, which resolves against the item registry
// on first read, so this table is built on first read too rather than at module
// scope. `normalizeDefenseDamageProfile` only ever needs the *keys*, and those
// are fixed, so it reads DEFENSE_DAMAGE_PROFILES instead and stays free.
const DEFENSE_DAMAGE_PROFILES = Object.freeze(["em", "thermal", "kinetic", "explosive"]);

let cachedDefenseDroneTypes = null;

function defenseDroneTypesByDamage() {
  if (!cachedDefenseDroneTypes) {
    cachedDefenseDroneTypes = Object.freeze({
      em: Object.freeze({
        light: TYPE.ACOLYTE_II,
        medium: TYPE.INFILTRATOR_II,
        heavy: TYPE.PRAETOR_II,
      }),
      thermal: Object.freeze({
        light: TYPE.HOBGOBLIN_II,
        medium: TYPE.HAMMERHEAD_II,
        heavy: TYPE.OGRE_II,
      }),
      kinetic: Object.freeze({
        light: TYPE.HORNET_II,
        medium: TYPE.VESPA_II,
        heavy: TYPE.WASP_II,
      }),
      explosive: Object.freeze({
        light: TYPE.WARRIOR_II,
        medium: TYPE.VALKYRIE_II,
        heavy: TYPE.BERSERKER_II,
      }),
    });
  }
  return cachedDefenseDroneTypes;
}

const DEFENSE_DAMAGE_PROFILE_ALIASES = Object.freeze({
  blood: "em",
  blood_raider: "em",
  sansha: "em",
  sanshas: "em",
  serpentis: "thermal",
  guristas: "kinetic",
  angel: "explosive",
  angels: "explosive",
  angel_cartel: "explosive",
});

function normalizeDefenseDamageProfile(value) {
  const normalized = String(value || "kinetic")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  return DEFENSE_DAMAGE_PROFILE_ALIASES[normalized] ||
    (DEFENSE_DAMAGE_PROFILES.includes(normalized) ? normalized : "kinetic");
}

function buildRegionalDefenseVariants(plan = {}) {
  const lightBayCount = Math.max(0, Math.trunc(Number(plan.lightBayCount) || 0));
  const mediumBayCount = Math.max(0, Math.trunc(Number(plan.mediumBayCount) || 0));
  const heavyBayCount = Math.max(0, Math.trunc(Number(plan.heavyBayCount) || 0));
  return Object.entries(defenseDroneTypesByDamage()).map(([damageProfile, types]) => {
    const droneBay = [];
    const defenseFlights = [];
    if (lightBayCount > 0) {
      droneBay.push(defenseDrone(types.light, lightBayCount));
      defenseFlights.push(defenseFlight(
        `${damageProfile}_light_defense`,
        types.light,
        Math.min(5, lightBayCount),
        10,
        ["frigate", "destroyer"],
      ));
    }
    if (mediumBayCount > 0) {
      droneBay.push(defenseDrone(types.medium, mediumBayCount));
      defenseFlights.push(defenseFlight(
        `${damageProfile}_medium_defense`,
        types.medium,
        Math.min(5, mediumBayCount),
        20,
        ["cruiser", "battlecruiser"],
      ));
    }
    if (heavyBayCount > 0) {
      droneBay.push(defenseDrone(types.heavy, heavyBayCount));
      defenseFlights.push(defenseFlight(
        `${damageProfile}_heavy_defense`,
        types.heavy,
        Math.min(5, heavyBayCount),
        30,
        ["battleship", "capital"],
      ));
    }
    return Object.freeze({
      damageProfile,
      droneBay: Object.freeze(droneBay),
      defenseFlights: Object.freeze(defenseFlights),
    });
  });
}

function resolveIndustrialCrewRegionalDefense(source, damageProfile = "kinetic") {
  const normalizedDamageProfile = normalizeDefenseDamageProfile(damageProfile);
  const variants = Array.isArray(source && source.regionalDefenseVariants)
    ? source.regionalDefenseVariants
    : [];
  const selected = variants.find(
    (variant) => String(variant && variant.damageProfile || "") === normalizedDamageProfile,
  ) || variants.find(
    (variant) => String(variant && variant.damageProfile || "") === "kinetic",
  ) || null;
  if (!selected) {
    return {
      damageProfile: normalizedDamageProfile,
      droneBay: cloneValue(Array.isArray(source && source.droneBay) ? source.droneBay : []),
      defenseFlights: cloneValue(
        Array.isArray(source && source.defenseFlights) ? source.defenseFlights : [],
      ),
    };
  }
  return cloneValue(selected);
}

function recoveryPolicy() {
  return {
    fittedModuleDropChance: 0,
    fittedModuleDropChances: {
      techOne: 0,
      techTwo: 0,
      specialGrade: 0,
    },
    cargoSurvivalChance: 0,
  };
}

// Authored through the shared funnel, not beside it.
//
// This used to be a private `makeDoctrine` that froze the spec as written: it
// never called `validateDoctrine`, so an illegal industrial fit loaded happily
// and failed at spawn; it derived pilot skills through its own copy of the
// closure; and it copied every spec field through unread. `finalizeDoctrine`
// does all three the way every other catalog gets them, and refuses the
// doctrine at require time when the fit is not legal.
//
// The one thing it adds on top is the regional defence plan: an industrial crew
// carries a drone bay per damage profile and swaps between them by region, so
// the kinetic bay is the one flown and every variant's drones still have to be
// skills the pilot holds.
function makeDoctrine(spec) {
  const regionalDefenseVariants = spec.regionalDefensePlan
    ? buildRegionalDefenseVariants(spec.regionalDefensePlan)
    : [];
  const defaultRegionalDefense = regionalDefenseVariants.find(
    (variant) => variant.damageProfile === "kinetic",
  ) || null;
  const droneBay = defaultRegionalDefense
    ? defaultRegionalDefense.droneBay
    : (Array.isArray(spec.droneBay) ? spec.droneBay : (spec.drones || []).map(entry => {
      const { name, quantity } = parseQuantifiedName(entry);
      return { typeID: itemTypeIDByName(name), quantity, role: "defense" };
    }));
  const defenseFlights = defaultRegionalDefense
    ? defaultRegionalDefense.defenseFlights
    : (Array.isArray(spec.defenseFlights) ? spec.defenseFlights : []);
  const regionalDroneTypeIDs = regionalDefenseVariants.flatMap(
    (variant) => variant.droneBay.map((entry) => entry.typeID),
  );

  return finalizeDoctrine(
    {
      doctrineID: spec.doctrineID,
      loadoutID: spec.loadoutID,
      name: spec.name,
      role: spec.role,
      equipmentBand: spec.equipmentBand,
      shipTypeID: spec.shipTypeID,
      modules: Array.isArray(spec.modules) ? spec.modules : [],
      charges: Array.isArray(spec.charges) ? spec.charges : [],
      droneBay,
      defenseFlights,
      regionalDefenseVariants: Object.freeze(regionalDefenseVariants),
      miningProfile: spec.miningProfile || null,
      miningSupportProfile: spec.miningSupportProfile || null,
      logisticsProfile: spec.logisticsProfile || null,
      provisional: spec.provisional === true,
    },
    {
      pilotSkills: {
        floor: spec.pilotLevelFloor,
        // By name, so a level cannot be pinned to the wrong skill. The two
        // entries this catalog needs are the command-burst skills a Porpoise,
        // Orca or Rorqual pilot runs the boosts with.
        extra: spec.extraSkills,
        forTypeIDs: regionalDroneTypeIDs,
      },
    },
  );
}

// Built on first read, not at require time — the pattern
// allianceWarDoctrineCatalog.js established. `npcData` requires this file
// unconditionally and every fit below resolves item names and validates, so
// building eagerly charged that to anything that merely touched NPC data.
let cachedDoctrines = null;

function buildIndustrialCrewDoctrines() {
  return Object.freeze([
  makeDoctrine({
    doctrineID: "industrial_crew_venture_defensive_v1",
    loadoutID: LOADOUT_IDS.VENTURE,
    name: "Industrial Crew Venture Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.VENTURE,
    pilotLevelFloor: 4,
    modules: [
      { typeID: TYPE.MINER_II, flagIDs: [27, 28] },
      { typeID: TYPE.ONE_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_COMPACT_SHIELD_EXTENDER, quantity: 1 },
      { typeID: TYPE.COMPACT_MULTISPECTRUM_SHIELD_HARDENER, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.SMALL_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 3 },
    ],
    regionalDefensePlan: {
      lightBayCount: 2,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 2),
    ],
    defenseFlights: [
      defenseFlight("venture_light_kinetic", TYPE.HORNET_II, 2, 10, [
        "frigate",
        "destroyer",
      ]),
    ],
    miningProfile: {
      resourceFamily: "ore",
      operatingBand: "entry",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_retriever_defensive_v1",
    loadoutID: LOADOUT_IDS.RETRIEVER,
    name: "Industrial Crew Retriever Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.RETRIEVER,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.STRIP_MINER_I, flagIDs: [27, 28] },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 1 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.MINING_LASER_UPGRADE_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_PROCESSOR_OVERCLOCKING_UNIT_I, quantity: 1 },
      { typeID: TYPE.MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 2 },
    ],
    regionalDefensePlan: {
      lightBayCount: 10,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("retriever_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("retriever_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
    ],
    miningProfile: {
      resourceFamily: "ore",
      operatingBand: "barge",
    },
  }),
  // Gas crew miners. Each is its ore fit above with every mining module
  // replaced by its gas counterpart in the same slots: two Gas Cloud Scoop I
  // for the Venture's two Miner II, two Gas Cloud Harvester I for the
  // Retriever's two Strip Miner I. Tank and drones are unchanged. The Retriever's
  // two Mining Laser Upgrade II do nothing for gas harvesters, so its gas fit
  // carries two Inertial Stabilizers II instead: a barge that aligns and warps
  // out sooner when a threat lands.
  makeDoctrine({
    doctrineID: "industrial_crew_venture_gas_defensive_v1",
    loadoutID: LOADOUT_IDS.VENTURE_GAS,
    name: "Industrial Crew Venture Gas Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.VENTURE,
    pilotLevelFloor: 4,
    modules: [
      { typeID: TYPE.GAS_CLOUD_SCOOP_I, flagIDs: [27, 28] },
      { typeID: TYPE.ONE_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_COMPACT_SHIELD_EXTENDER, quantity: 1 },
      { typeID: TYPE.COMPACT_MULTISPECTRUM_SHIELD_HARDENER, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.SMALL_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 3 },
    ],
    regionalDefensePlan: {
      lightBayCount: 2,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 2),
    ],
    defenseFlights: [
      defenseFlight("venture_gas_light_kinetic", TYPE.HORNET_II, 2, 10, [
        "frigate",
        "destroyer",
      ]),
    ],
    miningProfile: {
      resourceFamily: "gas",
      operatingBand: "entry",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_retriever_gas_defensive_v1",
    loadoutID: LOADOUT_IDS.RETRIEVER_GAS,
    name: "Industrial Crew Retriever Gas Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.RETRIEVER,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.GAS_CLOUD_HARVESTER_I, flagIDs: [27, 28] },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 1 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.INERTIAL_STABILIZERS_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_PROCESSOR_OVERCLOCKING_UNIT_I, quantity: 1 },
      { typeID: TYPE.MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 2 },
    ],
    regionalDefensePlan: {
      lightBayCount: 10,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("retriever_gas_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("retriever_gas_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
    ],
    miningProfile: {
      resourceFamily: "gas",
      operatingBand: "barge",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_skiff_defensive_v1",
    loadoutID: LOADOUT_IDS.SKIFF,
    name: "Industrial Crew Skiff Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.SKIFF,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.STRIP_MINER_I, flagIDs: [27, 28] },
      { typeID: TYPE.MEDIUM_COMPACT_SHIELD_EXTENDER, quantity: 2 },
      { typeID: TYPE.COMPACT_MULTISPECTRUM_SHIELD_HARDENER, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_I, quantity: 1 },
      { typeID: TYPE.THERMAL_SHIELD_HARDENER_I, quantity: 1 },
      { typeID: TYPE.MINING_LASER_UPGRADE_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_PROCESSOR_OVERCLOCKING_UNIT_I, quantity: 1 },
      { typeID: TYPE.MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 1 },
    ],
    regionalDefensePlan: {
      lightBayCount: 10,
      mediumBayCount: 5,
    },
    droneBay: [
      defenseDrone(TYPE.VESPA_II, 5),
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("skiff_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("skiff_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("skiff_medium_kinetic", TYPE.VESPA_II, 5, 30, [
        "cruiser",
        "battlecruiser",
      ]),
    ],
    miningProfile: {
      resourceFamily: "ore",
      operatingBand: "exhumer_tank",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_hulk_defensive_v1",
    loadoutID: LOADOUT_IDS.HULK,
    name: "Industrial Crew Hulk Defensive Fit",
    role: "miner",
    equipmentBand: "elite",
    shipTypeID: TYPE.HULK,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.STRIP_MINER_I, flagIDs: [27, 28] },
      { typeID: TYPE.MEDIUM_COMPACT_SHIELD_EXTENDER, quantity: 2 },
      { typeID: TYPE.COMPACT_MULTISPECTRUM_SHIELD_HARDENER, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_I, quantity: 1 },
      { typeID: TYPE.MINING_LASER_UPGRADE_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 2 },
    ],
    regionalDefensePlan: {
      lightBayCount: 10,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("hulk_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("hulk_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
    ],
    miningProfile: {
      resourceFamily: "ore",
      operatingBand: "exhumer_yield",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_porpoise_support_v1",
    loadoutID: LOADOUT_IDS.PORPOISE,
    name: "Industrial Crew Porpoise Support Fit",
    role: "mining_support",
    equipmentBand: "elite",
    shipTypeID: TYPE.PORPOISE,
    pilotLevelFloor: 5,
    extraSkills: {
      "Mining Foreman": 5,
      "Mining Director": 5,
    },
    regionalDefensePlan: {
      lightBayCount: 15,
      mediumBayCount: 5,
    },
    modules: [
      { typeID: TYPE.MINING_FOREMAN_BURST_II, flagID: 27 },
      { typeID: TYPE.SMALL_TRACTOR_BEAM_I, flagID: 28 },
      { typeID: TYPE.MEDIUM_REMOTE_SHIELD_BOOSTER_II, flagID: 29 },
      { typeID: TYPE.DRONE_LINK_AUGMENTOR_II, flagID: 30 },
      { typeID: TYPE.TEN_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.LARGE_SHIELD_EXTENDER_II, quantity: 1 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.DRONE_DAMAGE_AMPLIFIER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 3 },
    ],
    charges: [
      {
        typeID: TYPE.MINING_LASER_OPTIMIZATION_CHARGE,
        quantityPerModule: 60,
        moduleFlagID: 27,
        moduleTypeID: TYPE.MINING_FOREMAN_BURST_II,
      },
    ],
    droneBay: [
      defenseDrone(TYPE.VESPA_II, 5),
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
      defenseDrone(TYPE.HOBGOBLIN_II, 5),
    ],
    defenseFlights: [
      defenseFlight("porpoise_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("porpoise_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("porpoise_medium_kinetic", TYPE.VESPA_II, 5, 30, [
        "cruiser",
        "battlecruiser",
      ]),
    ],
    miningSupportProfile: {
      supportClass: "porpoise",
      cycleTimeMultiplier: 1,
      rangeMultiplier: 1,
      syntheticBoostEnabled: false,
      boostSource: "fitted_command_burst",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_orca_support_v1",
    loadoutID: LOADOUT_IDS.ORCA,
    name: "Industrial Crew Orca Support Fit",
    role: "mining_support",
    equipmentBand: "elite",
    shipTypeID: TYPE.ORCA,
    pilotLevelFloor: 5,
    extraSkills: {
      "Mining Foreman": 5,
      "Mining Director": 5,
    },
    regionalDefensePlan: {
      lightBayCount: 20,
      mediumBayCount: 10,
    },
    modules: [
      { typeID: TYPE.MINING_FOREMAN_BURST_II, flagIDs: [27, 28] },
      { typeID: TYPE.SMALL_TRACTOR_BEAM_I, flagID: 29 },
      { typeID: TYPE.LARGE_REMOTE_SHIELD_BOOSTER_II, flagID: 30 },
      { typeID: TYPE.DRONE_LINK_AUGMENTOR_II, flagID: 31 },
      { typeID: TYPE.LARGE_ASTEROID_ORE_COMPRESSOR_I, flagID: 32 },
      { typeID: TYPE.ONE_HUNDRED_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.LARGE_SHIELD_EXTENDER_II, quantity: 1 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.THERMAL_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.DRONE_DAMAGE_AMPLIFIER_II, quantity: 1 },
      { typeID: TYPE.LARGE_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 3 },
    ],
    charges: [
      {
        typeID: TYPE.MINING_LASER_OPTIMIZATION_CHARGE,
        quantityPerModule: 60,
        moduleFlagID: 27,
        moduleTypeID: TYPE.MINING_FOREMAN_BURST_II,
      },
      {
        typeID: TYPE.MINING_FIELD_ENHANCEMENT_CHARGE,
        quantityPerModule: 60,
        moduleFlagID: 28,
        moduleTypeID: TYPE.MINING_FOREMAN_BURST_II,
      },
    ],
    droneBay: [
      defenseDrone(TYPE.VESPA_II, 5),
      defenseDrone(TYPE.VALKYRIE_II, 5),
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("orca_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("orca_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("orca_medium_kinetic", TYPE.VESPA_II, 5, 30, [
        "cruiser",
        "battlecruiser",
      ]),
      defenseFlight("orca_medium_explosive", TYPE.VALKYRIE_II, 5, 40, [
        "cruiser",
        "battlecruiser",
      ]),
    ],
    miningSupportProfile: {
      supportClass: "orca",
      cycleTimeMultiplier: 1,
      rangeMultiplier: 1,
      syntheticBoostEnabled: false,
      boostSource: "fitted_command_burst",
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_miasmos_hauler_v1",
    loadoutID: LOADOUT_IDS.MIASMOS,
    name: "Industrial Crew Miasmos Hauler Fit",
    role: "hauler",
    equipmentBand: "elite",
    shipTypeID: TYPE.MIASMOS,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.SMALL_TRACTOR_BEAM_I, flagID: 27 },
      { typeID: TYPE.TEN_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 2 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EXPANDED_CARGOHOLD_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.INERTIAL_STABILIZERS_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_CARGOHOLD_OPTIMIZATION_I, quantity: 3 },
    ],
    logisticsProfile: {
      logisticsClass: "ore_industrial",
      capacityM3: 42_000,
      maximumCargoValueISK: 250_000_000,
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_bustard_hauler_v1",
    loadoutID: LOADOUT_IDS.BUSTARD,
    name: "Industrial Crew Bustard Hauler Fit",
    role: "hauler",
    equipmentBand: "elite",
    shipTypeID: TYPE.BUSTARD,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.SMALL_TRACTOR_BEAM_I, flagID: 27 },
      { typeID: TYPE.TEN_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 2 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.THERMAL_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EXPANDED_CARGOHOLD_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_CARGOHOLD_OPTIMIZATION_I, quantity: 2 },
    ],
    logisticsProfile: {
      logisticsClass: "deep_space_ore_transport",
      capacityM3: 60_000,
      maximumCargoValueISK: 1_000_000_000,
    },
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_rorqual_support_provisional_v1",
    loadoutID: LOADOUT_IDS.RORQUAL,
    name: "Industrial Crew Rorqual Provisional Support Fit",
    role: "mining_support",
    equipmentBand: "elite",
    shipTypeID: TYPE.RORQUAL,
    pilotLevelFloor: 5,
    provisional: true,
    extraSkills: {
      "Mining Foreman": 5,
      "Mining Director": 5,
    },
    regionalDefensePlan: {
      lightBayCount: 10,
      mediumBayCount: 10,
      heavyBayCount: 10,
    },
    modules: [
      { typeID: TYPE.MINING_FOREMAN_BURST_II, flagIDs: [27, 28] },
      { typeID: TYPE.CAPITAL_REMOTE_SHIELD_BOOSTER_I, flagIDs: [29, 30] },
      { typeID: TYPE.CAPITAL_TRACTOR_BEAM_I, flagID: 31 },
      { typeID: TYPE.DRONE_LINK_AUGMENTOR_II, flagID: 32 },
      { typeID: TYPE.CAPITAL_ASTEROID_ORE_COMPRESSOR_I, flagID: 33 },
      { typeID: TYPE.CAPITAL_SHIELD_BOOSTER_I, quantity: 1 },
      { typeID: TYPE.CAPITAL_CAP_BATTERY_I, quantity: 1 },
      { typeID: TYPE.SHIELD_BOOST_AMPLIFIER_II, quantity: 1 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.EM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.THERMAL_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.KINETIC_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
      { typeID: TYPE.DRONE_DAMAGE_AMPLIFIER_II, quantity: 3 },
      { typeID: TYPE.CAPITAL_CORE_DEFENSE_FIELD_EXTENDER_I, quantity: 2 },
      { typeID: TYPE.CAPITAL_CAPACITOR_CONTROL_CIRCUIT_I, quantity: 1 },
    ],
    charges: [
      {
        typeID: TYPE.MINING_LASER_OPTIMIZATION_CHARGE,
        quantityPerModule: 60,
        moduleFlagID: 27,
        moduleTypeID: TYPE.MINING_FOREMAN_BURST_II,
      },
      {
        typeID: TYPE.MINING_FIELD_ENHANCEMENT_CHARGE,
        quantityPerModule: 60,
        moduleFlagID: 28,
        moduleTypeID: TYPE.MINING_FOREMAN_BURST_II,
      },
    ],
    droneBay: [
      defenseDrone(TYPE.WASP_II, 5),
      defenseDrone(TYPE.BERSERKER_II, 5),
      defenseDrone(TYPE.OGRE_II, 5),
      defenseDrone(TYPE.PRAETOR_II, 5),
      defenseDrone(TYPE.VESPA_II, 5),
      defenseDrone(TYPE.VALKYRIE_II, 5),
      defenseDrone(TYPE.HORNET_II, 5),
      defenseDrone(TYPE.WARRIOR_II, 5),
    ],
    defenseFlights: [
      defenseFlight("rorqual_light_kinetic", TYPE.HORNET_II, 5, 10, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("rorqual_light_explosive", TYPE.WARRIOR_II, 5, 20, [
        "frigate",
        "destroyer",
      ]),
      defenseFlight("rorqual_medium_kinetic", TYPE.VESPA_II, 5, 30, [
        "cruiser",
        "battlecruiser",
      ]),
      defenseFlight("rorqual_medium_explosive", TYPE.VALKYRIE_II, 5, 40, [
        "cruiser",
        "battlecruiser",
      ]),
      defenseFlight("rorqual_heavy_kinetic", TYPE.WASP_II, 5, 50, [
        "battleship",
        "capital",
      ]),
      defenseFlight("rorqual_heavy_explosive", TYPE.BERSERKER_II, 5, 60, [
        "battleship",
        "capital",
      ]),
    ],
    miningSupportProfile: {
      supportClass: "rorqual_provisional",
      cycleTimeMultiplier: 1,
      rangeMultiplier: 1,
      syntheticBoostEnabled: false,
      boostSource: "fitted_command_burst",
      industrialCoreEnabled: false,
      panicEnabled: false,
      compressionEnabled: false,
    },
  }),
  // Combat escorts. The fits mirror the convoy-escort doctrines in
  // trafficDoctrineCatalog.js (veteran Merlin, elite Caracal, frontier Moa),
  // which is the point: these exact module combinations already fly on ambient
  // convoys, so the escort a player hires cannot be a fit the server has never
  // validated. No miningProfile -- these hulls exist to shoot, not to dig.
  makeDoctrine({
    doctrineID: "industrial_crew_merlin_escort_v1",
    loadoutID: LOADOUT_IDS.MERLIN,
    name: "Industrial Crew Merlin Escort Fit",
    role: "combat",
    equipmentBand: "veteran",
    shipTypeID: TYPE.MERLIN,
    pilotLevelFloor: 4,
    modules: [
      // A veteran frigate is allowed exactly one tech-two module, so the
      // other two guns stay tech one.
      { typeID: TYPE.RAILGUN_125MM_II, quantity: 1 },
      { typeID: TYPE.RAILGUN_125MM_I, quantity: 2 },
      { typeID: TYPE.SMALL_SHIELD_EXTENDER_I, quantity: 1 },
      { typeID: TYPE.ONE_MN_AFTERBURNER_I, quantity: 1 },
      { typeID: TYPE.DAMAGE_CONTROL_I, quantity: 1 },
    ],
    charges: [
      {
        typeID: TYPE.ANTIMATTER_CHARGE_S,
        quantityPerModule: 80,
        moduleTypeIDs: [
          TYPE.RAILGUN_125MM_II,
          TYPE.RAILGUN_125MM_I,
        ],
      },
    ],
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_caracal_escort_v1",
    drones: ["Hornet I x2"],
    loadoutID: LOADOUT_IDS.CARACAL,
    name: "Industrial Crew Caracal Escort Fit",
    role: "combat",
    equipmentBand: "elite",
    shipTypeID: TYPE.CARACAL,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.HEAVY_MISSILE_LAUNCHER_II, quantity: 5 },
      { typeID: TYPE.TEN_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 2 },
      { typeID: TYPE.BALLISTIC_CONTROL_SYSTEM_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
    ],
    charges: [
      {
        typeID: TYPE.SCOURGE_HEAVY_MISSILE,
        quantityPerModule: 80,
        moduleTypeID: TYPE.HEAVY_MISSILE_LAUNCHER_II,
      },
    ],
  }),
  makeDoctrine({
    doctrineID: "industrial_crew_moa_escort_v1",
    loadoutID: LOADOUT_IDS.MOA,
    name: "Industrial Crew Moa Escort Fit",
    role: "combat",
    equipmentBand: "elite",
    shipTypeID: TYPE.MOA,
    pilotLevelFloor: 5,
    modules: [
      { typeID: TYPE.RAILGUN_200MM_II, quantity: 5 },
      { typeID: TYPE.TEN_MN_AFTERBURNER_II, quantity: 1 },
      { typeID: TYPE.MEDIUM_SHIELD_EXTENDER_II, quantity: 2 },
      { typeID: TYPE.MULTISPECTRUM_SHIELD_HARDENER_II, quantity: 1 },
      { typeID: TYPE.MAGNETIC_FIELD_STABILIZER_II, quantity: 2 },
      { typeID: TYPE.DAMAGE_CONTROL_II, quantity: 1 },
    ],
    charges: [
      {
        typeID: TYPE.ANTIMATTER_CHARGE_M,
        quantityPerModule: 80,
        moduleTypeID: TYPE.RAILGUN_200MM_II,
      },
    ],
    // Medium railguns cannot hit a frigate. Measured against the game's own
    // turret formula at the wing's 6.5 km engagement orbit: 0.3% to hit a
    // 35 m signature, and widening the orbit does not help because the problem
    // is angular velocity, not range. The guns stay -- against a battleship
    // they are 80% and hit hard -- and three light drones cover everything
    // they cannot track. The police and pirate Moas in trafficDoctrineCatalog
    // already fly with a light flight for the same reason.
    //
    // 15 m3 of bay and 15 Mbit of bandwidth: exactly three lights, all of
    // which can be in space at once.
    regionalDefensePlan: {
      lightBayCount: 3,
    },
    droneBay: [
      defenseDrone(TYPE.HORNET_II, 3),
    ],
    defenseFlights: [
      defenseFlight("moa_escort_light_kinetic", TYPE.HORNET_II, 3, 10, [
        "frigate",
        "destroyer",
      ]),
    ],
  }),
  ]);
}

function getIndustrialCrewDoctrines() {
  if (!cachedDoctrines) {
    cachedDoctrines = buildIndustrialCrewDoctrines();
  }
  return cachedDoctrines;
}

const PROFILE_METADATA = Object.freeze({
  [PROFILE_IDS.VENTURE]: {
    shipTypeID: TYPE.VENTURE,
    loadoutID: LOADOUT_IDS.VENTURE,
    name: "Industrial Crew Venture",
    aliases: ["crew venture", "hireling venture"],
    miningRole: "miner",
  },
  [PROFILE_IDS.RETRIEVER]: {
    shipTypeID: TYPE.RETRIEVER,
    loadoutID: LOADOUT_IDS.RETRIEVER,
    name: "Industrial Crew Retriever",
    aliases: ["crew retriever", "hireling retriever"],
    miningRole: "miner",
  },
  [PROFILE_IDS.VENTURE_GAS]: {
    shipTypeID: TYPE.VENTURE,
    loadoutID: LOADOUT_IDS.VENTURE_GAS,
    name: "Industrial Crew Gas Venture",
    aliases: ["crew gas venture", "hireling gas venture"],
    miningRole: "miner",
  },
  [PROFILE_IDS.RETRIEVER_GAS]: {
    shipTypeID: TYPE.RETRIEVER,
    loadoutID: LOADOUT_IDS.RETRIEVER_GAS,
    name: "Industrial Crew Gas Retriever",
    aliases: ["crew gas retriever", "hireling gas retriever"],
    miningRole: "miner",
  },
  [PROFILE_IDS.SKIFF]: {
    shipTypeID: TYPE.SKIFF,
    loadoutID: LOADOUT_IDS.SKIFF,
    name: "Industrial Crew Skiff",
    aliases: ["crew skiff", "hireling skiff"],
    miningRole: "miner",
  },
  [PROFILE_IDS.HULK]: {
    shipTypeID: TYPE.HULK,
    loadoutID: LOADOUT_IDS.HULK,
    name: "Industrial Crew Hulk",
    aliases: ["crew hulk", "hireling hulk"],
    miningRole: "miner",
  },
  [PROFILE_IDS.PORPOISE]: {
    shipTypeID: TYPE.PORPOISE,
    loadoutID: LOADOUT_IDS.PORPOISE,
    name: "Industrial Crew Porpoise",
    aliases: ["crew porpoise", "hireling porpoise"],
    miningRole: "mining_support",
  },
  [PROFILE_IDS.ORCA]: {
    shipTypeID: TYPE.ORCA,
    loadoutID: LOADOUT_IDS.ORCA,
    name: "Industrial Crew Orca",
    aliases: ["crew orca", "hireling orca"],
    miningRole: "mining_support",
  },
  [PROFILE_IDS.MIASMOS]: {
    shipTypeID: TYPE.MIASMOS,
    loadoutID: LOADOUT_IDS.MIASMOS,
    name: "Industrial Crew Miasmos",
    aliases: ["crew miasmos", "hireling miasmos", "ore hauler"],
    miningRole: "hauler",
  },
  [PROFILE_IDS.BUSTARD]: {
    shipTypeID: TYPE.BUSTARD,
    loadoutID: LOADOUT_IDS.BUSTARD,
    name: "Industrial Crew Bustard",
    aliases: ["crew bustard", "hireling bustard", "heavy ore hauler"],
    miningRole: "hauler",
  },
  [PROFILE_IDS.RORQUAL]: {
    shipTypeID: TYPE.RORQUAL,
    loadoutID: LOADOUT_IDS.RORQUAL,
    name: "Industrial Crew Rorqual",
    aliases: ["crew rorqual", "hireling rorqual"],
    miningRole: "mining_support",
    capitalNpc: true,
    capitalClassID: "industrial_capital",
  },
  // Combat escorts think on the response-fleet profile -- weapons live,
  // movement mode "follow" -- rather than the passive-idle profile the
  // industrial hulls idle on. Their orders still come from the hireling
  // runtime; the profile only sets the think cadence and defaults.
  [PROFILE_IDS.MERLIN]: {
    shipTypeID: TYPE.MERLIN,
    loadoutID: LOADOUT_IDS.MERLIN,
    name: "Industrial Crew Merlin",
    aliases: ["crew merlin", "hireling merlin", "escort merlin"],
    miningRole: "combat",
    behaviorProfileID: "npc_mining_response_fleet",
  },
  [PROFILE_IDS.CARACAL]: {
    shipTypeID: TYPE.CARACAL,
    loadoutID: LOADOUT_IDS.CARACAL,
    name: "Industrial Crew Caracal",
    aliases: ["crew caracal", "hireling caracal", "escort caracal"],
    miningRole: "combat",
    behaviorProfileID: "npc_mining_response_fleet",
  },
  [PROFILE_IDS.MOA]: {
    shipTypeID: TYPE.MOA,
    loadoutID: LOADOUT_IDS.MOA,
    name: "Industrial Crew Moa",
    aliases: ["crew moa", "hireling moa", "escort moa"],
    miningRole: "combat",
    behaviorProfileID: "npc_mining_response_fleet",
  },
});

function buildLoadoutRow(doctrine) {
  const policy = recoveryPolicy();
  return {
    loadoutID: doctrine.loadoutID,
    name: doctrine.name,
    modules: cloneValue(doctrine.modules),
    charges: cloneValue(doctrine.charges),
    droneBay: cloneValue(doctrine.droneBay),
    defenseFlights: cloneValue(doctrine.defenseFlights),
    regionalDefenseVariants: cloneValue(doctrine.regionalDefenseVariants),
    miningProfile: cloneValue(doctrine.miningProfile),
    miningSupportProfile: cloneValue(doctrine.miningSupportProfile),
    logisticsProfile: cloneValue(doctrine.logisticsProfile),
    provisional: doctrine.provisional === true,
    governance: {
      enabled: true,
      doctrineID: doctrine.doctrineID,
      doctrineRevision: INDUSTRIAL_CREW_DOCTRINE_REVISION,
      role: doctrine.role,
      equipmentBand: doctrine.equipmentBand,
      validationProfile: INDUSTRIAL_CREW_VALIDATION_PROFILE,
      strictFitValidation: true,
      procurementPolicy: "industrial_crew_contract",
      recoverabilityPolicyID: "industrial_crew_governed_v1",
      fittedModuleDropChance: policy.fittedModuleDropChance,
      fittedModuleDropChances: policy.fittedModuleDropChances,
      cargoSurvivalChance: policy.cargoSurvivalChance,
      pilotSkills: cloneValue(doctrine.pilotSkills),
    },
  };
}

function buildProfileRow(profileID, metadata, overrides = {}) {
  return {
    profileID,
    name: metadata.name,
    description:
      "Strictly governed industrial-crew hull with a legal persistent fit and defensive drone doctrine.",
    aliases: cloneValue(metadata.aliases || []),
    entityType: "npc",
    shipTypeID: metadata.shipTypeID,
    presentationTypeID: metadata.shipTypeID,
    presentationName: `Industrial Crew ${metadata.name.replace(/^Industrial Crew\s+/, "")}`,
    corporationID: 1000129,
    allianceID: 0,
    factionID: 500014,
    behaviorProfileID: metadata.behaviorProfileID || "npc_passive_idle",
    loadoutID: metadata.loadoutID,
    lootTableID: "parity_diamond_entities_pending_loot",
    shipNameTemplate: metadata.name.replace(/^Industrial Crew\s+/, ""),
    securityStatus: 0,
    bounty: 0,
    spawnDistanceMeters: metadata.miningRole === "hauler" ? 16_000 : 12_000,
    preferredTargetMode: "invoker",
    miningRole: metadata.miningRole,
    hostileResponseThreshold: -5,
    friendlyResponseThreshold: 5,
    capitalNpc: metadata.capitalNpc === true,
    capitalClassID: metadata.capitalClassID || null,
    ...overrides,
  };
}

const CANONICAL_PROFILE_ROWS = Object.freeze(
  Object.entries(PROFILE_METADATA).map(([profileID, metadata]) => (
    Object.freeze(buildProfileRow(profileID, metadata))
  )),
);

const LEGACY_PROFILE_BRIDGES = Object.freeze([
  ["ore_mining_venture", PROFILE_IDS.VENTURE],
  ["ore_mining_retriever", PROFILE_IDS.RETRIEVER],
  ["ore_mining_skiff", PROFILE_IDS.SKIFF],
  ["ore_mining_hulk", PROFILE_IDS.HULK],
  ["ore_mining_bustard_hauler", PROFILE_IDS.BUSTARD],
].map(([legacyProfileID, canonicalProfileID]) => {
  const metadata = PROFILE_METADATA[canonicalProfileID];
  return Object.freeze(buildProfileRow(legacyProfileID, metadata, {
    name: `${metadata.name} Legacy Bridge`,
    aliases: [
      ...(metadata.aliases || []),
      legacyProfileID,
      canonicalProfileID,
    ],
    canonicalProfileID,
  }));
}));

const ACTIVE_MINING_SPAWN_GROUP_ROWS = Object.freeze([
  {
    spawnGroupID: "npc_mining_ops_highsec",
    name: "Governed NPC Mining Ops Highsec",
    aliases: ["mining highsec", "npc mining highsec"],
    entityType: "npc",
    entries: [
      { profileID: PROFILE_IDS.VENTURE, count: 1 },
    ],
  },
  {
    spawnGroupID: "npc_mining_ops_lowsec",
    name: "Governed NPC Mining Ops Lowsec",
    aliases: ["mining lowsec", "npc mining lowsec"],
    entityType: "npc",
    entries: [
      { profileID: PROFILE_IDS.RETRIEVER, count: 1 },
    ],
  },
  {
    spawnGroupID: "npc_mining_ops_nullsec",
    name: "Governed NPC Mining Ops Nullsec",
    aliases: ["mining nullsec", "npc mining nullsec"],
    entityType: "npc",
    entries: [
      { profileID: PROFILE_IDS.HULK, count: 1 },
    ],
  },
].map((row) => Object.freeze(row)));

const ACTIVE_MINING_SPAWN_POOL_ROWS = Object.freeze([
  {
    spawnPoolID: "npc_mining_ops",
    name: "Governed Mining Operations",
    aliases: ["mining", "miner", "npcminer", "ore mining"],
    entityType: "npc",
    entries: [
      { profileID: PROFILE_IDS.VENTURE, weight: 5 },
      { profileID: PROFILE_IDS.RETRIEVER, weight: 4 },
      { profileID: PROFILE_IDS.SKIFF, weight: 2 },
      { profileID: PROFILE_IDS.HULK, weight: 1 },
    ],
  },
  {
    spawnPoolID: "npc_mining_hauler_t1",
    name: "Governed Mining Hauler T1",
    aliases: ["mining hauler", "hauler", "hauler t1"],
    entityType: "npc",
    entries: [{ profileID: PROFILE_IDS.MIASMOS, weight: 1 }],
  },
  {
    spawnPoolID: "npc_mining_hauler_t2",
    name: "Governed Mining Hauler T2",
    aliases: ["hauler t2", "industrial t2"],
    entityType: "npc",
    entries: [{ profileID: PROFILE_IDS.BUSTARD, weight: 1 }],
  },
  {
    spawnPoolID: "npc_mining_hauler_highsec",
    name: "Governed Mining Hauler Highsec",
    aliases: ["hauler highsec"],
    entityType: "npc",
    entries: [{ profileID: PROFILE_IDS.MIASMOS, weight: 1 }],
  },
  {
    spawnPoolID: "npc_mining_hauler_lowsec",
    name: "Governed Mining Hauler Lowsec",
    aliases: ["hauler lowsec"],
    entityType: "npc",
    entries: [
      { profileID: PROFILE_IDS.MIASMOS, weight: 1 },
      { profileID: PROFILE_IDS.BUSTARD, weight: 3 },
    ],
  },
  {
    spawnPoolID: "npc_mining_hauler_nullsec",
    name: "Governed Mining Hauler Nullsec",
    aliases: ["hauler nullsec"],
    entityType: "npc",
    entries: [{ profileID: PROFILE_IDS.BUSTARD, weight: 1 }],
  },
].map((row) => Object.freeze(row)));

function getIndustrialCrewGeneratedRows(tableName) {
  if (tableName === "npcProfiles") {
    return cloneValue([
      ...CANONICAL_PROFILE_ROWS,
      ...LEGACY_PROFILE_BRIDGES,
    ]);
  }
  if (tableName === "npcLoadouts") {
    return getIndustrialCrewDoctrines().map(buildLoadoutRow);
  }
  if (tableName === "npcSpawnGroups") {
    return cloneValue(ACTIVE_MINING_SPAWN_GROUP_ROWS);
  }
  if (tableName === "npcSpawnPools") {
    return cloneValue(ACTIVE_MINING_SPAWN_POOL_ROWS);
  }
  return [];
}

module.exports = {
  ACTIVE_MINING_SPAWN_GROUP_ROWS,
  ACTIVE_MINING_SPAWN_POOL_ROWS,
  CANONICAL_PROFILE_ROWS,
  INDUSTRIAL_CREW_DOCTRINE_REVISION,
  INDUSTRIAL_CREW_VALIDATION_PROFILE,
  LEGACY_PROFILE_BRIDGES,
  LOADOUT_IDS,
  PROFILE_IDS,
  TYPE,
  getIndustrialCrewDoctrines,
  getIndustrialCrewGeneratedRows,
  normalizeDefenseDamageProfile,
  resolveIndustrialCrewRegionalDefense,
};

// Readable as a property so no caller has to change; reading it is what builds
// the catalog.
Object.defineProperty(module.exports, "INDUSTRIAL_CREW_DOCTRINES", {
  enumerable: true,
  get: getIndustrialCrewDoctrines,
});
