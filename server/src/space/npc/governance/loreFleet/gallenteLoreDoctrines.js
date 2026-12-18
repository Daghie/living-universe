"use strict";

// Phase 4: hand-authored fits only; population and factory wiring belongs to phase 6.
// Owner, 29 October 2026: entry T1/meta, competent at most two T2 modules,
// experienced mostly T2, specialist T2 wherever available. No faction equipment.
const { defineDoctrine } = require("../doctrineAuthoring");

const SPECS = [
  {
    "doctrineID": "lore_gallente_tackler_one_per_wing_entry_atron_v1_tackler",
    "role": "escort",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Atron",
    "fleetRole": "tackle",
    "modules": [
      "Light Ion Blaster I x3",
      "1MN Afterburner I",
      "Warp Scrambler I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_tackler_one_per_wing_competent_federation_navy_comet_v1_tackler",
    "role": "escort",
    "skillTier": "competent",
    "equipmentBand": "civilian",
    "hull": "Federation Navy Comet",
    "fleetRole": "tackle",
    "modules": [
      "Light Neutron Blaster I x2",
      "1MN Afterburner I",
      "Warp Scrambler I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Neutron Blaster I": "Antimatter Charge S x120"
    },
    "drones": [
      "Hobgoblin I x3"
    ]
  },
  {
    "doctrineID": "lore_gallente_tackler_one_per_wing_experienced_ares_v1_tackler",
    "role": "escort",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Ares",
    "fleetRole": "tackle",
    "modules": [
      "Light Ion Blaster II x3",
      "1MN Afterburner II",
      "Warp Scrambler II",
      "Stasis Webifier II",
      "Small Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Coating II",
      "Small Trimark Armor Pump II x2"
    ],
    "charges": {
      "Light Ion Blaster II": "Void S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_tackler_one_per_wing_specialist_taranis_v1_tackler",
    "role": "escort",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Taranis",
    "fleetRole": "tackle",
    "modules": [
      "Light Ion Blaster II x3",
      "1MN Afterburner II",
      "Warp Scrambler II",
      "Stasis Webifier II",
      "Small Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Small Trimark Armor Pump II x2"
    ],
    "charges": {
      "Light Ion Blaster II": "Void S x120"
    },
    "drones": [
      "Hobgoblin II x2"
    ]
  },
  {
    "doctrineID": "lore_gallente_escort_default_entry_incursus_v1",
    "role": "escort",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Incursus",
    "modules": [
      "Light Ion Blaster I x3",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Coating I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": [
      "Hobgoblin I"
    ]
  },
  {
    "doctrineID": "lore_gallente_escort_default_competent_catalyst_v1",
    "role": "escort",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Catalyst",
    "modules": [
      "Light Ion Blaster I x8",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_escort_default_experienced_thorax_v1",
    "role": "escort",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Thorax",
    "modules": [
      "Heavy Neutron Blaster II x5",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_escort_default_specialist_vexor_navy_issue_v1",
    "role": "escort",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Vexor Navy Issue",
    "modules": [
      "Heavy Neutron Blaster II x3",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Drone Damage Amplifier II",
      "Drone Damage Amplifier II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Ogre II x2",
      "Hammerhead II x2",
      "Hobgoblin II"
    ]
  },
  {
    "doctrineID": "lore_gallente_combat_default_entry_catalyst_v1",
    "role": "combat",
    "skillTier": "entry",
    "equipmentBand": "standard",
    "hull": "Catalyst",
    "modules": [
      "Light Ion Blaster I x8",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_combat_default_competent_thorax_v1",
    "role": "combat",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Thorax",
    "modules": [
      "Heavy Neutron Blaster I x5",
      "10MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Medium Trimark Armor Pump I x2"
    ],
    "charges": {
      "Heavy Neutron Blaster I": "Antimatter Charge M x120"
    },
    "drones": [
      "Hammerhead I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_combat_default_experienced_brutix_v1",
    "role": "combat",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Brutix",
    "modules": [
      "Heavy Neutron Blaster II x6",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_combat_default_specialist_brutix_navy_issue_v1",
    "role": "combat",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Brutix Navy Issue",
    "modules": [
      "Heavy Neutron Blaster II x6",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_entry_incursus_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Incursus",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Light Ion Blaster I x3",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Coating I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": [
      "Hobgoblin I"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_competent_thorax_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Thorax",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Heavy Neutron Blaster I x5",
      "10MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Medium Trimark Armor Pump I x2"
    ],
    "charges": {
      "Heavy Neutron Blaster I": "Antimatter Charge M x120"
    },
    "drones": [
      "Hammerhead I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_experienced_brutix_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Brutix",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Heavy Neutron Blaster II x6",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_specialist_deimos_v1",
    "role": "police",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Deimos",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Heavy Neutron Blaster II x5",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_entry_federation_navy_comet_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Federation Navy Comet",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Light Neutron Blaster I x2",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Neutron Blaster I": "Antimatter Charge S x120"
    },
    "drones": [
      "Hobgoblin I x3"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_competent_vexor_navy_issue_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Vexor Navy Issue",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Heavy Neutron Blaster I x3",
      "10MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Drone Damage Amplifier I",
      "Drone Damage Amplifier I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Medium Trimark Armor Pump I x2"
    ],
    "charges": {
      "Heavy Neutron Blaster I": "Antimatter Charge M x120"
    },
    "drones": [
      "Ogre I x2",
      "Hammerhead I x2",
      "Hobgoblin I"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_experienced_brutix_navy_issue_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Brutix Navy Issue",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Heavy Neutron Blaster II x6",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_specialist_megathron_v1",
    "role": "police",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Megathron",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Neutron Blaster Cannon II x7",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_heavy_response_entry_brutix_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "standard",
    "hull": "Brutix",
    "subprofile": "heavy_response",
    "modules": [
      "Heavy Neutron Blaster I x6",
      "10MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Medium Trimark Armor Pump I x2"
    ],
    "charges": {
      "Heavy Neutron Blaster I": "Antimatter Charge M x120"
    },
    "drones": [
      "Hammerhead I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_heavy_response_competent_megathron_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "veteran",
    "hull": "Megathron",
    "subprofile": "heavy_response",
    "modules": [
      "Neutron Blaster Cannon I x7",
      "100MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Large Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Large Trimark Armor Pump I x2"
    ],
    "charges": {
      "Neutron Blaster Cannon I": "Antimatter Charge L x120"
    },
    "drones": [
      "Hammerhead I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_heavy_response_experienced_megathron_navy_issue_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Megathron Navy Issue",
    "subprofile": "heavy_response",
    "modules": [
      "Neutron Blaster Cannon II x7",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Ogre II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_heavy_response_specialist_kronos_v1",
    "role": "police",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Kronos",
    "subprofile": "heavy_response",
    "modules": [
      "Neutron Blaster Cannon II x4",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Bastion Module I",
      "Large Armor Repairer II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_escort_entry_navitas_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Navitas",
    "subprofile": "escort",
    "fleetRole": "logi",
    "modules": [
      "Small Remote Armor Repairer I x3",
      "1MN Afterburner I",
      "Cap Recharger I x2",
      "Small Armor Repairer I",
      "Damage Control I",
      "Capacitor Power Relay I x1",
      "Small Capacitor Control Circuit I x2"
    ],
    "drones": [
      "Hobgoblin I"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_escort_competent_exequror_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Exequror",
    "subprofile": "escort",
    "fleetRole": "logi",
    "modules": [
      "Medium Remote Armor Repairer I x3",
      "10MN Afterburner I",
      "Cap Recharger I x3",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Capacitor Power Relay I x4",
      "Medium Capacitor Control Circuit I x2"
    ],
    "drones": [
      "Light Armor Maintenance Bot I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_escort_experienced_thalia_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Thalia",
    "subprofile": "escort",
    "fleetRole": "logi",
    "modules": [
      "Small Remote Armor Repairer II x3",
      "1MN Afterburner II",
      "Cap Recharger II x2",
      "Small Armor Repairer II",
      "Damage Control II",
      "Capacitor Power Relay II x2",
      "Small Capacitor Control Circuit II x2"
    ],
    "drones": [
      "Light Armor Maintenance Bot II x1"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_escort_specialist_oneiros_v1",
    "role": "police",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Oneiros",
    "subprofile": "escort",
    "fleetRole": "logi",
    "modules": [
      "Large Remote Armor Repairer II x4",
      "10MN Afterburner II",
      "Cap Recharger II x3",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Capacitor Power Relay II x3",
      "Medium Capacitor Control Circuit II x2"
    ],
    "drones": [
      "Light Armor Maintenance Bot II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_salvager_default_competent_catalyst_v1",
    "role": "salvager",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Catalyst",
    "modules": [
      "Salvager I x4",
      "Small Tractor Beam I x2",
      "1MN Afterburner I",
      "Cap Recharger I",
      "Damage Control I",
      "Expanded Cargohold I x2",
      "Small Salvage Tackle I x3"
    ]
  },
  {
    "doctrineID": "lore_gallente_market_operator_default_competent_iteron_mark_v_v1",
    "role": "market_operator",
    "skillTier": "competent",
    "equipmentBand": "civilian",
    "hull": "Iteron Mark V",
    "modules": [
      "10MN Afterburner I",
      "Medium Shield Extender I x2",
      "Multispectrum Shield Hardener I",
      "Damage Control I",
      "Expanded Cargohold I x4",
      "Medium Cargohold Optimization I x3"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_entry_daredevil_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Daredevil",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Light Electron Blaster I x2",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Electron Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_competent_catalyst_navy_issue_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Catalyst Navy Issue",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Light Ion Blaster I x6",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Vigilant",
    "subprofile": "anti_pirate_response",
    "modules": [
      "Heavy Neutron Blaster II x5",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_entry_daredevil_v1",
    "role": "police",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Daredevil",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Light Electron Blaster I x2",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Electron Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_competent_vigilant_v1",
    "role": "police",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Vigilant",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Heavy Neutron Blaster I x5",
      "10MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Cap Recharger I",
      "Medium Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Multispectrum Energized Membrane I",
      "Medium Trimark Armor Pump I x2"
    ],
    "charges": {
      "Heavy Neutron Blaster I": "Antimatter Charge M x120"
    },
    "drones": [
      "Hammerhead I x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_ratter_security_patrol_specialist_vindicator_v1",
    "role": "police",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Vindicator",
    "subprofile": "ratter_security_patrol",
    "modules": [
      "Neutron Blaster Cannon II x8",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Ogre II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_police_heavy_response_experienced_vindicator_v1",
    "role": "police",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Vindicator",
    "subprofile": "heavy_response",
    "modules": [
      "Neutron Blaster Cannon II x8",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Ogre II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_highsec_pirate_roamer_entry_daredevil_v1",
    "role": "highsec_pirate",
    "skillTier": "entry",
    "equipmentBand": "civilian",
    "hull": "Daredevil",
    "subprofile": "roamer",
    "modules": [
      "Light Electron Blaster I x2",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Multispectrum Energized Membrane I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Electron Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_highsec_pirate_roamer_competent_catalyst_navy_issue_v1",
    "role": "highsec_pirate",
    "skillTier": "competent",
    "equipmentBand": "standard",
    "hull": "Catalyst Navy Issue",
    "subprofile": "roamer",
    "modules": [
      "Light Ion Blaster I x6",
      "1MN Afterburner I",
      "Warp Disruptor I",
      "Stasis Webifier I",
      "Small Armor Repairer I",
      "Damage Control I",
      "Magnetic Field Stabilizer I",
      "Small Trimark Armor Pump I x2"
    ],
    "charges": {
      "Light Ion Blaster I": "Antimatter Charge S x120"
    },
    "drones": []
  },
  {
    "doctrineID": "lore_gallente_highsec_pirate_roamer_experienced_vigilant_v1",
    "role": "highsec_pirate",
    "skillTier": "experienced",
    "equipmentBand": "elite",
    "hull": "Vigilant",
    "subprofile": "roamer",
    "modules": [
      "Heavy Neutron Blaster II x5",
      "10MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Medium Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Medium Trimark Armor Pump II x2"
    ],
    "charges": {
      "Heavy Neutron Blaster II": "Void M x120"
    },
    "drones": [
      "Hammerhead II x5"
    ]
  },
  {
    "doctrineID": "lore_gallente_highsec_pirate_roamer_specialist_vindicator_v1",
    "role": "highsec_pirate",
    "skillTier": "specialist",
    "equipmentBand": "elite",
    "hull": "Vindicator",
    "subprofile": "roamer",
    "modules": [
      "Neutron Blaster Cannon II x8",
      "100MN Afterburner II",
      "Warp Disruptor II",
      "Stasis Webifier II",
      "Cap Recharger II",
      "Cap Recharger II",
      "Large Armor Repairer II",
      "Damage Control II",
      "Magnetic Field Stabilizer II",
      "Magnetic Field Stabilizer II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Multispectrum Energized Membrane II",
      "Large Trimark Armor Pump II x2"
    ],
    "charges": {
      "Neutron Blaster Cannon II": "Void L x120"
    },
    "drones": [
      "Ogre II x5"
    ]
  }
];

const CELLS = Object.freeze([
  {
    "role": "tackler",
    "subprofile": "one per wing",
    "tier": "entry",
    "hull": "Atron",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_tackler_one_per_wing_entry_atron_v1_tackler",
    "reused": false
  },
  {
    "role": "tackler",
    "subprofile": "one per wing",
    "tier": "competent",
    "hull": "Federation Navy Comet",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_tackler_one_per_wing_competent_federation_navy_comet_v1_tackler",
    "reused": false
  },
  {
    "role": "tackler",
    "subprofile": "one per wing",
    "tier": "experienced",
    "hull": "Ares",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_tackler_one_per_wing_experienced_ares_v1_tackler",
    "reused": false
  },
  {
    "role": "tackler",
    "subprofile": "one per wing",
    "tier": "specialist",
    "hull": "Taranis",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_tackler_one_per_wing_specialist_taranis_v1_tackler",
    "reused": false
  },
  {
    "role": "escort",
    "subprofile": "",
    "tier": "entry",
    "hull": "Incursus",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_escort_default_entry_incursus_v1",
    "reused": false
  },
  {
    "role": "escort",
    "subprofile": "",
    "tier": "competent",
    "hull": "Catalyst",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_escort_default_competent_catalyst_v1",
    "reused": false
  },
  {
    "role": "escort",
    "subprofile": "",
    "tier": "experienced",
    "hull": "Thorax",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_escort_default_experienced_thorax_v1",
    "reused": false
  },
  {
    "role": "escort",
    "subprofile": "",
    "tier": "specialist",
    "hull": "Vexor Navy Issue",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_escort_default_specialist_vexor_navy_issue_v1",
    "reused": false
  },
  {
    "role": "combat",
    "subprofile": "",
    "tier": "entry",
    "hull": "Catalyst",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_combat_default_entry_catalyst_v1",
    "reused": false
  },
  {
    "role": "combat",
    "subprofile": "",
    "tier": "competent",
    "hull": "Thorax",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_combat_default_competent_thorax_v1",
    "reused": false
  },
  {
    "role": "combat",
    "subprofile": "",
    "tier": "experienced",
    "hull": "Brutix",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_combat_default_experienced_brutix_v1",
    "reused": false
  },
  {
    "role": "combat",
    "subprofile": "",
    "tier": "specialist",
    "hull": "Brutix Navy Issue",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_combat_default_specialist_brutix_navy_issue_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "entry",
    "hull": "Incursus",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_entry_incursus_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "competent",
    "hull": "Thorax",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_competent_thorax_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "experienced",
    "hull": "Brutix",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_experienced_brutix_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "specialist",
    "hull": "Deimos",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_specialist_deimos_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "entry",
    "hull": "Federation Navy Comet",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_entry_federation_navy_comet_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "competent",
    "hull": "Vexor Navy Issue",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_competent_vexor_navy_issue_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "experienced",
    "hull": "Brutix Navy Issue",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_experienced_brutix_navy_issue_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "specialist",
    "hull": "Megathron",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_specialist_megathron_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "heavy_response",
    "tier": "entry",
    "hull": "Brutix",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_heavy_response_entry_brutix_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "heavy_response",
    "tier": "competent",
    "hull": "Megathron",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_heavy_response_competent_megathron_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "heavy_response",
    "tier": "experienced",
    "hull": "Megathron Navy Issue",
    "factions": [
      "Gallente Federation"
    ],
    "doctrineID": "lore_gallente_police_heavy_response_experienced_megathron_navy_issue_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "heavy_response",
    "tier": "specialist",
    "hull": "Kronos",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_heavy_response_specialist_kronos_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "escort (logistics)",
    "tier": "entry",
    "hull": "Navitas",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_escort_entry_navitas_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "escort (logistics)",
    "tier": "competent",
    "hull": "Exequror",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_escort_competent_exequror_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "escort (logistics)",
    "tier": "experienced",
    "hull": "Thalia",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_escort_experienced_thalia_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "escort (logistics)",
    "tier": "specialist",
    "hull": "Oneiros",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_escort_specialist_oneiros_v1",
    "reused": false
  },
  {
    "role": "salvager",
    "subprofile": "",
    "tier": "competent",
    "hull": "Catalyst",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_salvager_default_competent_catalyst_v1",
    "reused": false
  },
  {
    "role": "market_operator",
    "subprofile": "",
    "tier": "competent",
    "hull": "Iteron Mark V",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_market_operator_default_competent_iteron_mark_v_v1",
    "reused": false
  },
  {
    "role": "manufacturer",
    "subprofile": "",
    "tier": "any",
    "hull": "Imicus",
    "factions": [
      "Gallente Federation",
      "Serpentis"
    ],
    "doctrineID": "manufacturer_research_imicus_v1",
    "reused": true
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "entry",
    "hull": "Daredevil",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_entry_daredevil_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "competent",
    "hull": "Catalyst Navy Issue",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_competent_catalyst_navy_issue_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "anti_pirate_response",
    "tier": "experienced",
    "hull": "Vigilant",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_anti_pirate_response_experienced_vigilant_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "entry",
    "hull": "Daredevil",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_entry_daredevil_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "competent",
    "hull": "Vigilant",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_competent_vigilant_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "ratter_security_patrol",
    "tier": "specialist",
    "hull": "Vindicator",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_ratter_security_patrol_specialist_vindicator_v1",
    "reused": false
  },
  {
    "role": "police",
    "subprofile": "heavy_response",
    "tier": "experienced",
    "hull": "Vindicator",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_police_heavy_response_experienced_vindicator_v1",
    "reused": false
  },
  {
    "role": "highsec_pirate",
    "subprofile": "all raider subprofiles",
    "tier": "entry",
    "hull": "Daredevil",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_highsec_pirate_roamer_entry_daredevil_v1",
    "reused": false
  },
  {
    "role": "highsec_pirate",
    "subprofile": "all raider subprofiles",
    "tier": "competent",
    "hull": "Catalyst Navy Issue",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_highsec_pirate_roamer_competent_catalyst_navy_issue_v1",
    "reused": false
  },
  {
    "role": "highsec_pirate",
    "subprofile": "all raider subprofiles",
    "tier": "experienced",
    "hull": "Vigilant",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_highsec_pirate_roamer_experienced_vigilant_v1",
    "reused": false
  },
  {
    "role": "highsec_pirate",
    "subprofile": "all raider subprofiles",
    "tier": "specialist",
    "hull": "Vindicator",
    "factions": [
      "Serpentis"
    ],
    "doctrineID": "lore_gallente_highsec_pirate_roamer_specialist_vindicator_v1",
    "reused": false
  }
].map(Object.freeze));

const STOPPED_CELLS = Object.freeze([].map(Object.freeze));

// Requiring this module validates every fit with the normal derived pilot.
// Reuse the existing manufacturer definition through its shared policy authority.
// It remains tierless and never passes through real-fit adoption.
const manufacturerPolicy = require("../../../../_secondary/manufacturerTransport/policy");
const manufacturer = manufacturerPolicy.buildDoctrines(defineDoctrine)
  .find(fit => fit.doctrineID === manufacturerPolicy.doctrineID("Imicus"));
const DOCTRINES = Object.freeze([...SPECS.map(spec => defineDoctrine(spec)), manufacturer]);
const BY_ID = new Map(DOCTRINES.map(fit => [fit.doctrineID, fit]));
function getDoctrines() { return DOCTRINES; }
function getDoctrine(doctrineID) { return BY_ID.get(doctrineID) || null; }

module.exports = { CELLS, STOPPED_CELLS, getDoctrines, getDoctrine };
