"use strict";

// Whether a world uses the Phase 1 local prices and the small local start stock.
//
// Three inputs, in this order:
//   1. The owner's override, livingEconomyLocalPricing: "on" or "off". It wins both ways.
//   2. Otherwise ("auto", the default) the policy recorded in the economy runtime state.
//   3. A state with no recorded policy is a world made before this existed: OFF.
//
// The policy is written once, when the world's economy state is first created, like
// stationTradingPolicy: a NEW world is recorded ON, a world that already has a saved state is
// recorded OFF and stays OFF on every later boot. An upgrade never flips an existing world.
//
// "New world" means the economy state read at boot carries no createdAtMs. Every saved economy
// state has one (initialize() stamps it before the first save), and a default state has none.

const CONFIG_KEY = "livingEconomyLocalPricing";
const MODES = Object.freeze(["auto", "on", "off"]);

function modeOf(config) {
  const raw = config ? config[CONFIG_KEY] : undefined;
  if (raw === true) return "on";
  if (raw === false) return "off";
  const text = String(raw === undefined || raw === null ? "auto" : raw).trim().toLowerCase();
  return MODES.includes(text) ? text : "auto";
}

function recordPolicy(state, { isNewWorld, nowMs }) {
  if (!state || state.localPricingPolicy) return state && state.localPricingPolicy;
  state.localPricingPolicy = {
    enabled: isNewWorld === true,
    opening: isNewWorld === true ? "new-world" : "existing-world-preserved",
    recordedAtMs: nowMs,
    // Owner, 17 Dec 2026: a new world's market seed is left exactly as installed. LU adds no start
    // stock, no starter shop and no price correction to it (normal living-economy trading only).
    ...(isNewWorld === true ? { seedLeftAsInstalled: true } : {}),
  };
  return state.localPricingPolicy;
}

function isEnabled(config, state) {
  const mode = modeOf(config);
  if (mode === "on") return true;
  if (mode === "off") return false;
  return Boolean(state && state.localPricingPolicy && state.localPricingPolicy.enabled === true);
}

module.exports = { CONFIG_KEY, MODES, modeOf, recordPolicy, isEnabled };
