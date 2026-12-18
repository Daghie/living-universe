"use strict";

// Editable examples, not a race policy or an end-game doctrine. One fit per
// occupation/step avoids making every pilot train multiple racial variants.
// Names resolve against this install's reference data; no saved-world IDs ship.
const { MAGIC_14, parseStepName, stepName } = require("./occupations");

const EXAMPLE_DESCRIPTION = "Editable T1 starter example. Change, extend or replace it in Corporation Fittings and Skill Plans.";
const INDUSTRIAL_MODULES = [
  "10MN Afterburner I", "Medium Shield Extender I x2", "EM Shield Amplifier I", "Medium Cap Battery I",
  "Damage Control I", "Expanded Cargohold I x3", "Inertial Stabilizers I", "Medium Cargohold Optimization I x3",
];
const STARTER_STEPS = [
  { key: "miner", hull: "Pioneer", modules: ["Miner I x3", "1MN Afterburner I", "Mining Survey Chipset I", "Medium Shield Extender I", "Mining Laser Upgrade I x2", "Small Core Defense Field Extender I x3"],
    drones: ["Mining Drone I", "Acolyte I"],
    skills: { "Mining Destroyer": 2, "Mining Upgrades": 2, "Mining Drone Operation": 2, "Mining Precision": 2, Drones: 2, "Light Drone Operation": 2, Afterburner: 2 } },
  { key: "combat", hull: "Thrasher", modules: ["150mm Light AutoCannon I x7", "1MN Afterburner I", "Medium Shield Extender I", "EM Shield Amplifier I", "Damage Control I", "Gyrostabilizer I", "Small Core Defense Field Extender I x3"],
    cargo: [["EMP S", 3500], ["Fusion S", 1750], ["Phased Plasma S", 1750]],
    skills: { "Minmatar Destroyer": 2, "Small Projectile Turret": 3, Gunnery: 3, "Weapon Upgrades": 2, "Rapid Firing": 2, "Motion Prediction": 2, Sharpshooter: 2, "Shield Upgrades": 2, Afterburner: 2 } },
  // Pt2 E: the Fleet Op Tackle and Scout ladders (secondary combat careers), step 1 examples; the CEO extends them.
  { key: "tackle", since: 2, hull: "Rifter", modules: ["150mm Light AutoCannon I x3", "Warp Scrambler I", "Stasis Webifier I", "1MN Afterburner I", "Damage Control I", "Gyrostabilizer I", "Small Core Defense Field Extender I x2"],
    cargo: [["EMP S", 1500], ["Fusion S", 750]],
    skills: { "Minmatar Frigate": 2, "Propulsion Jamming": 2, "Small Projectile Turret": 2, Gunnery: 2, Afterburner: 2 } },
  { key: "scout", since: 2, hull: "Merlin", modules: ["125mm Railgun I x3", "1MN Afterburner I", "Small Shield Extender I", "Sensor Booster I", "Nanofiber Internal Structure I", "Inertial Stabilizers I", "Small Gravity Capacitor Upgrade I x2"],
    skills: { "Caldari Frigate": 2, "Small Hybrid Turret": 2, Gunnery: 2, Navigation: 3, Afterburner: 2 } },
  { key: "logistics", hull: "Scythe", modules: ["Medium Remote Shield Booster I x3", "10MN Afterburner I", "Medium Cap Battery I", "Cap Recharger I x3", "Damage Control I", "Capacitor Power Relay I x4", "Medium Capacitor Control Circuit I x3"],
    skills: { "Minmatar Cruiser": 2, "Shield Emission Systems": 3, "Energy Grid Upgrades": 2, Afterburner: 2 } },
  { key: "explorer", hull: "Heron", modules: ["Core Probe Launcher I", "1MN Afterburner I", "Data Analyzer I", "Relic Analyzer I", "Scan Rangefinding Array I", "Small Shield Extender I", "Nanofiber Internal Structure I", "Inertial Stabilizers I", "Small Gravity Capacitor Upgrade I x2"],
    cargo: [["Core Scanner Probe I", 16]], drones: ["Hobgoblin I"],
    skills: { "Caldari Frigate": 2, Astrometrics: 3, Hacking: 2, Archaeology: 2, "Light Drone Operation": 2, Afterburner: 2 } },
  { key: "industrialist", hull: "Nereus", modules: INDUSTRIAL_MODULES,
    // The active starter fleet's T1 manufacturing recipes also need rigging.
    skills: { "Gallente Hauler": 2, Industry: 3, "Mass Production": 2, Reprocessing: 3, "Jury Rigging": 3, "Shield Rigging": 1, "Astronautics Rigging": 1, "Armor Rigging": 1, Afterburner: 2 } },
  { key: "salvage", hull: "Catalyst", modules: ["Salvager I x3", "Small Tractor Beam I x2", "1MN Afterburner I", "Small Cap Battery I", "Damage Control I", "Capacitor Power Relay I x2", "Small Salvage Tackle I", "Small Capacitor Control Circuit I x2"],
    skills: { "Gallente Destroyer": 2, Salvaging: 3, Afterburner: 2 } },
  { key: "hauler", hull: "Badger", modules: ["10MN Afterburner I", "Medium Shield Extender I x2", "EM Shield Amplifier I", "Thermal Shield Amplifier I", "Medium Cap Battery I", "Damage Control I", "Expanded Cargohold I x3", "Medium Cargohold Optimization I x3"],
    skills: { "Caldari Hauler": 2, "Shield Upgrades": 2, Afterburner: 2 } },
  { key: "trader", hull: "Nereus", modules: INDUSTRIAL_MODULES,
    skills: { "Gallente Hauler": 2, Trade: 3, Retail: 2, Marketing: 2, "Broker Relations": 2, Afterburner: 2 } },
  { key: "scientist", hull: "Nereus", modules: INDUSTRIAL_MODULES,
    skills: { "Gallente Hauler": 2, Science: 4, Research: 3, Metallurgy: 2, "Laboratory Operation": 2, Afterburner: 2 } },
  { key: "miningCommand", hull: "Porpoise", modules: ["Mining Foreman Burst I", "Shield Command Burst I", "Small Tractor Beam I x2", "10MN Afterburner I", "Large Shield Extender I", "Multispectrum Shield Hardener I", "Medium Cap Battery I", "Damage Control I", "Power Diagnostic System I", "Medium Capacitor Control Circuit I x3"],
    // Different burst types let the saved-fit reader assign each its own charge.
    cargo: [["Mining Laser Optimization Charge", 100], ["Shield Harmonizing Charge", 100]], drones: ["Hobgoblin I", "Mining Drone I"],
    skills: { "Industrial Command Ships": 1, "Mining Foreman": 5, "Mining Director": 1, "Shield Command": 1, Afterburner: 2 } },
];

// Version of the example set: 2 added the Tackle and Scout steps (Pt2 E). A corp that has the version-1 marker is
// topped up with only the steps newer than it (seed(corporationID, { sinceVersion })), so deleted examples stay deleted.
const DEFAULTS_VERSION = 2;
const stepVersion = (key) => Number((STARTER_STEPS.find((spec) => spec.key === key) || {}).since) || 1;

function quantified(text) {
  const match = String(text).match(/^(.*?)\s+x(\d+)$/);
  return match ? [match[1], Number(match[2])] : [text, 1];
}

function matchesStep(name, key) {
  const parsed = parseStepName(name);
  return parsed && parsed.key === key && parsed.step === 1;
}

// Dependencies are the composition root's existing engine adapters. The only
// cache is this factory's derived template pack: one fixed set, until restart.
// Per-corporation records and the CEO's edits never enter that cache.
function createStarterExamples(deps) {
  const { doctrine, training, fits, getOwnerFittings, saveFitting, listCorpPlans, createCorpPlan, slotFlagFor } = deps;
  const durable = deps.durable || (() => ({ success: true }));
  let templates = null;

  function orderedRequirements(typeIDs, extraSkills = {}) {
    let required = doctrine.derivePilotSkills(typeIDs, { common: false, levelFloor: 1, extraSkills });
    if (!required.length) required = doctrine.derivePilotSkills([], { common: false, levelFloor: 1, extraSkills: Object.fromEntries(MAGIC_14.map((name) => [name, 1])) });
    const expanded = training.expandTargets(required);
    const sequence = training.buildPlan({}, [...expanded].map(([typeID, level]) => ({ typeID, level })));
    const completed = new Map(sequence.map((entry) => [entry.typeID, entry.level]));
    for (const [typeID, level] of expanded) {
      if ((completed.get(typeID) || 0) < level) throw new Error(`starter skill ${typeID} could not be ordered`);
    }
    if (!sequence.length || sequence.length > 150) throw new Error("starter skill plan is empty or exceeds 150 entries");
    return sequence.map((entry) => [entry.typeID, entry.level]);
  }

  function buildTemplates() {
    if (templates) return structuredClone(templates);
    const records = [{ key: "all", name: stepName("all", 1), fit: null,
      description: `${EXAMPLE_DESCRIPTION} Shared foundation: Magic 14 III, trained before the occupation plan.`,
      requirements: orderedRequirements([], Object.fromEntries(MAGIC_14.map((name) => [name, 3]))) }];
    for (const spec of STARTER_STEPS) {
      const shipTypeID = doctrine.itemTypeIDByName(spec.hull, "starter hull");
      const fitted = [];
      for (const line of spec.modules) {
        const [name, count] = quantified(line);
        const typeID = doctrine.itemTypeIDByName(name, "starter module");
        for (let n = 0; n < count; n += 1) {
          const flagID = slotFlagFor(shipTypeID, fitted, typeID);
          if (!(flagID > 0)) throw new Error(`${spec.hull} has no slot for ${name}`);
          fitted.push({ typeID, flagID });
        }
      }
      const fitData = fitted.map(({ typeID, flagID }) => [typeID, flagID, 1]);
      for (const [name, count] of spec.cargo || []) fitData.push([doctrine.itemTypeIDByName(name, "starter cargo"), 5, count]);
      for (const line of spec.drones || []) {
        const [name, count] = quantified(line);
        fitData.push([doctrine.itemTypeIDByName(name, "starter drone"), 87, count]);
      }
      const name = stepName(spec.key, 1);
      const description = `${EXAMPLE_DESCRIPTION} ${spec.hull}. Train [Auto Corp] All 1 first.` +
        (spec.key === "miningCommand" ? " Optional template: Mining Logistics is not flown yet; the Porpoise still needs its normal hull prerequisites." : "");
      records.push({ key: spec.key, name, description, requirements: orderedRequirements([shipTypeID, ...fitData.map(([typeID]) => typeID)], spec.skills),
        fit: { name, description, shipTypeID, fitData } });
    }
    templates = records;
    return structuredClone(templates);
  }

  // The caller owns the once-per-corp marker. Refused writes/flushes leave it
  // unset, so another startup retries only missing entries without duplicates.
  function seed(corporationID, { sinceVersion = 0 } = {}) {
    const records = buildTemplates() // Resolve everything before the first write.
      .filter((record) => !sinceVersion || (record.key !== "all" && stepVersion(record.key) > sinceVersion));
    const created = [];
    const skipped = [];
    const failed = [];
    fits.forget(corporationID);
    let existingFits = Object.values(getOwnerFittings(corporationID) || {});
    for (const record of records.filter((entry) => entry.fit)) {
      if (existingFits.some((fit) => matchesStep(fit.name, record.key))) { skipped.push(`fit ${record.name}`); continue; }
      try {
        const result = saveFitting(corporationID, record.fit);
        if (!result || result.success !== true) throw new Error(result && result.errorMsg || "refused");
        created.push(`fit ${record.name}`);
      } catch (error) { failed.push({ name: `fit ${record.name}`, errorMsg: error.message }); }
    }
    fits.forget(corporationID);
    existingFits = Object.values(getOwnerFittings(corporationID) || {});
    const existingPlans = listCorpPlans(corporationID) || [];
    for (const record of records) {
      if (existingPlans.some((plan) => matchesStep(plan.name, record.key))) { skipped.push(`plan ${record.name}`); continue; }
      // A CEO may have saved a different hull before first opening LU Corp.
      // Derive its own requirements, never train it into the example's race.
      let requirements = record.requirements;
      let description = record.description;
      const actual = record.fit && existingFits.find((fit) => matchesStep(fit.name, record.key));
      if (record.fit && !actual) continue; // Its fitting save failed; retry the pair later.
      if (actual && (actual.shipTypeID !== record.fit.shipTypeID || JSON.stringify(actual.fitData.slice().sort()) !== JSON.stringify(record.fit.fitData.slice().sort()))) {
        const described = fits.describe(corporationID, actual.fittingID);
        if (!described || described.problems.length) { failed.push({ name: `plan ${record.name}`, errorMsg: "existing fitting cannot be read" }); continue; }
        requirements = orderedRequirements([actual.shipTypeID, ...described.itemTypeIDs]);
        description = `${EXAMPLE_DESCRIPTION} Prerequisites for your existing fitting ${actual.name}; train [Auto Corp] All 1 first.`;
      }
      try {
        const result = createCorpPlan(corporationID, { name: record.name, description, requirements });
        if (result && result.success === false) throw new Error(result.errorMsg || "refused");
        created.push(`plan ${record.name}`);
      } catch (error) { failed.push({ name: `plan ${record.name}`, errorMsg: error.message }); }
    }
    if (!failed.length) {
      try {
        const result = durable();
        if (!result || result.success !== true) throw new Error(result && result.errorMsg || "flush failed");
      } catch (error) { failed.push({ name: "starter defaults", errorMsg: error.message }); }
    }
    return { created, skipped, failed, defaultsVersion: DEFAULTS_VERSION };
  }

  return Object.freeze({ buildTemplates, seed });
}

// The seedExamples dep for createCorpSkillPlans: must forward the options ({ sinceVersion }) or a v1 top-up
// becomes a full re-seed and deleted examples come back.
function seedExamplesFor(starters) {
  return (corporationID, options) => starters.seed(corporationID, options);
}

module.exports = { STARTER_STEPS, createStarterExamples, seedExamplesFor };
