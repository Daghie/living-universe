"use strict";

// Pure helpers for the NPC think schedule in npcBehaviorLoop.tickScene: which
// controllers are due, in what order, and which per-tick limits apply.

// A scene with this many controllers aggressed within the retaliation memory,
// or this many due at once (a fleet arriving, nobody shot yet), is a combat
// scene and uses the combat limits instead of the normal ones.
const DEFAULT_COMBAT_TICK_BUDGET_MS = 20;
const DEFAULT_COMBAT_MAX_CONTROLLERS_PER_TICK = 512;
const DEFAULT_COMBAT_MIN_CONTROLLERS = 8;
const DEFAULT_COMBAT_BACKLOG_CONTROLLERS = 64;
// LU (port decision D1, 16 Nov 2026): stock's 20 ms per scene per tick is ten times
// LU's normal NPC budget, and a busy LU system has many combat scenes at once. LU
// starts at 8 ms until a timed world run shows 20 ms does not lengthen ticks.
// EVEJS_NPC_COMBAT_TICK_BUDGET_MS (read once at load, 1..20) lets that run compare
// 8 against stock's 20 without a rebuild.
const LU_DEFAULT_COMBAT_TICK_BUDGET_MS = 8;
const LU_COMBAT_TICK_BUDGET_ENV = "EVEJS_NPC_COMBAT_TICK_BUDGET_MS";
const LU_COMBAT_TICK_BUDGET_MIN_MS = 1;
const LU_COMBAT_TICK_BUDGET_MAX_MS = DEFAULT_COMBAT_TICK_BUDGET_MS;

// Unset or blank: the default. A number: clamped to 1..20. Anything else: the
// default, with one warning.
function resolveLuCombatTickBudgetMs(raw, warn = () => {}) {
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (text === "") return LU_DEFAULT_COMBAT_TICK_BUDGET_MS;
  const numeric = Number(text);
  if (!Number.isFinite(numeric)) {
    warn(`[NpcScheduler] ${LU_COMBAT_TICK_BUDGET_ENV}="${text}" is not a number; using ${LU_DEFAULT_COMBAT_TICK_BUDGET_MS} ms`);
    return LU_DEFAULT_COMBAT_TICK_BUDGET_MS;
  }
  const clamped = Math.min(LU_COMBAT_TICK_BUDGET_MAX_MS, Math.max(LU_COMBAT_TICK_BUDGET_MIN_MS, numeric));
  if (clamped !== numeric) {
    warn(`[NpcScheduler] ${LU_COMBAT_TICK_BUDGET_ENV}=${text} is outside ${LU_COMBAT_TICK_BUDGET_MIN_MS}..${LU_COMBAT_TICK_BUDGET_MAX_MS}; using ${clamped} ms`);
  }
  return clamped;
}

const LU_COMBAT_TICK_BUDGET_MS = resolveLuCombatTickBudgetMs(
  process.env[LU_COMBAT_TICK_BUDGET_ENV],
  (line) => require("../../utils/logger").warn(line),
);

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

// base: the normal limits ({ maxControllersPerTick, tickBudgetMs }); the
// combat limits are fixed.
function resolveNpcBehaviorSchedulerLimits(base = {}) {
  return {
    maxControllersPerTick: Math.max(1, toPositiveInt(base.maxControllersPerTick, 3)),
    tickBudgetMs: Math.max(0, toFiniteNumber(base.tickBudgetMs, 2)),
    combatTickBudgetMs: LU_COMBAT_TICK_BUDGET_MS,
    combatMaxControllersPerTick: DEFAULT_COMBAT_MAX_CONTROLLERS_PER_TICK,
    combatMinControllers: DEFAULT_COMBAT_MIN_CONTROLLERS,
    combatBacklogControllers: DEFAULT_COMBAT_BACKLOG_CONTROLLERS,
  };
}

// The controllers due now, most overdue first (a woken controller's
// nextThinkAtMs is 0, so it leads; ties keep list order), and the limits for
// this scene: the combat limits once at least limits.combatMinControllers were
// aggressed within engagedWithinMs, or at least limits.combatBacklogControllers
// are due. shouldSkip runs once per controller.
function selectPrioritizedControllers(options = {}) {
  const controllers = Array.isArray(options.controllers) ? options.controllers : [];
  const nowMs = toFiniteNumber(options.nowMs, Date.now());
  const shouldSkip = typeof options.shouldSkip === "function" ? options.shouldSkip : () => false;
  const engagedWithinMs = Math.max(0, toFiniteNumber(options.engagedWithinMs, 60_000));
  const limits = options.limits || resolveNpcBehaviorSchedulerLimits();
  const due = [];
  let engaged = 0;
  for (const controller of controllers) {
    const aggressedAtMs = toFiniteNumber(controller && controller.lastAggressedAtMs, 0);
    if (aggressedAtMs > 0 && nowMs - aggressedAtMs <= engagedWithinMs) engaged += 1;
    if (shouldSkip(controller)) continue;
    if (toFiniteNumber(controller && controller.nextThinkAtMs, 0) > nowMs) continue;
    due.push(controller);
  }
  due.sort((left, right) => toFiniteNumber(left.nextThinkAtMs, 0) - toFiniteNumber(right.nextThinkAtMs, 0));
  const backlog = due.length >= limits.combatBacklogControllers;
  const combatScene = engaged >= limits.combatMinControllers || backlog;
  return {
    due,
    engaged,
    backlog,
    combatScene,
    maxControllersPerTick: combatScene ? limits.combatMaxControllersPerTick : limits.maxControllersPerTick,
    tickBudgetMs: combatScene ? limits.combatTickBudgetMs : limits.tickBudgetMs,
  };
}

module.exports = {
  DEFAULT_COMBAT_TICK_BUDGET_MS,
  LU_COMBAT_TICK_BUDGET_MS,
  LU_COMBAT_TICK_BUDGET_ENV,
  LU_DEFAULT_COMBAT_TICK_BUDGET_MS,
  resolveLuCombatTickBudgetMs,
  DEFAULT_COMBAT_MAX_CONTROLLERS_PER_TICK,
  DEFAULT_COMBAT_MIN_CONTROLLERS,
  DEFAULT_COMBAT_BACKLOG_CONTROLLERS,
  resolveNpcBehaviorSchedulerLimits,
  selectPrioritizedControllers,
};
