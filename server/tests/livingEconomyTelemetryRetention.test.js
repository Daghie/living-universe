"use strict";
require("./helpers/testEnv")();

// The telemetry singleton row /livingEconomyTelemetryV2 is the whole
// economyState.telemetry object, snapshots included (livingEconomySplitStorage.js:61,
// V2_PATHS.telemetry). At 1008 retained snapshots of ~33 KB (96 market station
// rows each) it was ~33 MB, rewritten whole every 600 s. The default is 24
// snapshots now (4 hours, ~0.8 MB); the xeve key stays so an operator can raise
// it (min 6, max 10,080), and a stored over-long array is cut at load.
//
// Rows:
//   r1  the default is 24 in the schema, the clamp declaration, the shipped
//       config/xeve.json and the effective default the module reports.
//   r2  a store holding 1008 snapshots loads cut to 24: oldest dropped, newest
//       kept, the rest of the state untouched. normalizeTelemetryState is the
//       load cut: livingEconomyState.js:526 calls it on the row's value.
//   r3  the serialized telemetry row with 96 market stations at the default
//       retention is <= 1 MB, and the old 1008-snapshot window would not be.
//   r4  the xeve key still overrides the default (floor 6, ceiling 10,080).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const telemetry = require("../src/space/npc/ambientTraffic/livingEconomyTelemetry");
const { applyClamp } = require("../src/space/npc/ambientTraffic/livingModuleHost");
const clamps = require("../src/space/npc/ambientTraffic/livingModuleClamps").livingEconomy;
const schema = require("../src/config/schema/xeve.js");

const RETENTION = 24;
const ROW_LIMIT_BYTES = 1_000_000;

function snapshotRow(sequence, capturedAtMs = sequence * 600_000) {
  return {
    sequence,
    baseline: sequence === 1,
    capturedAtMs,
    periodStartAtMs: capturedAtMs - 600_000,
    periodSeconds: 600,
  };
}

test("r1: the telemetry retention default is 24 snapshots everywhere it is declared", () => {
  const entry = schema.find((row) => row.key === "livingEconomyTelemetryRetentionSnapshots");
  assert.ok(entry, "the key is still declared in config/schema/xeve.js");
  assert.equal(entry.defaultValue, RETENTION);
  assert.equal(entry.minValue, 6, "the floor stays 6");
  assert.equal(entry.maxValue, 10_080, "the ceiling stays 10,080");

  const spec = clamps.telemetryRetentionSnapshots;
  assert.equal(spec.fallback, RETENTION);
  assert.equal(spec.min, 6);
  assert.equal(spec.max, 10_080);

  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal(shipped.livingEconomy.livingEconomyTelemetryRetentionSnapshots, RETENTION);

  assert.equal(telemetry.DEFAULT_RETENTION_SNAPSHOTS, RETENTION);
  assert.equal(telemetry.buildDefaultTelemetryState().retentionSnapshots, RETENTION);
  assert.equal(telemetry.normalizeTelemetryState({}).retentionSnapshots, RETENTION);
});

test("r2: a stored 1008-snapshot state loads cut to 24, oldest dropped and newest kept", () => {
  const stored = Array.from({ length: 1008 }, (_, index) => snapshotRow(index + 1));
  const loaded = telemetry.normalizeTelemetryState({
    snapshots: stored,
    nextSequence: 1009,
    lastSnapshotAtMs: 1008 * 600_000,
  });

  assert.equal(loaded.snapshots.length, RETENTION);
  assert.deepEqual(
    loaded.snapshots.map((row) => row.sequence),
    stored.slice(-RETENTION).map((row) => row.sequence),
    "exactly the newest 24 rows, in order",
  );
  assert.equal(loaded.snapshots[0].sequence, 1008 - RETENTION + 1);
  assert.equal(loaded.snapshots[loaded.snapshots.length - 1].sequence, 1008);
  assert.equal(loaded.nextSequence, 1009, "the rest of the state survives the cut");
  assert.equal(loaded.lastSnapshotAtMs, 1008 * 600_000);
});

test("r3: the persisted telemetry row with 96 market stations at the default retention is <= 1 MB", () => {
  // A played-world-shaped snapshot: 96 authored stations with real names, a
  // handful of goods stocked, a few period summaries and a population summary.
  const stations = Array.from({ length: 96 }, (_, index) => ({
    stationID: 60_000_000 + index,
    name: `Jita IV - Moon ${index + 1} - Caldari Navy Assembly Plant ${index}`,
    hubTier: index % 24 === 0 ? "regional" : "local",
  }));
  const goods = [
    { typeID: 34, name: "Tritanium", priceAnchor: 5.5 },
    { typeID: 35, name: "Pyerite", priceAnchor: 9.25 },
    { typeID: 36, name: "Mexallon", priceAnchor: 42.5 },
    { typeID: 37, name: "Isogen", priceAnchor: 95.75 },
    { typeID: 38, name: "Nocxium", priceAnchor: 720 },
    { typeID: 39, name: "Zydrine", priceAnchor: 1_850 },
  ];
  const descriptors = Object.getOwnPropertyDescriptors(catalog);
  Object.defineProperties(catalog, {
    STATIONS: { configurable: true, value: stations },
    GOODS: { configurable: true, value: goods },
    getTargetQuantity: { configurable: true, value: () => 250_000 },
  });
  try {
    const stockMap = new Map();
    for (const station of stations) {
      for (const good of goods) {
        stockMap.set(`${station.stationID}:${good.typeID}`, {
          quantity: 120_000 + (station.stationID % 97) * 1_000,
          price: good.priceAnchor,
        });
      }
    }
    const economyState = {
      miningDeposits: {
        "DEP-1": {
          status: "delivered", deliveredAtMs: 300_000, oreUnits: 96_000,
          oreVolumeM3: 1_920, grossMarketValue: 41_250_000.25,
          outputValuations: [
            { typeID: 34, typeName: "Tritanium", quantity: 720_000, grossValue: 3_960_000 },
            { typeID: 36, typeName: "Mexallon", quantity: 190_000, grossValue: 8_075_000 },
          ],
        },
      },
      jobs: {
        "JOB-1": {
          status: "delivered", typeID: 34, typeName: "Tritanium", quantity: 120_000,
          purchaseValue: 660_000, saleValue: 810_000, grossMargin: 150_000,
          logisticsClass: "bulk", cargoVolume: 1_200,
          reservedAtMs: 120_000, completedAtMs: 480_000,
        },
      },
      industryJobs: {
        "IND-1": {
          status: "completed", activity: "manufacturing", productTypeID: 587,
          productTypeName: "Rifter", runs: 10, productQuantity: 10,
          inputValueISK: 4_800_000, outputValueISK: 6_100_000,
          startedAtMs: 60_000, completedAtMs: 540_000,
          inputs: [{ typeID: 34, quantity: 36_000 }],
        },
      },
      salvageJobs: {
        "SAL-1": {
          status: "delivered", completedAtMs: 420_000,
          recoveredActorIDs: [1, 2, 3], claimedByPlayerActorIDs: [4],
          outputs: [{ typeID: 34, quantity: 9_000 }],
        },
      },
      metrics: {
        minerGrossMarketValue: 41_250_000.25, traderSpend: 660_000,
        traderRevenue: 810_000, traderGrossMargin: 150_000,
        jobsDelivered: 1, unitsMined: 720_000, industryJobsCompleted: 1,
        salvageUnits: 9_000, freightRepositionsAssigned: 3,
      },
    };
    const livingState = {
      actors: Object.fromEntries(Array.from({ length: 120 }, (_, index) => [
        `ACT-${index}`,
        {
          role: index % 3 === 0 ? "miner" : index % 3 === 1 ? "trader" : "hauler",
          factionName: index % 2 === 0 ? "Caldari State" : "Gallente Federation",
          corporationName: `State War Academy ${index % 12}`,
          homeStationID: 60_000_000 + (index % 96),
        },
      ])),
      flights: Object.fromEntries(Array.from({ length: 80 }, (_, index) => [
        `FLT-${index}`,
        {
          phase: index % 2 === 0 ? "in_transit" : "docked",
          materialized: index % 4 === 0,
          freightJobID: index % 5 === 0 ? `JOB-${index}` : null,
        },
      ])),
    };
    const one = telemetry.buildSnapshot({
      economyState,
      livingState,
      stockMap,
      startAtMs: 0,
      endAtMs: 600_000,
      sequence: 1,
      metricBaseline: {},
    });
    assert.equal(one.market.stations.length, 96);
    const oneBytes = Buffer.byteLength(JSON.stringify(one), "utf8");
    assert.ok(oneBytes > 15_000, `a snapshot is the ~33 KB class, not a stub (${oneBytes} bytes)`);

    const stored = Array.from({ length: 1008 }, (_, index) => ({
      ...one,
      sequence: index + 1,
      capturedAtMs: (index + 1) * 600_000,
      periodStartAtMs: index * 600_000,
    }));
    const loaded = telemetry.normalizeTelemetryState({
      snapshots: stored,
      nextSequence: 1009,
      lastSnapshotAtMs: 1008 * 600_000,
    });
    const rowBytes = Buffer.byteLength(JSON.stringify(loaded), "utf8");
    assert.ok(
      rowBytes <= ROW_LIMIT_BYTES,
      `the telemetry row is ${rowBytes} bytes at retention ${loaded.retentionSnapshots}; `
        + `limit ${ROW_LIMIT_BYTES}`,
    );
    // Why the default moved: the same snapshots at the old seven-day window.
    const oldWindowBytes = Buffer.byteLength(
      JSON.stringify({ ...loaded, snapshots: stored, retentionSnapshots: 1008 }),
      "utf8",
    );
    assert.ok(
      oldWindowBytes > ROW_LIMIT_BYTES,
      `the 1008-snapshot window is ${oldWindowBytes} bytes, over the ${ROW_LIMIT_BYTES} limit`,
    );
  } finally {
    Object.defineProperties(catalog, descriptors);
  }
});

test("r4: the xeve key still overrides the default, floored at 6 and capped at 10,080", () => {
  const spec = clamps.telemetryRetentionSnapshots;
  assert.equal(applyClamp(spec, { livingEconomyTelemetryRetentionSnapshots: 48 }), 48);
  assert.equal(applyClamp(spec, { livingEconomyTelemetryRetentionSnapshots: 6 }), 6);
  assert.equal(applyClamp(spec, { livingEconomyTelemetryRetentionSnapshots: 1 }), 6);
  assert.equal(applyClamp(spec, { livingEconomyTelemetryRetentionSnapshots: 50_000 }), 10_080);
  assert.equal(applyClamp(spec, {}), RETENTION);
  assert.equal(applyClamp(spec, { livingEconomyTelemetryRetentionSnapshots: "junk" }), RETENTION);
});
