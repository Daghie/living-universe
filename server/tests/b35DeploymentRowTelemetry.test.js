"use strict";

// Owner hitch item 2 M, measurement only: one INFO line per 10 sim-minutes naming the biggest deployment rows (operations, bytes) and the
// livingCorporationStock flush diff since the last line. Red on 58a2d90df (modules/accessors absent).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let api = null;
try { api = require("../src/_secondary/deploymentRowTelemetry"); } catch (_error) { /* RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.createDeploymentRowTelemetry === "function", "src/_secondary/deploymentRowTelemetry.js exists"); return api; };

test("the line is logged once per window with the top rows, bytes and the diff delta; the first tick only starts the window", () => {
  const lines = [];
  let diff = { calls: 10, totalMs: 100 };
  const tick = need().createDeploymentRowTelemetry({
    top: count => [{ corporationID: 7, operations: 900 }, { corporationID: 3, operations: 40 }].slice(0, count),
    rowBytes: id => id * 1000, diffTotals: () => diff, log: { info: line => lines.push(line) }, everyMs: 600_000 });
  assert.equal(tick(0), false, "first tick starts the window");
  assert.equal(tick(599_999), false, "inside the window");
  diff = { calls: 14, totalMs: 3100 };
  assert.equal(tick(600_000), true);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /deployment rows top5: corp=7 ops=900 bytes=7000 \| corp=3 ops=40 bytes=3000;/);
  assert.match(lines[0], /diff since last line: flushes=4 avgMs=750 totalMs=3000/);
  assert.equal(tick(700_000), false, "the next line is a full window later");
});

test("no rows touched and no flushes -> no line; a failing accessor never reaches the caller's flow (null accessors are tolerated)", () => {
  const lines = [];
  const tick = need().createDeploymentRowTelemetry({ top: () => [], rowBytes: () => 0, diffTotals: () => null, log: { info: line => lines.push(line) }, everyMs: 10 });
  tick(0);
  assert.equal(tick(100), false);
  assert.deepEqual(lines, []);
});

test("the deployment stock keeps per-corporation operation counts on save and reports the top rows + one row's bytes", () => {
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const rows = new Map();
  const stock = createDeploymentStock({ read: (key, fallback) => rows.get(key) || fallback, write: (key, row) => { rows.set(key, structuredClone(row)); return true; }, now: () => 100 });
  const fit = [{ typeID: 587, quantity: 1 }];
  for (let i = 0; i < 3; i += 1) stock.credit({ corporationID: 42, stationID: 10, token: `a${i}`, items: fit });
  stock.credit({ corporationID: 43, stationID: 10, token: "b0", items: fit });
  assert.deepEqual(stock.topRows(5), [{ corporationID: 42, operations: 3 }, { corporationID: 43, operations: 1 }]);
  assert.deepEqual(stock.topRows(1), [{ corporationID: 42, operations: 3 }]);
  assert.ok(stock.rowBytes(42) > stock.rowBytes(43), "the bigger row serialises bigger");
});

test("the block ledger exposes the cumulative diff totals of one table", () => {
  const ledger = require("../src/utils/mainThreadBlockLedger");
  assert.equal(typeof ledger.phaseTotalsFor, "function");
  const before = ledger.phaseTotalsFor("diff", "b35TelemetryTable");
  assert.equal(before, null);
  ledger.recordPhase("diff", "b35TelemetryTable", performance.now(), 5);
  const after = ledger.phaseTotalsFor("diff", "b35TelemetryTable");
  assert.equal(after.calls, 1);
  assert.ok(after.totalMs > 0);
});

test("(pin) the economy prune pass drives the telemetry through the three accessors and never throws", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingEconomyRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(src, /deploymentRowTelemetry \|\|= require\("\.\.\/\.\.\/\.\.\/_secondary\/deploymentRowTelemetry"\)\.createDeploymentRowTelemetry\(\{/);
  assert.match(src, /top: count => getCorporationStockLedger\(\)\.deployments\?\.topRows\?\.\(count\),/);
  assert.match(src, /diffTotals: \(\) => require\("\.\.\/\.\.\/\.\.\/utils\/mainThreadBlockLedger"\)\.phaseTotalsFor\("diff", "livingCorporationStock"\),/);
  assert.match(src, /deploymentRowTelemetry\(nowMs\);\n\s+\} catch \(_telemetryError\) \{ \/\* measurement only \*\/ \}/);
});
