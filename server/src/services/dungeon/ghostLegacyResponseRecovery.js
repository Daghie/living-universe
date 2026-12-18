"use strict";

// A response fleet is evidence of an earned, already settled countdown. Never
// infer missing phases or replay its explosion while repairing old membership.
const { isDeepStrictEqual } = require("node:util");
const fail = detail => Object.assign(new Error(`GHOST_SAVED_RESPONSE_REPAIR_REQUIRED: ${detail}`), { code: "GHOST_SAVED_RESPONSE_REPAIR_REQUIRED" });
function validateResponse(instance, plan, state) {
  const frozen = instance?.spawnState?.populationHints?.encounters?.find(row => row.key === plan.key);
  if (plan.key !== "response_fleet" || plan.trigger !== "visible_countdown" || state.trigger !== plan.trigger ||
      !frozen || frozen.trigger !== plan.trigger || frozen.roomKey !== plan.roomKey || state.roomKey !== plan.roomKey ||
      frozen.countdownSeconds !== plan.countdownSeconds || !isDeepStrictEqual(frozen.spawnEntries, plan.spawnEntries))
    throw fail("the frozen response plan is missing or contradictory");
  const { armedAtMs, hiddenUntilMs, visibleCountdownSeconds, ghostTimerHazardsVisibleAtMs, spawnedAtMs, triggeredEffectsAtMs } = state;
  const times = [armedAtMs, hiddenUntilMs, visibleCountdownSeconds, ghostTimerHazardsVisibleAtMs, spawnedAtMs, triggeredEffectsAtMs];
  const dueAtMs = hiddenUntilMs + visibleCountdownSeconds * 1000;
  if (times.some(value => !Number.isSafeInteger(value) || value <= 0) || !Number.isSafeInteger(dueAtMs) ||
      hiddenUntilMs <= armedAtMs || ghostTimerHazardsVisibleAtMs < hiddenUntilMs ||
      ghostTimerHazardsVisibleAtMs > spawnedAtMs || spawnedAtMs < dueAtMs || triggeredEffectsAtMs < dueAtMs)
    throw fail("hidden/visible phases or settled response effects are incomplete");
}

module.exports = { validateResponse };
