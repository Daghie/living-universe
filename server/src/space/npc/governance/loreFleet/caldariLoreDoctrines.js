"use strict";

// Phase 4 of the owner-approved lore fleet matrix (29 Oct 2026).
// This is an unwired catalog: population, procurement and hull ladders adopt it
// only after fit review. Shared ORE cells belong to oreLoreDoctrines instead.
// The owner's module grades for these fits supersede the older fixed-fit rule:
// entry T1/meta, competent at most two T2 modules, experienced mostly T2,
// specialist entirely T2. All item references are authored by name.
const { defineDoctrine } = require("../doctrineAuthoring");

const BOTH = Object.freeze(["Caldari State", "Guristas Pirates"]);
const STATE = Object.freeze(["Caldari State"]);
const GURISTAS = Object.freeze(["Guristas Pirates"]);
const cells = [];
const doctrines = [];
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

function record(factions, role, subprofile, tier, hull, doctrine, reused) {
  cells.push(Object.freeze({ factions, role, subprofile, tier, hull,
    doctrineID: doctrine.doctrineID, reused }));
  doctrines.push(doctrine);
}

function author(factions, role, subprofile, tier, hull, equipmentBand, fit) {
  // A wing tackler is an escort fit, not a new population role. The matrix's
  // descriptive labels remain on the cells; doctrines use the existing taxonomy.
  const canonicalSubprofile = role === "police" && subprofile === "escort (logistics)"
    ? "escort" : role === "tackler" || role === "highsec_pirate" ? "" : subprofile;
  const doctrine = defineDoctrine({
    doctrineID: "lore_caldari_" + [role, subprofile || "default", tier, hull].map(slug).join("_") + "_v1" + (role === "tackler" ? "_tackler" : ""),
    role: role === "tackler" ? "escort" : role,
    ...(canonicalSubprofile ? { subprofile: canonicalSubprofile } : {}),
    ...(tier === "any" ? {} : { skillTier: tier }),
    ...(role === "tackler" ? { fleetRole: "tackle", engagementRange: 5000 } : {}),
    ...(canonicalSubprofile === "escort" ? { fleetRole: "logi" } : {}),
    equipmentBand,
    hull,
    ...fit,
  });
  record(factions, role, subprofile, tier, hull, doctrine, false);
}


// One close-orbit tackler in each wing. All four mids on the Condor/Crow/Raptor
// are reserved for propulsion, scram, web and shield tank.
author(BOTH, "tackler", "one per wing", "entry", "Condor", "civilian", {
  modules: ["Light Missile Launcher I x3", "1MN Afterburner I", "Warp Scrambler I",
    "Stasis Webifier I", "Small Shield Extender I", "Damage Control I", "Overdrive Injector System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(BOTH, "tackler", "one per wing", "competent", "Caldari Navy Hookbill", "elite", {
  modules: ["Light Missile Launcher I x3", "1MN Afterburner I", "Warp Scrambler I",
    "Stasis Webifier I", "Small Shield Extender II", "Damage Control II", "Overdrive Injector System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(BOTH, "tackler", "one per wing", "experienced", "Crow", "elite", {
  modules: ["Rocket Launcher II x4", "1MN Afterburner II", "Warp Scrambler II",
    "Stasis Webifier II", "Small Shield Extender II", "Damage Control II", "Overdrive Injector System II"],
  charges: { "Rocket Launcher II": "Scourge Rage Rocket x40" },
});
author(BOTH, "tackler", "one per wing", "specialist", "Raptor", "elite", {
  modules: ["Light Ion Blaster II x3", "1MN Afterburner II", "Warp Scrambler II",
    "Stasis Webifier II", "Small Shield Extender II", "Damage Control II",
    "Overdrive Injector System II", "Magnetic Field Stabilizer II"],
  charges: { "Light Ion Blaster II": "Void S x80" },
});

// Line escorts: light missiles on frigates/destroyers, heavy missiles on cruisers.
author(BOTH, "escort", "", "entry", "Kestrel", "civilian", {
  modules: ["Light Missile Launcher I x4", "1MN Afterburner I", "Small Shield Booster I",
    "EM Shield Amplifier I", "Cap Recharger I", "Damage Control I", "Ballistic Control System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(BOTH, "escort", "", "competent", "Corax", "elite", {
  modules: ["Light Missile Launcher I x7", "1MN Afterburner I", "Small Shield Extender II",
    "Small Shield Booster I", "Damage Control II", "Ballistic Control System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(BOTH, "escort", "", "experienced", "Caracal", "elite", {
  modules: ["Heavy Missile Launcher II x5", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Ballistic Control System II x2",
    "Damage Control II", "Power Diagnostic System II", "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hobgoblin II x2"],
});
author(BOTH, "escort", "", "specialist", "Caracal Navy Issue", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Ballistic Control System II x2", "Damage Control II", "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hobgoblin II x5"],
});

// Combat wings climb from destroyer to navy battlecruiser.
author(BOTH, "combat", "", "entry", "Corax", "standard", {
  modules: ["Light Missile Launcher I x7", "1MN Afterburner I", "Small Shield Extender I",
    "Small Shield Booster I", "Damage Control I", "Ballistic Control System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(BOTH, "combat", "", "competent", "Caracal", "veteran", {
  modules: ["Heavy Missile Launcher I x5", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "Cap Recharger I", "Ballistic Control System I x2",
    "Damage Control II", "Power Diagnostic System II", "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hornet I x2"],
});
author(BOTH, "combat", "", "experienced", "Drake", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hobgoblin II x5"],
});
author(BOTH, "combat", "", "specialist", "Drake Navy Issue", "elite", {
  modules: ["Heavy Missile Launcher II x7", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x5"],
});

// Existing police packages contain meta modules without SDE blueprints.
// These name-authored replacements preserve the fixed hulls and use fabricable
// T1/T2 equipment; the specialist Cerberus also needs its full T2 grade.
author(STATE, "police", "anti_pirate_response", "entry", "Kestrel", "civilian", {
  modules: ["Light Missile Launcher I x4", "1MN Afterburner I", "Warp Scrambler I",
    "Stasis Webifier I", "Small Shield Extender I", "Damage Control I", "Ballistic Control System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(STATE, "police", "anti_pirate_response", "competent", "Caracal", "veteran", {
  modules: ["Heavy Missile Launcher I x5", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "Cap Recharger I", "Ballistic Control System I x2",
    "Damage Control II", "Power Diagnostic System II", "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hornet I x2"],
});
author(STATE, "police", "anti_pirate_response", "experienced", "Drake", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hobgoblin II x5"],
});
author(STATE, "police", "anti_pirate_response", "specialist", "Cerberus", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Ballistic Control System II x2",
    "Damage Control II", "Power Diagnostic System II", "Medium Core Defense Field Extender II x2"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hobgoblin II x3"],
});


// The State's standing security patrols.
author(STATE, "police", "ratter_security_patrol", "entry", "Caldari Navy Hookbill", "civilian", {
  modules: ["Light Missile Launcher I x3", "1MN Afterburner I", "Small Shield Extender I",
    "Small Shield Booster I", "Cap Recharger I", "Damage Control I", "Ballistic Control System I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
});
author(STATE, "police", "ratter_security_patrol", "competent", "Caracal Navy Issue", "veteran", {
  modules: ["Heavy Missile Launcher I x6", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "EM Shield Amplifier I", "Cap Recharger I",
    "Ballistic Control System I", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hornet I x5"],
});
author(STATE, "police", "ratter_security_patrol", "experienced", "Drake Navy Issue", "elite", {
  modules: ["Heavy Missile Launcher II x7", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x5"],
});
author(STATE, "police", "ratter_security_patrol", "specialist", "Raven", "elite", {
  modules: ["Cruise Missile Launcher II x6", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II x2",
    "Large Core Defense Field Extender II x3"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Hammerhead II x5"],
});

// Heavy response: the Marauder is the fixed top rung. Bastion Module I has
// no T2 version and is the owner-approved exception to specialist module grade.
author(STATE, "police", "heavy_response", "entry", "Drake", "standard", {
  modules: ["Heavy Missile Launcher I x6", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "EM Shield Amplifier I", "Cap Recharger I",
    "Ballistic Control System I x2", "Damage Control I", "Power Diagnostic System I",
    "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hornet I x4"],
});
author(BOTH, "police", "heavy_response", "competent", "Raven", "veteran", {
  modules: ["Cruise Missile Launcher I x6", "100MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "EM Shield Amplifier I", "Cap Recharger I x2",
    "Ballistic Control System I x2", "Damage Control II", "Power Diagnostic System II",
    "Capacitor Power Relay I", "Large Core Defense Field Extender I x3"],
  charges: { "Cruise Missile Launcher I": "Scourge Cruise Missile x20" },
  drones: ["Hornet I x5"],
});
author(STATE, "police", "heavy_response", "experienced", "Raven Navy Issue", "elite", {
  modules: ["Cruise Missile Launcher II x8", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II x2",
    "Large Core Defense Field Extender II x3"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Hammerhead II x5"],
});
author(BOTH, "police", "heavy_response", "specialist", "Golem", "elite", {
  modules: ["Cruise Missile Launcher II x4", "Bastion Module I", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Ballistic Control System II x2", "Damage Control II", "Power Diagnostic System II",
    "Large Core Defense Field Extender II x2"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Hobgoblin II x5"],
});

// Police escort is remote shield logistics, not an armed combat escort.
author(BOTH, "police", "escort (logistics)", "entry", "Bantam", "civilian", {
  drones: ["Hornet I x1"],
  modules: ["Small Remote Shield Booster I x3", "1MN Afterburner I", "Small Shield Extender I",
    "Cap Recharger I x2", "Damage Control I", "Capacitor Power Relay I",
    "Small Capacitor Control Circuit I x3"],
});
author(BOTH, "police", "escort (logistics)", "competent", "Osprey", "veteran", {
  drones: ["Hornet I x4"],
  modules: ["Medium Remote Shield Booster I x5", "10MN Afterburner I", "Large Shield Extender I",
    "Multispectrum Shield Hardener I", "Cap Recharger I x2", "Damage Control II",
    "Capacitor Power Relay II", "Capacitor Power Relay I", "Medium Capacitor Control Circuit I x3"],
});
author(BOTH, "police", "escort (logistics)", "experienced", "Kirin", "elite", {
  drones: ["Hornet II x1"],
  modules: ["Small Remote Shield Booster II x3", "1MN Afterburner II", "Small Shield Extender II",
    "EM Shield Amplifier II", "Cap Recharger II x2", "Damage Control II",
    "Capacitor Power Relay II", "Small Capacitor Control Circuit II x2"],
});
author(BOTH, "police", "escort (logistics)", "specialist", "Basilisk", "elite", {
  drones: ["Hornet II x5"],
  modules: ["Large Remote Shield Booster II x4", "Large Remote Capacitor Transmitter II x2",
    "10MN Afterburner II", "Large Shield Extender II", "Multispectrum Shield Hardener II",
    "EM Shield Amplifier II", "Cap Recharger II", "Damage Control II",
    "Power Diagnostic System II", "Medium Capacitor Control Circuit II", "Medium Ancillary Current Router II"],
});

// Guristas security: kinetic missiles plus the hull's bonused drone size.
// Taipan has no rig slots; it is not treated as an ordinary three-rig frigate.
// Owner clarification: pirate corvettes have no racial skill prerequisites in
// the SDE. Keep normal fit derivation; no artificial racial skill overrides.
author(GURISTAS, "police", "anti_pirate_response", "entry", "Taipan", "civilian", {
  modules: ["Light Missile Launcher I x2", "1MN Afterburner I", "Small Shield Extender I",
    "Cap Recharger I", "Damage Control I", "Drone Damage Amplifier I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
  drones: ["Hornet I x3"],
});
author(GURISTAS, "police", "anti_pirate_response", "competent", "Mamba", "elite", {
  modules: ["Light Missile Launcher I x6", "1MN Afterburner I", "Small Shield Extender II",
    "EM Shield Amplifier I", "Damage Control II", "Drone Damage Amplifier I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
  drones: ["Hornet I x2"],
});
author(GURISTAS, "police", "anti_pirate_response", "experienced", "Gila", "elite", {
  modules: ["Heavy Missile Launcher II x4", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Drone Damage Amplifier II x2", "Damage Control II", "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x2"],
});
author(GURISTAS, "police", "anti_pirate_response", "specialist", "Alligator", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Drone Damage Amplifier II x2", "Damage Control II", "Ballistic Control System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x2"],
});
author(GURISTAS, "police", "ratter_security_patrol", "entry", "Worm", "civilian", {
  modules: ["Light Missile Launcher I x3", "1MN Afterburner I", "Medium Shield Extender I",
    "EM Shield Amplifier I", "Damage Control I", "Drone Damage Amplifier I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
  drones: ["Hornet I x2"],
});
author(GURISTAS, "police", "ratter_security_patrol", "competent", "Gila", "veteran", {
  modules: ["Heavy Missile Launcher I x4", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "EM Shield Amplifier I", "Cap Recharger I",
    "Drone Damage Amplifier I", "Damage Control II", "Power Diagnostic System II",
    "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hammerhead I x2"],
});
author(GURISTAS, "police", "ratter_security_patrol", "experienced", "Alligator", "elite", {
  modules: ["Heavy Missile Launcher II x6", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II",
    "Drone Damage Amplifier II x2", "Damage Control II", "Ballistic Control System II",
    "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x2"],
});
author(GURISTAS, "police", "ratter_security_patrol", "specialist", "Rattlesnake", "elite", {
  modules: ["Cruise Missile Launcher II x5", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Drone Damage Amplifier II x2", "Ballistic Control System II x2", "Damage Control II",
    "Power Diagnostic System II", "Large Core Defense Field Extender II x3"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Ogre II x2"],
});
author(GURISTAS, "police", "heavy_response", "entry", "Alligator", "standard", {
  modules: ["Heavy Missile Launcher I x6", "10MN Afterburner I", "Large Shield Extender I x2",
    "Multispectrum Shield Hardener I", "EM Shield Amplifier I", "Cap Recharger I",
    "Drone Damage Amplifier I x2", "Ballistic Control System I", "Damage Control I",
    "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x40" },
  drones: ["Hammerhead I x2"],
});
author(GURISTAS, "police", "heavy_response", "experienced", "Rattlesnake", "elite", {
  modules: ["Cruise Missile Launcher II x5", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Drone Damage Amplifier II x2", "Ballistic Control System II x2", "Damage Control II",
    "Power Diagnostic System II", "Large Core Defense Field Extender II x3"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Ogre II x2"],
});

// The same raider fit can do the four jobs: its salvage high is usable by the
// salvager subprofile while missiles and drones remain its main combat kit.
author(GURISTAS, "highsec_pirate", "all raider subprofiles", "entry", "Worm", "civilian", {
  modules: ["Light Missile Launcher I x2", "Salvager I", "1MN Afterburner I",
    "Medium Shield Extender I", "EM Shield Amplifier I", "Damage Control I", "Drone Damage Amplifier I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
  drones: ["Hornet I x2"],
});
author(GURISTAS, "highsec_pirate", "all raider subprofiles", "competent", "Mamba", "elite", {
  modules: ["Light Missile Launcher I x6", "Salvager I", "1MN Afterburner I", "Small Shield Extender II",
    "EM Shield Amplifier I", "Damage Control II", "Drone Damage Amplifier I"],
  charges: { "Light Missile Launcher I": "Scourge Light Missile x40" },
  drones: ["Hornet I x2"],
});
author(GURISTAS, "highsec_pirate", "all raider subprofiles", "experienced", "Gila", "elite", {
  modules: ["Heavy Missile Launcher II x4", "Salvager II", "10MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II",
    "Drone Damage Amplifier II x2", "Damage Control II", "Medium Core Defense Field Extender II x3"],
  charges: { "Heavy Missile Launcher II": "Scourge Fury Heavy Missile x40" },
  drones: ["Hammerhead II x2"],
});
author(GURISTAS, "highsec_pirate", "all raider subprofiles", "specialist", "Rattlesnake", "elite", {
  modules: ["Cruise Missile Launcher II x5", "Salvager II", "100MN Afterburner II", "Large Shield Extender II x2",
    "Multispectrum Shield Hardener II", "EM Shield Amplifier II", "Cap Recharger II x2",
    "Drone Damage Amplifier II x2", "Ballistic Control System II x2", "Damage Control II",
    "Power Diagnostic System II", "Large Core Defense Field Extender II x3"],
  charges: { "Cruise Missile Launcher II": "Scourge Fury Cruise Missile x20" },
  drones: ["Ogre II x2"],
});

// Fixed competent utility jobs: salvage tackle and cargo throughput respectively.
author(BOTH, "salvager", "", "competent", "Cormorant", "elite", {
  modules: ["Salvager I x4", "Small Tractor Beam I x2", "1MN Afterburner I",
    "Small Shield Extender II", "Cap Recharger I", "Damage Control II", "Expanded Cargohold I"],
});
author(BOTH, "market_operator", "", "competent", "Tayra", "elite", {
  modules: ["10MN Afterburner I", "Medium Shield Extender I", "EM Shield Amplifier I",
    "Expanded Cargohold II x2", "Expanded Cargohold I x2", "Medium Cargohold Optimization I x3"],
});

// The approved manufacturer row is tier=any, unchanged. Reuse the existing
// name-authored research transport policy directly, without loading traffic fits.
// It has no skillTier restriction and is therefore usable by every pilot tier.
const manufacturer = require("../../../../_secondary/manufacturerTransport/policy")
  .buildDoctrines(defineDoctrine).find(doctrine => doctrine.hullName === "Heron");
if (!manufacturer) throw new Error("LORE_CALDARI_MANUFACTURER_MISSING");
record(BOTH, "manufacturer", "", "any", "Heron", manufacturer, true);

Object.freeze(cells);
Object.freeze(doctrines);
function getCaldariLoreCells() { return cells.slice(); }
function getCaldariLoreDoctrines() { return doctrines.slice(); }
module.exports = { getCaldariLoreCells, getCaldariLoreDoctrines };
