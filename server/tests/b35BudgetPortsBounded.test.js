"use strict";

// Owner-felt hitch (24 Nov, coord GO item 1): the station-collections budget port waited up to 5 s on the game thread. It is resumable (pins below), so it
// waits from the shared tick budget (checkpointBounded) instead; every other budget port keeps the 5 s fence. Red on 58a2d90df (module absent, old lambda).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let api = null;
try { api = require("../src/_secondary/checkpointBudgetPorts"); } catch (_error) { /* RED by the assert below */ }
const need = () => { assert.ok(api && typeof api.isBoundedPort === "function", "src/_secondary/checkpointBudgetPorts.js exists"); return api; };
const read = (...parts) => fs.readFileSync(path.join(__dirname, "..", "src", ...parts), "utf8").replace(/\r\n/g, "\n");

test("the bounded budget ports are exactly [collections, haulerMoveup, miningRefits]; every other port keeps the 5 s fence", () => {
  assert.deepEqual([...need().BOUNDED_PORTS], ["collections", "haulerMoveup", "miningRefits"]);
  for (const port of ["collections", "haulerMoveup", "miningRefits"]) assert.equal(need().isBoundedPort(port), true, `${port} is bounded`);
  for (const port of ["wingTacklerRefit", "shipExchange", "miningSiteFence", "", undefined]) {
    assert.equal(need().isBoundedPort(port), false, `${port} stays on the 5 s fence`);
  }
});

test("(wiring pin) the budget's persist routes bounded ports through checkpointBounded with the budget label, others through persistStateDurably", () => {
  const src = read("space", "npc", "ambientTraffic", "livingUniverseRuntime.js");
  // W2 (853267ef7) rewrote the one-liner into a block so the bounded answer can be told pending from refused; the routing is pinned in its parts:
  // a non-bounded port -> persistStateDurably with the budget label; a bounded port -> checkpointBounded with the budget.<port> label, true only on success.
  assert.match(src, /createCheckpointBudget\(\{ persist: \(nowMs, port\) => \{\n\s+if \(!require\("\.\.\/\.\.\/\.\.\/_secondary\/checkpointBudgetPorts"\)\.isBoundedPort\(port\)\) return persistStateDurably\(nowMs, port \? `budget\.\$\{port\}` : "budget"\);\n\s+const result = checkpointBounded\(nowMs, `budget\.\$\{port\}`\);\n/);
  assert.match(src, /lastBoundedPending\.set\(port, result\?\.success !== true && require\("\.\.\/\.\.\/\.\.\/_secondary\/persistencePending"\)\.isPending\(result\)\);\n\s+return result\?\.success === true;\n\s+\}, log \}\);/);
  assert.match(src, /checkpoint: now => checkpointBudget\.checkpoint\("collections", now\),/);
});

test("(resumability pins) the collection module treats a false checkpoint as 'retry next tick' at all three sites", () => {
  const src = read("_secondary", "manufacturerTransport", "collection.js");
  // fence(): a false checkpoint does not record the fence, advance() asks again next tick
  assert.match(src, /if \(!d\.checkpoint\(nowMs\)\) return false;\n\s+travelFences\.add\(flight\.manufacturerTrip\.id\);/);
  assert.match(src, /if \(!travelFences\.has\(row\.id\)\) fence\(flight, nowMs\);/);
  // finish(): a false checkpoint puts the trip row back and reports failure; onTrip only after success
  assert.match(src, /if \(!d\.checkpoint\(nowMs\)\) \{ flight\.manufacturerTrip = row; mark\(flight\); return false; \}\n\s+active\.delete\(flight\.flightID\); travelFences\.delete\(row\.id\);\n\s+d\.onTrip\?\.\(flight\.lastManufacturerTrip\);/);
  // lose(): returns the checkpoint answer to its caller (the loss pipeline retries a false)
  assert.match(src, /d\.clearCargo\(flight, row\); mark\(flight\);\n\s+return d\.checkpoint\(nowMs\);/);
});
