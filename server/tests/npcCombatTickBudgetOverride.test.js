"use strict";
// Port 261115.2, decision D1: LU's NPC combat think budget is 8 ms per scene per
// tick (stock 20). EVEJS_NPC_COMBAT_TICK_BUDGET_MS overrides it, read once at load,
// clamped to 1..20; an invalid value keeps 8 with one warning.
// server/src/space/npc/npcBehaviorScheduler.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const MODULE = path.join(__dirname, "../src/space/npc/npcBehaviorScheduler.js");

function loadWith(value) {
  const key = "EVEJS_NPC_COMBAT_TICK_BUDGET_MS";
  const before = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  delete require.cache[require.resolve(MODULE)];
  try {
    return require(MODULE);
  } finally {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
    delete require.cache[require.resolve(MODULE)];
  }
}

test("unset: the combat budget is LU's 8 ms, stock's 20 stays exported", () => {
  const scheduler = loadWith(undefined);
  assert.equal(scheduler.LU_COMBAT_TICK_BUDGET_MS, 8);
  assert.equal(scheduler.DEFAULT_COMBAT_TICK_BUDGET_MS, 20);
  assert.equal(scheduler.resolveNpcBehaviorSchedulerLimits().combatTickBudgetMs, 8);
});

test("a valid override is read once at load and feeds the combat limits", () => {
  const scheduler = loadWith("20");
  assert.equal(scheduler.resolveNpcBehaviorSchedulerLimits().combatTickBudgetMs, 20);
  assert.equal(loadWith("12.5").resolveNpcBehaviorSchedulerLimits().combatTickBudgetMs, 12.5);
});

test("out of range is clamped to 1..20 with one warning; invalid keeps 8 with one warning", () => {
  const { resolveLuCombatTickBudgetMs } = loadWith(undefined);
  const cases = [
    ["", 8, 0], ["  ", 8, 0], [undefined, 8, 0],
    ["8", 8, 0], ["1", 1, 0], ["20", 20, 0],
    ["0", 1, 1], ["-5", 1, 1], ["50", 20, 1],
    ["fast", 8, 1], ["NaN", 8, 1], ["Infinity", 8, 1],
  ];
  for (const [raw, expected, warnings] of cases) {
    const lines = [];
    assert.equal(resolveLuCombatTickBudgetMs(raw, (line) => lines.push(line)), expected, `value ${raw}`);
    assert.equal(lines.length, warnings, `warnings for ${raw}`);
    if (warnings) assert.match(lines[0], /EVEJS_NPC_COMBAT_TICK_BUDGET_MS/);
  }
});
