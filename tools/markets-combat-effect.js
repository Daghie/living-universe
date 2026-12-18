#!/usr/bin/env node
"use strict";

// Market lane C measurement (owner Q3, 7 Dec 2026: "test the effects as I fear this will limit combat
// by a lot"). Reads the `[TradeWarCombat] {json}` lines the living economy's sampler stage writes
// (livingEconomyTradeWarCombatSampleEnabled) out of two server logs -- one run with trade wars OFF and
// one with them ON, same seed -- and prints the comparison and the pass/fail rule from
// MARKETS-COMBAT-EFFECT-PLAN-20261207.md. The rule itself lives in
// server/src/_secondary/factionMarkets/combatEffect.js so the tests exercise the same code.
//
// Usage:
//   node tools/markets-combat-effect.js --off <off-run.log> --on <on-run.log> [--tree <tree>]
//   node tools/markets-combat-effect.js --off ... --on ... --json
//
// Exit code: 0 when the report was produced (a verdict of LIMITS is an answer, not an error);
// 2 on bad usage or an unreadable file; 1 with --fail-on-limit when the verdict is LIMITS COMBAT A LOT.

const fs = require("fs");
const path = require("path");

const SAMPLE_LINE = /\[TradeWarCombat\]\s*(\{.*\})\s*$/;

function usage() {
  return "Usage: node tools/markets-combat-effect.js --off <off-run.log> --on <on-run.log> [--tree <tree>] [--json] [--fail-on-limit]";
}

function parseArgs(argv) {
  const options = { off: "", on: "", tree: path.join(__dirname, ".."), json: false, failOnLimit: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--off") options.off = argv[++index] || "";
    else if (arg === "--on") options.on = argv[++index] || "";
    else if (arg === "--tree") options.tree = argv[++index] || "";
    else if (arg === "--json") options.json = true;
    else if (arg === "--fail-on-limit") options.failOnLimit = true;
    else if (arg === "--help" || arg === "-h") { options.help = true; }
    else return { error: `unknown argument "${arg}"` };
  }
  return options;
}

// One JSON sample per matching line; a malformed line is counted and skipped, never guessed at.
function readSamples(file) {
  const text = fs.readFileSync(file, "utf8");
  const samples = [];
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    const match = SAMPLE_LINE.exec(line);
    if (!match) continue;
    try {
      const row = JSON.parse(match[1]);
      if (row && Number(row.atMs) > 0) samples.push(row);
      else malformed += 1;
    } catch (_error) {
      malformed += 1;
    }
  }
  return { samples, malformed };
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

function formatReport(off, on, comparison, files) {
  const lines = [];
  lines.push("MARKETS COMBAT-EFFECT - trade wars ON vs OFF, same seed");
  lines.push(`  OFF log: ${files.off}`);
  lines.push(`  ON  log: ${files.on}`);
  lines.push(`  OFF run: ${off.samples} samples over ${off.hours.toFixed(1)} sim hours`);
  lines.push(`  ON  run: ${on.samples} samples over ${on.hours.toFixed(1)} sim hours`);
  lines.push("");
  lines.push("  metric                                 OFF        ON      ON/OFF");
  for (const row of comparison.rows) {
    const ratio = row.ratio === null ? "   -" : (row.ratio * 100).toFixed(0).padStart(4) + "%";
    lines.push("  " + row.label.padEnd(36) + formatNumber(row.off).padStart(9) +
      formatNumber(row.on).padStart(10) + ratio.padStart(11));
  }
  const sides = comparison.sides || { bySide: [], byFaction: [], fightsPerHour: { off: 0, on: 0 } };
  lines.push("");
  lines.push("  war fights / game hour                " + formatNumber(sides.fightsPerHour.off).padStart(9) +
    formatNumber(sides.fightsPerHour.on).padStart(10));
  lines.push("  ships destroyed / h, by trade-war side");
  for (const row of sides.bySide) {
    lines.push("    " + row.side.padEnd(34) + formatNumber(row.off).padStart(9) + formatNumber(row.on).padStart(10));
  }
  if (sides.byFaction.length) lines.push("  ships destroyed / h, by faction (factionID)");
  for (const row of sides.byFaction) {
    lines.push("    " + String(row.factionID).padEnd(34) + formatNumber(row.off).padStart(9) + formatNumber(row.on).padStart(10));
  }
  lines.push("");
  lines.push(`  combat index (resolved + hull losses + responses): OFF ${formatNumber(comparison.off.index)}/h, ` +
    `ON ${formatNumber(comparison.on.index)}/h`);
  lines.push(`  VERDICT: ${comparison.verdict} - ${comparison.reason}`);
  if (comparison.verdict === "INCONCLUSIVE") {
    lines.push("  (INCONCLUSIVE is never a pass: run both sides for at least 24 sim hours and 6 samples.)");
  }
  return lines.join("\n");
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.error) { console.error(options.error); console.error(usage()); return 2; }
  if (options.help) { console.log(usage()); return 0; }
  if (!options.off || !options.on) { console.error(usage()); return 2; }
  let combatEffect;
  try {
    combatEffect = require(path.join(options.tree, "server/src/_secondary/factionMarkets/combatEffect"));
  } catch (error) {
    console.error(`Cannot load the combat-effect rule from ${options.tree}: ${error.message}`);
    return 2;
  }
  let offSamples, onSamples;
  try {
    offSamples = readSamples(options.off);
    onSamples = readSamples(options.on);
  } catch (error) {
    console.error(`Cannot read a log: ${error.message}`);
    return 2;
  }
  const off = combatEffect.summarizeRun(offSamples.samples, "off");
  const on = combatEffect.summarizeRun(onSamples.samples, "on");
  const comparison = combatEffect.compareRuns(off, on);
  const report = formatReport(off, on, comparison, options);
  if (options.json) {
    console.log(JSON.stringify({ off, on, comparison,
      malformed: { off: offSamples.malformed, on: onSamples.malformed } }, null, 2));
  } else {
    console.log(report);
    if (offSamples.malformed || onSamples.malformed) {
      console.log(`  skipped ${offSamples.malformed + onSamples.malformed} malformed sample line(s)`);
    }
  }
  return options.failOnLimit && comparison.verdict === "LIMITS COMBAT A LOT" ? 1 : 0;
}

process.exitCode = main();
