"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { dailyJobs, compactHistory, createObserver } = require("./observe");
const { repeatedDayJobs, historyReport } = require("./history-measure");

test("the measured-rate fixture keeps boot-time and midnight completions in their intended online days", () => {
  const epoch = 1_000_000;
  const jobs = [0, 86_400_000, 86_400_001].map((offset, n) => ({ jobID: String(n),
    factionID: 1, productTypeID: 10, activity: "copying", productQuantity: 1, completedAtMs: epoch + offset }));
  const fixture = repeatedDayJobs(jobs, epoch);
  const rows = dailyJobs(fixture, epoch);
  assert.deepEqual(rows.map(row => [row.day, row.jobs]), [[1, 2], [2, 1], [9, 2], [10, 1], [17, 2], [18, 1], [25, 2], [26, 1]]);
  assert.equal(historyReport(jobs, epoch, epoch + 8 * 86_400_000).thirtyDayMeasuredRateFixture.summaryRecords, 8);
  assert.equal(jobs[0].completedAtMs, epoch);
});

test("completion history survives a 500-job display cutoff and respects online-day boundaries", () => {
  const epoch = 1_000_000;
  const jobs = Array.from({ length: 1_001 }, (_, n) => ({ jobID: `job-${n}`, factionID: n % 2,
    activity: "manufacturing", productTypeID: 10, productQuantity: 3,
    completedAtMs: epoch + (n < 1_000 ? 86_400_000 : 86_400_001) }));
  assert.equal(dailyJobs(jobs, epoch).reduce((n, row) => n + row.jobs, 0), 1_001);
  assert.equal(dailyJobs(jobs, epoch).filter(row => row.day === 1).reduce((n, row) => n + row.jobs, 0), 1_000);
  const records = compactHistory(jobs, epoch);
  assert.equal(Object.values(records).reduce((n, row) => n + row.units, 0), 3_003);
  assert.equal(Object.values(records).reduce((n, row) => n + row.jobs, 0), 1_001);
  assert.equal(jobs.length, 1_001);
});

test("observations distinguish a reservation-only shortage and leave scheduling objects unchanged", () => {
  const rows = [{ demandID: "d:input:20:1", parentDemandID: "d", corporationID: 10,
    stationID: 100, typeID: 1, outputTypeID: 20, demandKind: "production_input", demandCreatedAtMs: 5,
    remainingQuantity: 200 }];
  const reserved = new Map([[100, new Map([[1, { outputTypeID: 20, remainingQuantity: 200, demandCreatedAtMs: 5 }]])]]);
  const observer = createObserver({ epoch: 100, state: { replacementDemands: {} }, population: {},
    factionOf: () => 1, nameOf: String, available: () => 150 });
  const before = structuredClone(reserved), beforeRows = structuredClone(rows);
  observer.context(100, rows); observer.reservations(rows, reserved);
  const detail = { station: { corporationID: 10, stationID: 100 }, good: { typeID: 30, name: "module" },
    inputs: [{ typeID: 1, available: 150, reservedForPriorityDemand: 150, availableForCandidate: 0, quantity: 50 }],
    runs: 1, recipe: { productQuantityPerRun: 1 }, options: {} };
  observer.candidate(detail); observer.candidate(detail);
  const block = Object.values(observer.data.blocks)[0];
  assert.equal(block.observations, 1); assert.equal(block.reservationAloneObservations, 1);
  assert.equal(block.first.holder.quantityRequests[0].demandID, "d");
  assert.deepEqual(reserved, before); assert.deepEqual(rows, beforeRows);
});

test("a pilot who waits and clears between observations remains in the daily blocked-candidate record", () => {
  const state = { replacementDemands: { d: { demandID: "d", actorID: "a", corporationID: 10,
    status: "pending", requirements: [{ typeID: 30, quantity: 2 }] } } };
  const observer = createObserver({ epoch: 100, state, population: { actors: { a: { pilot: { characterName: "Pilot" } } } },
    factionOf: () => 1, nameOf: String, available: () => 150 });
  const detail = { station: { corporationID: 10, stationID: 100 }, good: { typeID: 30, name: "module" },
    inputs: [{ typeID: 1, available: 150, reservedForPriorityDemand: 150, availableForCandidate: 0, quantity: 50 }],
    runs: 2, recipe: { productQuantityPerRun: 1 }, options: {} };
  observer.context(100, []); observer.candidate(detail);
  state.replacementDemands.d.status = "fulfilled"; detail.runs = 1;
  observer.context(200, []); observer.candidate(detail);
  const row = Object.values(observer.data.blocks)[0];
  assert.equal(row.last.waiting.length, 0);
  assert.equal(row.waitingByDemand.d.pilot, "Pilot");
  assert.equal(row.waitingByDemand.d.unitsMin, 2);
  assert.equal(row.unitsMin, 1); assert.equal(row.unitsMax, 2);
});
