"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MAX_COPIES, MAX_JOB_SECONDS, baseJobSeconds, copiesToMake, copyFactsOf, copyRunsFor, coverCopies, hoursText, splitRuns,
} = require("../src/_secondary/playerCorporations/jobs/blueprintCopies");

test("an item made 1 per run gets small copies: the batch's runs, capped by the max runs per copy", () => {
  assert.deepEqual(copyRunsFor({ batchRuns: 1, perRun: 1, maxRuns: 10, copies: 3 }), { licensedRuns: 1, copies: 3 });
  assert.deepEqual(copyRunsFor({ batchRuns: 4, perRun: 1, maxRuns: 10 }), { licensedRuns: 4, copies: 1 });
  assert.deepEqual(copyRunsFor({ batchRuns: 40, perRun: 1, maxRuns: 10 }), { licensedRuns: 10, copies: 1 });
  // No time cap for small copies.
  assert.deepEqual(copyRunsFor({ batchRuns: 2, perRun: 1, maxRuns: 10, seconds: () => 10 * MAX_JOB_SECONDS }), { licensedRuns: 2, copies: 1 });
});

test("a bulk item gets long copies: the max runs per copy, cut to fit one copy job in 24 hours", () => {
  assert.deepEqual(copyRunsFor({ batchRuns: 10, perRun: 100, maxRuns: 600 }), { licensedRuns: 600, copies: 1 });
  // 300 s a copy run: 600 runs is 50 hours; 288 runs is 24 hours.
  const perRunCopy = (copies, runs) => copies * runs * 300;
  assert.deepEqual(copyRunsFor({ batchRuns: 10, perRun: 100, maxRuns: 600, seconds: perRunCopy }), { licensedRuns: 288, copies: 1 });
  // Two copies share the 24 hours.
  assert.deepEqual(copyRunsFor({ batchRuns: 10, perRun: 100, maxRuns: 600, copies: 2, seconds: perRunCopy }), { licensedRuns: 144, copies: 2 });
  // Never fewer runs than the batch: fewer copies instead, down to one.
  assert.deepEqual(copyRunsFor({ batchRuns: 200, perRun: 100, maxRuns: 600, copies: 3, seconds: perRunCopy }), { licensedRuns: 200, copies: 1 });
  // An unknown time is no cap.
  assert.deepEqual(copyRunsFor({ batchRuns: 10, perRun: 100, maxRuns: 600, seconds: () => null }), { licensedRuns: 600, copies: 1 });
});

test("copies cover batches by their runs; a long copy covers several", () => {
  assert.deepEqual(coverCopies([600], [10, 10, 10]), { uncovered: [], left: [570] });
  assert.deepEqual(coverCopies([1, 1], [1, 1, 1]), { uncovered: [1], left: [0, 0] });
  // A batch never takes runs from two copies.
  assert.deepEqual(coverCopies([3, 3], [4]), { uncovered: [4], left: [3, 3] });
});

test("copies to make: the batches no copy covers plus one spare, at most five", () => {
  assert.deepEqual(copiesToMake({ existing: [], batches: [1, 1], licensedRuns: 1, spareRuns: 1 }), { copies: 3, uncovered: 2, spare: false });
  assert.deepEqual(copiesToMake({ existing: [1, 1, 1], batches: [1, 1], licensedRuns: 1, spareRuns: 1 }), { copies: 0, uncovered: 0, spare: true });
  assert.deepEqual(copiesToMake({ existing: [1, 1], batches: [1, 1], licensedRuns: 1, spareRuns: 1 }), { copies: 1, uncovered: 0, spare: false });
  // Bulk: one long copy holds every batch and the spare's runs.
  assert.deepEqual(copiesToMake({ existing: [], batches: [10, 10, 10, 10], licensedRuns: 50, spareRuns: 10 }), { copies: 1, uncovered: 4, spare: true });
  assert.equal(copiesToMake({ existing: [], batches: Array(9).fill(1), licensedRuns: 1, spareRuns: 1 }).copies, MAX_COPIES);
});

test("batch sizes: no batch under the least runs while there are runs for it, none over a copy's runs", () => {
  assert.deepEqual(splitRuns(25), [3, 3, 3, 3, 3, 3, 3, 3, 1]);
  assert.deepEqual(splitRuns(40, { minRuns: 10 }), [10, 10, 10, 10]);
  assert.deepEqual(splitRuns(15, { minRuns: 10 }), [15]);
  assert.deepEqual(splitRuns(5, { minRuns: 10 }), [5]);
  assert.deepEqual(splitRuns(1000, { maxRuns: 50 }), Array(20).fill(50));
});

test("copy facts and base job times come from the blueprint definition", () => {
  const definition = {
    maxProductionLimit: 600,
    activities: {
      manufacturing: { products: [{ typeID: 900, quantity: 100 }] },
      copying: { time: 300, skills: [{ typeID: 3402, level: 1 }] },
      research_material: { time: 1000 },
      research_time: { time: 1000 },
    },
  };
  assert.deepEqual(copyFactsOf(definition, 900), { maxRuns: 600, perRun: 100, bulk: true, canCopy: true, skills: [{ typeID: 3402, level: 1 }] });
  assert.equal(copyFactsOf(null).canCopy, false);
  assert.equal(baseJobSeconds(definition, 5, { runs: 2, licensedRuns: 10 }), 6000);
  // ME 6 -> 7 is level index 6: 2200/21 of the base time; TE 12 -> 14 the same level.
  assert.equal(Math.round(baseJobSeconds(definition, 4, { materialEfficiency: 6 })), Math.round(1000 * 2200 / 21));
  assert.equal(Math.round(baseJobSeconds(definition, 3, { timeEfficiency: 12 })), Math.round(1000 * 2200 / 21));
  assert.equal(baseJobSeconds(definition, 8), null);
  assert.equal(hoursText(31 * 3600 + 100), "31h");
  assert.equal(hoursText(90), "2m");
});
