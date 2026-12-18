"use strict";

// Phase 4: hand-authored fits only; population and factory wiring belongs to phase 6.
// Owner, 29 October 2026: entry T1/meta, competent at most two T2 modules,
// experienced mostly T2, specialist T2 wherever available. No faction equipment.
// Order 23 / item 34 (b30.4): every barge/exhumer ore fit carries one Modulated Deep Core Strip
// Miner II so it can mine Mercoxit (competent: + Strip Miner I, one T2, veteran band; experienced and
// specialist: + Modulated Strip Miner II). Venture (entry) fits cannot mine Mercoxit.
const { defineDoctrine } = require("../doctrineAuthoring");

const SPECS = [
  {
    "doctrineID": "lore_ore_miner_ore_miner_entry_venture_v1",
    "role": "miner",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Venture",
    "subprofile": "ore_miner",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "ore_miner"
    },
    "modules": [
      "Miner I x2",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade I",
      "Small Core Defense Field Extender I x2"
    ],
    "drones": [
      "Hobgoblin I x2"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ore_miner_competent_retriever_v1",
    "role": "miner",
    "skillTier": "competent",
    "equipmentBand": "veteran",
    "hull": "Retriever",
    "subprofile": "ore_miner",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "ore_miner"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Strip Miner I",
      "Medium Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Mining Laser Upgrade I x2",
      "Medium Core Defense Field Extender I x2"
    ],
    "charges": {
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A I x1"
    },
    "drones": [
      "Hobgoblin I x5",
      "Mining Drone I x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ore_miner_experienced_covetor_v1",
    "role": "miner",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Covetor",
    "subprofile": "ore_miner",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "ore_miner"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Modulated Strip Miner II",
      "Medium Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Mining Laser Upgrade II",
      "Co-Processor II",
      "Medium Core Defense Field Extender II x2"
    ],
    "charges": {
      "Modulated Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1",
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ore_miner_specialist_hulk_v1",
    "role": "miner",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Hulk",
    "subprofile": "ore_miner",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "ore_miner"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Modulated Strip Miner II",
      "Medium Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Mining Laser Upgrade II x2",
      "1MN Afterburner II",
      "Mining Survey Chipset II",
      "Medium Core Defense Field Extender II x2"
    ],
    "charges": {
      "Modulated Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1",
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_lowsec_entry_venture_v1",
    "role": "miner",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Venture",
    "subprofile": "lowsec",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "lowsec"
    },
    "modules": [
      "Miner I x2",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Small Core Defense Field Extender I x2"
    ],
    "drones": [
      "Hobgoblin I x2"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_lowsec_competent_procurer_v1",
    "role": "miner",
    "skillTier": "competent",
    "equipmentBand": "veteran",
    "hull": "Procurer",
    "subprofile": "lowsec",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "lowsec"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Strip Miner I",
      "Medium Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Mining Laser Upgrade I x1",
      "Power Diagnostic System I",
      "Cap Recharger I",
      "Medium Core Defense Field Extender I x2"
    ],
    "charges": {
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A I x1"
    },
    "drones": [
      "Hobgoblin I x5",
      "Mining Drone I x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_lowsec_experienced_covetor_v1",
    "role": "miner",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Covetor",
    "subprofile": "lowsec",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "lowsec"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Modulated Strip Miner II",
      "Medium Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Mining Laser Upgrade II x1",
      "Power Diagnostic System II",
      "Medium Core Defense Field Extender II x2"
    ],
    "charges": {
      "Modulated Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1",
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_lowsec_specialist_skiff_v1",
    "role": "miner",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Skiff",
    "subprofile": "lowsec",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "lowsec"
    },
    "modules": [
      "Modulated Deep Core Strip Miner II",
      "Modulated Strip Miner II",
      "Large Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Mining Laser Upgrade II x1",
      "Power Diagnostic System II",
      "1MN Afterburner II",
      "Mining Survey Chipset II",
      "Cap Recharger II",
      "Medium Core Defense Field Extender II x2"
    ],
    "charges": {
      "Modulated Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1",
      "Modulated Deep Core Strip Miner II": "Simple Asteroid Mining Crystal Type A II x1"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ice_miner_entry_venture_v1",
    "role": "miner",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Venture",
    "subprofile": "ore_miner",
    "miningProfile": {
      "resourceFamily": "ore",
      "operatingBand": "ore_miner"
    },
    "modules": [
      "Miner I x2",
      "1MN Afterburner I",
      "Small Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Mining Laser Upgrade I",
      "Small Core Defense Field Extender I x2"
    ],
    "drones": [
      "Hobgoblin I x2"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ice_miner_competent_retriever_v1",
    "role": "miner",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Retriever",
    "subprofile": "ice_miner",
    "miningProfile": {
      "resourceFamily": "ice",
      "operatingBand": "ice_miner"
    },
    "modules": [
      "Ice Harvester I x2",
      "Medium Shield Extender I",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Ice Harvester Upgrade I x2",
      "Medium Core Defense Field Extender I x2"
    ],
    "drones": [
      "Hobgoblin I x5",
      "Mining Drone I x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ice_miner_experienced_covetor_v1",
    "role": "miner",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Covetor",
    "subprofile": "ice_miner",
    "miningProfile": {
      "resourceFamily": "ice",
      "operatingBand": "ice_miner"
    },
    "modules": [
      "Ice Harvester II x2",
      "Medium Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Ice Harvester Upgrade II",
      "Co-Processor II",
      "Medium Core Defense Field Extender II x2"
    ],
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_miner_ice_miner_specialist_mackinaw_v1",
    "role": "miner",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Mackinaw",
    "subprofile": "ice_miner",
    "miningProfile": {
      "resourceFamily": "ice",
      "operatingBand": "ice_miner"
    },
    "modules": [
      "Ice Harvester II x2",
      "Medium Shield Extender II",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Ice Harvester Upgrade II x2",
      "1MN Afterburner II",
      "Mining Survey Chipset II",
      "Medium Core Defense Field Extender II x2"
    ],
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_mining_support_porpoise_entry_porpoise_v1",
    "role": "mining_support",
    "skillTier": "entry",
    "equipmentBand": "standard",
    "hull": "Porpoise",
    "subprofile": "porpoise",
    "miningSupportProfile": {
      "supportClass": "porpoise",
      "cycleTimeMultiplier": 0.9,
      "rangeMultiplier": 1.15
    },
    "modules": [
      "Mining Foreman Burst I x2",
      "Small Tractor Beam I",
      "Salvager I",
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Expanded Cargohold I",
      "Medium Core Defense Field Extender I x3"
    ],
    "charges": {
      "Mining Foreman Burst I": "Mining Laser Optimization Charge x60"
    },
    "drones": [
      "Hobgoblin I x5",
      "Mining Drone I x5"
    ]
  },
  {
    "doctrineID": "lore_ore_mining_support_porpoise_competent_porpoise_v1",
    "role": "mining_support",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Porpoise",
    "subprofile": "porpoise",
    "miningSupportProfile": {
      "supportClass": "porpoise",
      "cycleTimeMultiplier": 0.9,
      "rangeMultiplier": 1.15
    },
    "modules": [
      "Mining Foreman Burst I x2",
      "Small Tractor Beam I",
      "Salvager I",
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Expanded Cargohold I",
      "Medium Core Defense Field Extender I x3"
    ],
    "charges": {
      "Mining Foreman Burst I": "Mining Laser Optimization Charge x60"
    },
    "drones": [
      "Hobgoblin I x5",
      "Mining Drone I x5"
    ]
  },
  {
    "doctrineID": "lore_ore_mining_support_porpoise_experienced_porpoise_v1",
    "role": "mining_support",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Porpoise",
    "subprofile": "porpoise",
    "miningSupportProfile": {
      "supportClass": "porpoise",
      "cycleTimeMultiplier": 0.9,
      "rangeMultiplier": 1.15
    },
    "modules": [
      "Mining Foreman Burst II x2",
      "Small Tractor Beam II",
      "Salvager II",
      "10MN Afterburner II",
      "Medium Shield Extender II x2",
      "Multispectrum Shield Hardener II",
      "Damage Control II",
      "Expanded Cargohold II",
      "Medium Core Defense Field Extender II x3"
    ],
    "charges": {
      "Mining Foreman Burst II": "Mining Laser Optimization Charge x60"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  },
  {
    "doctrineID": "lore_ore_mining_support_orca_specialist_orca_v1",
    "role": "mining_support",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Orca",
    "subprofile": "orca",
    "miningSupportProfile": {
      "supportClass": "orca",
      "cycleTimeMultiplier": 0.85,
      "rangeMultiplier": 1.25
    },
    "modules": [
      "Mining Foreman Burst II x3",
      "Small Tractor Beam II x2",
      "Salvager II",
      "100MN Afterburner II",
      "Large Shield Extender II x2",
      "Multispectrum Shield Hardener II",
      "Cap Recharger II",
      "Damage Control II",
      "Expanded Cargohold II",
      "Large Core Defense Field Extender II x3"
    ],
    "charges": {
      "Mining Foreman Burst II": "Mining Laser Optimization Charge x60"
    },
    "drones": [
      "Hobgoblin II x5",
      "Mining Drone II x5"
    ]
  }
];

const CELLS = Object.freeze([
  {
    "role": "miner",
    "subprofile": "ore (yield)",
    "tier": "entry",
    "hull": "Venture",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ore_miner_entry_venture_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ore (yield)",
    "tier": "competent",
    "hull": "Retriever",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ore_miner_competent_retriever_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ore (yield)",
    "tier": "experienced",
    "hull": "Covetor",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ore_miner_experienced_covetor_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ore (yield)",
    "tier": "specialist",
    "hull": "Hulk",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ore_miner_specialist_hulk_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "lowsec (tank)",
    "tier": "entry",
    "hull": "Venture",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_lowsec_entry_venture_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "lowsec (tank)",
    "tier": "competent",
    "hull": "Procurer",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_lowsec_competent_procurer_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "lowsec (tank)",
    "tier": "experienced",
    "hull": "Covetor",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_lowsec_experienced_covetor_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "lowsec (tank)",
    "tier": "specialist",
    "hull": "Skiff",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_lowsec_specialist_skiff_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ice",
    "tier": "entry",
    "hull": "Venture",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "operationalNote": "ice from competent up",
    "iceAvailableFromTier": "competent",
    "doctrineID": "lore_ore_miner_ice_miner_entry_venture_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ice",
    "tier": "competent",
    "hull": "Retriever",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ice_miner_competent_retriever_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ice",
    "tier": "experienced",
    "hull": "Covetor",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ice_miner_experienced_covetor_v1",
    "reused": false
  },
  {
    "role": "miner",
    "subprofile": "ice",
    "tier": "specialist",
    "hull": "Mackinaw",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_miner_ice_miner_specialist_mackinaw_v1",
    "reused": false
  },
  {
    "role": "mining_support",
    "subprofile": "",
    "tier": "entry",
    "hull": "Porpoise",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "operationalNote": "approved hull prerequisites may exceed IV; module requirements remain <= IV",
    "hullPrerequisiteException": true,
    "doctrineID": "lore_ore_mining_support_porpoise_entry_porpoise_v1",
    "reused": false
  },
  {
    "role": "mining_support",
    "subprofile": "",
    "tier": "competent",
    "hull": "Porpoise",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_mining_support_porpoise_competent_porpoise_v1",
    "reused": false
  },
  {
    "role": "mining_support",
    "subprofile": "",
    "tier": "experienced",
    "hull": "Porpoise",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_mining_support_porpoise_experienced_porpoise_v1",
    "reused": false
  },
  {
    "role": "mining_support",
    "subprofile": "",
    "tier": "specialist",
    "hull": "Orca",
    "factions": [
      "Caldari State",
      "Minmatar Republic",
      "Amarr Empire",
      "Gallente Federation",
      "Guristas Pirates",
      "Angel Cartel",
      "Blood Raider Covenant",
      "Sansha's Nation",
      "Serpentis"
    ],
    "doctrineID": "lore_ore_mining_support_orca_specialist_orca_v1",
    "reused": false
  }
].map(Object.freeze));

const STOPPED_CELLS = Object.freeze([].map(Object.freeze));

// Requiring this module validates every fit with the normal derived pilot.
const DOCTRINES = Object.freeze([...SPECS.map(spec => defineDoctrine(spec))]);
const BY_ID = new Map(DOCTRINES.map(fit => [fit.doctrineID, fit]));
function getDoctrines() { return DOCTRINES; }
function getDoctrine(doctrineID) { return BY_ID.get(doctrineID) || null; }

module.exports = { CELLS, STOPPED_CELLS, getDoctrines, getDoctrine };
