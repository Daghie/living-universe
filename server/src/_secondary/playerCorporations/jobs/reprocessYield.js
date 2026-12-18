"use strict";

// Yield and waste scoring for reprocessing (reprocessing plan, step R-1).
//
// Who reprocesses corp ore should be the member who wastes least of it. Two
// numbers serve that:
//   - wasteOf(quotes, adjustedPrice): ISK lost to a member's skills and to the
//     station's tax, read from eve.js's own quote, so implants, standings and
//     rigs count the day eve.js sees them. Lower is better.
//   - estimateYield(...): a pure copy of eve.js's skill formula, only to
//     pre-rank members cheaply and for tests.
// Nothing here picks a member or runs a reprocess; later steps use it.
//
// eve.js's formula (services/reprocessing/reprocessingRuntime.js):
//   yield = clamp(stationEfficiency x skillMultiplier, 0, 1)
//   ore and ice (types with a reprocessingSkillType): Reprocessing x
//     Reprocessing Efficiency x the type's own processing skill
//   everything else (scrap): Scrapmetal Processing only
//   each skill term = 1 + level x refiningYieldMutator / 100
// Implants are left out of estimateYield for now (the plan's Q-R9); eve.js
// multiplies them in on top, and wasteOf, read from eve.js's quote, has them.

// Copies of eve.js's reprocessingConstants, used when eve.js does not supply
// them. test/reprocessYield.test.js pins them to eve.js's values.
const TYPE_REPROCESSING = 3385;
const TYPE_REPROCESSING_EFFICIENCY = 3389;
const TYPE_SCRAPMETAL_PROCESSING = 12196;
const DEFAULT_STATION_REPROCESSING_EFFICIENCY = 0.5;

// refiningYieldMutator per level, in percent (the SDE's values on TQ). Ore
// processing skills (Simple Ore Processing and the like) are 2 each.
const FALLBACK_YIELD_PERCENT = Object.freeze({
  [TYPE_REPROCESSING]: 3,
  [TYPE_REPROCESSING_EFFICIENCY]: 2,
  [TYPE_SCRAPMETAL_PROCESSING]: 2,
});
const FALLBACK_ORE_SKILL_PERCENT = 2;

const FALLBACK_CONSTANTS = Object.freeze({
  TYPE_REPROCESSING,
  TYPE_REPROCESSING_EFFICIENCY,
  TYPE_SCRAPMETAL_PROCESSING,
  DEFAULT_STATION_REPROCESSING_EFFICIENCY,
});

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function levelOf(skills, skillTypeID) {
  if (!skills || !skillTypeID) return 0;
  const id = Number(skillTypeID);
  let value = skills instanceof Map ? (skills.has(id) ? skills.get(id) : skills.get(String(id))) : skills[id];
  // eve.js's skill maps (and lib/careers/dogmaSkillMap) hold records, not levels.
  if (value && typeof value === "object") value = value.effectiveSkillLevel ?? value.trainedSkillLevel ?? value.skillLevel;
  return Math.max(0, toInt(value, 0));
}

// skills: { [typeID]: level }, a Map of levels, or eve.js's Map of skill
// records. Injected lookups (all optional, with fallbacks):
//   constants                 the three skill type IDs and the default station efficiency
//   yieldPercentPerLevel(id)  refiningYieldMutator of a skill, in percent; a
//                             finite answer (0 included) is used as eve.js would
//   oreSkillOf(typeID)        the type's own processing skill (eve.js's
//                             reprocessingSkillType), 0 for scrap and the like
function estimateYield({ skills, typeID, stationEfficiency, constants, yieldPercentPerLevel, oreSkillOf } = {}) {
  const ids = { ...FALLBACK_CONSTANTS, ...(constants || {}) };
  const givenEfficiency = stationEfficiency == null || stationEfficiency === "" ? NaN : Number(stationEfficiency);
  const efficiency = Number.isFinite(givenEfficiency)
    ? givenEfficiency
    : ids.DEFAULT_STATION_REPROCESSING_EFFICIENCY;
  const percentOf = (skillTypeID) => {
    const answer = typeof yieldPercentPerLevel === "function" ? yieldPercentPerLevel(skillTypeID) : undefined;
    const injected = answer == null ? NaN : Number(answer);
    if (Number.isFinite(injected) && injected >= 0) return injected;
    return FALLBACK_YIELD_PERCENT[skillTypeID] ?? FALLBACK_ORE_SKILL_PERCENT;
  };
  const term = (skillTypeID) => {
    const level = levelOf(skills, skillTypeID);
    return level <= 0 ? 1 : 1 + (level * percentOf(skillTypeID)) / 100;
  };
  const oreSkill = typeof oreSkillOf === "function" ? toInt(oreSkillOf(typeID), 0) : 0;
  const multiplier = oreSkill > 0
    ? term(ids.TYPE_REPROCESSING) * term(ids.TYPE_REPROCESSING_EFFICIENCY) * term(oreSkill)
    : term(ids.TYPE_SCRAPMETAL_PROCESSING);
  return Math.max(0, Math.min(1, efficiency * multiplier));
}

// ISK lost: what the quote leaves unrecovered, at adjusted prices, plus the
// tax the quote charges. adjustedPrice(typeID) -> ISK per unit.
function wasteOf(quotes, adjustedPrice) {
  let waste = 0;
  for (const quote of Array.isArray(quotes) ? quotes : []) {
    for (const entry of quote.recoverables || []) {
      const lost = Math.max(0, Number(entry.unrecoverable) || 0);
      if (lost > 0) waste += lost * (Number(adjustedPrice(toInt(entry.typeID, 0))) || 0);
    }
    waste += Math.max(0, Number(quote.totalISKCost) || 0);
  }
  return waste;
}

// deps.buildQuotes(session, itemIDs): eve.js's buildReprocessingQuotesForItems.
// The caller supplies the stand-in session, docked at the refining station.
//
// eve.js leaves out, without an error, any item the session may not take (no
// Hangar Take role on that division) or cannot reprocess. Waste is only
// comparable between members over the same items, so quoteWith names those as
// missingItemIDs; a caller ranking members must not compare quotes where they
// differ.
function createReprocessYield(deps = {}) {
  const { buildQuotes, adjustedPrice } = deps;
  if (typeof buildQuotes !== "function") throw new TypeError("createReprocessYield requires buildQuotes");
  const price = typeof adjustedPrice === "function" ? adjustedPrice : () => 0;

  function quoteWith({ session, itemIDs } = {}) {
    const requested = Array.isArray(itemIDs) ? itemIDs : [];
    const result = buildQuotes(session, requested);
    if (!result || !result.success || !result.data) {
      return { success: false, quotes: [], missingItemIDs: [], errorMsg: String((result && result.errorMsg) || "REPROCESSING_QUOTE_FAILED") };
    }
    const byItem = result.data.quotesByItemID;
    const quotes = (byItem instanceof Map ? [...byItem.values()] : Array.isArray(byItem) ? byItem : Object.values(byItem || {}))
      .filter(Boolean);
    const quoted = new Set(quotes.map((quote) => toInt(quote.itemID, 0)));
    // eve.js takes item IDs or { itemID } references.
    const missingItemIDs = [...new Set(requested.map((ref) => toInt(ref && typeof ref === "object" ? ref.itemID : ref, 0)))]
      .filter((itemID) => itemID > 0 && !quoted.has(itemID));
    return { success: true, quotes, missingItemIDs, errorMsg: null };
  }

  return {
    quoteWith,
    wasteOf: (quotes) => wasteOf(quotes, price),
    estimateYield: (args) => estimateYield({
      constants: deps.constants,
      yieldPercentPerLevel: deps.yieldPercentPerLevel,
      oreSkillOf: deps.oreSkillOf,
      ...args,
    }),
  };
}

module.exports = {
  FALLBACK_CONSTANTS, FALLBACK_YIELD_PERCENT, FALLBACK_ORE_SKILL_PERCENT,
  createReprocessYield, estimateYield, wasteOf,
};
