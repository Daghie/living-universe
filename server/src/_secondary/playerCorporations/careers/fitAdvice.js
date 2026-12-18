"use strict";

// Fix advice for a fit that does not online (CPU, power grid or calibration),
// worked out with the same eve.js sums as lib/careers/fitOnline, so the
// numbers in the advice are exact.
//
// advise({ hullTypeID, slots, levels, reason | resource, requirementTypeIDs, heavyOnly })
//   -> { resource, skill, pair, heavy } or null when eve.js could not say
//   skill: { typeID, name, level, effect }  the cheapest single skill change
//          that makes the fit online (fewest skill points to train, at rank
//          1; the first listed skill on a tie), else null
//   pair:  [skill, skill] the cheapest two skill changes, in the same skill
//          points, when no single one is enough, else null
// A skill is a candidate when its level V moves any resource the fit is short
// of, so a fit short of both CPU and power grid can get a pair of one each.
//   heavy: [{ typeID, name, uses, count }]  the two modules that use the most
//          of the short resource, with what one of each uses
// effect reads "gives 151.8 MW" (the hull's output goes up) or "cuts the fit
// to 120 tf" (the fit's own use goes down).

const { RESOURCE_OF_REASON, amount } = require("./fitMessages");

// The skills that move CPU, power grid or calibration for most fits. Every
// skill in the fit's own required-skill closure is tried too.
const FITTING_SKILLS = Object.freeze([
  "Power Grid Management",
  "CPU Management",
  "Weapon Upgrades",
  "Advanced Weapon Upgrades",
  "Shield Upgrades",
  "Energy Grid Upgrades",
  "Electronics Upgrades",
]);

const MAX_PAIR_CANDIDATES = 8;
const HEAVY_COUNT = 2;
const RESOURCE_KEYS = Object.freeze(["cpu", "power", "calibration"]);
// Skill points a rank 1 skill holds at each level; the cost of a change is
// the difference (rank scales both sides alike, so it is left out).
const SKILL_POINTS = Object.freeze([0, 250, 1415, 8000, 45255, 256000]);

function trainingCost(from, to) {
  return SKILL_POINTS[to] - SKILL_POINTS[Math.max(0, Math.min(5, from))];
}

function createFitAdvice(deps = {}) {
  const fitOnline = deps.fitOnline && typeof deps.fitOnline.check === "function" ? deps.fitOnline : null;
  const itemTypeIDByName = typeof deps.itemTypeIDByName === "function" ? deps.itemTypeIDByName : () => 0;
  const itemNameByTypeID = typeof deps.itemNameByTypeID === "function" ? deps.itemNameByTypeID : () => null;
  const log = deps.log || null;

  function nameOf(typeID) {
    try {
      return itemNameByTypeID(typeID) || `Item ${typeID}`;
    } catch (_) {
      return `Item ${typeID}`;
    }
  }

  function candidateTypeIDs(requirementTypeIDs) {
    const ids = [];
    for (const name of FITTING_SKILLS) {
      let typeID = 0;
      try { typeID = Math.trunc(Number(itemTypeIDByName(name, "fit advice")) || 0); } catch (_) { typeID = 0; }
      if (typeID > 0 && !ids.includes(typeID)) ids.push(typeID);
    }
    for (const value of requirementTypeIDs || []) {
      const typeID = Math.trunc(Number(value) || 0);
      if (typeID > 0 && !ids.includes(typeID)) ids.push(typeID);
    }
    return ids;
  }

  function withLevels(levels, changes) {
    const next = new Map(levels);
    for (const [typeID, level] of changes) next.set(typeID, level);
    return next;
  }

  function effectOf(resource, base, result) {
    const index = resource;
    if (Math.abs(result[index][1] - base[index][1]) > 1e-6) return `gives ${amount(resource, result[index][1])}`;
    return `cuts the fit to ${amount(resource, result[index][0])}`;
  }

  function advise({ hullTypeID, slots, levels, reason, resource: wanted, requirementTypeIDs, heavyOnly } = {}) {
    if (!fitOnline) return null;
    const resource = wanted || RESOURCE_OF_REASON[reason] || null;
    if (!resource) return null;
    const have = levels instanceof Map ? levels : new Map(levels || []);
    const fitted = (Array.isArray(slots) ? slots : []).filter((entry) => Array.isArray(entry) && entry[0] > 0);
    const base = fitOnline.check({ hullTypeID, slots: fitted, levels: have });
    if (!base) return null;
    const answer = { resource, skill: null, pair: null, heavy: heavyModules({ hullTypeID, fitted, have, resource, base }) };
    if (heavyOnly) return answer;
    try {
      // Every resource the fit is short of, not only the first one reported.
      const short = RESOURCE_KEYS.filter((key) => base[key] && base[key][0] > base[key][1] + 1e-6);
      if (!short.includes(resource)) short.push(resource);
      const candidates = [];
      for (const typeID of candidateTypeIDs(requirementTypeIDs)) {
        const current = have.get(typeID) || 0;
        if (current >= 5) continue;
        // Worth trying only when V changes a short resource.
        const atFive = fitOnline.check({ hullTypeID, slots: fitted, levels: withLevels(have, [[typeID, 5]]) });
        if (!atFive) continue;
        const moves = short.some((key) => Math.abs(atFive[key][0] - base[key][0]) >= 1e-6 || Math.abs(atFive[key][1] - base[key][1]) >= 1e-6);
        if (!moves) continue;
        candidates.push({ typeID, current });
      }
      let best = null;
      for (const candidate of candidates) {
        for (let level = candidate.current + 1; level <= 5; level += 1) {
          const result = fitOnline.check({ hullTypeID, slots: fitted, levels: withLevels(have, [[candidate.typeID, level]]) });
          if (result && result.ok) {
            const cost = trainingCost(candidate.current, level);
            if (!best || cost < best.cost) {
              best = { cost, typeID: candidate.typeID, name: nameOf(candidate.typeID), level, effect: effectOf(resource, base, result) };
            }
            break;
          }
        }
      }
      if (best) {
        const { cost, ...skill } = best;
        answer.skill = skill;
      } else {
        answer.pair = cheapestPair({ hullTypeID, fitted, have, resource, base, candidates: candidates.slice(0, MAX_PAIR_CANDIDATES) });
      }
    } catch (error) {
      if (log) log.warn(`[careers] fit advice for hull ${hullTypeID} failed: ${error.message}`);
    }
    return answer;
  }

  // The two skill changes with the fewest skill points between them that
  // online the fit (both raised; one alone is the single-skill answer).
  function cheapestPair({ hullTypeID, fitted, have, candidates }) {
    let best = null;
    for (let left = 0; left < candidates.length; left += 1) {
      for (let right = left + 1; right < candidates.length; right += 1) {
        const a = candidates[left];
        const b = candidates[right];
        // The lowest B level that works only falls as A rises.
        let topB = 5;
        for (let levelA = a.current + 1; levelA <= 5; levelA += 1) {
          for (let levelB = b.current + 1; levelB <= topB; levelB += 1) {
            const result = fitOnline.check({
              hullTypeID, slots: fitted, levels: withLevels(have, [[a.typeID, levelA], [b.typeID, levelB]]),
            });
            if (!(result && result.ok)) continue;
            const cost = trainingCost(a.current, levelA) + trainingCost(b.current, levelB);
            if (!best || cost < best.cost) best = { cost, a, b, levelA, levelB };
            topB = levelB;
            break;
          }
        }
      }
    }
    if (!best) return null;
    return [
      { typeID: best.a.typeID, name: nameOf(best.a.typeID), level: best.levelA, effect: null },
      { typeID: best.b.typeID, name: nameOf(best.b.typeID), level: best.levelB, effect: null },
    ];
  }

  // What one module of each fitted type uses of the short resource: the
  // fit's load with and without it.
  function heavyModules({ hullTypeID, fitted, have, resource, base }) {
    const byType = new Map();
    for (const entry of fitted) byType.set(entry[0], (byType.get(entry[0]) || 0) + 1);
    const out = [];
    for (const [typeID, count] of byType) {
      const index = fitted.findIndex((entry) => entry[0] === typeID);
      const rest = fitted.filter((entry, position) => position !== index);
      const without = fitOnline.check({ hullTypeID, slots: rest, levels: have });
      if (!without) continue;
      const uses = Math.round((base[resource][0] - without[resource][0]) * 100) / 100;
      if (uses > 0) out.push({ typeID, name: nameOf(typeID), uses, count });
    }
    out.sort((left, right) => right.uses - left.uses || left.typeID - right.typeID);
    return out.slice(0, HEAVY_COUNT);
  }

  return Object.freeze({ advise, available: Boolean(fitOnline) });
}

module.exports = { FITTING_SKILLS, createFitAdvice };
