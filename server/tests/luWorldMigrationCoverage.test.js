"use strict";

// Release gate: a new current compatibility declaration cannot strand a
// previously supported baseline. Add a named preserving path and populated-save
// tests when these contracts change; do not update the source cases to hide it.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const contracts = require("../../tools/lu-update/worldContract");
const levels = require("../../tools/lu-update/worldLevel");
const root = path.resolve(__dirname, "../..");

const SUPPORTED_BASELINES = Object.freeze([1, 2, 3, 4, 5, 6].map(storageSchemaVersion => ({
  populationRevision: 21, territoryVersion: 1, storageSchemaVersion,
  rowSplitRevision: storageSchemaVersion === 6 ? 2 : 0,
})));

test("release contract retains a named migration path from every supported 1.0 source baseline", () => {
  const target = contracts.readCodeContract(root);
  const steps = levels.loadSteps();
  for (const source of SUPPORTED_BASELINES) {
    const plan = contracts.planWorldMigration({ target, sourceLevel: 0, targetLevel: levels.codeWorldDataLevel(steps), steps,
      inspect: () => ({ ok: true, present: true, empty: false, contract: source, preservationHash: "release-coverage" }) });
    assert.equal(plan.ok, true, `Missing supported preserving path from ${JSON.stringify(source)}: ${plan.message}`);
    assert.ok(plan.pending.length, "The original baseline establishment cannot disappear from history");
    for (const step of plan.pending) assert.match(step.contentHash, /^[a-f0-9]{64}$/);
  }
});

test("unregistered prototype revisions cannot be certified by a release stamp or newer data-level label", () => {
  const target = contracts.readCodeContract(root), steps = levels.loadSteps();
  const plan = contracts.planWorldMigration({ target, sourceLevel: 0, targetLevel: levels.codeWorldDataLevel(steps), steps,
    inspect: () => ({ ok: true, present: true, empty: false,
      contract: { populationRevision: 17, territoryVersion: null, storageSchemaVersion: 2, rowSplitRevision: 0 } }) });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "LU_MIGRATION_PATH_UNSUPPORTED");
});
