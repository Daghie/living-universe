"use strict";

// The ladders a corp flew before Dynamic Corp (v0.3.2's playerCorpCareers),
// written once into every corp that already has members on the first start of
// this version. Without them an existing corp has no ladder until the CEO
// saves "[Auto Corp]" fits and plans: miners and explorers idle, recruits get
// no skills or hull and ops field nobody.
//
// They go in as the corp's own saved fittings and skill plans, under the names
// the ladders read (lib/careers/occupations), so the CEO sees and edits them
// like any other. Each step's plan holds every skill the old rung trained
// toward, since a member with plans trains only what the plans list. Old
// haulers are industrialists now, so the Badger, Bustard and Charon are the
// Hauler steps and the old skill rungs are the Industrial plans.
//
// Which corps get them is decided once per world, on the first start, and
// stamped before any is written; each corp is then marked done once every
// step is in. A corp with a refusal (the corp's fitting or plan limit), or a
// start cut short, is tried again on the next start, and a step that already
// has a plan or a fit is left alone, so nothing is written twice. A corp
// founded later, or a CEO who deletes these, gets nothing back.

const { stepName } = require("./occupations");

const STAMP_PATH = "/legacyLadders";
// The careers data shape this stamp marks: ladders from saved fits and plans.
const SCHEMA_VERSION = 1;
const DESCRIPTION = "The ladder this corp flew before Dynamic Corp, kept for you. Edit or replace it freely.";
// Raw ITEM_FLAGS cargo: a fit's charges travel there.
const FLAG_CARGO = 5;

// v0.3.2's LADDER_SPECS, by the occupation keys they are stored under now.
const LEGACY_STEPS = Object.freeze({
  miner: [
    { hull: "Venture", modules: ["Miner I x2"] },
    { hull: "Retriever", modules: ["Strip Miner I x2"] },
    { hull: "Covetor", modules: ["Strip Miner I x2"], pilotSkills: { extra: { "Mining Barge": 5 } } },
    { hull: "Hulk", modules: ["Strip Miner I x2"] },
  ],
  hauler: [
    { hull: "Badger", modules: ["Expanded Cargohold I x2"] },
    { hull: "Bustard", modules: ["Expanded Cargohold I x2"] },
    { hull: "Charon", modules: [] },
  ],
  combat: [
    { hull: "Merlin", modules: ["Light Neutron Blaster I x3"], charges: { "Light Neutron Blaster I": "Antimatter Charge S x100" } },
    { hull: "Cormorant", modules: ["Light Neutron Blaster I x7"], charges: { "Light Neutron Blaster I": "Antimatter Charge S x100" } },
    { hull: "Caracal", modules: ["Heavy Missile Launcher I x5"], charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x50" } },
    { hull: "Drake", modules: ["Heavy Missile Launcher I x6"], charges: { "Heavy Missile Launcher I": "Scourge Heavy Missile x50" } },
    { hull: "Raven", modules: ["Cruise Missile Launcher I x6"], charges: { "Cruise Missile Launcher I": "Scourge Cruise Missile x50" } },
  ],
  logistics: [
    { hull: "Bantam", fleetRole: "logi", modules: ["Small Remote Shield Booster I x3"] },
    { hull: "Osprey", fleetRole: "logi", modules: ["Medium Remote Shield Booster I x4"] },
  ],
  explorer: [
    { hull: "Heron", modules: ["Core Probe Launcher I", "Data Analyzer I", "Relic Analyzer I"] },
    { hull: "Buzzard", equipmentBand: "veteran", modules: ["Core Probe Launcher I", "Covert Ops Cloaking Device II", "Data Analyzer I", "Relic Analyzer I"] },
  ],
  industrialist: [
    { skills: { Industry: 3, "Mass Production": 1 } },
    { skills: { Industry: 5, "Mass Production": 4, "Advanced Industry": 3 } },
    { skills: { Industry: 5, "Mass Production": 5, "Advanced Industry": 5, "Advanced Mass Production": 4 } },
  ],
});

// The doctrine role v0.3.2 authored each ladder with.
const LEGACY_ROLES = Object.freeze({ miner: "miner", hauler: "hauler", combat: "combat", logistics: "escort", explorer: "salvager" });

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// deps: {
//   doctrine: { defineDoctrine, derivePilotSkills, itemTypeIDByName }   (the ladders' own)
//   saveFitting(corporationID, { name, description, shipTypeID, fitData }) -> { success }
//   slotFlagFor(shipTypeID, fitted: [{ typeID, flagID }], typeID) -> flagID | null
//   fits: { stepFits, forget }                    (lib/careers/autoCorpFits)
//   plans?: { stepPlan, forget }                  (lib/careers/corpSkillPlans)
//   createCorpPlan?(corporationID, { name, description, requirements })   (raw; throws on refusal)
//   repo: { read(path) -> value|null, write(path, value) }
//   durable?() -> { success }   the fittings and plan tables flushed to disk
//   now?, log?
// }
function createLegacyLadders(deps = {}) {
  for (const name of ["saveFitting", "slotFlagFor"]) {
    if (typeof deps[name] !== "function") throw new TypeError(`createLegacyLadders requires ${name}`);
  }
  if (!deps.doctrine || !deps.fits || !deps.repo) throw new TypeError("createLegacyLadders requires doctrine, fits and repo");
  const { doctrine, fits, repo } = deps;
  const plans = deps.plans && typeof deps.createCorpPlan === "function" ? deps.plans : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const durable = typeof deps.durable === "function" ? deps.durable : () => ({ success: true });

  // Every step as { key, step, requirements: [[typeID, level]], fit: { shipTypeID, fitData } | null },
  // the requirements derived as v0.3.2 derived them.
  function legacySteps() {
    const out = [];
    for (const [key, specs] of Object.entries(LEGACY_STEPS)) {
      specs.forEach((spec, index) => {
        const step = index + 1;
        if (spec.skills) {
          const typeIDs = Object.keys(spec.skills).map((name) => doctrine.itemTypeIDByName(name, `${key} ${step}`));
          const skills = doctrine.derivePilotSkills(typeIDs, { common: false, levelFloor: 1, extraSkills: spec.skills });
          out.push({ key, step, requirements: skills.map((entry) => [entry.typeID, entry.level]), fit: null });
          return;
        }
        const defined = doctrine.defineDoctrine({
          doctrineID: `player_corp_legacy_${key}_${step}`,
          role: LEGACY_ROLES[key],
          equipmentBand: spec.equipmentBand || "standard",
          hull: spec.hull,
          modules: spec.modules,
          ...(spec.charges ? { charges: spec.charges } : {}),
          ...(spec.fleetRole ? { fleetRole: spec.fleetRole } : {}),
          ...(spec.pilotSkills ? { pilotSkills: spec.pilotSkills } : {}),
        });
        const shipTypeID = toPositiveInt(defined.shipTypeID, 0);
        if (!shipTypeID) throw new Error(`${spec.hull} is not a known ship`);
        out.push({
          key, step,
          requirements: (defined.pilotSkills || []).map((entry) => [entry.typeID, entry.level]),
          fit: { shipTypeID, fitData: fitDataOf(shipTypeID, defined) },
        });
      });
    }
    return out;
  }

  // [[typeID, flagID, quantity]]: one module per slot, the charges in cargo
  // (per module times the modules that load them, as the client saves a fit).
  function fitDataOf(shipTypeID, defined) {
    const fitted = [];
    for (const module of defined.modules || []) {
      for (let count = 0; count < module.quantity; count += 1) {
        const flagID = toPositiveInt(deps.slotFlagFor(shipTypeID, fitted, module.typeID), 0);
        if (!flagID) throw new Error(`${defined.hullName || shipTypeID} has no free slot for ${module.name || module.typeID}`);
        fitted.push({ typeID: module.typeID, flagID });
      }
    }
    const fitData = fitted.map((entry) => [entry.typeID, entry.flagID, 1]);
    for (const charge of defined.charges || []) {
      const loaders = fitted.filter((entry) => (charge.moduleTypeIDs || []).includes(entry.typeID)).length;
      const quantity = toPositiveInt(charge.quantityPerModule, 0) * loaders;
      if (quantity > 0) fitData.push([charge.typeID, FLAG_CARGO, quantity]);
    }
    return fitData;
  }

  function hasFit(corporationID, key, step) {
    return fits.stepFits(corporationID).some((entry) => entry.parsed && entry.parsed.key === key && entry.parsed.step === step);
  }

  // Writes one corp's missing steps: { created, skipped, failed }.
  function seedCorp(corporationID, steps) {
    const corpID = toPositiveInt(corporationID, 0);
    const created = [];
    const skipped = [];
    const failed = [];
    fits.forget(corpID);
    if (plans) plans.forget(corpID);
    for (const entry of steps) {
      const name = stepName(entry.key, entry.step);
      if (plans) {
        if (plans.stepPlan(corpID, entry.key, entry.step)) skipped.push(`plan ${name}`);
        else {
          try {
            const result = deps.createCorpPlan(corpID, { name, description: DESCRIPTION, requirements: entry.requirements });
            if (result && result.success === false) failed.push(`plan ${name} (${result.errorMsg || "refused"})`);
            else created.push(`plan ${name}`);
          } catch (error) {
            failed.push(`plan ${name} (${error.message})`);
          }
        }
      }
      if (!entry.fit) continue;
      if (hasFit(corpID, entry.key, entry.step)) {
        skipped.push(`fit ${name}`);
        continue;
      }
      const result = deps.saveFitting(corpID, { name, description: DESCRIPTION, ...entry.fit });
      if (result && result.success === true) created.push(`fit ${name}`);
      else failed.push(`fit ${name} (${(result && result.errorMsg) || "refused"})`);
    }
    fits.forget(corpID);
    if (plans) plans.forget(corpID);
    return { created, skipped, failed };
  }

  // The corps listed are read only on the first start, when the stamp is
  // made; after that, the corps still pending are seeded. Returns the stamp,
  // or null when no corp is pending.
  function seedExisting(corporationIDs) {
    let stamp = repo.read(STAMP_PATH);
    if (!stamp) {
      const ids = [...new Set((corporationIDs || []).map((id) => toPositiveInt(id, 0)).filter(Boolean))].sort((a, b) => a - b);
      stamp = { schemaVersion: SCHEMA_VERSION, atMs: now(), corps: Object.fromEntries(ids.map((id) => [id, { done: false }])) };
      repo.write(STAMP_PATH, stamp);
    }
    const pending = Object.keys(stamp.corps || {}).filter((id) => !(stamp.corps[id] && stamp.corps[id].done));
    if (pending.length === 0) return null;
    const steps = legacySteps();
    for (const id of pending) {
      const corpID = toPositiveInt(id, 0);
      const result = seedCorp(corpID, steps);
      // The fits and plans live in other tables than this stamp: on disk
      // first, or a kill could keep "done" and lose them (never seeded again).
      if (result.failed.length === 0) {
        let fenced;
        try { fenced = durable(); } catch (error) { fenced = { success: false, errorMsg: error.message }; }
        if (!fenced || fenced.success !== true) result.failed.push(`not on disk (${(fenced && fenced.errorMsg) || "flush failed"})`);
      }
      const done = result.failed.length === 0;
      stamp = { ...stamp, corps: { ...stamp.corps, [id]: {
        done, atMs: now(), written: result.created.length, kept: result.skipped.length, ...(done ? {} : { refused: result.failed }),
      } } };
      repo.write(STAMP_PATH, stamp);
      if (!log) continue;
      if (done) log.info(`[careers] corp=${corpID} seeded ${result.created.length} legacy steps (${result.skipped.length} already there)`);
      else log.warn(`[careers] corp=${corpID} seeded ${result.created.length} legacy steps; refused: ${result.failed.join(", ")}; trying again next start`);
    }
    return stamp;
  }

  return Object.freeze({ legacySteps, seedCorp, seedExisting });
}

module.exports = { LEGACY_STEPS, SCHEMA_VERSION, STAMP_PATH, createLegacyLadders };
