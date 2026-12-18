"use strict";

// Corp skill plans as ladder steps (spec: "Ladders from saved skill plans and
// fits", 2026-11-09).
//
//   [Auto Corp] All <N>            every member, step N
//   [Auto Corp] <Occupation> <N>   that occupation, step N
//
// A member trains All 1, <Occupation> 1, All 2, <Occupation> 2, and so on
// (lib/careers/corpLadders), skipping what it has already trained; a skill's
// prerequisites train first. Each step plan holds what is new at that step.
// The CEO edits the plans in the normal Skill Plans window.
//
// Raw eve.js stores corp plans in services/skills/plans/corpSkillPlanState.js
// (listCorpPlans, createCorpPlan; no session; checked in D:\evet 2026-11-09).
// createCorpPlan returns the plan record and throws on refusal; it takes
// requirements as [typeID, level] tuples (an empty list is accepted), stores
// them as [{ typeID, level }] in the order given, and silently drops unknown
// or unpublished skills. It does not refuse a duplicate name. A corp holds at
// most 100 plans, a plan at most 150 skills, a name at most 50 characters.
//
// Once per corp, the first time it sees a player CEO, the composition root
// supplies editable T1 fits and matching plans. Older adapters without that
// writer retain the empty example plans. Deleted examples never come back.

const {
  OCCUPATIONS,
  SUB_OCCUPATIONS,
  parseStepName,
  stepName,
} = require("./occupations");

const DEFAULT_REFRESH_MS = 5_000;
const EXAMPLE_DESCRIPTION = "Example created by Dynamic Corp. Add the skills this step needs; " +
  "members train All 1, <Occupation> 1, All 2, <Occupation> 2 and so on. See Help in the LU Corp window.";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function nameKey(name) {
  return String(name || "").trim().replace(/\s+/g, " ").toLowerCase();
}

// One requirement in any of the shapes raw's plan rows may carry:
// [typeID, level], { typeID, level }, { skillTypeID, level } or
// { skillTypeID, toLevel }.
function normalizeEntry(entry) {
  if (Array.isArray(entry)) {
    return { typeID: toPositiveInt(entry[0], 0), level: Math.min(5, toPositiveInt(entry[1], 0)) };
  }
  if (!entry || typeof entry !== "object") return { typeID: 0, level: 0 };
  return {
    typeID: toPositiveInt(entry.typeID ?? entry.skillTypeID ?? entry.skillTypeId, 0),
    level: Math.min(5, toPositiveInt(entry.level ?? entry.toLevel ?? entry.targetLevel, 0)),
  };
}

function normalizePlan(plan) {
  if (!plan || typeof plan !== "object") return null;
  const name = String(plan.name || "").trim();
  if (!name) return null;
  const raw = plan.requirements ?? plan.skillRequirements ?? plan.skills ?? [];
  const entries = (Array.isArray(raw) ? raw : []).map(normalizeEntry).filter((entry) => entry.typeID > 0 && entry.level > 0);
  return { name, entries };
}

// deps: {
//   listCorpPlans(corporationID) -> [plan]            (raw)
//   createCorpPlan(corporationID, { name, description, requirements })  (raw)
//   repo: { read(path) -> value|null, write(path, value) -> { success } }
//   seedExamples?(corporationID) -> { created, skipped, failed, defaultsVersion }
//   now?, refreshMs?, log?
// }
// The newest example set seedExamples writes (starterExamples DEFAULTS_VERSION).
const EXAMPLES_VERSION = 2;

function createCorpSkillPlans(deps = {}) {
  for (const name of ["listCorpPlans", "createCorpPlan"]) {
    if (typeof deps[name] !== "function") throw new TypeError(`createCorpSkillPlans requires ${name}`);
  }
  if (!deps.repo) throw new TypeError("createCorpSkillPlans requires repo");
  const { repo } = deps;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const refreshMs = Math.max(0, Number(deps.refreshMs ?? DEFAULT_REFRESH_MS));
  const log = deps.log || null;
  // corporationID -> { readAtMs, rows: [plan], steps }
  const cache = new Map();

  function readRows(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return { rows: [], steps: null };
    const cached = cache.get(corpID);
    const nowMs = now();
    if (cached && nowMs - cached.readAtMs < refreshMs) return cached;
    let raw = [];
    try {
      raw = deps.listCorpPlans(corpID) || [];
    } catch (error) {
      if (log) log.warn(`[careers] corp ${corpID} skill plans unreadable: ${error.message}`);
    }
    const rows = (Array.isArray(raw) ? raw : Object.values(raw || {})).map(normalizePlan).filter(Boolean);
    const next = { readAtMs: nowMs, rows, steps: null };
    cache.set(corpID, next);
    return next;
  }

  function forget(corporationID) {
    cache.delete(toPositiveInt(corporationID, 0));
  }

  // The corp's plans read as ladder steps:
  //   { byKey: Map<key, Map<step, plan>>, duplicates: [{ key, step, names }],
  //     unknown: [{ name, word, step }] }
  // key is "all" or an occupation key. Two plans for one step: the first
  // listed wins and both names are reported.
  function stepPlans(corporationID) {
    const state = readRows(corporationID);
    if (state.steps) return state.steps;
    const byKey = new Map();
    const duplicates = new Map();
    const unknown = [];
    for (const plan of state.rows) {
      const parsed = parseStepName(plan.name);
      if (!parsed) continue;
      if (parsed.unknown) {
        unknown.push({ name: plan.name, word: parsed.word, step: parsed.step });
        continue;
      }
      if (!byKey.has(parsed.key)) byKey.set(parsed.key, new Map());
      const steps = byKey.get(parsed.key);
      const existing = steps.get(parsed.step);
      if (existing) {
        const dupKey = `${parsed.key}:${parsed.step}`;
        if (!duplicates.has(dupKey)) duplicates.set(dupKey, { key: parsed.key, step: parsed.step, names: [existing.name] });
        duplicates.get(dupKey).names.push(plan.name);
        continue;
      }
      steps.set(parsed.step, { ...plan, step: parsed.step, label: parsed.label });
    }
    state.steps = { byKey, duplicates: [...duplicates.values()], unknown };
    return state.steps;
  }

  // The plan of one step, or null.
  function stepPlan(corporationID, key, step) {
    const steps = stepPlans(corporationID).byKey.get(key);
    return (steps && steps.get(step)) || null;
  }

  // Changes whenever the corp's step plans change.
  function fingerprint(corporationID) {
    const state = readRows(corporationID);
    if (state.fingerprint === undefined) {
      state.fingerprint = JSON.stringify(state.rows
        .filter((plan) => parseStepName(plan.name))
        .map((plan) => [plan.name, plan.entries.map((entry) => [entry.typeID, entry.level])]));
    }
    return state.fingerprint;
  }

  // ---- example plans ----

  function exampleNames() {
    return [
      stepName("all", 1),
      ...Object.keys(OCCUPATIONS).map((key) => stepName(key, 1)),
      ...Object.keys(SUB_OCCUPATIONS).map((key) => stepName(key, 1)),
    ];
  }

  function examplesRecord(corporationID) {
    const value = repo.read(`/examplesCreated/${toPositiveInt(corporationID, 0)}`);
    return value && typeof value === "object" ? value : null;
  }

  // Creates the empty example plans for a corp, once. A step that already has
  // a plan is left alone. Returns { created, skipped, failed }, or null when
  // the corp already had its examples.
  function ensureExamples(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const prior = corpID ? examplesRecord(corpID) : null;
    if (!corpID) return null;
    // Marker without a defaultsVersion = version 1 (the first example set). A corp seeded under an older set is topped
    // up with the newer steps only (seedExamples { sinceVersion }); the legacy empty-plan path never tops up.
    const priorVersion = prior ? Number(prior.defaultsVersion) || 1 : 0;
    if (prior && (typeof deps.seedExamples !== "function" || priorVersion >= EXAMPLES_VERSION)) return null;
    forget(corpID);
    if (typeof deps.seedExamples === "function") {
      const result = deps.seedExamples(corpID, prior ? { sinceVersion: priorVersion } : {});
      // Fits and plans are durable before this marker. A refused write must
      // not permanently suppress the missing defaults on the next startup.
      if (!result.failed.length) {
        const written = repo.write(`/examplesCreated/${corpID}`, { corporationID: corpID, atMs: now(), ...result });
        if (!written || written.success !== true) result.failed.push({ name: "starter marker", errorMsg: written && written.errorMsg || "write failed" });
      }
      forget(corpID);
      if (log) {
        const text = `[careers] corp ${corpID}: starter examples created (${result.created.length}), kept (${result.skipped.length})`;
        if (result.failed.length) log.warn(`${text}; refused: ${result.failed.map((entry) => `${entry.name} (${entry.errorMsg})`).join(", ")}`);
        else log.info(text);
      }
      return result;
    }
    const created = [];
    const skipped = [];
    const failed = [];
    for (const name of exampleNames()) {
      const parsed = parseStepName(name);
      if (stepPlan(corpID, parsed.key, parsed.step)) {
        skipped.push(name);
        continue;
      }
      try {
        const result = deps.createCorpPlan(corpID, { name, description: EXAMPLE_DESCRIPTION, requirements: [] });
        if (result && result.success === false) failed.push({ name, errorMsg: result.errorMsg || "refused" });
        else created.push(name);
      } catch (error) {
        failed.push({ name, errorMsg: error.message });
      }
    }
    repo.write(`/examplesCreated/${corpID}`, { corporationID: corpID, atMs: now(), created, skipped, failed });
    forget(corpID);
    if (log) {
      log.info(`[careers] corp ${corpID}: example skill plans created (${created.length})` +
        (skipped.length ? `, ${skipped.length} already there` : "") +
        (failed.length ? `, ${failed.length} refused: ${failed.map((entry) => `${entry.name} (${entry.errorMsg})`).join(", ")}` : ""));
    }
    return { created, skipped, failed };
  }

  return Object.freeze({
    ensureExamples,
    exampleNames,
    fingerprint,
    forget,
    stepPlan,
    stepPlans,
  });
}

module.exports = { createCorpSkillPlans, normalizePlan };
