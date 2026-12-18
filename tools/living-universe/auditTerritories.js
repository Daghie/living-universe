#!/usr/bin/env node
"use strict";
const path = require("path");
const fs = require("fs");
const cp = require("child_process");
const root = path.resolve(__dirname, "../..");
if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") {
  const run = cp.spawnSync(process.execPath, [path.join(root, "tools/with-scratch-store.js"),
    "--world", __filename, ...process.argv.slice(2)], { cwd: root, stdio: "inherit" });
  process.exit(run.status ?? 1);
}
const runtime = require(path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseRuntime"));
const { auditCoverage } = require(path.join(root, "server/src/space/npc/ambientTraffic/livingUniverseCoverage"));
const started = performance.now();
const state = runtime.plan.buildPopulationPlan(Number(process.argv[2]) || 1000, 1700000000000);
const coverage = auditCoverage(state);
const output = { planningMs: Math.round(performance.now() - started),
  pilots: Object.keys(state.actors).length, flights: Object.keys(state.flights).length,
  coverage, ...state.corporateTerritories };
const json = JSON.stringify(output, null, 2) + "\n";
if (process.argv[3]) fs.writeFileSync(path.resolve(process.argv[3]), json);
else process.stdout.write(json);
const selected = output.corporations.filter(c => c.bases.length).length;
const deployed = new Set(Object.values(state.flights).map(f => f.homeCorporationID)).size;
console.log(`Territories: ${selected}/${output.corporations.length} employers have legal bases; ${deployed} deployed; ${coverage.missing.length} invalid origins; ${output.planningMs} ms`);
for (const combat of coverage.combat) {
  console.log(`${combat.corporationName}: ${combat.status}; ${combat.plannedFlights} combat flights; ` +
    `${combat.selectedRouteIDs.length}/${combat.eligibleRouteIDs.length} patrol routes assigned; ` +
    `${combat.coveredSystemIDs.length} systems covered. ${combat.reason}`);
}
process.exitCode = coverage.complete && coverage.combatComplete ? 0 : 1;
