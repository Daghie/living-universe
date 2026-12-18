"use strict";

// A player corporation's reputation with would-be recruits: a score from 0 to
// 100 that sets how many pilots apply. Each input is registered by the phase
// that has the data for it. Phase 4 registers age, size, HQ security and tax
// rate; kills, losses and wealth (Phase 5) and the buyback and SRP record
// (Phase 7) register their own.
//
// An input is { id, evaluate(context) -> { points, detail } | null }. The
// context is built once per evaluation by the recruitment module:
// { corporation, memberCount, homeSecurity, taxRate, ageDays, nowMs }.

const BASE_SCORE = 25;
const MIN_SCORE = 0;
const MAX_SCORE = 100;
const TIERS = Object.freeze([
  { atLeast: 70, label: "Respected" },
  { atLeast: 30, label: "Known" },
  { atLeast: 0, label: "Unknown" },
]);
// The tax rate pilots expect from a corp; each point above it costs two.
const EXPECTED_TAX_RATE = 0.08;

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function percent(rate) {
  return `${Math.round((Number(rate) || 0) * 1000) / 10}%`;
}

// A corp gains a point every three days, up to 15 at about six weeks.
const ageInput = Object.freeze({
  id: "age",
  evaluate(context) {
    if (!Number.isFinite(context.ageDays)) return { points: 0, detail: "Corp age unknown" };
    const days = Math.max(0, Math.floor(context.ageDays));
    return { points: Math.min(15, Math.floor(days / 3)), detail: `Corp age ${days}d` };
  },
});

// Pilots join corps that already have people: 4 points per doubling.
const sizeInput = Object.freeze({
  id: "size",
  evaluate(context) {
    const members = Math.max(0, Math.trunc(Number(context.memberCount) || 0));
    return {
      points: Math.min(15, Math.round(4 * Math.log2(1 + members))),
      detail: `${members} member${members === 1 ? "" : "s"}`,
    };
  },
});

// High-sec HQs draw the most pilots; null-sec and wormhole HQs put rookies off.
const securityInput = Object.freeze({
  id: "hqSecurity",
  evaluate(context) {
    const security = Number(context.homeSecurity);
    if (!Number.isFinite(security)) return { points: 0, detail: "No HQ system" };
    const rounded = Math.round(security * 10) / 10;
    if (rounded >= 0.5) return { points: 8, detail: `High-sec HQ (${rounded.toFixed(1)})` };
    if (rounded > 0) return { points: 0, detail: `Low-sec HQ (${rounded.toFixed(1)})` };
    return { points: -5, detail: `Null-sec HQ (${rounded.toFixed(1)})` };
  },
});

const taxInput = Object.freeze({
  id: "taxRate",
  evaluate(context) {
    const rate = clamp(Number(context.taxRate) || 0, 0, 1);
    const points = clamp(Math.round((EXPECTED_TAX_RATE - rate) * 200), -30, 10);
    return { points, detail: `Tax ${percent(rate)} vs ${percent(EXPECTED_TAX_RATE)} expected` };
  },
});

const PHASE_4_INPUTS = Object.freeze([ageInput, sizeInput, securityInput, taxInput]);

function createReputation(options = {}) {
  const inputs = new Map();
  const log = options.log || null;

  function register(input) {
    const id = String(input && input.id || "").trim();
    if (!id || typeof input.evaluate !== "function") {
      return { success: false, errorMsg: "PLAYER_CORP_REPUTATION_INPUT_INVALID" };
    }
    inputs.set(id, input);
    return { success: true };
  }

  function unregister(id) {
    return inputs.delete(String(id || ""));
  }

  function evaluate(context = {}) {
    const factors = [];
    for (const input of inputs.values()) {
      let result = null;
      try {
        result = input.evaluate(context);
      } catch (error) {
        if (log) log.warn(`[PlayerCorpRecruitment] reputation input ${input.id} failed: ${error.message}`);
      }
      if (!result) continue;
      const points = Math.round(Number(result.points) || 0);
      const factor = { id: input.id, points, detail: String(result.detail || input.id) };
      // A program input that is switched off says so, so the panel offers to turn it on.
      if (result.off) factor.off = true;
      factors.push(factor);
    }
    const score = clamp(BASE_SCORE + factors.reduce((sum, factor) => sum + factor.points, 0), MIN_SCORE, MAX_SCORE);
    const tier = TIERS.find((entry) => score >= entry.atLeast) || TIERS[TIERS.length - 1];
    const next = [...TIERS].reverse().find((entry) => entry.atLeast > score) || null;
    return {
      score,
      tier: tier.label,
      nextTier: next ? { label: next.label, atScore: next.atLeast } : null,
      factors: factors.sort((left, right) => Math.abs(right.points) - Math.abs(left.points)),
    };
  }

  for (const input of options.inputs || PHASE_4_INPUTS) register(input);
  return Object.freeze({ evaluate, register, unregister, listInputs: () => [...inputs.keys()] });
}

module.exports = {
  BASE_SCORE,
  EXPECTED_TAX_RATE,
  PHASE_4_INPUTS,
  createReputation,
};
