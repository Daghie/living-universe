"use strict";

const {
  chooseWeighted,
  createDeterministicRng,
} = require("./npcDoctrineGovernance");
const {
  defineDoctrine,
  defineLazyTypes,
  itemTypeIDByName,
  parseQuantifiedName,
} = require("./doctrineAuthoring");
const {
  resolveRealFitModules,
} = require("./realFitLibrary");
const {
  isChargeCompatibleWithModule,
} = require("../../../services/fitting/liveFittingState");

const DOCTRINE_REVISION = 6;

function corporationIssuedPolicy(overrides = {}) {
  return {
    procurementPolicy: "corporation_issued",
    recoverabilityPolicyID: "phase3_governed_default",
    fittedModuleDropChance: 0,
    fittedModuleDropChances: {
      techOne: 0.25,
      techTwo: 0.05,
      specialGrade: 0,
    },
    cargoSurvivalChance: 0.5,
    bonusLootTableID: null,
    ...overrides,
  };
}

// Every fit below is authored by item name: the hull, its modules, the ammo
// keyed by the launcher it loads into, the drones. Nothing here is a number
// somebody remembered.
//
// It used to be, and the two mistakes that cost the most were both invisible
// while it was. Commit 397dd4d had to walk this file adding CPU Management and
// Power Grid Management to fits that needed them and did not say so -- the
// pilot skill list is derived from the fit now, so a fit cannot be short of the
// skills to fly it. And the Cormorant salvager named skill 33096 "Caldari
// Destroyer" when 33096 is Caldari Battlecruiser, a skill that fit had no use
// for; it was dropped when the list stopped being typed out, and it cannot be
// written again.
//
// `pilotSkills` is an override map now -- `{ extra: { "Caldari Cruiser": 5 } }`,
// names to levels -- and it says only what a fit deliberately raises *above*
// what flying it requires. Thirteen doctrines here have one and mean it.
// Every fit in this file funnels through here, which makes it the one place a
// real fit can be swapped in for an authored one.
//
// **Ammo follows the gun that is actually there.** A charge is keyed by the name
// of the module it goes into -- that keying *is* the selector strict validation
// demands -- and a real fit does not necessarily mount the gun this file
// authored. A Caracal off a killmail carries Rapid Light Missile Launchers where
// this catalog wrote Heavy Missile Launchers. So each declared charge finds its
// holder in the adopted fit by asking which module the charge actually fits,
// and the fit is declined whole if any charge has no holder. Declining is the
// only safe failure: a doctrine that adopts a fit and quietly drops its ammo is
// a gun with nothing in it.
function rekeyChargesOntoFit(charges, realModules) {
  const rekeyed = {};
  for (const chargeEntry of Object.values(charges || {})) {
    const { name: chargeName } = parseQuantifiedName(chargeEntry);
    const chargeTypeID = itemTypeIDByName(chargeName, "traffic real fit charge");
    const holder = realModules.find((entry) => isChargeCompatibleWithModule(
      itemTypeIDByName(entry.name, "traffic real fit module"), chargeTypeID,
    ));
    if (!holder) {
      return null;
    }
    // Two authored keys landing on one holder is ordinary -- the veteran Merlin
    // keys the same antimatter to both the Tech I and the Tech II railgun, and
    // an adopted fit mounts one of them. Two *different* charges into one module
    // is not, and there is no way to honour both, so the fit is declined rather
    // than one of them silently winning.
    const existing = rekeyed[holder.name];
    if (existing !== undefined && existing !== chargeEntry) {
      return null;
    }
    rekeyed[holder.name] = chargeEntry;
  }
  return rekeyed;
}

// A tackler fit keeps its point and web: same defaults as doctrine(), no
// real-fit adoption (see the salvage escort tackler below).
function tacklerDoctrine(spec) {
  return defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION,
    weight: 1,
    modules: [],
    charges: {},
    drones: [],
    survivabilityProfile: null,
    recoveryPolicy: corporationIssuedPolicy(),
    ...spec,
  });
}

function doctrine(spec) {
  const realModules = spec
    ? resolveRealFitModules({
        hullName: spec.hull,
        equipmentBand: spec.equipmentBand,
        role: spec.role,
        resourceFamily: (spec.miningProfile || {}).resourceFamily,
      })
    : null;
  const realCharges = realModules
    ? rekeyChargesOntoFit(spec.charges, realModules)
    : null;
  const adopted = realModules && realCharges !== null;
  return defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION,
    weight: 1,
    modules: [],
    charges: {},
    drones: [],
    survivabilityProfile: null,
    recoveryPolicy: corporationIssuedPolicy(),
    ...spec,
    ...(adopted
      ? {
          modules: realModules,
          charges: realCharges,
        }
      : {}),
  });
}

// Built on first read, not at require time — the pattern
// allianceWarDoctrineCatalog.js established and for the same reason. Every
// doctrine below resolves item names and runs full strict validation, which
// costs about eight hundred milliseconds for this file alone, and `npcData`
// requires it unconditionally. Paying that at require time meant every unit
// test that touches NPC data paid it, whether or not anything read a doctrine.
let cachedDoctrines = null;

function buildTrafficDoctrines() {
  return Object.freeze([
    doctrine({
      doctrineID: "jita_shuttle_civilian_empty_v1",
      role: "shuttle",
      equipmentBand: "civilian",
      hull: "Caldari Shuttle",
    }),
    doctrine({
      doctrineID: "jita_courier_standard_badger_v1",
      role: "courier",
      subprofile: "courier",
      equipmentBand: "standard",
      hull: "Badger",
      modules: ["Expanded Cargohold I", "1MN Afterburner I"],
      logisticsProfile: {
        logisticsClass: "feeder",
        capacityM3: 4_500,
        shipmentMultiplier: 1,
        maximumCargoValueISK: 25_000_000,
        lowSecurityAccess: false,
      },
    }),
    doctrine({
      doctrineID: "jita_market_operator_standard_tayra_v1",
      role: "market_operator",
      subprofile: "market_operator",
      equipmentBand: "standard",
      hull: "Tayra",
      modules: ["Expanded Cargohold I x2", "1MN Afterburner I"],
      logisticsProfile: {
        logisticsClass: "regional",
        capacityM3: 12_000,
        shipmentMultiplier: 3,
        maximumCargoValueISK: 100_000_000,
        lowSecurityAccess: false,
      },
    }),
    doctrine({
      doctrineID: "jita_manufacturer_standard_badger_v1",
      role: "manufacturer",
      subprofile: "manufacturer",
      equipmentBand: "standard",
      hull: "Badger",
      modules: ["Expanded Cargohold I", "1MN Afterburner I"],
      logisticsProfile: {
        logisticsClass: "feeder",
        capacityM3: 4_500,
        shipmentMultiplier: 1,
        maximumCargoValueISK: 25_000_000,
        lowSecurityAccess: false,
      },
    }),
  ...require("../../../_secondary/manufacturerTransport/policy").buildDoctrines(spec => defineDoctrine({
    doctrineRevision: DOCTRINE_REVISION, recoveryPolicy: corporationIssuedPolicy(), ...spec,
  })),
  doctrine({
    doctrineID: "jita_salvager_cormorant_v1",
    role: "salvager",
    equipmentBand: "standard",
    hull: "Cormorant",
    modules: [
      "Salvager I x4",
      "Small Tractor Beam I x2",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Damage Control I",
    ],
    recoveryPolicy: corporationIssuedPolicy({
      fittedModuleDropChances: {
        techOne: 0.2,
        techTwo: 0,
        specialGrade: 0,
      },
    }),
  }),
  doctrine({
    doctrineID: "jita_hauler_civilian_badger_v1",
    role: "hauler",
    equipmentBand: "civilian",
    hull: "Badger",
    modules: ["Expanded Cargohold I"],
    logisticsProfile: {
      logisticsClass: "feeder",
      capacityM3: 4_500,
      shipmentMultiplier: 1,
      maximumCargoValueISK: 25_000_000,
      lowSecurityAccess: false,
    },
    recoveryPolicy: corporationIssuedPolicy({
      fittedModuleDropChances: {
        techOne: 0.15,
        techTwo: 0,
        specialGrade: 0,
      },
    }),
  }),
  doctrine({
    doctrineID: "jita_hauler_standard_tayra_v1",
    role: "hauler",
    equipmentBand: "standard",
    hull: "Tayra",
    modules: ["Expanded Cargohold I x3"],
    logisticsProfile: {
      logisticsClass: "regional",
      capacityM3: 12_000,
      shipmentMultiplier: 3,
      maximumCargoValueISK: 100_000_000,
      lowSecurityAccess: false,
    },
  }),
  doctrine({
    doctrineID: "jita_hauler_bulk_tayra_v2",
    role: "hauler",
    equipmentBand: "elite",
    hull: "Tayra",
    modules: ["Expanded Cargohold II x4"],
    logisticsProfile: {
      logisticsClass: "bulk",
      capacityM3: 24_000,
      shipmentMultiplier: 8,
      maximumCargoValueISK: 250_000_000,
      lowSecurityAccess: false,
    },
  }),
  doctrine({
    doctrineID: "jita_hauler_secure_bustard_v3",
    role: "hauler",
    equipmentBand: "elite",
    hull: "Bustard",
    modules: [
      "Expanded Cargohold II x2",
      "Medium Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "Damage Control II",
    ],
    pilotSkills: {
      extra: { "Transport Ships": 5 },
    },
    survivabilityProfile: {
      profileID: "frontier_transport_specialist_v1",
      virtualLossWeight: 0.25,
      casualtyChanceMultiplier: 0.55,
      combatPower: 1.2,
    },
    logisticsProfile: {
      logisticsClass: "secure",
      capacityM3: 18_000,
      shipmentMultiplier: 4,
      maximumCargoValueISK: 500_000_000,
      lowSecurityAccess: true,
    },
  }),
  doctrine({
    doctrineID: "jita_hauler_secure_convoy_bustard_v4",
    role: "hauler",
    equipmentBand: "elite",
    hull: "Bustard",
    modules: [
      "Expanded Cargohold II x2",
      "Medium Shield Extender II x3",
      "Multispectrum Shield Hardener II x2",
      "Damage Control II",
    ],
    pilotSkills: {
      extra: { "Transport Ships": 5 },
    },
    survivabilityProfile: {
      profileID: "frontier_convoy_transport_specialist_v1",
      virtualLossWeight: 0.25,
      casualtyChanceMultiplier: 0.55,
      combatPower: 1.2,
    },
    logisticsProfile: {
      logisticsClass: "secure",
      capacityM3: 60_000,
      shipmentMultiplier: 4,
      maximumCargoValueISK: 1_000_000_000,
      lowSecurityAccess: true,
    },
  }),
  doctrine({
    doctrineID: "jita_hauler_trunk_charon_v2",
    role: "hauler",
    equipmentBand: "elite",
    hull: "Charon",
    modules: ["Expanded Cargohold II x3"],
    logisticsProfile: {
      logisticsClass: "trunk",
      capacityM3: 650_000,
      shipmentMultiplier: 50,
      maximumCargoValueISK: 2_500_000_000,
      lowSecurityAccess: false,
    },
  }),
  doctrine({
    doctrineID: "jita_miner_standard_venture_v1",
    drones: ["Hobgoblin I x1","Mining Drone I x1"],
    role: "miner",
    equipmentBand: "standard",
    hull: "Venture",
    // Two lasers is the whole of a Venture's mining: it has three highs but only
    // two turret hardpoints, and the third is the gas slot. The mids and the rigs
    // were simply never filled.
    modules: [
      "Miner I x2",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade I",
      "Small Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "entry" },
  }),
  doctrine({
    doctrineID: "jita_miner_veteran_venture_v1",
    drones: ["Hobgoblin I x1","Mining Drone I x1"],
    role: "miner",
    equipmentBand: "veteran",
    hull: "Venture",
    modules: [
      "Miner II",
      "Miner I",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade I",
      "Small Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "independent" },
  }),
  doctrine({
    doctrineID: "jita_miner_elite_retriever_v1",
    drones: ["Hobgoblin II x5","Mining Drone I x5"],
    role: "miner",
    equipmentBand: "elite",
    hull: "Retriever",
    // A barge that is shot at while it mines is the entire reason mining barges
    // have mid slots. Both of this one's were empty.
    modules: [
      "Modulated Strip Miner II x2",
      "Medium Shield Extender II x2",
      "Mining Laser Upgrade II",
      "Damage Control II",
      "Medium Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "barge" },
  }),
  doctrine({
    doctrineID: "jita_miner_corporate_retriever_v2",
    drones: ["Hobgoblin I x5","Mining Drone I x5"],
    role: "miner",
    equipmentBand: "veteran",
    hull: "Retriever",
    modules: [
      "Strip Miner I x2",
      "Medium Shield Extender I x2",
      "Mining Laser Upgrade I",
      "Damage Control I",
      "Medium Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "corporate" },
  }),
  doctrine({
    doctrineID: "jita_miner_lowsec_skiff_v2",
    drones: ["Hobgoblin II x5","Mining Drone II x5"],
    role: "miner",
    equipmentBand: "elite",
    hull: "Skiff",
    modules: [
      "Modulated Strip Miner II x2",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade II",
      "Damage Control II",
      "Medium Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "lowsec" },
  }),
  doctrine({
    doctrineID: "jita_miner_elite_hulk_v2",
    drones: ["Hobgoblin II x5","Mining Drone II x5"],
    role: "miner",
    equipmentBand: "elite",
    hull: "Hulk",
    modules: [
      "Modulated Strip Miner II x2",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade II x2",
      "Damage Control II",
      "Medium Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ore", operatingBand: "exhumer" },
  }),
  doctrine({
    doctrineID: "jita_ice_miner_mackinaw_v2",
    drones: ["Hobgoblin II x5"],
    role: "miner",
    equipmentBand: "elite",
    hull: "Mackinaw",
    // The upgrade here was a Mining Laser Upgrade, which does nothing for an ice
    // harvester. Ice has its own upgrade module and this hull only ever cuts ice.
    modules: [
      "Ice Harvester II x2",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener I",
      "Ice Harvester Upgrade II",
      "Damage Control II",
      "Medium Core Defense Field Extender I x2",
    ],
    miningProfile: { resourceFamily: "ice", operatingBand: "ice_exhumer" },
  }),
  doctrine({
    doctrineID: "jita_mining_support_orca_v2",
    drones: ["Hobgoblin II x5"],
    role: "mining_support",
    equipmentBand: "elite",
    hull: "Orca",
    modules: [
      "Mining Foreman Burst I x3",
      "Small Tractor Beam I x2",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener I",
      "Damage Control II",
      "Expanded Cargohold II",
      "Medium Core Defense Field Extender I x2",
    ],
    charges: { "Mining Foreman Burst I": "Mining Laser Optimization Charge x60" },
    miningSupportProfile: {
      supportClass: "orca",
      cycleTimeMultiplier: 0.85,
      rangeMultiplier: 1.25,
    },
  }),
  doctrine({
    doctrineID: "jita_mining_support_porpoise_v2",
    role: "mining_support",
    equipmentBand: "veteran",
    hull: "Porpoise",
    modules: [
      "Mining Foreman Burst I x2",
      "Small Tractor Beam I",
      "Medium Shield Extender I x2",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Expanded Cargohold I",
      "Medium Core Defense Field Extender I x2",
    ],
    charges: { "Mining Foreman Burst I": "Mining Laser Optimization Charge x60" },
    miningSupportProfile: {
      supportClass: "porpoise",
      cycleTimeMultiplier: 0.90,
      rangeMultiplier: 1.15,
    },
  }),
    doctrine({
      doctrineID: "jita_escort_standard_merlin_v1",
    role: "escort",
    equipmentBand: "standard",
    hull: "Merlin",
    modules: [
      "125mm Railgun I x3",
      "Small Shield Extender I",
      "1MN Afterburner I",
      "Damage Control I",
    ],
      charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    }),
    // The salvage crew's tackler (owner, 28 Oct 2026): one of its two escort
    // Merlins carries a warp scrambler and a web so it can hold an attacker
    // down. Authored, never adopted: no real Merlin fit in the corpus carries
    // both, and adopting one would silently drop the very modules this is for.
    tacklerDoctrine({
      doctrineID: "jita_escort_standard_merlin_tackle_v1",
      role: "escort",
      equipmentBand: "standard",
      hull: "Merlin",
      modules: [
        "125mm Railgun I x3",
        "Small Shield Extender I",
        "1MN Afterburner I",
        "Warp Scrambler I",
        "Stasis Webifier I",
        "Damage Control I",
        "Magnetic Field Stabilizer I x2",
      ],
      charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    }),
    tacklerDoctrine({
      doctrineID: "jita_combat_standard_merlin_tackle_v1",
      role: "combat",
      equipmentBand: "standard",
      hull: "Merlin",
      modules: [
        "125mm Railgun I x3",
        "Small Shield Extender I",
        "1MN Afterburner I",
        "Warp Scrambler I",
        "Stasis Webifier I",
        "Damage Control I",
        "Magnetic Field Stabilizer I x2",
      ],
      charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    }),
    doctrine({
      doctrineID: "jita_combat_standard_merlin_v1",
      role: "combat",
      equipmentBand: "standard",
      hull: "Merlin",
      modules: [
        "125mm Railgun I x3",
        "Small Shield Extender I",
        "1MN Afterburner I",
        "Damage Control I",
      ],
      charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    }),
  doctrine({
    doctrineID: "jita_escort_veteran_merlin_v1",
    role: "escort",
    equipmentBand: "veteran",
    hull: "Merlin",
    modules: [
      "125mm Railgun II",
      "125mm Railgun I x2",
      "Small Shield Extender I",
      "1MN Afterburner I",
      "Damage Control I",
    ],
    charges: {
      "125mm Railgun II": "Antimatter Charge S x80",
      "125mm Railgun I": "Antimatter Charge S x80",
    },
  }),
  doctrine({
    doctrineID: "jita_escort_elite_caracal_v1",
    drones: ["Hornet II x2"],
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher II x5",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Ballistic Control System II x2",
      "Damage Control II",
    ],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x60" },
    pilotSkills: {
      extra: { "Caldari Cruiser": 5, "Missile Launcher Operation": 5 },
    },
  }),
  doctrine({
    doctrineID: "jita_escort_frontier_caracal_v3",
    drones: ["Hornet I x2"],
    role: "escort",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher II x5",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Ballistic Control System II x2",
      "Damage Control II",
    ],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x80" },
    pilotSkills: {
      extra: { "Caldari Cruiser": 5 },
    },
    survivabilityProfile: {
      profileID: "frontier_missile_escort_v1",
      virtualLossWeight: 0.7,
      casualtyChanceMultiplier: 0.8,
      combatPower: 2.2,
    },
  }),
  doctrine({
    doctrineID: "jita_escort_frontier_moa_drone_v3",
    role: "escort",
    equipmentBand: "elite",
    hull: "Moa",
    modules: [
      "200mm Railgun II x5",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II",
      "Magnetic Field Stabilizer II x2",
      "Damage Control II",
    ],
    charges: { "200mm Railgun II": "Antimatter Charge M x80" },
    drones: ["Hornet I x3"],
    pilotSkills: {
      extra: { "Caldari Cruiser": 5 },
    },
    survivabilityProfile: {
      profileID: "frontier_drone_escort_v1",
      virtualLossWeight: 0.65,
      casualtyChanceMultiplier: 0.75,
      combatPower: 2.6,
    },
  }),
  doctrine({
    doctrineID: "jita_pirate_standard_kestrel_v4",
    role: "highsec_pirate",
    equipmentBand: "standard",
    hull: "Kestrel",
    modules: [
      "Light Missile Launcher I x4",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Warp Scrambler I",
      "Damage Control I",
    ],
    charges: { "Light Missile Launcher I": "Scourge Light Missile x80" },
    survivabilityProfile: {
      profileID: "pirate_light_missile_frigate_v1",
      virtualLossWeight: 1.15,
      casualtyChanceMultiplier: 1.05,
      combatPower: 0.8,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_common_pirate",
      fittedModuleDropChances: { techOne: 0.35, techTwo: 0, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_common",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_standard_merlin_v4",
    role: "highsec_pirate",
    equipmentBand: "standard",
    hull: "Merlin",
    modules: [
      "125mm Railgun I x3",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Stasis Webifier I",
      "Damage Control I",
    ],
    charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    survivabilityProfile: {
      profileID: "pirate_rail_frigate_v1",
      virtualLossWeight: 1.1,
      casualtyChanceMultiplier: 1,
      combatPower: 0.9,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_common_pirate",
      fittedModuleDropChances: { techOne: 0.35, techTwo: 0, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_common",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_standard_cormorant_v1",
    role: "highsec_pirate",
    equipmentBand: "standard",
    hull: "Cormorant",
    modules: [
      "125mm Railgun I x4",
      "Small Shield Extender I",
      "1MN Afterburner I",
      "Damage Control I",
    ],
    charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    survivabilityProfile: {
      profileID: "pirate_rail_destroyer_v1",
      virtualLossWeight: 1,
      casualtyChanceMultiplier: 1,
      combatPower: 1.2,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_common_pirate",
      fittedModuleDropChances: {
        techOne: 0.35,
        techTwo: 0,
        specialGrade: 0,
      },
      bonusLootTableID: "phase3_highsec_pirate_common",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_veteran_cormorant_v1",
    role: "highsec_pirate",
    equipmentBand: "veteran",
    hull: "Cormorant",
    modules: [
      "125mm Railgun II",
      "125mm Railgun I x3",
      "Small Shield Extender I",
      "1MN Afterburner I",
      "Damage Control I",
    ],
    charges: {
      "125mm Railgun II": "Antimatter Charge S x80",
      "125mm Railgun I": "Antimatter Charge S x80",
    },
    pilotSkills: {
      extra: { "Caldari Destroyer": 5, "Gunnery": 5 },
    },
    survivabilityProfile: {
      profileID: "pirate_veteran_destroyer_v1",
      virtualLossWeight: 0.9,
      casualtyChanceMultiplier: 0.9,
      combatPower: 1.5,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_veteran_pirate",
      fittedModuleDropChances: {
        techOne: 0.4,
        techTwo: 0.1,
        specialGrade: 0,
      },
      bonusLootTableID: "phase3_highsec_pirate_veteran",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_elite_caracal_v1",
    drones: ["Hornet II x2"],
    role: "highsec_pirate",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher II x5",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Ballistic Control System II x2",
      "Damage Control II",
    ],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x60" },
    pilotSkills: {
      extra: { "Caldari Cruiser": 5, "Missile Launcher Operation": 5 },
    },
    survivabilityProfile: {
      profileID: "pirate_missile_cruiser_v1",
      virtualLossWeight: 0.75,
      casualtyChanceMultiplier: 0.8,
      combatPower: 2.2,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_elite_pirate",
      fittedModuleDropChances: {
        techOne: 0.4,
        techTwo: 0.15,
        specialGrade: 0,
      },
      bonusLootTableID: "phase3_highsec_pirate_elite",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_veteran_moa_drone_v4",
    role: "highsec_pirate",
    equipmentBand: "veteran",
    hull: "Moa",
    modules: [
      "200mm Railgun I x4",
      "10MN Afterburner I",
      "Medium Shield Extender I",
      "Magnetic Field Stabilizer I x2",
      "Damage Control I",
    ],
    charges: { "200mm Railgun I": "Antimatter Charge M x100" },
    drones: ["Hornet I x3"],
    survivabilityProfile: {
      profileID: "pirate_drone_cruiser_v1",
      virtualLossWeight: 0.75,
      casualtyChanceMultiplier: 0.82,
      combatPower: 2.5,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_veteran_pirate",
      fittedModuleDropChances: { techOne: 0.4, techTwo: 0.05, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_veteran",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_elite_blackbird_v4",
    drones: ["Hornet II x2"],
    role: "highsec_pirate",
    equipmentBand: "elite",
    hull: "Blackbird",
    modules: [
      "Light Missile Launcher I x3",
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Multispectral ECM I x2",
      "Ballistic Control System I x2",
      "Damage Control I",
    ],
    charges: { "Light Missile Launcher I": "Scourge Light Missile x100" },
    pilotSkills: {
      extra: { "Caldari Cruiser": 5, "Missile Launcher Operation": 5 },
    },
    survivabilityProfile: {
      profileID: "pirate_electronic_cruiser_v1",
      virtualLossWeight: 0.8,
      casualtyChanceMultiplier: 0.85,
      combatPower: 2,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_elite_pirate",
      fittedModuleDropChances: { techOne: 0.4, techTwo: 0.1, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_elite",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_elite_drake_v4",
    role: "highsec_pirate",
    equipmentBand: "elite",
    hull: "Drake",
    modules: [
      "Heavy Missile Launcher I x5",
      "10MN Afterburner I",
      "Large Shield Extender I",
      "Ballistic Control System I",
      "Damage Control I",
    ],
    charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x120" },
    drones: ["Hornet I x5"],
    pilotSkills: {
      extra: { "Caldari Battlecruiser": 5, "Heavy Missiles": 5, "Missile Launcher Operation": 5 },
    },
    survivabilityProfile: {
      profileID: "pirate_missile_battlecruiser_v1",
      virtualLossWeight: 0.45,
      casualtyChanceMultiplier: 0.65,
      combatPower: 4.2,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_elite_pirate",
      fittedModuleDropChances: { techOne: 0.4, techTwo: 0.1, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_elite",
    }),
  }),
  doctrine({
    doctrineID: "jita_pirate_command_raven_v4",
    role: "highsec_pirate",
    equipmentBand: "elite",
    hull: "Raven",
    modules: [
      "Cruise Missile Launcher I x6",
      "100MN Afterburner I",
      "Large Shield Extender I x2",
      "Large Shield Booster I",
      "Multispectrum Shield Hardener II",
      "Ballistic Control System I x2",
      "Damage Control I",
    ],
    charges: { "Cruise Missile Launcher I": "Scourge Cruise Missile x100" },
    drones: ["Hornet I x5"],
    pilotSkills: {
      extra: { "Caldari Battleship": 5, "Cruise Missiles": 5 },
    },
    survivabilityProfile: {
      profileID: "pirate_battleship_command_v1",
      virtualLossWeight: 0.25,
      casualtyChanceMultiplier: 0.5,
      combatPower: 7,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_elite_pirate",
      fittedModuleDropChances: { techOne: 0.35, techTwo: 0.08, specialGrade: 0 },
      bonusLootTableID: "phase3_highsec_pirate_elite",
    }),
  }),
  // The bottom rung of the patrol ladder. Navy service starts in a frigate, and
  // until the wings were tiered there was nothing for an entry patrol pilot to
  // launch in -- the greenest wing the world could field was three cruisers.
  doctrine({
    doctrineID: "jita_police_rookie_kestrel_v1",
    role: "police",
    equipmentBand: "standard",
    hull: "Kestrel",
    modules: [
      "Light Missile Launcher I x4",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Warp Scrambler I",
      "Damage Control I",
    ],
    charges: { "Light Missile Launcher I": "Scourge Light Missile x80" },
    survivabilityProfile: {
      profileID: "state_patrol_frigate_v1",
      virtualLossWeight: 1.1,
      casualtyChanceMultiplier: 1,
      combatPower: 0.9,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_rookie_merlin_v1",
    role: "police",
    equipmentBand: "standard",
    hull: "Merlin",
    modules: [
      "125mm Railgun I x3",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Stasis Webifier I",
      "Damage Control I",
    ],
    charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    survivabilityProfile: {
      profileID: "state_patrol_rail_frigate_v1",
      virtualLossWeight: 1.1,
      casualtyChanceMultiplier: 1,
      combatPower: 0.9,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_rookie_cormorant_v1",
    role: "police",
    equipmentBand: "standard",
    hull: "Cormorant",
    modules: [
      "125mm Railgun I x4",
      "Small Shield Extender I",
      "1MN Afterburner I",
      "Damage Control I",
    ],
    charges: { "125mm Railgun I": "Antimatter Charge S x80" },
    survivabilityProfile: {
      profileID: "state_patrol_destroyer_v1",
      virtualLossWeight: 1,
      casualtyChanceMultiplier: 1,
      combatPower: 1.2,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_standard_caracal_v1",
    drones: ["Hornet I x2"],
    role: "police",
    equipmentBand: "standard",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher I x5",
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Ballistic Control System I x2",
      "Damage Control I",
    ],
    charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x60" },
    survivabilityProfile: {
      profileID: "state_patrol_cruiser_v1",
      virtualLossWeight: 0.7,
      casualtyChanceMultiplier: 0.75,
      combatPower: 2.5,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: {
        techOne: 0,
        techTwo: 0,
        specialGrade: 0,
      },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_elite_caracal_v1",
    drones: ["Hornet II x2"],
    role: "police",
    equipmentBand: "elite",
    hull: "Caracal",
    modules: [
      "Heavy Missile Launcher II x5",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Ballistic Control System II x2",
      "Damage Control II",
    ],
    charges: { "Heavy Missile Launcher II": "Scourge Heavy Missile x60" },
    pilotSkills: {
      extra: { "Caldari Cruiser": 5, "Missile Launcher Operation": 5 },
    },
    survivabilityProfile: {
      profileID: "state_veteran_cruiser_v1",
      virtualLossWeight: 0.55,
      casualtyChanceMultiplier: 0.65,
      combatPower: 3,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: {
        techOne: 0,
        techTwo: 0,
        specialGrade: 0,
      },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_standard_moa_drone_v4",
    role: "police",
    equipmentBand: "standard",
    hull: "Moa",
    modules: [
      "200mm Railgun I x4",
      "10MN Afterburner I",
      "Medium Shield Extender I",
      "Magnetic Field Stabilizer I x2",
      "Damage Control I",
    ],
    charges: { "200mm Railgun I": "Antimatter Charge M x100" },
    drones: ["Hornet I x3"],
    survivabilityProfile: {
      profileID: "state_drone_cruiser_v1",
      virtualLossWeight: 0.65,
      casualtyChanceMultiplier: 0.72,
      combatPower: 2.8,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_standard_osprey_v4",
    role: "police",
    equipmentBand: "standard",
    hull: "Osprey",
    modules: [
      "Light Missile Launcher I x2",
      "Medium Remote Shield Booster I x2",
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Ballistic Control System I",
      "Damage Control I",
    ],
    charges: { "Light Missile Launcher I": "Scourge Light Missile x100" },
    drones: ["Hornet I x4"],
    survivabilityProfile: {
      profileID: "state_support_cruiser_v1",
      virtualLossWeight: 0.8,
      casualtyChanceMultiplier: 0.8,
      combatPower: 2.1,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_elite_ferox_v4",
    role: "police",
    equipmentBand: "elite",
    hull: "Ferox",
    modules: [
      "200mm Railgun II x6",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II",
      "Magnetic Field Stabilizer II x2",
      "Damage Control II",
    ],
    charges: { "200mm Railgun II": "Antimatter Charge M x120" },
    drones: ["Hornet I x5"],
    pilotSkills: {
      extra: { "Caldari Battlecruiser": 5, "Gunnery": 5 },
    },
    survivabilityProfile: {
      profileID: "state_battlecruiser_v1",
      virtualLossWeight: 0.4,
      casualtyChanceMultiplier: 0.55,
      combatPower: 4.8,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  doctrine({
    doctrineID: "jita_police_command_rokh_v4",
    role: "police",
    equipmentBand: "elite",
    hull: "Rokh",
    modules: [
      "350mm Railgun I x8",
      "100MN Afterburner I",
      "Large Shield Extender I",
      "Large Shield Booster I",
      "Multispectrum Shield Hardener II",
      "Magnetic Field Stabilizer I x2",
      "Damage Control II",
    ],
    charges: { "350mm Railgun I": "Antimatter Charge L x120" },
    drones: ["Hornet I x5"],
    pilotSkills: {
      extra: { "Caldari Battleship": 5, "Large Hybrid Turret": 5 },
    },
    survivabilityProfile: {
      profileID: "state_battleship_command_v1",
      virtualLossWeight: 0.2,
      casualtyChanceMultiplier: 0.45,
      combatPower: 8,
    },
    recoveryPolicy: corporationIssuedPolicy({
      recoverabilityPolicyID: "phase3_state_service_nonrecoverable",
      fittedModuleDropChances: { techOne: 0, techTwo: 0, specialGrade: 0 },
    }),
  }),
  ]);
}

function getTrafficDoctrines() {
  if (!cachedDoctrines) {
    cachedDoctrines = buildTrafficDoctrines();
  }
  return cachedDoctrines;
}

// ── The last numbers in the governance directory ───────────────────
//
// Every fit above is authored by item name. The two tables below were not:
// eighteen `{ typeID: 15331, ... }` entries naming nine items, with nothing on
// the line saying which. A smaller problem than the fits were -- a wrong loot
// type ID drops the wrong item into a wreck rather than putting a hull in space
// carrying guns it cannot use -- but no validator has an opinion either way, so
// it was also the only place left here where a number was the whole story.
//
// Lazy for the same reason the doctrines are: creating the getters costs
// nothing, the first constant read resolves the whole table and reports every
// unresolved name at once, and a tree with no generated reference data reads
// every constant as 0 rather than refusing to load.
const LOOT_TYPES = defineLazyTypes({
  METAL_SCRAPS: "Metal Scraps",
  ANTIMATTER_CHARGE_S: "Antimatter Charge S",
  SCOURGE_LIGHT_MISSILE: "Scourge Light Missile",
  TRITANIUM: "Tritanium",
  PYERITE: "Pyerite",
  CONSUMER_ELECTRONICS: "Consumer Electronics",
  MECHANICAL_PARTS: "Mechanical Parts",
  VELDSPAR: "Veldspar",
  SCORDITE: "Scordite",
}, "trafficDoctrineCatalog.LOOT_TYPES");

// Both tables build on first read rather than at module scope, because reading
// a LOOT_TYPES constant is what resolves the table -- building them eagerly
// would put that resolution back at require time, which is the cost every
// catalog in this directory was made lazy to avoid.
let cachedLootTables = null;
let cachedCargoProfiles = null;

function buildTrafficLootTables() {
  return Object.freeze([
  Object.freeze({
    lootTableID: "phase3_highsec_pirate_common",
    name: "Phase 3 High-Security Common Pirate Loot",
    minEntries: 0,
    maxEntries: 1,
    allowDuplicates: false,
    entries: Object.freeze([
      { typeID: LOOT_TYPES.METAL_SCRAPS, weight: 6, minQuantity: 1, maxQuantity: 3 },
      { typeID: LOOT_TYPES.ANTIMATTER_CHARGE_S, weight: 5, minQuantity: 20, maxQuantity: 80 },
      { typeID: LOOT_TYPES.SCOURGE_LIGHT_MISSILE, weight: 5, minQuantity: 15, maxQuantity: 60 },
    ]),
  }),
  Object.freeze({
    lootTableID: "phase3_highsec_pirate_veteran",
    name: "Phase 3 High-Security Veteran Pirate Loot",
    minEntries: 0,
    maxEntries: 2,
    allowDuplicates: false,
    entries: Object.freeze([
      { typeID: LOOT_TYPES.METAL_SCRAPS, weight: 5, minQuantity: 1, maxQuantity: 4 },
      { typeID: LOOT_TYPES.ANTIMATTER_CHARGE_S, weight: 4, minQuantity: 30, maxQuantity: 100 },
      { typeID: LOOT_TYPES.SCOURGE_LIGHT_MISSILE, weight: 4, minQuantity: 20, maxQuantity: 80 },
    ]),
  }),
  Object.freeze({
    lootTableID: "phase3_highsec_pirate_elite",
    name: "Phase 3 High-Security Elite Pirate Loot",
    minEntries: 0,
    maxEntries: 2,
    allowDuplicates: false,
    entries: Object.freeze([
      { typeID: LOOT_TYPES.METAL_SCRAPS, weight: 4, minQuantity: 2, maxQuantity: 6 },
      { typeID: LOOT_TYPES.ANTIMATTER_CHARGE_S, weight: 3, minQuantity: 40, maxQuantity: 120 },
      { typeID: LOOT_TYPES.SCOURGE_LIGHT_MISSILE, weight: 3, minQuantity: 30, maxQuantity: 100 },
    ]),
  }),
  ]);
}

function getTrafficLootTables() {
  if (!cachedLootTables) {
    cachedLootTables = buildTrafficLootTables();
  }
  return cachedLootTables;
}

const JITA_ROLE_DISTRIBUTION = Object.freeze([
  { role: "shuttle", weight: 30 },
  { role: "hauler", weight: 30 },
  { role: "police", weight: 15 },
  { role: "miner", weight: 10 },
  { role: "escort", weight: 10 },
  { role: "highsec_pirate", weight: 5 },
]);

const JITA_BAND_DISTRIBUTIONS = Object.freeze({
  shuttle: Object.freeze([
    { equipmentBand: "civilian", weight: 100 },
  ]),
  hauler: Object.freeze([
    { equipmentBand: "civilian", weight: 90 },
    { equipmentBand: "standard", weight: 10 },
  ]),
  miner: Object.freeze([
    { equipmentBand: "standard", weight: 70 },
    { equipmentBand: "veteran", weight: 29 },
    { equipmentBand: "elite", weight: 1 },
  ]),
  escort: Object.freeze([
    { equipmentBand: "standard", weight: 75 },
    { equipmentBand: "veteran", weight: 24 },
    { equipmentBand: "elite", weight: 1 },
  ]),
  highsec_pirate: Object.freeze([
    { equipmentBand: "standard", weight: 80 },
    { equipmentBand: "veteran", weight: 19 },
    { equipmentBand: "elite", weight: 1 },
  ]),
  police: Object.freeze([
    { equipmentBand: "standard", weight: 95 },
    { equipmentBand: "elite", weight: 5 },
  ]),
});

function buildCargoProfiles() {
  return Object.freeze({
  shuttle: Object.freeze([]),
  hauler: Object.freeze([
    { typeID: LOOT_TYPES.TRITANIUM, minQuantity: 2_000, maxQuantity: 12_000 },
    { typeID: LOOT_TYPES.PYERITE, minQuantity: 1_000, maxQuantity: 6_000 },
    { typeID: LOOT_TYPES.CONSUMER_ELECTRONICS, minQuantity: 5, maxQuantity: 30 },
    { typeID: LOOT_TYPES.MECHANICAL_PARTS, minQuantity: 5, maxQuantity: 30 },
  ]),
  miner: Object.freeze([
    { typeID: LOOT_TYPES.VELDSPAR, minQuantity: 500, maxQuantity: 4_000 },
    { typeID: LOOT_TYPES.SCORDITE, minQuantity: 500, maxQuantity: 4_000 },
  ]),
  escort: Object.freeze([
    { typeID: LOOT_TYPES.ANTIMATTER_CHARGE_S, minQuantity: 80, maxQuantity: 240 },
  ]),
  highsec_pirate: Object.freeze([
    { typeID: LOOT_TYPES.ANTIMATTER_CHARGE_S, minQuantity: 80, maxQuantity: 240 },
  ]),
  police: Object.freeze([
    { typeID: LOOT_TYPES.SCOURGE_LIGHT_MISSILE, minQuantity: 60, maxQuantity: 180 },
  ]),
  });
}

function getCargoProfiles() {
  if (!cachedCargoProfiles) {
    cachedCargoProfiles = buildCargoProfiles();
  }
  return cachedCargoProfiles;
}

function selectJitaDoctrineForActor(actorSeed) {
  const rng = createDeterministicRng(actorSeed);
  const roleEntry = chooseWeighted(JITA_ROLE_DISTRIBUTION, rng);
  if (!roleEntry) {
    return null;
  }
  const role = roleEntry.role;
  const bandEntry = chooseWeighted(JITA_BAND_DISTRIBUTIONS[role], rng);
  if (!bandEntry) {
    return null;
  }
  const equipmentBand = bandEntry.equipmentBand;
  const doctrine = chooseWeighted(
    getTrafficDoctrines().filter((candidate) => (
      candidate.role === role && candidate.equipmentBand === equipmentBand
    )),
    rng,
  );
  return doctrine
    ? {
        role,
        equipmentBand,
        doctrine,
        rng,
      }
    : null;
}

module.exports = {
  DOCTRINE_REVISION,
  JITA_BAND_DISTRIBUTIONS,
  JITA_ROLE_DISTRIBUTION,
  corporationIssuedPolicy,
  getCargoProfiles,
  getTrafficDoctrines,
  getTrafficLootTables,
  selectJitaDoctrineForActor,
};

// All three stay readable as properties so no caller has to change, but reading
// one is what builds it. A module that merely requires this file — which is most
// of them — never pays for any of them.
for (const [name, build] of [
  ["TRAFFIC_DOCTRINES", getTrafficDoctrines],
  ["TRAFFIC_LOOT_TABLES", getTrafficLootTables],
  ["CARGO_PROFILES", getCargoProfiles],
]) {
  Object.defineProperty(module.exports, name, {
    enumerable: true,
    get: build,
  });
}
