"use strict";

// Phase-4 fits for the owner-approved lore fleet matrix, 29 Oct 2026.
// These definitions are deliberately unwired until fit/industry review.
// Owner Q15 for this catalog: entry T1/meta, competent at most two T2
// modules, experienced mostly T2, specialist T2 wherever a T2 version exists.
const { defineDoctrine } = require("../doctrineAuthoring");

const ALL = Object.freeze(["Amarr Empire", "Blood Raider Covenant", "Sansha's Nation"]);
const EMPIRE = Object.freeze([ALL[0]]);
const BLOOD = Object.freeze([ALL[1]]);
const SANSHA = Object.freeze([ALL[2]]);
const PIRATES = Object.freeze(ALL.slice(1));
const cells = [];
const doctrines = [];
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

function record(factions, role, subprofile, tier, hull, doctrine, reused) {
  cells.push(Object.freeze({ factions, role, subprofile, tier, hull,
    doctrineID: doctrine.doctrineID, reused }));
  doctrines.push(doctrine);
}

function reuse(factions, role, subprofile, tier, hull, doctrineID) {
  const doctrine = require("../packageDoctrineCatalog").getPackageDoctrines()
    .find(entry => entry.doctrineID === doctrineID);
  if (!doctrine) throw new Error("LORE_AMARR_REUSE_MISSING: " + doctrineID);
  record(factions, role, subprofile, tier, hull, doctrine, true);
}

function author(factions, role, subprofile, tier, hull, equipmentBand, fit) {
  // Matrix labels describe cells. The doctrine keeps the existing taxonomy:
  // a wing tackler is an escort variant, and police logistics is 'escort'.
  const canonicalSubprofile = subprofile === "escort (logistics)" ? "escort"
    : role === "highsec_pirate" ? "roamer" : role === "tackler" ? "" : subprofile;
  const doctrine = defineDoctrine({
    doctrineID: "lore_amarr_" + [role, subprofile || "default", tier, hull].map(slug).join("_")
      + "_v1" + (role === "tackler" ? "_tackler" : ""),
    role: role === "tackler" ? "escort" : role,
    ...(canonicalSubprofile ? { subprofile: canonicalSubprofile } : {}),
    skillTier: tier,
    ...(role === "tackler" ? { fleetRole: "tackle", engagementRange: 5000 } : {}),
    ...(canonicalSubprofile === "escort" ? { fleetRole: "logi" } : {}),
    equipmentBand,
    hull,
    ...fit,
  });
  record(factions, role, subprofile, tier, hull, doctrine, false);
}

// Close-orbit tackle. Slicer and Crusader have only two mids: the owner's
// exception drops the web after reserving propulsion, scram and armor tank.
author(ALL, "tackler", "one per wing", "entry", "Executioner", "civilian", {
  modules: ["Dual Light Pulse Laser I x3", "1MN Afterburner I", "Warp Scrambler I",
    "Stasis Webifier I", "Small Armor Repairer I", "Damage Control I", "Multispectrum Coating I"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
});
author(ALL, "tackler", "one per wing", "competent", "Imperial Navy Slicer", "elite", {
  modules: ["Small Focused Pulse Laser I x2", "1MN Afterburner I", "Warp Scrambler I",
    "Small Armor Repairer II", "Damage Control II", "Multispectrum Coating I",
    "Heat Sink I", "Capacitor Power Relay I", "Small Capacitor Control Circuit I x3"],
  charges: { "Small Focused Pulse Laser I": "Multifrequency S x1" },
});
author(ALL, "tackler", "one per wing", "experienced", "Malediction", "elite", {
  modules: ["Dual Light Pulse Laser II x3", "1MN Afterburner II", "Warp Scrambler II",
    "Stasis Webifier II", "Small Armor Repairer II", "Damage Control II",
    "Multispectrum Coating II", "Heat Sink II", "Small Capacitor Control Circuit II x2"],
  charges: { "Dual Light Pulse Laser II": "Scorch S x1" },
});
author(ALL, "tackler", "one per wing", "specialist", "Crusader", "elite", {
  modules: ["Dual Light Pulse Laser II x4", "1MN Afterburner II", "Warp Scrambler II",
    "Small Armor Repairer II", "Damage Control II", "Multispectrum Coating II",
    "Heat Sink II", "Small Capacitor Control Circuit II x2"],
  charges: { "Dual Light Pulse Laser II": "Scorch S x1" },
});

// The same hand-authored line fit may serve several roles, with a separate
// doctrine identity for each matrix cell. Small lasers stay on destroyers;
// cruisers and battlecruisers carry medium lasers.
const PUNISHER_ENTRY = {
  modules: ["Small Focused Pulse Laser I x4", "1MN Afterburner I", "Warp Scrambler I",
    "Small Armor Repairer I", "Damage Control I", "Multispectrum Coating I",
    "Heat Sink I", "Capacitor Power Relay I", "Small Capacitor Control Circuit I x3"],
  charges: { "Small Focused Pulse Laser I": "Multifrequency S x1" },
};
const COERCER_ENTRY = {
  modules: ["Dual Light Pulse Laser I x8", "1MN Afterburner I", "Cap Recharger I",
    "Small Armor Repairer I", "Damage Control I", "Heat Sink I", "Small Capacitor Control Circuit I x3"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
};
const COERCER_COMPETENT = {
  modules: ["Dual Light Pulse Laser I x8", "1MN Afterburner I", "Cap Recharger I",
    "Small Armor Repairer II", "Damage Control II", "Heat Sink I", "Small Capacitor Control Circuit I x3"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
};
const OMEN_COMPETENT = {
  modules: ["Heavy Pulse Laser I x5", "10MN Afterburner I", "Cap Recharger I x2",
    "Medium Armor Repairer I", "Damage Control II", "Multispectrum Energized Membrane I",
    "Heat Sink I x2", "Capacitor Power Relay II", "Medium Capacitor Control Circuit I x3"],
  charges: { "Heavy Pulse Laser I": "Multifrequency M x1" },
  drones: ["Hobgoblin I x5"],
};
const OMEN_EXPERIENCED = {
  modules: ["Heavy Pulse Laser II x5", "10MN Afterburner II", "Cap Recharger II x2",
    "Medium Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II",
    "Heat Sink II x2", "Capacitor Power Relay II", "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hobgoblin II x5"],
};
const OMEN_NAVY_SPECIALIST = {
  modules: ["Heavy Pulse Laser II x4", "10MN Afterburner II", "Medium Cap Battery II", "Cap Recharger II",
    "Medium Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II x2",
    "Heat Sink II x2", "Capacitor Power Relay II", "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hammerhead II x5"],
};
const HARBINGER_EXPERIENCED = {
  modules: ["Heavy Pulse Laser II x6", "10MN Afterburner II", "Medium Cap Battery II",
    "Cap Recharger II", "Tracking Computer II", "Medium Armor Repairer II", "Damage Control II",
    "Multispectrum Energized Membrane II", "Heat Sink II x2", "Capacitor Power Relay II",
    "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hammerhead II x5"],
};
const HARBINGER_NAVY_SPECIALIST = {
  modules: ["Heavy Pulse Laser II x6", "10MN Afterburner II", "Medium Cap Battery II",
    "Cap Recharger II x2", "Tracking Computer II", "Medium Armor Repairer II", "Damage Control II",
    "Multispectrum Energized Membrane II", "Heat Sink II x2", "Capacitor Power Relay II",
    "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hammerhead II x5"],
};
author(ALL, "escort", "", "entry", "Punisher", "civilian", PUNISHER_ENTRY);
author(ALL, "escort", "", "competent", "Coercer", "elite", COERCER_COMPETENT);
author(ALL, "escort", "", "experienced", "Omen", "elite", OMEN_EXPERIENCED);
author(ALL, "escort", "", "specialist", "Omen Navy Issue", "elite", OMEN_NAVY_SPECIALIST);
author(ALL, "combat", "", "entry", "Coercer", "standard", COERCER_ENTRY);
author(ALL, "combat", "", "competent", "Omen", "veteran", OMEN_COMPETENT);
author(ALL, "combat", "", "experienced", "Harbinger", "elite", HARBINGER_EXPERIENCED);
author(ALL, "combat", "", "specialist", "Harbinger Navy Issue", "elite", HARBINGER_NAVY_SPECIALIST);

// Police packages on these hulls contain compact modules without SDE
// blueprints. These replacements retain the approved hulls and use buildable
// equipment of the owner's grade; no imported package or adoption is changed.
author(EMPIRE, "police", "anti_pirate_response", "entry", "Punisher", "civilian", PUNISHER_ENTRY);
author(EMPIRE, "police", "anti_pirate_response", "competent", "Omen", "veteran", OMEN_COMPETENT);
author(EMPIRE, "police", "anti_pirate_response", "experienced", "Harbinger", "elite", HARBINGER_EXPERIENCED);
author(ALL, "police", "anti_pirate_response", "specialist", "Zealot", "elite", {
  modules: ["Heavy Pulse Laser II x5", "10MN Afterburner II", "Cap Recharger II x2",
    "Medium Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II x2",
    "Heat Sink II x2", "Capacitor Power Relay II", "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hobgoblin II x5"],
});
author(EMPIRE, "police", "ratter_security_patrol", "entry", "Imperial Navy Slicer", "civilian", {
  modules: ["Small Focused Pulse Laser I x2", "1MN Afterburner I", "Cap Recharger I",
    "Small Armor Repairer I", "Damage Control I", "Multispectrum Coating I", "Heat Sink I",
    "Capacitor Power Relay I", "Small Capacitor Control Circuit I x3"],
  charges: { "Small Focused Pulse Laser I": "Multifrequency S x1" },
});
author(EMPIRE, "police", "ratter_security_patrol", "competent", "Omen Navy Issue", "veteran", {
  modules: ["Heavy Pulse Laser I x4", "10MN Afterburner I", "Medium Cap Battery I", "Cap Recharger I",
    "Medium Armor Repairer I", "Damage Control II", "Multispectrum Energized Membrane I",
    "Multispectrum Coating I", "Heat Sink I x2", "Capacitor Power Relay II", "Medium Capacitor Control Circuit I x3"],
  charges: { "Heavy Pulse Laser I": "Multifrequency M x1" },
  drones: ["Hammerhead I x5"],
});
author(ALL, "police", "ratter_security_patrol", "experienced", "Harbinger Navy Issue", "elite", HARBINGER_NAVY_SPECIALIST);
author(EMPIRE, "police", "ratter_security_patrol", "specialist", "Apocalypse", "elite", {
  modules: ["Mega Pulse Laser II x8", "100MN Afterburner II", "Large Cap Battery II", "Cap Recharger II x2",
    "Large Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II",
    "Multispectrum Coating II", "Heat Sink II x2", "Capacitor Power Relay II", "Large Trimark Armor Pump II x2"],
  charges: { "Mega Pulse Laser II": "Conflagration L x1" },
  drones: ["Hammerhead II x5"],
});

// Heavy response retains the owner's fixed battleship/Marauder ladder.
author(ALL, "police", "heavy_response", "entry", "Harbinger", "standard", {
  modules: ["Heavy Pulse Laser I x6", "10MN Afterburner I", "Medium Cap Battery I", "Cap Recharger I x2",
    "Medium Armor Repairer I", "Damage Control I", "Multispectrum Energized Membrane I",
    "Heat Sink I x2", "Capacitor Power Relay I", "Medium Capacitor Control Circuit I x3"],
  charges: { "Heavy Pulse Laser I": "Multifrequency M x1" },
  drones: ["Hammerhead I x4"],
});
author(ALL, "police", "heavy_response", "competent", "Apocalypse", "veteran", {
  modules: ["Mega Pulse Laser I x8", "100MN Afterburner I", "Large Cap Battery I", "Cap Recharger I x2",
    "Large Armor Repairer I", "Damage Control II", "Multispectrum Energized Membrane I",
    "Multispectrum Coating I", "Heat Sink I x2", "Capacitor Power Relay II", "Large Capacitor Control Circuit I x3"],
  charges: { "Mega Pulse Laser I": "Multifrequency L x1" },
  drones: ["Hammerhead I x5"],
});
author(EMPIRE, "police", "heavy_response", "experienced", "Apocalypse Navy Issue", "elite", {
  modules: ["Mega Pulse Laser II x8", "100MN Afterburner II", "Large Cap Battery II", "Cap Recharger II x2",
    "Large Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II x2",
    "Heat Sink II x2", "Capacitor Power Relay II x2", "Large Trimark Armor Pump II x2"],
  charges: { "Mega Pulse Laser II": "Conflagration L x1" },
  drones: ["Hammerhead II x5"],
});
author(ALL, "police", "heavy_response", "specialist", "Paladin", "elite", {
  modules: ["Mega Pulse Laser II x4", "Bastion Module I", "Heavy Energy Nosferatu II",
    "100MN Afterburner II", "Large Cap Battery II", "Cap Recharger II x2",
    "Large Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II x2",
    "Heat Sink II x2", "Capacitor Power Relay II", "Large Trimark Armor Pump II x2"],
  charges: { "Mega Pulse Laser II": "Conflagration L x1" },
  drones: ["Hobgoblin II x5"],
});

// Logistics repairs other ships. Guardian uses the large remote repair and
// capacitor equipment its hull is bonused for, rather than cruiser guns.
author(ALL, "police", "escort (logistics)", "entry", "Inquisitor", "civilian", {
  modules: ["Small Remote Armor Repairer I x3", "1MN Afterburner I", "Cap Recharger I",
    "Small Armor Repairer I", "Damage Control I", "Multispectrum Coating I",
    "Capacitor Power Relay I", "Small Capacitor Control Circuit I x3"],
  drones: ["Hobgoblin I x1"],
});
author(ALL, "police", "escort (logistics)", "competent", "Augoror", "veteran", {
  modules: ["Medium Remote Armor Repairer I x3", "Medium Remote Capacitor Transmitter I x2",
    "10MN Afterburner I", "Cap Recharger I x2", "Medium Armor Repairer I", "Damage Control II",
    "Multispectrum Coating I", "Multispectrum Energized Membrane I", "Capacitor Power Relay II",
    "Medium Capacitor Control Circuit I x3"],
  drones: ["Hobgoblin I x4"],
});
author(ALL, "police", "escort (logistics)", "experienced", "Deacon", "elite", {
  modules: ["Small Remote Armor Repairer II x3", "1MN Afterburner II", "Cap Recharger II",
    "Small Armor Repairer II", "Damage Control II", "Multispectrum Coating II",
    "Capacitor Power Relay II x2", "Small Capacitor Control Circuit II x2"],
  drones: ["Hobgoblin II x1"],
});
author(ALL, "police", "escort (logistics)", "specialist", "Guardian", "elite", {
  modules: ["Large Remote Armor Repairer II x4", "Large Remote Capacitor Transmitter II x2",
    "10MN Afterburner II", "Cap Recharger II", "1600mm Steel Plates II", "Damage Control II",
    "Multispectrum Coating II", "Co-Processor II", "Reactor Control Unit II",
    "Medium Ancillary Current Router II x2"],
  drones: ["Hobgoblin II x5"],
});

// Blood Raiders use lasers, armor, webs and capacitor theft. Per LU Fits,
// the matrix's all-raider cell uses a roamer fit; salvage is a separate job.
const CRUOR_ENTRY = {
  modules: ["Small Focused Pulse Laser I x2", "Small Energy Nosferatu I x2",
    "1MN Afterburner I", "Warp Scrambler I", "Stasis Webifier I", "Small Armor Repairer I",
    "Damage Control I", "Multispectrum Coating I", "Heat Sink I", "Small Capacitor Control Circuit I x3"],
  charges: { "Small Focused Pulse Laser I": "Multifrequency S x1" },
  drones: ["Hobgoblin I x2"],
};
const COERCER_NAVY_COMPETENT = {
  modules: ["Dual Light Pulse Laser I x6", "Small Energy Nosferatu I", "1MN Afterburner I",
    "Cap Recharger I", "Small Armor Repairer II", "Damage Control II", "Heat Sink I",
    "Capacitor Power Relay I", "Small Capacitor Control Circuit I x3"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
};
const ASHIMMU_COMPETENT = {
  modules: ["Heavy Pulse Laser I x3", "Medium Energy Nosferatu I x2", "10MN Afterburner I",
    "Stasis Webifier I", "Cap Recharger I x2", "Medium Armor Repairer I", "Damage Control II",
    "Multispectrum Energized Membrane I", "Heat Sink I x2", "Capacitor Power Relay II",
    "Medium Capacitor Control Circuit I x3"],
  charges: { "Heavy Pulse Laser I": "Multifrequency M x1" },
  drones: ["Hammerhead I x5"],
};
const ASHIMMU_EXPERIENCED = {
  modules: ["Heavy Pulse Laser II x3", "Medium Energy Nosferatu II x2", "10MN Afterburner II",
    "Stasis Webifier II", "Cap Recharger II x2", "Medium Armor Repairer II", "Damage Control II",
    "Multispectrum Energized Membrane II", "Heat Sink II x2", "Capacitor Power Relay II",
    "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hammerhead II x5"],
};
const BHAALGORN_T2 = {
  modules: ["Mega Pulse Laser II x4", "Heavy Energy Nosferatu II x2",
    "100MN Afterburner II", "Warp Scrambler II", "Stasis Webifier II", "Cap Recharger II x2",
    "Large Armor Repairer II", "Damage Control II", "Multispectrum Energized Membrane II",
    "Multispectrum Coating II", "Heat Sink II x2", "Capacitor Power Relay II", "Large Trimark Armor Pump II x2"],
  charges: { "Mega Pulse Laser II": "Conflagration L x1" },
  drones: ["Ogre II x4", "Hobgoblin II x5"],
};
author(BLOOD, "police", "anti_pirate_response", "entry", "Cruor", "civilian", CRUOR_ENTRY);
author(PIRATES, "police", "anti_pirate_response", "competent", "Coercer Navy Issue", "elite", COERCER_NAVY_COMPETENT);
author(BLOOD, "police", "anti_pirate_response", "experienced", "Ashimmu", "elite", ASHIMMU_EXPERIENCED);
author(BLOOD, "police", "ratter_security_patrol", "entry", "Cruor", "civilian", CRUOR_ENTRY);
author(BLOOD, "police", "ratter_security_patrol", "competent", "Ashimmu", "veteran", ASHIMMU_COMPETENT);
author(BLOOD, "police", "ratter_security_patrol", "specialist", "Bhaalgorn", "elite", BHAALGORN_T2);
author(BLOOD, "police", "heavy_response", "experienced", "Bhaalgorn", "elite", BHAALGORN_T2);
reuse(BLOOD, "highsec_pirate", "all raider subprofiles", "entry", "Cruor", "package_pirate_blood_roamer_entry");
author(BLOOD, "highsec_pirate", "all raider subprofiles", "competent", "Coercer Navy Issue", "elite", {
  modules: ["Dual Light Pulse Laser I x6", "Small Energy Nosferatu I", "1MN Afterburner I", "Warp Scrambler I",
    "Small Armor Repairer II", "Damage Control II", "Heat Sink I", "Capacitor Power Relay I",
    "Small Capacitor Control Circuit I x3"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
});
author(BLOOD, "highsec_pirate", "all raider subprofiles", "experienced", "Ashimmu", "elite", {
  modules: ["Heavy Pulse Laser II x3", "Medium Energy Nosferatu II", "Medium Energy Neutralizer II", "10MN Afterburner II",
    "Warp Scrambler II", "Stasis Webifier II", "Cap Recharger II", "Medium Armor Repairer II",
    "Damage Control II", "Multispectrum Energized Membrane II", "Heat Sink II x2",
    "Capacitor Power Relay II", "Medium Capacitor Control Circuit II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hammerhead II x5"],
});
author(BLOOD, "highsec_pirate", "all raider subprofiles", "specialist", "Bhaalgorn", "elite", BHAALGORN_T2);

// Sansha ships retain their laser/shield/afterburner character. The pirate
// corvette has no racial hull prerequisite in the SDE; no skills are added.
const PHANTASM_T2 = {
  modules: ["Heavy Pulse Laser II x3", "Medium Energy Nosferatu II", "10MN Afterburner II",
    "Large Shield Extender II x2", "Multispectrum Shield Hardener II", "EM Shield Amplifier II",
    "Warp Scrambler II", "Damage Control II", "Heat Sink II x2", "Power Diagnostic System II",
    "Tracking Enhancer II", "Medium Core Defense Field Extender II x2"],
  charges: { "Heavy Pulse Laser II": "Conflagration M x1" },
  drones: ["Hobgoblin II x3"],
};
const NIGHTMARE_T2 = {
  modules: ["Mega Pulse Laser II x4", "Heavy Energy Nosferatu II x2", "100MN Afterburner II",
    "Large Shield Extender II x2", "Multispectrum Shield Hardener II", "EM Shield Amplifier II",
    "Large Cap Battery II", "Cap Recharger II", "Damage Control II", "Heat Sink II x3",
    "Power Diagnostic System II x2", "Large Core Defense Field Extender II x2"],
  charges: { "Mega Pulse Laser II": "Conflagration L x1" },
  drones: ["Hammerhead II x5"],
};
author(SANSHA, "police", "anti_pirate_response", "entry", "Immolator", "civilian", {
  modules: ["Dual Light Pulse Laser I", "Small Energy Nosferatu I", "1MN Afterburner I",
    "Small Shield Extender I", "Stasis Webifier I", "Damage Control I", "Heat Sink I"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
});
author(SANSHA, "police", "anti_pirate_response", "experienced", "Phantasm", "elite", PHANTASM_T2);
author(SANSHA, "police", "ratter_security_patrol", "entry", "Succubus", "civilian", {
  modules: ["Small Focused Pulse Laser I x2", "Small Energy Nosferatu I", "1MN Afterburner I",
    "Small Shield Extender I", "Warp Scrambler I", "Stasis Webifier I", "Damage Control I",
    "Heat Sink I", "Power Diagnostic System I", "Small Core Defense Field Extender I x3"],
  charges: { "Small Focused Pulse Laser I": "Multifrequency S x1" },
});
author(SANSHA, "police", "ratter_security_patrol", "competent", "Phantasm", "veteran", {
  modules: ["Heavy Pulse Laser I x3", "Medium Energy Nosferatu I", "10MN Afterburner I",
    "Large Shield Extender I x2", "Multispectrum Shield Hardener I", "EM Shield Amplifier I",
    "Cap Recharger I", "Damage Control II", "Heat Sink I x2", "Power Diagnostic System II",
    "Tracking Enhancer I", "Medium Core Defense Field Extender I x3"],
  charges: { "Heavy Pulse Laser I": "Multifrequency M x1" },
  drones: ["Hobgoblin I x3"],
});
author(SANSHA, "police", "ratter_security_patrol", "specialist", "Nightmare", "elite", NIGHTMARE_T2);
author(SANSHA, "police", "heavy_response", "experienced", "Nightmare", "elite", NIGHTMARE_T2);
reuse(SANSHA, "highsec_pirate", "all raider subprofiles", "entry", "Succubus", "package_pirate_sansha_roamer_entry");
author(SANSHA, "highsec_pirate", "all raider subprofiles", "competent", "Dragoon Navy Issue", "elite", {
  modules: ["Dual Light Pulse Laser I x3", "Small Energy Nosferatu I x2", "1MN Afterburner I",
    "Warp Scrambler I", "Stasis Webifier I", "Small Armor Repairer II", "Damage Control II",
    "Drone Damage Amplifier I", "Heat Sink I", "Small Capacitor Control Circuit I x3"],
  charges: { "Dual Light Pulse Laser I": "Multifrequency S x1" },
  drones: ["Hobgoblin I x5"],
});
// Existing experienced roamers carry T1 drones and specialist roamers T1 rigs;
// neither meets Q15 unchanged, so these use authored replacements.
author(SANSHA, "highsec_pirate", "all raider subprofiles", "experienced", "Phantasm", "elite", PHANTASM_T2);
author(SANSHA, "highsec_pirate", "all raider subprofiles", "specialist", "Nightmare", "elite", NIGHTMARE_T2);

// Fixed competent utility jobs: working salvage gear and a bulk market hold.
author(ALL, "salvager", "", "competent", "Coercer", "elite", {
  modules: ["Salvager I x4", "Small Tractor Beam I x2", "1MN Afterburner I", "Cap Recharger I",
    "Small Armor Repairer II", "Damage Control II", "Expanded Cargohold I", "Small Salvage Tackle I x3"],
});
author(ALL, "market_operator", "", "competent", "Bestower", "elite", {
  modules: ["10MN Afterburner I", "Medium Shield Extender I", "EM Shield Amplifier I",
    "Expanded Cargohold II x2", "Expanded Cargohold I x4", "Medium Cargohold Optimization I x3"],
});

// The approved manufacturer cell is tier=any and retains its existing policy.
const manufacturer = require("../../../../_secondary/manufacturerTransport/policy")
  .buildDoctrines(defineDoctrine).find(doctrine => doctrine.hullName === "Magnate");
if (!manufacturer) throw new Error("LORE_AMARR_MANUFACTURER_MISSING");
record(ALL, "manufacturer", "", "any", "Magnate", manufacturer, true);

Object.freeze(cells);
Object.freeze(doctrines);
function getAmarrLoreCells() { return cells.slice(); }
function getAmarrLoreDoctrines() { return doctrines.slice(); }
module.exports = { getAmarrLoreCells, getAmarrLoreDoctrines };
