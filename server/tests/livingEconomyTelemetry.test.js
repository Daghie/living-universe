"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const telemetry = require("../src/space/npc/ambientTraffic/livingEconomyTelemetry");

for (const stationCount of [0, 1, 2, 95, 96, 97, 200]) {
  test(`cooperative market telemetry matches synchronous telemetry for ${stationCount} stations`, async () => {
    const stations = Array.from({ length: stationCount }, (_, index) => ({
      stationID: 60000000 + index, name: `Station ${index}`,
      hubTier: index === Math.floor(stationCount / 2) ? "regional" : "local",
    }));
    const good = { typeID: 34, priceAnchor: 10 };
    const descriptors = Object.getOwnPropertyDescriptors(catalog);
    Object.defineProperties(catalog, {
      STATIONS: { configurable: true, value: stations },
      GOODS: { configurable: true, value: [good] },
      getTargetQuantity: { configurable: true, value: () => 100 },
    });
    try {
      const stockMap = new Map(stations.map((station, index) => [
        `${station.stationID}:34`, { quantity: index % 101, price: 10 },
      ]));
      const input = {
        economyState: {}, livingState: {}, stockMap,
        startAtMs: 1000, endAtMs: 2000, sequence: 1, metricBaseline: {},
      };
      let checkpoints = 0;
      const synchronous = telemetry.buildSnapshot(input);
      const cooperative = await telemetry.buildSnapshotCooperative({
        ...input, workBudget: { checkpoint: async () => { checkpoints++; } },
      });
      assert.deepEqual(cooperative, synchronous);
      const details = cooperative.market.stations;
      assert.equal(cooperative.market.stationCount, stationCount);
      assert.equal(details.length, Math.min(stationCount, 96));
      assert.equal(new Set(details.map(row => row.stationID)).size, details.length);
      assert.ok(checkpoints >= stationCount);
      if (stationCount <= 96) {
        assert.deepEqual(details.map(row => row.stationID), stations.map(row => row.stationID));
      }
      if (stationCount > 0) {
        assert.ok(details.some(row => row.stationID === stations[Math.floor(stationCount / 2)].stationID));
      }
    } finally {
      Object.defineProperties(catalog, descriptors);
    }
  });
}

test("existing telemetry verifier preserves trader and miner accounting", async () => {
  const result = await require("../scripts/verifyLivingEconomyTelemetry").runVerification();
  assert.equal(result.success, true);
});

test("cooperative capture: counters that move while the snapshot yields land in the next period, none are lost", async () => {
  const STEP_MS = 1_000_000_000;
  const economyState = { metrics: { jobsDelivered: 0, unitsMined: 0 } };
  let moveOnCheckpoint = null;
  const workBudget = {
    checkpoint: async () => {
      if (moveOnCheckpoint) {
        const move = moveOnCheckpoint;
        moveOnCheckpoint = null;
        move();
      }
    },
  };
  const capture = (nowMs) => telemetry.maybeCaptureCooperative(
    economyState, {}, new Map(), nowMs, workBudget,
  );
  const baseline = await capture(STEP_MS);
  assert.equal(baseline.baseline, true);

  // Period 1: 5 jobs delivered before the build, 3 more while it yields.
  economyState.metrics.jobsDelivered = 5;
  moveOnCheckpoint = () => { economyState.metrics.jobsDelivered += 3; };
  const period1 = await capture(STEP_MS * 2);
  // The snapshot read its counters before it yielded, so it counts 5.
  assert.equal(period1.cumulativeMetrics.jobsDelivered, 5);
  assert.equal(period1.metricDeltas.jobsDelivered, 5);

  // Period 2: nothing else moves. The 3 that moved during period 1's build
  // must show up here, not vanish.
  const period2 = await capture(STEP_MS * 3);
  assert.equal(period2.metricDeltas.jobsDelivered, 3);

  const summed = [baseline, period1, period2]
    .reduce((sum, snap) => sum + (snap.metricDeltas.jobsDelivered || 0), 0);
  assert.equal(summed, economyState.metrics.jobsDelivered);
});
