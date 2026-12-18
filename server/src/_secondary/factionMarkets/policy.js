"use strict";

// #255 faction markets: the owner's numbers in one place.
//
// Source: issue #255, owner answers of 4 October 2026 to the phase plan's
// questions (phase plan section 6 on the issue). Each constant
// names its question. A value the owner did not give is marked "unanswered"
// with the safest reading; the report lists it as an open question.

const DAY_MS = 86_400_000;

module.exports = Object.freeze({
  DAY_MS,

  // Q1: every faction gets one opening grant (config
  // livingEconomyFactionOpeningGrantISK, default 10 billion), exactly once.
  OPENING_GRANT_DEFAULT_ISK: 10_000_000_000,

  // Owner Q15 (4 Oct evening) retires regional shares and the central reserve.
  // The emergency budget is reviewed at most this often (a claim, not cash).
  REBALANCE_INTERVAL_MS: DAY_MS,

  // Q18: an emergency budget of 5% of cash, refilled only by profits. Phase 1
  // only reserves it; Phase 2 spends it.
  EMERGENCY_SHARE: 0.05,

  // Q9: faction-wide open order caps.
  SELL_ORDER_CAP: 128,
  BUY_ORDER_CAP: 500,

  // Q5: reprice at most daily, only when the after-fee gain beats the relist fee.
  REPRICE_INTERVAL_MS: DAY_MS,

  // Q6 / Q17: orders last 30 days; unsold surplus is relisted on 90-day orders.
  ORDER_DURATION_DAYS: 30,
  RELIST_DURATION_DAYS: 90,

  // Q10: factions pay a fully skilled trader's fees (Broker Relations V,
  // Accounting V), with no standings discount.
  TRADER_SKILL_LEVEL: 5,

  // Q14/Q20: Phase 1 sells refined minerals, ice products and finished goods.
  // Finished goods keep twice their spare-fit target. Salvage, scrap and
  // structure parts are not offered (NOT_ALLOWLISTED); ore is never offered.
  FINISHED_GOOD_CATEGORIES: Object.freeze(["ammo", "drone", "combat_module", "freight_module",
    "mining_module", "exploration", "repair", "ship"]),
  SPARE_FIT_KEEP_MULTIPLIER: 2,

  // Q13: per-faction moon-material stockpile quotas, per material, by tier.
  // Q12: every material follows its own target; surplus above the quota sells.
  MOON_QUOTA_BY_TIER: Object.freeze({ R4: 10_000, R8: 5_000, R16: 5_000, R32: 3_000, R64: 1_000 }),

  // Contribution rows kept per faction; totals are kept forever.
  CONTRIBUTION_ROWS: 64,
});
