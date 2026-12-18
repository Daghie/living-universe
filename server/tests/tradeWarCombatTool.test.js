"use strict";

// Market lane C: the CLI that turns two server logs into the owner's combat-effect answer
// (tools/markets-combat-effect.js). The rule itself is tested in tradeWarCombatEffect.test.js; this file
// proves the tool READS the sampler's own log line format, prints the verdict, and its --fail-on-limit
// exit code bites. RED on dev: the tool does not exist there (exit code 2, "Cannot read a log").

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TOOL = path.join(__dirname, "../../tools/markets-combat-effect.js");
const HOUR = 3_600_000, START = 600 * HOUR;

function logOf(perHour, hours = 30) {
  const lines = [];
  for (let hour = 0; hour <= hours; hour += 1) {
    const row = {
      atMs: START + hour * HOUR,
      encountersScheduled: Math.round(perHour.scheduled * hour),
      encountersResolved: Math.round(perHour.resolved * hour),
      encountersCalledOff: Math.round(perHour.calledOff * hour),
      responsesDispatched: Math.round(perHour.responses * hour),
      responsesArrived: Math.round(perHour.responses * hour),
      shipLosses: 0, patrolFlights: 40, huntFlights: 18,
      warsOpen: perHour.wars ?? 0, warGoods: 0, warSpendISK: 0, warBudgetISK: 0, warScoreUnits: 0,
    };
    lines.push(`2026-12-07 10:00:00 [LivingEconomy] [TradeWarCombat] ${JSON.stringify(row)}`);
  }
  return lines.join("\n") + "\n";
}

function withLogs(t, offText, onText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mk-c-combat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const off = path.join(dir, "off.log"), on = path.join(dir, "on.log");
  fs.writeFileSync(off, offText);
  fs.writeFileSync(on, onText);
  return { off, on };
}

test("C-tool-1 equal runs report NO MATERIAL LIMIT and exit 0", (t) => {
  const { off, on } = withLogs(t, logOf({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5, wars: 0 }),
    logOf({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5, wars: 1 }));
  const run = spawnSync(process.execPath, [TOOL, "--off", off, "--on", on], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /VERDICT: NO MATERIAL LIMIT/);
  assert.match(run.stdout, /31 samples over 30\.0 sim hours/, "the sampler's own line format was read");
});

test("C-tool-2 a limiting ON run reports the verdict and --fail-on-limit exits 1", (t) => {
  const { off, on } = withLogs(t, logOf({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 }),
    logOf({ scheduled: 1.2, resolved: 0.6, calledOff: 0.1, responses: 0.3, wars: 1 }));
  const run = spawnSync(process.execPath, [TOOL, "--off", off, "--on", on, "--fail-on-limit"], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /VERDICT: LIMITS COMBAT A LOT/);
});

test("C-tool-3 a log with no sampler lines is INCONCLUSIVE, never a pass", (t) => {
  const { off, on } = withLogs(t, "no samples here\n", logOf({ scheduled: 2, resolved: 1, calledOff: 0.1, responses: 0.5 }));
  const run = spawnSync(process.execPath, [TOOL, "--off", off, "--on", on], { encoding: "utf8" });
  assert.equal(run.status, 0, "a report was produced");
  assert.match(run.stdout, /VERDICT: INCONCLUSIVE/);
});
