"use strict";

// Career ladders per corporation, read from the corp's own saved skill plans
// and fits (spec: "Ladders from saved skill plans and fits", agreed
// 2026-11-09). No ladder is written in code: step N of an occupation
// is the plan "[Auto Corp] <Occupation> <N>" and the fit "[Auto Corp]
// <Occupation> <N>" (lib/careers/occupations), and a corp's ladder is rebuilt
// whenever those change.
//
// A rung (one step):
//   { index, step, rungID, key, label, hullTypeID, hullName, doctrineID,
//     requirements, modules, charges, fit: { fittingID, name } | null,
//     inheritedFit, closed: null | { reason, detail } }
// requirements: every skill in "All 1..N" and "<Occupation> 1..N", plus what
// the step's hull and modules need. A step without a fit of its own flies the
// last fit below it (inheritedFit). A step with no fit at all, or a fit the
// doctrine authoring refuses, is closed: members still train toward it, but
// no member gets its hull, and the pilot list says why.
//
// Steps run from 1 without gaps: a missing step ends the ladder there, and
// the steps above it are reported (setup) for the CEO.
//
// Also here: the upgrade gate (a member only moves up to a hull the corp can
// supply; the step 1 planner fills it in), the member's training queue from
// the plans, and the warnings the LU Corp window shows the CEO.

const {
  CAREER_TITLES,
  MAGIC_14,
  OCCUPATIONS,
  PI_TRACK,
  SUB_OCCUPATIONS,
  doctrineFleetRoleOf,
  hasVariants,
  normalizeCareer,
  occupationOf,
  ownShipsSubOf,
  stepName,
} = require("./occupations");
const { createHash } = require("node:crypto");
const { createFitAdvice } = require("./fitAdvice");
const messages = require("./fitMessages");
const { FULLY_TRAINED_EXTRA } = require("./fittingSkills");

// Doctrine equipment bands, lowest first. A step's fit is the CEO's own, so
// it is authored in the lowest band that accepts it (luFleetCore's band
// policy limits T2 modules and rarity per band).
const EQUIPMENT_BANDS = Object.freeze(["standard", "veteran", "elite", "named"]);
// The skill level a doctrine is checked at: a fully trained pilot.
const FULLY_TRAINED = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A variant rung's id: "hauler_3_f123".
function variantRungID(key, step, fittingID) { return `${key}_${step}_f${fittingID}`; }

// How a hold is named in text.
const HOLD_WORDS = Object.freeze({
  generalMining: "mining hold", gas: "gas", mineral: "mineral", ice: "ice", ammo: "ammo",
  commandCenter: "command center", planetaryCommodities: "PI", infrastructure: "infrastructure", cargo: "cargo", fleetHangar: "fleet hangar",
});

// The fittingID a variant rung id names, or 0 ("hauler_3_f123" -> 123).
function variantFittingID(rungID) { const m = /_f(\d+)$/.exec(String(rungID || "")); return m ? Number(m[1]) : 0; }

// The step a variant rung id names, or 0 ("hauler_3_f123" -> 3).
function variantStep(rungID) { const m = /_(\d+)_f\d+$/.exec(String(rungID || "")); return m ? Number(m[1]) : 0; }

// What a Miner fit mines, in the window's words.
const MINE_ORDER = Object.freeze(["ore", "ice", "gas"]);
const MINE_WORDS = Object.freeze({ ore: "ore", ice: "ice", gas: "gas" });
function minesText(families) {
  return families.length ? `mines ${families.map((family) => MINE_WORDS[family] || family).join(", ")}` : "mines nothing";
}

// Rungs grouped by step, lowest first: [{ step, index, rungs }]. One rung per
// step without variants. A rung with no step counts as index + 1.
function stepsOf(rungs) {
  const byStep = new Map();
  for (const rung of Array.isArray(rungs) ? rungs : []) {
    if (!rung) continue;
    const step = Number(rung.step) || (Number(rung.index) + 1) || 0;
    if (!byStep.has(step)) byStep.set(step, { step, index: step - 1, rungs: [] });
    byStep.get(step).rungs.push(rung);
  }
  return [...byStep.values()].sort((a, b) => a.step - b.step);
}

// The first rung of the step at a 0-based step index: ladder[index] for a
// ladder with one rung per step, the step's first variant otherwise.
function rungOfStep(ladder, index) {
  const list = Array.isArray(ladder) ? ladder : [];
  const step = Math.trunc(Number(index)) + 1;
  return list.find((rung) => rung && (Number(rung.step) || (Number(rung.index) + 1)) === step) || null;
}

// The rung a hull stands for: the rung it was fitted for (hull.rungID on the
// same hull type), else the first rung on its hull type, else null. A hull
// refitted to another step on the same hull type carries that step's rungID.
function rungOfHull(ladder, hull) {
  const list = Array.isArray(ladder) ? ladder : [];
  const typeID = Number(hull && hull.typeID);
  if (hull && hull.rungID) {
    const own = list.find((rung) => rung && rung.rungID === hull.rungID && rung.hullTypeID === typeID);
    if (own) return own;
  }
  return list.find((rung) => rung && rung.hullTypeID === typeID) || null;
}

// The rungs of the first `count` steps (a ladder's slice(0, count) when
// every step has one rung).
function rungsUpToStep(ladder, count) {
  const top = Math.trunc(Number(count)) || 0;
  return (Array.isArray(ladder) ? ladder : []).filter((rung) => rung && (Number(rung.step) || (Number(rung.index) + 1)) <= top);
}

function normalizeRequirements(pilotSkills) {
  return (Array.isArray(pilotSkills) ? pilotSkills : [])
    .map((entry) => ({
      typeID: Math.trunc(Number(entry && entry.typeID) || 0),
      level: Math.max(1, Math.min(5, Math.trunc(Number(entry && entry.level) || 0))),
      name: String(entry && entry.name || ""),
    }))
    .filter((entry) => entry.typeID > 0)
    .sort((left, right) => left.typeID - right.typeID);
}

// deps: {
//   doctrineAuthoring: { defineDoctrine, derivePilotSkills, itemTypeIDByName, itemNameByTypeID }
//   fits: createAutoCorpFits(...)
//   plans: createCorpSkillPlans(...) | null
//   getCorporationRecord(corporationID)
//   isPlayerCharacter?(characterID) -> boolean   (a real capsuleer, not a member)
//   fitOnline?: createFitOnline(...)   (lib/careers/fitOnline; without it no
//                                       CPU/power grid check)
//   holdProfile?: createHoldProfile(...)   (lib/ships/holdProfile; without it
//                                           no hold text and no SAME_HOLDS note)
//   training?, log?
// }
function createCorpLadders(deps = {}) {
  const { doctrineAuthoring, fits } = deps;
  if (!doctrineAuthoring) throw new TypeError("createCorpLadders requires doctrineAuthoring");
  if (!fits) throw new TypeError("createCorpLadders requires fits");
  const plans = deps.plans || null;
  const getCorporationRecord = typeof deps.getCorporationRecord === "function" ? deps.getCorporationRecord : () => null;
  const isPlayerCharacter = typeof deps.isPlayerCharacter === "function" ? deps.isPlayerCharacter : () => true;
  const log = deps.log || null;
  // FULLY_TRAINED_EXTRA keeping only the names this registry knows: doctrine
  // authoring throws on an unknown skill name, which would close every rung.
  // Built on first use (the registry may not be ready at construction).
  let fullyTrainedExtra = null;
  function fullyTrainedExtraSkills() {
    if (fullyTrainedExtra) return fullyTrainedExtra;
    if (typeof doctrineAuthoring.itemTypeIDByName !== "function") return FULLY_TRAINED_EXTRA;
    const known = {};
    for (const [name, level] of Object.entries(FULLY_TRAINED_EXTRA)) {
      let typeID = 0;
      try { typeID = Math.trunc(Number(doctrineAuthoring.itemTypeIDByName(name, "fully trained skills")) || 0); } catch (_) { typeID = 0; }
      if (typeID > 0) known[name] = level;
      else if (log) log.warn(`[careers] skill "${name}" is not in the item registry; the fully-trained check leaves it out`);
    }
    fullyTrainedExtra = Object.freeze(known);
    return fullyTrainedExtra;
  }
  const fitOnline = deps.fitOnline && typeof deps.fitOnline.check === "function" ? deps.fitOnline : null;
  const holdProfile = deps.holdProfile && typeof deps.holdProfile.holdsOf === "function" ? deps.holdProfile : null;
  // ({ shipTypeID, modules }) -> Set of "ore" | "ice" | "gas" (lib/careers/miningCapability,
  // built in wiring); without it no mining text and no SAME_MINES note.
  const minesOf = typeof deps.minesOf === "function" ? deps.minesOf : null;
  // What a rung's fit mines, in MINE_ORDER; [] without minesOf, for an
  // inherited or closed fit, or on error.
  function minesOfRung(rung) {
    if (!minesOf || !rung || rung.inheritedFit || rung.closed || !rung.hullTypeID) return [];
    try {
      const found = minesOf({ shipTypeID: rung.hullTypeID, modules: rung.modules || [] }) || new Set();
      return MINE_ORDER.filter((family) => found.has(family));
    } catch (error) {
      if (log) log.warn(`[careers] what ${rung.rungID} mines: ${error.message}`);
      return [];
    }
  }
  // The holds of a hull for a pilot trained through the step (levels: typeID ->
  // level), [] without a profile or on error.
  function holdsOfHull(hullTypeID, levels = new Map()) {
    if (!holdProfile || !hullTypeID) return [];
    try {
      return holdProfile.holdsOf(hullTypeID, levels) || [];
    } catch (error) {
      if (log) log.warn(`[careers] holds of ${hullTypeID}: ${error.message}`);
      return [];
    }
  }
  // "mineral 50,000, ice 30,000, cargo 550"
  function holdsText(holds) {
    return holds.map((h) => `${HOLD_WORDS[h.key] || h.key} ${Math.round(Number(h.m3) || 0).toLocaleString("en-US")}`).join(", ");
  }
  // The fix advice for a fit that does not online (skills to add, modules to
  // swap), from the same eve.js sums.
  const advice = fitOnline ? createFitAdvice({
    fitOnline,
    itemTypeIDByName: (name) => doctrineAuthoring.itemTypeIDByName(name, "fit advice"),
    itemNameByTypeID: (typeID) => doctrineAuthoring.itemNameByTypeID(typeID),
    log: deps.log || null,
  }) : null;
  let training = deps.training || null;
  let upgradeGate = null;
  let available = null;
  // corporationID (0: no corp) -> { fingerprint, ladders, branches, doctrines, setup }
  const built = new Map();
  const seededThisRun = new Set();
  const changeListeners = new Set();

  function isAvailable() {
    if (available !== null) return available;
    try {
      available = toPositiveInt(doctrineAuthoring.itemTypeIDByName(MAGIC_14[MAGIC_14.length - 1], "ladder check"), 0) > 0;
    } catch (_) {
      available = false;
    }
    return available;
  }

  function skillName(typeID) {
    try {
      return doctrineAuthoring.itemNameByTypeID(typeID) || `Skill ${typeID}`;
    } catch (_) {
      return `Skill ${typeID}`;
    }
  }

  // Highest level per skill over several requirement lists.
  function mergeRequirements(...lists) {
    const levels = new Map();
    for (const list of lists) {
      for (const entry of list || []) {
        const typeID = toPositiveInt(entry && entry.typeID, 0);
        const level = Math.min(5, toPositiveInt(entry && entry.level, 0));
        if (!typeID || !level) continue;
        levels.set(typeID, Math.max(level, levels.get(typeID) || 0));
      }
    }
    return normalizeRequirements([...levels].map(([typeID, level]) => ({ typeID, level, name: skillName(typeID) })));
  }

  function fitRequirements(hullTypeID, itemTypeIDs = []) {
    return normalizeRequirements(doctrineAuthoring.derivePilotSkills(
      [hullTypeID, ...itemTypeIDs],
      { common: false, levelFloor: 1, extraSkills: {} },
    ));
  }

  function defineFitDoctrine(base) {
    let lastError = null;
    for (const equipmentBand of EQUIPMENT_BANDS) {
      try {
        return doctrineAuthoring.defineDoctrine({ ...base, equipmentBand });
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError || new Error("doctrine refused");
  }

  function stepLabel(key, step, label, hullName) {
    const occupation = occupationOf(key) || {};
    const base = `${occupation.word || key} ${step}`;
    if (label) return `${base} ${label}`;
    return hullName ? `${base} (${hullName})` : base;
  }

  // One step of an occupation.
  function buildRung({ corporationID, key, step, index, fitEntry, inherited, planRequirements, label, doctrines, branchID, rungID: rungIDOverride = null, variantOf = null }) {
    const occupation = occupationOf(key) || {};
    const rung = {
      index,
      step,
      rungID: rungIDOverride || `${key}_${step}`,
      key,
      ...(variantOf ? { variantOf } : {}),
      ...(branchID ? { branchID } : {}),
      label: stepLabel(key, step, label, null),
      hullTypeID: null,
      hullName: null,
      doctrineID: null,
      requirements: mergeRequirements(planRequirements),
      modules: [],
      charges: [],
      drones: [],
      fighters: [],
      cargo: [],
      fit: null,
      inheritedFit: false,
      fitRequirements: [],
      fitSlots: [],
      closed: null,
    };
    if (!fitEntry) {
      rung.closed = { reason: "NO_FIT", detail: stepName(key, step) };
      return rung;
    }
    const fit = fits.describe(corporationID, fitEntry.fittingID);
    if (!fit) {
      rung.closed = { reason: "NO_FIT", detail: stepName(key, step) };
      return rung;
    }
    rung.hullTypeID = toPositiveInt(fit.shipTypeID, 0) || null;
    rung.hullName = rung.hullTypeID ? doctrineAuthoring.itemNameByTypeID(rung.hullTypeID) || null : null;
    rung.label = stepLabel(key, step, label, rung.hullName);
    rung.fit = { fittingID: fit.fittingID, name: fit.name };
    rung.fitSlots = Array.isArray(fit.slots) ? fit.slots.map((entry) => [...entry]) : [];
    rung.inheritedFit = Boolean(inherited);
    if (!rung.hullTypeID || !rung.hullName) {
      if (log) log.warn(`[careers] ${fit.name}: unknown ship ${fit.shipTypeID}`);
      rung.closed = closedFit(messages.describeProblem(fit.name, "is for a ship this server doesn't know."));
      // Its skills were never read: null, not [], so flying it falls back to the plan's skills.
      rung.fitRequirements = null;
      return rung;
    }
    rung.fitRequirements = fitRequirements(rung.hullTypeID, fit.itemTypeIDs);
    rung.requirements = mergeRequirements(planRequirements, rung.fitRequirements);
    if (fit.problems.length > 0) {
      if (log) log.warn(`[careers] ${fit.name}: ${fit.problems.join("; ")}`);
      rung.closed = closedFit(messages.describeProblem(fit.name, "has an item this server doesn't know."));
      rung.closed.fix = "Open the fit in the Fitting window and save it again, or replace the item.";
      return rung;
    }
    try {
      const doctrine = defineFitDoctrine({
        doctrineID: `player_corp_career_${corporationID}_${key}_${step}_f${fit.fittingID}`,
        role: occupation.role || "combat",
        hull: rung.hullName,
        modules: fit.modules,
        ...(Object.keys(fit.charges).length ? { charges: fit.charges } : {}),
        ...(fit.drones.length ? { drones: fit.drones } : {}),
        ...(doctrineFleetRoleOf(occupation) ? { fleetRole: doctrineFleetRoleOf(occupation) } : {}),
        // Every skill the fit uses and every common fitting skill at V (rigging skills
        // included: their rig drawbacks cost CPU and no rig requires them): only
        // a fit no pilot could fly is refused here (the plan check and the
        // member's own check come after), so the refusal text's "even with
        // all fitting skills at V" is what was checked.
        pilotSkills: { floor: FULLY_TRAINED, extra: fullyTrainedExtraSkills() },
      });
      rung.doctrineID = doctrine.doctrineID;
      rung.modules = (doctrine.modules || []).map((entry) => Object.freeze({ typeID: entry.typeID, quantity: entry.quantity }));
      rung.charges = (doctrine.charges || []).map((entry) => Object.freeze({ ...entry }));
      // The fit's drone bay: the corp builds these too, and the member loads
      // them into its ship's drone bay (lib/ships/kitTaker).
      rung.drones = (fit.droneLines || []).map((entry) => Object.freeze({ typeID: entry.typeID, quantity: entry.count }));
      // The fighter bay and everything in cargo (reload ammo, scripts,
      // boosters, fuel, spare modules) come along the same way: the corp
      // supplies them and the member loads them (2026-11-09).
      rung.fighters = (fit.fighterLines || []).map((entry) => Object.freeze({ typeID: entry.typeID, quantity: entry.count }));
      rung.cargo = (fit.cargoLines || []).map((entry) => Object.freeze({ typeID: entry.typeID, quantity: entry.count }));
      // A sub's second ship flies only its own work, never an op's doctrine.
      if (doctrine.shipTypeID && !branchID) doctrines.set(doctrine.doctrineID, { doctrine, careerRole: key, rungID: rung.rungID, corporationID, rung });
    } catch (error) {
      rung.closed = closedFit(refusalOf(error, rung, fit));
    }
    return rung;
  }

  function closedFit(entry) {
    return { reason: "FIT_REFUSED", detail: entry.message, fix: entry.fix || null };
  }

  // The plain sentence for a doctrine refusal; the raw error goes to the log.
  function refusalOf(error, rung, fit) {
    if (log) log.warn(`[careers] ${fit.name} refused: ${error && error.message}`);
    const entry = messages.describeRefusal(error, {
      fitName: fit.name,
      hullName: rung.hullName,
      typeName: (typeID) => doctrineAuthoring.itemNameByTypeID(typeID),
    });
    if (entry.resource && advice) {
      try {
        // The same skills the doctrine was checked with.
        const trained = new Map();
        for (const skill of doctrineAuthoring.derivePilotSkills([rung.hullTypeID, ...(fit.itemTypeIDs || [])], { levelFloor: FULLY_TRAINED, extraSkills: fullyTrainedExtraSkills() })) {
          trained.set(skill.typeID, skill.level);
        }
        const heavy = messages.describeHeavy(advice.advise({
          hullTypeID: rung.hullTypeID, slots: rung.fitSlots, levels: trained, resource: entry.resource, heavyOnly: true,
        }).heavy, entry.resource);
        if (heavy) entry.fix = `Swap a module for a lighter one: ${heavy}.`;
      } catch (_) { /* the generic fix stays */ }
    }
    return entry;
  }

  // The main occupation whose plans a sub's pilots train too, step by step
  // (planEntriesFor: All, the main, a pickOne sub, its secondShip subs), or
  // null. A Hauler, Trader or Scientist trains the Industrial plans; a
  // Salvager is a Fleet Logistics pilot and trains the Logistics plans.
  function trainedWithPlansOf(key) {
    const sub = SUB_OCCUPATIONS[key];
    return sub && (sub.pickOne || sub.secondShip) ? sub.of : null;
  }

  // The steps of one occupation, and what the CEO should hear about its names.
  function buildSteps(corporationID, key, planSteps, fitsByKey, doctrines, branchID = null) {
    const ownPlans = planSteps.byKey.get(key) || new Map();
    const allPlans = planSteps.byKey.get("all") || new Map();
    const parentKey = trainedWithPlansOf(key);
    const parentPlans = parentKey ? planSteps.byKey.get(parentKey) || new Map() : new Map();
    const ownFits = fitsByKey.get(key) || new Map();
    const seen = [...new Set([...ownPlans.keys(), ...ownFits.keys()])].sort((left, right) => left - right);
    let count = 0;
    while (ownPlans.has(count + 1) || ownFits.has(count + 1)) count += 1;
    const rungs = [];
    const planRequirements = [];
    const plansByStep = [];
    let lastFit = null;
    const variants = hasVariants(key);
    let lastFits = [];
    // One rung of a step, or a closed SPEC_INVALID one when building it throws.
    function pushRung({ step, label, fitEntry, inherited, rungID = null, variantOf = null }) {
      try {
        rungs.push(Object.freeze(buildRung({
          corporationID, key, step, index: step - 1, fitEntry, inherited,
          planRequirements: planRequirements.slice(), label, doctrines, branchID, rungID, variantOf,
        })));
      } catch (error) {
        if (log) log.warn(`[careers] ${key} step ${step}: ${error.message}`);
        rungs.push(Object.freeze({
          index: step - 1, step, rungID: rungID || `${key}_${step}`, key, ...(variantOf ? { variantOf } : {}), ...(branchID ? { branchID } : {}),
          label: stepLabel(key, step, label, null), hullTypeID: null, hullName: null,
          doctrineID: null, requirements: mergeRequirements(planRequirements), modules: [], charges: [], drones: [], fighters: [], cargo: [], fit: null,
          inheritedFit: false,
          closed: { reason: "SPEC_INVALID", detail: `${stepLabel(key, step, label, null)} ${messages.FALLBACK}.`, fix: null },
        }));
      }
    }
    for (let step = 1; step <= count; step += 1) {
      const allPlan = allPlans.get(step);
      const ownPlan = ownPlans.get(step);
      plansByStep.push({
        step,
        plan: ownPlan ? ownPlan.name : null,
        planSkills: ownPlan ? ownPlan.entries.length : 0,
        allPlan: allPlan ? allPlan.name : null,
        allSkills: allPlan ? allPlan.entries.length : 0,
      });
      const parentPlan = parentPlans.get(step);
      if (allPlan) planRequirements.push(...allPlan.entries);
      if (parentPlan) planRequirements.push(...parentPlan.entries);
      if (ownPlan) planRequirements.push(...ownPlan.entries);
      if (variants && OCCUPATIONS[key]) {
        // A main occupation with variants (Miner): a step with several fits
        // (own, or carried on from the step below) gives one rung per fit; a
        // step with one fit or none is built exactly as for any occupation.
        const own = (ownFits.get(step) || []).slice().sort((a, b) => a.fittingID - b.fittingID);
        const entries = own.length ? own : lastFits;
        if (entries.length > 1) {
          for (const entry of entries) {
            pushRung({
              step, label: own.length ? entry.parsed.label || "" : "", fitEntry: entry, inherited: own.length === 0,
              rungID: variantRungID(key, step, entry.fittingID), variantOf: step,
            });
          }
          if (own.length) {
            lastFits = own;
            lastFit = own[0];
          }
          continue;
        }
        if (own.length) lastFits = own;
      } else if (variants) {
        // Every fit of the step is a rung of its own; a step with none carries
        // the last step's fits on. A lone own fit with no label of its own takes
        // the step plan's label (inherited fits stay unlabeled).
        const own = (ownFits.get(step) || []).slice().sort((a, b) => a.fittingID - b.fittingID);
        const entries = own.length ? own : lastFits;
        if (entries.length === 0) {
          pushRung({ step, label: (ownPlan && ownPlan.label) || "", fitEntry: null, inherited: false, rungID: `${key}_${step}`, variantOf: step });
        } else {
          for (const entry of entries) {
            pushRung({
              step, label: own.length ? (entry.parsed.label || (own.length === 1 && ownPlan && ownPlan.label) || "") : "", fitEntry: entry, inherited: own.length === 0,
              rungID: variantRungID(key, step, entry.fittingID), variantOf: step,
            });
          }
        }
        if (own.length) lastFits = own;
        continue;
      }
      const fitEntries = ownFits.get(step) || [];
      const fitEntry = fitEntries[0] || lastFit;
      const label = (ownPlan && ownPlan.label) || (fitEntries[0] && fitEntries[0].parsed.label) || "";
      pushRung({ step, label, fitEntry, inherited: !fitEntries[0] && Boolean(lastFit) });
      if (fitEntries[0]) lastFit = fitEntries[0];
    }
    const setup = {
      key,
      steps: count,
      plans: plansByStep,
      // Steps saved above a gap: not used until the gap is filled.
      unused: seen.filter((step) => step > count),
      fitsWithoutPlan: [...ownFits.keys()].filter((step) => step <= count && !ownPlans.has(step)),
      duplicateFits: variants ? [] : [...ownFits.entries()].filter(([, entries]) => entries.length > 1)
        .map(([step, entries]) => ({ step, names: entries.map((entry) => entry.name) })),
    };
    return { rungs: Object.freeze(rungs), setup };
  }

  function build(corporationID) {
    const planSteps = plans && corporationID ? plans.stepPlans(corporationID) : { byKey: new Map(), duplicates: [], unknown: [] };
    const fitsByKey = new Map();
    const unknownFits = [];
    for (const entry of corporationID ? fits.stepFits(corporationID) : []) {
      if (entry.parsed.unknown) {
        unknownFits.push({ name: entry.name, word: entry.parsed.word, step: entry.parsed.step });
        continue;
      }
      if (!fitsByKey.has(entry.parsed.key)) fitsByKey.set(entry.parsed.key, new Map());
      const steps = fitsByKey.get(entry.parsed.key);
      if (!steps.has(entry.parsed.step)) steps.set(entry.parsed.step, []);
      steps.get(entry.parsed.step).push(entry);
    }
    const ladders = {};
    const branches = {};
    const subs = {};
    const doctrines = new Map();
    const piPlans = [...(planSteps.byKey.get(PI_TRACK.key) || new Map()).entries()].sort((a, b) => a[0] - b[0])
      .map(([step, plan]) => ({ step, name: plan.name, skills: plan.entries.length }));
    const setup = { pi: { plans: piPlans, fitSteps: [...(fitsByKey.get(PI_TRACK.key) || new Map()).keys()].sort((a, b) => a - b) },
      occupations: {}, duplicatePlans: planSteps.duplicates, unknownPlans: planSteps.unknown, unknownFits };
    for (const key of Object.keys(OCCUPATIONS)) {
      const result = buildSteps(corporationID, key, planSteps, fitsByKey, doctrines);
      ladders[key] = result.rungs;
      setup.occupations[key] = result.setup;
    }
    for (const [key, sub] of Object.entries(SUB_OCCUPATIONS)) {
      const result = buildSteps(corporationID, key, planSteps, fitsByKey, doctrines, key);
      if (sub.secondShip || sub.ownShips) branches[key] = result.rungs;
      subs[key] = result.rungs;
      setup.occupations[key] = result.setup;
    }
    // PI phase 5: the PI ship is a second ship of every PI pilot, a branch
    // whose steps are the corp's "[Auto Corp] PI N" plans and fits.
    branches[PI_TRACK.key] = buildSteps(corporationID, PI_TRACK.key, planSteps, fitsByKey, doctrines, PI_TRACK.key).rungs;
    return { ladders, branches, subs, doctrines, setup };
  }

  function fingerprintOf(corpID) {
    if (!corpID) return "";
    return `${fits.fingerprint(corpID)}|${plans ? plans.fingerprint(corpID) : ""}`;
  }

  function stateFor(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const fingerprint = fingerprintOf(corpID);
    const cached = built.get(corpID);
    if (cached && cached.fingerprint === fingerprint) return cached;
    const next = { fingerprint, ...build(corpID) };
    built.set(corpID, next);
    if (cached) for (const listener of changeListeners) {
      try { listener(corpID); } catch (error) { if (log) log.warn(`[careers] ladder change listener: ${error.message}`); }
    }
    return next;
  }

  // A short name for the corp's ladders as they are now: it changes when a fit
  // or a plan does, and is the same after a restart (the member wallet cap,
  // playerCorpWalletCap, works a saved figure out again when it changes).
  function revisionOf(corporationID) {
    if (!isAvailable()) return "";
    const state = stateFor(corporationID);
    if (!state.revision) state.revision = createHash("sha1").update(String(state.fingerprint)).digest("hex").slice(0, 12);
    return state.revision;
  }

  // The first time the mod sees a corp with a player CEO, it creates the
  // editable starter examples (once per corp: the store remembers).
  function ensurePlans(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!plans || !corpID || seededThisRun.has(corpID)) return;
    const corporation = getCorporationRecord(corpID);
    if (!corporation || corporation.isNPC) return;
    const ceoID = toPositiveInt(corporation.ceoID, 0);
    if (!ceoID || !isPlayerCharacter(ceoID)) return;
    seededThisRun.add(corpID);
    try {
      plans.ensureExamples(corpID);
    } catch (error) {
      if (log) log.warn(`[careers] corp ${corpID} example skill plans: ${error.message}`);
    }
  }

  // The steps of a career in a corp, lowest first; empty without reference
  // data or without a corp.
  function getLadder(careerRole, corporationID) {
    if (!isAvailable()) return [];
    ensurePlans(corporationID);
    return stateFor(corporationID).ladders[normalizeCareer(careerRole)] || [];
  }

  function listCareers() {
    return Object.keys(OCCUPATIONS);
  }

  // The second-ship subs a career has (["salvage"] for logistics).
  function listBranches(careerRole) {
    const career = normalizeCareer(careerRole);
    return Object.entries(SUB_OCCUPATIONS)
      .filter(([, sub]) => sub.secondShip && (!careerRole || sub.of === career))
      .map(([key]) => key);
  }

  // The branches whose ships a member flies: its career's second-ship subs
  // (Salvager for Fleet Logistics) and its own sub when that sub owns its ships (Hauler).
  // PI phase 5: with `skills`, a PI pilot's branches also include the PI ship
  // ("pi"); without them, never (a member's skills decide, see isPiPilot).
  function branchesFor(member, skills = null) {
    if (!member || !member.careerRole) return [];
    const out = listBranches(member.careerRole);
    const own = ownShipsSubOf(member.careerRole, member.subOccupation);
    if (own && !out.includes(own)) out.push(own);
    if (skills && isPiPilot(member, skills)) out.push(PI_TRACK.key);
    return out;
  }

  function branchWord(branchID) {
    const found = SUB_OCCUPATIONS[branchID] || (branchID === PI_TRACK.key ? PI_TRACK : null);
    return found ? found.word : String(branchID || "");
  }

  // A second-ship sub's steps in a corp, lowest first.
  function getBranchLadder(branchID, corporationID) {
    if (!isAvailable()) return [];
    return stateFor(corporationID).branches[String(branchID || "")] || [];
  }

  // What the corp's plan and fit names leave unclear, for the CEO: per
  // occupation { steps, unused, fitsWithoutPlan, duplicateFits }, plus
  // duplicate plans and names with an unknown occupation word.
  function describeSetup(corporationID) {
    if (!isAvailable()) return null;
    return stateFor(corporationID).setup;
  }

  // ---- fit must online (phase 5) ----

  // Whether a step's whole fit onlines with these skill levels (Map typeID ->
  // level): { ok, reason, detail, cpu, power, calibration }, or null when it
  // can't be told (no check wired, no fit, eve.js could not say).
  function fitOnlineWith(rung, levels) {
    if (!fitOnline || !rung || !rung.fit || !rung.hullTypeID) return null;
    return fitOnline.check({ hullTypeID: rung.hullTypeID, slots: rung.fitSlots || [], levels });
  }

  function levelsOfSkills(skills) {
    const levels = new Map();
    if (!training || !skills) return levels;
    for (const key of Object.keys(skills)) {
      const typeID = toPositiveInt(key, 0);
      const level = typeID ? Number(training.levelOf(skills, typeID)) || 0 : 0;
      if (level > 0) levels.set(typeID, level);
    }
    return levels;
  }

  function levelsOfRequirements(requirements) {
    const levels = new Map();
    const source = training && typeof training.expandTargets === "function"
      ? training.expandTargets(requirements || [])
      : new Map((requirements || []).map((entry) => [entry.typeID, entry.level]));
    for (const [typeID, level] of source) levels.set(typeID, Math.max(level, levels.get(typeID) || 0));
    return levels;
  }

  // A member's own skills against a step's fit; { ok: true } when it can't
  // be told, so a missing check never holds a member back. explain: also the
  // plain detail and the fix (a fit advice search, so only for a text shown).
  function fitOnlines(member, rung, skills, { explain = false } = {}) {
    const levels = levelsOfSkills(skills);
    const result = fitOnlineWith(rung, levels);
    if (!result) return { ok: true, reason: null, detail: null };
    if (result.ok || !explain) return result;
    const text = messages.describeMemberShortfall({ result, advice: adviceFor(rung, levels, result.reason) });
    return { ...result, detail: text.detail || result.detail, fix: text.fix };
  }

  // Skills to add and modules to swap so a step's fit onlines; null without
  // the check or when eve.js could not say.
  function adviceFor(rung, levels, reason) {
    if (!advice || !rung || !rung.hullTypeID) return null;
    try {
      return advice.advise({
        hullTypeID: rung.hullTypeID,
        slots: rung.fitSlots || [],
        levels,
        reason,
        requirementTypeIDs: (rung.requirements || []).map((entry) => entry.typeID),
      });
    } catch (error) {
      if (log) log.warn(`[careers] fit advice failed: ${error.message}`);
      return null;
    }
  }

  // Occupations members fly today: every main occupation and the second-ship
  // subs (Salvager). The other subs are read and shown, and put to work later.
  function isInUse(key) {
    if (OCCUPATIONS[key]) return true;
    return Boolean(SUB_OCCUPATIONS[key] && (SUB_OCCUPATIONS[key].secondShip || SUB_OCCUPATIONS[key].pickOne));
  }

  function wordOf(key) {
    return key === "all" ? "All" : (occupationOf(key) || {}).word || key;
  }

  function magic14TypeIDs() {
    return MAGIC_14.map((name) => {
      try {
        return { name, typeID: toPositiveInt(doctrineAuthoring.itemTypeIDByName(name, "ladder check"), 0) };
      } catch (_) {
        return { name, typeID: 0 };
      }
    }).filter((entry) => entry.typeID > 0);
  }

  // The ladder setup warnings for the CEO: what the corp's saved plan and fit
  // names leave stuck, once per occupation rather than once per pilot (spec
  // table "CEO warnings when something is stuck", 2026-11-09).
  //   [{ kind, key, step?, inUse, message, fix }]
  // inUse: false for a sub no member flies yet; the window shows those
  // without counting them as needing the CEO.
  function setupWarnings(corporationID) {
    if (!isAvailable()) return [];
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return [];
    ensurePlans(corpID);
    const state = stateFor(corpID);
    const setup = state.setup;
    const warnings = [];
    const add = (entry) => warnings.push({ inUse: true, ...entry });
    const keys = [...Object.keys(OCCUPATIONS), ...Object.keys(SUB_OCCUPATIONS)];
    const allEntries = new Map();
    const allPlans = plans ? plans.stepPlans(corpID).byKey.get("all") || new Map() : new Map();
    for (const key of keys) {
      const info = setup.occupations[key];
      if (!info) continue;
      const inUse = isInUse(key);
      const word = wordOf(key);
      const rungs = (OCCUPATIONS[key] ? state.ladders[key] : state.subs[key]) || [];
      const base = { key, inUse };
      if (info.steps === 0) {
        add({ ...base, kind: "NO_STEPS", step: 1,
          message: `No ${word} 1 plan or fit; ${inUse ? `${word} pilots have no ladder` : "nobody climbs it"}`,
          fix: `Create a skill plan or save a fit named ${stepName(key, 1)}.` });
      }
      // Lowest steps with no fit at all (later steps without one inherit).
      for (const rung of rungs) {
        if (!rung.closed || rung.closed.reason !== "NO_FIT") break;
        add({ ...base, kind: "NO_FIT", step: rung.step,
          message: `${word} ${rung.step} has no fit; ${rung.step === 1 ? `${word} pilots have no ship` : "no fit below it either"}`,
          fix: `Save a fit named ${stepName(key, rung.step)} in the Fitting window (Corporation fittings).` });
      }
      for (const rung of rungs) {
        if (!rung.closed || rung.inheritedFit) continue;
        if (rung.closed.reason === "FIT_REFUSED" || rung.closed.reason === "SPEC_INVALID") {
          add({ ...base, kind: "FIT_REFUSED", step: rung.step,
            message: rung.closed.detail,
            fix: rung.closed.fix || "Fix or replace the fit in the Fitting window." });
        }
      }
      // A fit that does not online even with every skill the plans up to
      // its step train (fit must online, phase 5).
      for (const rung of rungs) {
        if (rung.closed || rung.inheritedFit || !rung.fit) continue;
        const levels = levelsOfRequirements(rung.requirements);
        const result = fitOnlineWith(rung, levels);
        if (result && !result.ok) {
          const text = messages.describeShortfall({
            fitName: rung.fit.name,
            result,
            advice: adviceFor(rung, levels, result.reason),
            who: { plans: "its skill plans give", pilot: `a pilot trained through ${word} ${rung.step}` },
            planName: stepName(key, rung.step),
          });
          add({ ...base, kind: "FIT_WONT_ONLINE", step: rung.step, message: text.message, fix: text.fix });
        }
      }
      for (const step of info.fitsWithoutPlan) {
        add({ ...base, kind: "FIT_WITHOUT_PLAN", step,
          message: `${word} ${step} has a fit but no skill plan; pilots train only what the fit needs`,
          fix: `Create a skill plan named ${stepName(key, step)}.` });
      }
      for (const entry of info.plans || []) {
        if (entry.plan && entry.planSkills === 0) {
          add({ ...base, kind: "EMPTY_PLAN", step: entry.step,
            message: `${entry.plan} has no skills yet`,
            fix: "Add the skills this step needs in the Skill Plans window (Corporation plans)." });
        }
      }
      if (info.unused.length > 0) {
        const missing = info.steps + 1;
        add({ ...base, kind: "GAP", step: missing,
          message: `${word} ${missing} is missing; ${word} ${info.unused[0]}${info.unused.length > 1 ? " and up are" : " is"} not used`,
          fix: `Create a plan or fit named ${stepName(key, missing)}, or renumber the ones above it.` });
      }
      for (const entry of info.duplicateFits) {
        add({ ...base, kind: "DUPLICATE_FIT", step: entry.step,
          message: `Two ${word} ${entry.step} fits; using the oldest (${entry.names[0]})`,
          fix: "Delete or renumber the other fit." });
      }
      // Two fits of one step on hulls with the same holds: a note, not a problem.
      // Hauler variants differ by holds; Miner variants by what they mine.
      if (hasVariants(key) && SUB_OCCUPATIONS[key] && holdProfile) {
        for (const group of stepsOf(rungs)) {
          const bySignature = new Map();
          for (const rung of group.rungs) {
            if (rung.inheritedFit || rung.closed || !rung.hullTypeID) continue;
            const holds = holdsOfHull(rung.hullTypeID, levelsOfRequirements(rung.requirements));
            if (!holds.length) continue;
            const signature = holds.map((h) => h.key).sort().join("+");
            if (!bySignature.has(signature)) bySignature.set(signature, { holds, rungs: [] });
            bySignature.get(signature).rungs.push(rung);
          }
          for (const { holds, rungs: same } of bySignature.values()) {
            if (same.length < 2) continue;
            const names = same.map((r) => `the ${r.hullName}`);
            const hulls = names.length === 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
            add({ ...base, kind: "SAME_HOLDS", step: group.step, info: true, rungID: same[1].rungID,
              message: `${word} ${group.step}: ${hulls} have the same holds (${holds.map((h) => HOLD_WORDS[h.key] || h.key).join(", ")}); one is probably a mistake`,
              fix: `Give one ${stepName(key, group.step)} fit a hull with other holds, or delete it.` });
          }
        }
      }
      // Two Miner fits of one step that mine the same: a note, not a problem.
      // A miner picks a step's ship by what it mines (ore, ice, gas), so the
      // second fit of a kind is only flown when the first is lost.
      if (hasVariants(key) && OCCUPATIONS[key] && minesOf) {
        for (const group of stepsOf(rungs)) {
          const bySignature = new Map();
          for (const rung of group.rungs) {
            const families = minesOfRung(rung);
            if (!families.length) continue;
            const signature = families.join("+");
            if (!bySignature.has(signature)) bySignature.set(signature, { families, rungs: [] });
            bySignature.get(signature).rungs.push(rung);
          }
          for (const { families, rungs: same } of bySignature.values()) {
            if (same.length < 2) continue;
            const names = same.map((r) => `the ${r.hullName}`);
            const hulls = names.length === 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
            add({ ...base, kind: "SAME_MINES", step: group.step, info: true, rungID: same[1].rungID,
              message: `${word} ${group.step}: ${hulls} both mine ${families.map((f) => MINE_WORDS[f] || f).join(", ")}; one is probably a mistake`,
              fix: `Give one ${stepName(key, group.step)} fit other harvesters (ore, ice or gas), or delete it.` });
          }
        }
      }
      // A skill a step's fit needs that no plan up to that step lists.
      if (training && typeof training.expandTargets === "function") {
        const ownPlans = plans ? plans.stepPlans(corpID).byKey.get(key) || new Map() : new Map();
        const parentOf = trainedWithPlansOf(key);
        const parentPlans = parentOf && plans ? plans.stepPlans(corpID).byKey.get(parentOf) || new Map() : new Map();
        const covered = [];
        let coveredStep = 0;
        for (const rung of rungs) {
          // A step's plans count once, however many variants it has.
          if (rung.step !== coveredStep) {
            coveredStep = rung.step;
            const allPlan = allPlans.get(rung.step);
            const parentPlan = parentPlans.get(rung.step);
            const ownPlan = ownPlans.get(rung.step);
            if (allPlan) covered.push(...allPlan.entries);
            if (parentPlan) covered.push(...parentPlan.entries);
            if (ownPlan) covered.push(...ownPlan.entries);
          }
          if (rung.inheritedFit || !rung.fitRequirements || rung.fitRequirements.length === 0) continue;
          if (covered.length === 0) continue;
          const have = training.expandTargets(covered);
          const missing = [];
          for (const [typeID, level] of training.expandTargets(rung.fitRequirements)) {
            if ((have.get(typeID) || 0) >= level) continue;
            missing.push(`${skillName(typeID)} ${levelName(level)}`);
          }
          if (missing.length > 0) {
            const what = rung.variantOf && rung.hullName ? `${word} ${rung.step} (${rung.hullName})` : `${word} ${rung.step}`;
            add({ ...base, kind: "SKILL_NOT_IN_PLAN", step: rung.step, ...(rung.variantOf ? { rungID: rung.rungID } : {}),
              message: `${what} needs ${missing.join(", ")}; no plan up to it lists ${missing.length > 1 ? "them" : "it"}`,
              fix: `Add ${missing.length > 1 ? "them" : "it"} to ${stepName(key, rung.step)} or a plan below it.` });
          }
        }
      }
    }
    // PI blockers are visible, not silent (owner 8 Dec: he never saw one). No
    // PI 1 plan means nobody can become a PI pilot; with a plan but no fit the
    // pilots have no PI ship.
    const pi = setup.pi || { plans: [], fitSteps: [] };
    if (pi.plans.length === 0) {
      add({ key: PI_TRACK.key, kind: "PI_NO_PLAN", step: 1,
        message: `No ${stepName(PI_TRACK.key, 1)} plan; nobody can become a PI pilot`,
        fix: `Create a skill plan named ${stepName(PI_TRACK.key, 1)} in the Skill Plans window (Corporation plans).` });
    } else if (!pi.fitSteps.includes(1)) {
      add({ key: PI_TRACK.key, kind: "PI_NO_FIT", step: 1,
        message: `No ${stepName(PI_TRACK.key, 1)} fit; PI pilots have no PI ship`,
        fix: `Save a fit named ${stepName(PI_TRACK.key, 1)} in the Fitting window (Corporation fittings).` });
    }
    if (pi.plans.length > 0) {
      for (const entry of pi.plans) {
        if (entry.skills === 0) {
          add({ key: PI_TRACK.key, kind: "PI_EMPTY_PLAN", step: entry.step,
            message: `${entry.name} has no skills yet${entry.step === 1 ? "; nobody is a PI pilot" : ""}`,
            fix: "Add the skills a PI pilot needs in the Skill Plans window (Corporation plans)." });
        }
      }
    }
    for (const entry of setup.duplicatePlans || []) {
      add({ key: entry.key, inUse: entry.key === "all" || entry.key === PI_TRACK.key || isInUse(entry.key), kind: "DUPLICATE_PLAN", step: entry.step,
        message: `Two ${wordOf(entry.key)} ${entry.step} plans; using ${entry.names[0]}`,
        fix: "Delete or renumber the other plan." });
    }
    for (const entry of [...(setup.unknownPlans || []).map((e) => ({ ...e, what: "plan" })),
      ...(setup.unknownFits || []).map((e) => ({ ...e, what: "fit" }))]) {
      add({ key: null, kind: "UNKNOWN_WORD", step: entry.step,
        message: `"${entry.name}": no occupation "${entry.word}"`,
        fix: `Rename the ${entry.what}; the words are All, PI, ${[...Object.values(OCCUPATIONS), ...Object.values(SUB_OCCUPATIONS)].map((o) => o.word).join(", ")}.` });
    }
    // The All plans: empty ones, and the Magic 14 every ship pilot trains.
    for (const [step, plan] of [...allPlans.entries()].sort((left, right) => left[0] - right[0])) {
      for (const entry of plan.entries) allEntries.set(entry.typeID, Math.max(entry.level, allEntries.get(entry.typeID) || 0));
      if (plan.entries.length === 0) {
        add({ key: "all", kind: "EMPTY_PLAN", step, message: `${plan.name} has no skills yet`,
          fix: "Add the skills every member trains at this step in the Skill Plans window (Corporation plans)." });
      }
    }
    const magic = magic14TypeIDs();
    const left = magic.filter((entry) => !allEntries.has(entry.typeID)).map((entry) => entry.name);
    if (left.length > 0) {
      add({ key: "all", kind: "MAGIC_14", message: left.length === magic.length
        ? "The All plans hold none of the Magic 14"
        : `The All plans leave out ${left.join(", ")}`,
        fix: `Every ship pilot trains the Magic 14: add ${left.length > 1 ? "them" : "it"} to ${stepName("all", 1)} or a later All plan.` });
    }
    return warnings;
  }

  // The LU Corp window's Ladders page: setup warnings, the All plans, the PI
  // line (the first PI blocker in plain words, then who is a PI pilot and at
  // which step), and the occupation words for its Help.
  function describeLadderSetup(corporationID, options = {}) {
    const corpID = toPositiveInt(corporationID, 0);
    const words = [
      ...Object.entries(OCCUPATIONS).map(([key, entry]) => ({ key, word: entry.word, of: null, inUse: true, variants: Boolean(entry.variants) })),
      ...Object.entries(SUB_OCCUPATIONS).map(([key, entry]) => ({
        key, word: entry.word, of: OCCUPATIONS[entry.of] ? OCCUPATIONS[entry.of].word : entry.of,
        inUse: isInUse(key), secondShip: Boolean(entry.secondShip), variants: Boolean(entry.variants),
      })),
    ];
    const piPilots = (Array.isArray(options.piPilots) ? options.piPilots : [])
      .map((entry) => ({ name: String(entry && entry.name || ""), step: toPositiveInt(entry && entry.step, 0) }))
      .filter((entry) => entry.name && entry.step > 0);
    if (!isAvailable() || !corpID) return { available: isAvailable(), warnings: [], allPlans: [], words, piLine: null };
    const warnings = setupWarnings(corpID);
    const blocker = warnings.find((warning) => warning.key === PI_TRACK.key && !warning.info && warning.inUse !== false) || null;
    let piLine = null;
    if (blocker) {
      piLine = blocker.message;
      if (piPilots.length > 0) {
        // owner 8 Dec: who is a PI pilot, and which PI step each has reached.
        const shown = piPilots.slice(0, 3).map((entry) => `${entry.name} (step ${entry.step})`);
        let who = shown.join(", ");
        if (piPilots.length > shown.length) who += ` and ${piPilots.length - shown.length} more`;
        piLine += `; PI pilots: ${who}`;
      }
    }
    const allPlans = plans ? plans.stepPlans(corpID).byKey.get("all") || new Map() : new Map();
    const piRow = describePiRow(blocker, piPilots, options.piSummary, options.now);
    return {
      available: true,
      warnings,
      allPlans: [...allPlans.entries()].sort((left, right) => left[0] - right[0])
        .map(([step, plan]) => ({ step, name: plan.name, skills: plan.entries.length })),
      words,
      piLine,
      piRow,
    };
  }

  // The Ladders page's PI row, always drawn (owner playtest 15 Dec, item 3):
  //   state "blocked" (the first PI blocker as reason), "none" (no PI pilot
  //   yet) or "running"; the pilots with their steps; the newest finished
  //   pickup (last) and the soonest pickup (next, due when it is overdue).
  // summary is memberDetail.piSummary (colony records and the pickup log: no new saves).
  function describePiRow(blocker, pilots, summary, nowMs) {
    const planets = summary && Array.isArray(summary.planets) ? summary.planets : [];
    const at = Number(nowMs) || Date.now();
    let last = null;
    for (const planet of planets) {
      const line = planet.last;
      if (!line || !(Number(line.at) > 0) || (last && Number(line.at) <= last.at)) continue;
      last = { at: Number(line.at), carried: line.carried === null || line.carried === undefined ? null : Number(line.carried) || 0,
        tax: line.tax === null || line.tax === undefined ? null : Number(line.tax) || 0, pilot: planet.pilot, planet: planet.name };
    }
    let next = null;
    for (const planet of planets) {
      if (planet.flying || !planet.nextPickupAt) continue;
      if (!next || Number(planet.nextPickupAt) < next.at) next = { at: Number(planet.nextPickupAt), pilot: planet.pilot, planet: planet.name, due: Number(planet.nextPickupAt) <= at };
    }
    const flying = [...(summary && summary.trips || [])];
    let state = "running";
    if (blocker) state = "blocked";
    else if (pilots.length === 0 && planets.length === 0) state = "none";
    return {
      state,
      reason: blocker ? blocker.message : null,
      pilots: pilots.map((entry) => ({ name: entry.name, step: entry.step })),
      colonies: planets.length,
      last,
      next,
      flying,
      notes: summary && Array.isArray(summary.notes) ? summary.notes.slice(0, 3) : [],
    };
  }

  // [{ doctrine, careerRole, rungID, corporationID, rung }] for every fitted
  // step of a corp, or of every corp built so far. rung is the step itself,
  // read by fitsOnGrid.
  function listHullDoctrines(corporationID) {
    if (!isAvailable()) return [];
    if (corporationID !== undefined && corporationID !== null) return [...stateFor(corporationID).doctrines.values()];
    const out = [];
    for (const corpID of built.keys()) out.push(...stateFor(corpID).doctrines.values());
    return out;
  }

  // Whether a corp's step for a hull type onlines its whole fit with these
  // skill levels (Map typeID -> level): the fitOnline result, or null when it
  // can't be told (no check, no step for that hull). The last step for a hull
  // wins, as the op squads' hull profile does.
  function fitsOnGrid(corporationID, shipTypeID, levels) {
    let found = null;
    for (const entry of listHullDoctrines(corporationID)) {
      if (toPositiveInt(entry.doctrine && entry.doctrine.shipTypeID, 0) === toPositiveInt(shipTypeID, 0)) found = entry;
    }
    return found ? fitOnlineWith(found.rung, levels) : null;
  }

  function onChange(listener) {
    if (typeof listener === "function") changeListeners.add(listener);
  }

  function setTraining(value) {
    training = value || null;
  }

  // ---- upgrade gate ----

  // fn({ corporationID, characterID, careerRole, rung }) -> { allowed, reason }
  function setUpgradeGate(fn) {
    upgradeGate = typeof fn === "function" ? fn : null;
  }

  // Whether a member may move up to a rung's hull now. A closed rung never;
  // otherwise the gate decides, and without one (until the step 1 planner
  // lands) the member buys as it always has.
  function canUpgrade(member, rung) {
    if (!rung) return { allowed: false, reason: "NO_RUNG" };
    if (rung.closed) return { allowed: false, reason: rung.closed.reason, detail: rung.closed.detail };
    if (!upgradeGate) return { allowed: true, reason: null };
    try {
      const verdict = upgradeGate({
        corporationID: toPositiveInt(member && member.corporationID, 0),
        characterID: toPositiveInt(member && member.characterID, 0),
        careerRole: member && member.careerRole,
        rung,
      }) || {};
      return { allowed: verdict.allowed !== false, reason: verdict.allowed === false ? verdict.reason || "CORP_CANNOT_SUPPLY" : null, detail: verdict.detail || null };
    } catch (error) {
      if (log) log.warn(`[careers] upgrade gate failed: ${error.message}`);
      return { allowed: false, reason: "UPGRADE_GATE_FAILED", detail: error.message };
    }
  }

  // ---- training plan ----

  // The plan entries a career's members train, in order: All 1, <Occupation>
  // 1, then each second-ship sub's step 1 (Salvager for Fleet Logistics), All
  // 2, <Occupation> 2, and so on (2026-11-09). Null when those plans
  // hold no skills at all; the member then trains toward its next step.
  // subOccupation: the member's own pickOne sub (Hauler, Trader or
  // Scientist for an industrial pilot), trained after its occupation's step.
  function planEntriesFor(corporationID, careerRole, subOccupation = null) {
    if (!plans) return null;
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return null;
    const career = normalizeCareer(careerRole);
    const byKey = plans.stepPlans(corpID).byKey;
    const own = SUB_OCCUPATIONS[subOccupation];
    const sub = own && own.of === career && own.pickOne ? subOccupation : null;
    // PI trains last at each step, for every career (PI_TRACK).
    const keys = ["all", career, ...(sub ? [sub] : []), ...listBranches(career), PI_TRACK.key];
    const maps = keys.map((key) => byKey.get(key) || new Map());
    const top = Math.max(0, ...maps.flatMap((map) => [...map.keys()]));
    const entries = [];
    for (let step = 1; step <= top; step += 1) {
      for (const map of maps) {
        const plan = map.get(step);
        if (plan) entries.push(...plan.entries);
      }
    }
    return entries.length > 0 ? entries : null;
  }

  // PI pilots (plan 2026-11-12): a member runs PI once its skills meet every
  // entry of "[Auto Corp] PI 1", which the CEO fills. An empty or missing PI 1
  // plan makes nobody a PI pilot.
  function piPlanOf(corporationID, step) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!plans || !corpID) return null;
    const steps = plans.stepPlans(corpID).byKey.get(PI_TRACK.key);
    return (steps && steps.get(step)) || null;
  }

  function planMet(skills, plan) {
    return Boolean(training) && typeof training.requirementsMet === "function"
      && training.requirementsMet(skills, plan.entries);
  }

  // The highest PI step N whose plan the member's skills meet, counting up
  // from 1 with no gap; 0 for a member who is not a PI pilot.
  function piStep(member, skills) {
    if (!member) return 0;
    const first = piPlanOf(member.corporationID, 1);
    if (!first || first.entries.length === 0 || !planMet(skills, first)) return 0;
    let step = 1;
    for (let next = 2; ; next += 1) {
      const plan = piPlanOf(member.corporationID, next);
      if (!plan || !planMet(skills, plan)) break;
      step = next;
    }
    return step;
  }

  function isPiPilot(member, skills) {
    return piStep(member, skills) >= 1;
  }

  // The hull types of the corp's "[Auto Corp] PI N" fits: a PI ship is a hull
  // of one of them (PI phase 4; phase 5 orders the ships).
  function piHullTypeIDs(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const out = new Set();
    if (!corpID) return out;
    for (const entry of fits.stepFits(corpID) || []) {
      if (!entry || !entry.parsed || entry.parsed.unknown || entry.parsed.key !== PI_TRACK.key) continue;
      const fit = fits.describe(corpID, entry.fittingID);
      const typeID = toPositiveInt(fit && fit.shipTypeID, 0);
      if (typeID) out.add(typeID);
    }
    return out;
  }

  // The member's training queue from the corp's plans, as [{ typeID, level }]
  // in plan order, or null (see planEntriesFor).
  function trainingPlan(member, skills) {
    if (!member) return null;
    return planEntriesFor(member.corporationID, member.careerRole, member.subOccupation || null);
  }

  // ---- warnings for the CEO ----

  function levelName(level) {
    return ["", "I", "II", "III", "IV", "V"][level] || String(level);
  }

  // [{ kind, message, ... }] for the pilot list.
  function careerWarnings(member, skills) {
    if (!member || !isAvailable()) return [];
    const warnings = [];
    const career = normalizeCareer(member.careerRole);
    const ladder = getLadder(career, member.corporationID);
    // a Hauler pilot never flies its occupation's ship, so the
    // main ladder's ship checks do not apply to it, nor does a missing ladder.
    const own = ownShipsSubOf(member.careerRole, member.subOccupation);
    if (ladder.length === 0 && !own) {
      warnings.push({ kind: "NO_STEPS", career,
        message: `No ${stepName(career, 1)} plan or fit saved; this pilot has no ladder` });
      return warnings;
    }
    const target = training ? training.nextRung(ladder, skills) : null;
    const upTo = target ? target.index : ladder.length - 1;
    for (const rung of own ? [] : ladder) {
      if (rung.index > upTo || !rung.closed) continue;
      if (rung.closed.reason === "NO_FIT") {
        warnings.push({ kind: "NO_FIT", rungID: rung.rungID, step: rung.step,
          message: `Wants ${rung.label}, no ${rung.closed.detail} fit saved` });
      } else if (rung.closed.reason === "FIT_REFUSED") {
        warnings.push({ kind: "FIT_REFUSED", rungID: rung.rungID, step: rung.step, hullName: rung.hullName,
          message: rung.closed.detail, fix: rung.closed.fix || null });
      } else {
        // SPEC_INVALID: the detail is already a sentence naming the step.
        warnings.push({ kind: rung.closed.reason, rungID: rung.rungID, step: rung.step,
          message: rung.closed.detail, fix: rung.closed.fix || null });
      }
    }
    // Trained for a step whose fit does not online with its skills: it stays
    // on the step below (fit must online, phase 5).
    if (!own && fitOnline && training && typeof training.requirementsMet === "function") {
      const met = ladder.filter((rung) => !rung.closed && rung.fit && training.requirementsMet(skills, rung.requirements));
      const top = met[met.length - 1];
      const result = top ? fitOnlines(member, top, skills, { explain: true }) : null;
      if (result && !result.ok) {
        warnings.push({ kind: "FIT_WONT_ONLINE", rungID: top.rungID, step: top.step,
          message: `Trained for ${top.label}, but can't online its fit yet: ${result.detail}.`,
          fix: result.fix || null });
      }
    }
    // A second ship's first step with no saved fit: the member can't get one.
    for (const branchID of branchesFor(member)) {
      const first = getBranchLadder(branchID, member.corporationID)[0];
      if (first && first.closed && first.closed.reason === "NO_FIT") {
        warnings.push({ kind: "NO_FIT", rungID: first.rungID, step: first.step, branchID,
          message: `Wants a ${(occupationOf(branchID) || {}).word || branchID} ship, no ${first.closed.detail} fit saved` });
      }
    }
    // A skill the next step's fit needs that no plan up to it lists: the
    // member does not train it on its own (2026-11-08).
    const entries = planEntriesFor(member.corporationID, career, member.subOccupation || null);
    if (!own && entries && target && training && typeof training.expandTargets === "function") {
      const covered = training.expandTargets(entries);
      const missing = [];
      for (const [typeID, level] of training.expandTargets(target.requirements)) {
        if (training.levelOf(skills, typeID) >= level) continue;
        if ((covered.get(typeID) || 0) >= level) continue;
        missing.push({ typeID, level, name: training.skillName ? training.skillName(typeID) : `Skill ${typeID}` });
      }
      if (missing.length > 0) {
        const planName = stepName(career, target.step);
        warnings.push({ kind: "SKILL_NOT_IN_PLAN", step: target.step, hullName: target.hullName, skills: missing, plan: planName,
          message: `${target.label} needs ${missing.map((entry) => `${entry.name} ${levelName(entry.level)}`).join(", ")}; ` +
            `add to ${planName} or a plan below it` });
      }
    }
    return warnings;
  }

  function describeRung(rung, planInfo, withHolds = false, withMines = false) {
    const plan = (planInfo || []).find((entry) => entry.step === rung.step) || null;
    return {
      rungID: rung.rungID,
      step: rung.step,
      label: rung.label,
      hullName: rung.hullName,
      fit: rung.fit ? rung.fit.name : null,
      inheritedFit: Boolean(rung.inheritedFit),
      closed: rung.closed ? rung.closed.reason : null,
      closedDetail: rung.closed ? rung.closed.detail || null : null,
      closedFix: rung.closed ? rung.closed.fix || null : null,
      plan: plan ? plan.plan : null,
      planSkills: plan ? plan.planSkills : 0,
      allPlan: plan ? plan.allPlan : null,
      allSkills: plan ? plan.allSkills : 0,
      ...(withHolds && rung.hullTypeID ? { variantOf: rung.variantOf || rung.step, holds: holdsText(holdsOfHull(rung.hullTypeID, levelsOfRequirements(rung.requirements))) || null } : {}),
      ...(withMines && minesOf && rung.hullTypeID && !rung.inheritedFit && !rung.closed ? { variantOf: rung.variantOf || rung.step, mines: minesText(minesOfRung(rung)) } : {}),
    };
  }

  function planInfoOf(corporationID, key) {
    if (!isAvailable() || !toPositiveInt(corporationID, 0)) return [];
    const info = stateFor(corporationID).setup.occupations[key];
    return info ? info.plans || [] : [];
  }

  // The LU Corp window's career list for a corp, with the Ladders page's
  // steps (plan and fit per step) and every sub occupation.
  function describeCareers(corporationID) {
    const subLadder = (key) => (isAvailable() ? stateFor(corporationID).subs[key] || [] : []);
    return listCareers().map((role) => ({
      role,
      title: CAREER_TITLES[role] || role,
      word: OCCUPATIONS[role].word,
      rungs: getLadder(role, corporationID).map((rung) => rung.label),
      // Miner: one line per fit, each saying what it mines.
      variants: hasVariants(role),
      ladder: getLadder(role, corporationID).map((rung) => describeRung(rung, planInfoOf(corporationID, role), false, hasVariants(role))),
      // Second-ship subs (Salvager for Fleet Logistics).
      branches: listBranches(role).map((branchID) => ({
        branchID,
        word: SUB_OCCUPATIONS[branchID].word,
        ladder: getBranchLadder(branchID, corporationID).map((rung) => describeRung(rung, planInfoOf(corporationID, branchID))),
      })),
      // Every sub occupation this one's pilots pick up; inUse: flown today.
      subs: Object.entries(SUB_OCCUPATIONS).filter(([, sub]) => sub.of === role).map(([key, sub]) => ({
        key,
        word: sub.word,
        title: sub.title,
        inUse: isInUse(key),
        secondShip: Boolean(sub.secondShip),
        variants: hasVariants(key),
        ladder: subLadder(key).map((rung) => describeRung(rung, planInfoOf(corporationID, key), hasVariants(key))),
      })),
    }));
  }

  return Object.freeze({
    canUpgrade,
    careerWarnings,
    describeCareers,
    describeLadderSetup,
    describeSetup,
    fitOnlines,
    fitsOnGrid,
    branchWord,
    branchesFor,
    getBranchLadder,
    setupWarnings,
    getLadder,
    listBranches,
    isAvailable,
    isPiPilot,
    piHullTypeIDs,
    piStep,
    revisionOf,
    listCareers,
    listHullDoctrines,
    onChange,
    setTraining,
    setUpgradeGate,
    trainingPlan,
  });
}

module.exports = {
  EQUIPMENT_BANDS, createCorpLadders, normalizeRequirements, rungOfHull, rungOfStep, rungsUpToStep, stepsOf, variantRungID, variantFittingID, variantStep,
};
