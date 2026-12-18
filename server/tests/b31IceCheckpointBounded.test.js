"use strict";

// b31 ice-expedition fence (coord GO 79743174; audit: perf-scale/NOTE-b31-ice-expedition-fence-audit-20261123.md): the resumable
// boundaries of a known-space ice expedition wait from the shared tick budget instead of the 5 s `lu.ice-expedition` fence.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

let policy = null;
try { policy = require("../src/_secondary/iceCheckpointPolicy"); } catch (_error) { /* missing module = RED by the assert below */ }
const need = () => { assert.ok(policy && typeof policy.isBoundedBoundary === "function", "src/_secondary/iceCheckpointPolicy.js exists"); return policy; };

test("ice policy: every resumable boundary is bounded; journey-assignment (false = cancel) and unknown boundaries keep the 5 s fence", () => {
  for (const boundary of ["cargo-destruction-loss", "return-order", "cargo-handoff", "deposit-custody", "cargo-recovery-journey", "mining-start", "station-credit"]) {
    assert.equal(need().isBoundedBoundary(boundary), true, `${boundary} is bounded`);
  }
  for (const boundary of ["journey-assignment", "some-future-boundary", "", undefined, null]) {
    assert.equal(need().isBoundedBoundary(boundary), false, `${String(boundary)} keeps the 5 s fence`);
  }
});

test("ice policy (source pin): the runtime callback routes by boundary, keeps the 5 s path for the rest, and names the module", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingUniverseRuntime.js"), "utf8").replace(/\r\n/g, "\n");
  assert.match(source, /checkpoint\(now, boundary\) \{/);
  assert.match(source, /iceCheckpointPolicy"\)\.isBoundedBoundary\(boundary\)\) \{\n\s+return checkpointBounded\(now, "ice-expedition"\)\.success === true;/);
  assert.match(source, /livingStateStore\.flushDurably\(\{ caller: "lu\.ice-expedition" \}\)\.success === true/, "the 5 s path is still there");
});

test("ice label: a labelled bounded checkpoint names its module; unlabelled bounded keeps its old label", () => {
  const { createRetirementRuntime } = require("../src/space/npc/ambientTraffic/livingRetirementRuntime");
  const options = [];
  const retirement = createRetirementRuntime({ persistState: () => true, log: { warn() {} },
    livingStateStore: { flushDurably(value) { options.push(value); return { success: true }; } } });
  assert.equal(retirement.persistStateDurably(100, { bounded: true, label: "ice-expedition" }), true);
  assert.equal(retirement.persistStateDurably(100, { bounded: true }), true);
  assert.deepEqual(options, [{ caller: "lu.checkpoint-bounded:ice-expedition", syncWaitMs: 250 }, { caller: "lu.checkpoint-bounded", syncWaitMs: 250 }]);
});
