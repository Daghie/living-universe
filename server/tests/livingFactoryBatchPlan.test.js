"use strict";
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const owners = require(root + "factionProductionOwners");
const { createFactoryBatchProtection } = require("../src/_secondary/factoryBatchProtection");
const { fixture, collect, owner } = require("./helpers/factoryBatchPlan");

test("the native input scan retains a supplied next batch without changing its missing-input rows or scan bound", async () => {
  const { state, station } = fixture();
  const stations = [station, ...Array.from({ length: 1683 }, (_, i) => ({ ...station, stationID: station.stationID + i + 1 }))];
  const first = await collect(state, stations);
  assert.ok(first.factoryBatches.length > 0);
  const batch = first.factoryBatches[0];
  const table = { [station.stationID]: Object.fromEntries(batch.inputs.map(input => [input.typeID, 100_000_000])) };
  const ready = await collect(state, stations, table);
  assert.ok(ready.factoryBatches.some(row => row.good.typeID === batch.good.typeID));
  assert.ok(ready.needs.every(row => row.good.typeID !== batch.good.typeID));
  assert.ok(ready.factoryBatches.length <= 2, "one batch per bounded product proposal");
  assert.equal(ready.stats.stationsScanned, 1, "unrelated stations add no candidate scans");
  assert.deepEqual(ready.stats, first.stats);
  const reloaded = await collect(JSON.parse(JSON.stringify(state)), stations, table);
  assert.deepEqual(reloaded.factoryBatches, ready.factoryBatches);
  assert.deepEqual(reloaded.needs, ready.needs);
  assert.deepEqual(table[station.stationID], Object.fromEntries(batch.inputs.map(input => [input.typeID, 100_000_000])), "planning moves no stock");
});

test("a batch that industry started after input planning no longer protects another copy of its materials", () => {
  const protection = createFactoryBatchProtection({ employerOf: owners.getEmployer });
  const batch = { station: { stationID: 10, corporationID: owner.corporationID }, good: { typeID: 99 },
    inputs: [{ typeID: 34, quantity: 468 }] };
  assert.deepEqual(protection.pending([batch], [{ stationID: 10, productTypeID: 99 }]), []);
  assert.deepEqual(protection.pending([batch], [{ stationID: 20, productTypeID: 99 }]), [batch]);
  assert.deepEqual(protection.pending([batch], [{ stationID: 10, productTypeID: 100 }]), [batch]);
});

test("a partial or refused factory reservation protects its remaining inputs, including after reload", () => {
  const protection = createFactoryBatchProtection({ employerOf: owners.getEmployer });
  const batch = { station: { stationID: 10, corporationID: owner.corporationID }, good: { typeID: 99 },
    inputs: [{ typeID: 34, quantity: 468 }, { typeID: 35, quantity: 60 }] };
  const job = { jobID: "pending-line", stationID: 10, corporationID: owner.corporationID, productTypeID: 99,
    status: "reserving", activity: "manufacturing", inputs: batch.inputs, reservedInputTypeIDs: [34] };
  const selected = protection.pending([batch], [job]);
  assert.deepEqual(selected[0].inputs, [{ typeID: 35, quantity: 60 }]);
  assert.deepEqual([...protection.index(selected)], [[`${owner.factionID}:10:35`, 60]]);
  assert.deepEqual(protection.pending([batch], [JSON.parse(JSON.stringify(job))]), selected);
  job.reservedInputTypeIDs = [];
  assert.deepEqual(protection.pending([], [job])[0].inputs, batch.inputs, "a refused first debit retains the actual installed bill");
  job.reservedInputTypeIDs = [34, 35];
  assert.deepEqual(protection.pending([batch], [job]), []);
});

test("the runtime carries unconsumed installed inputs into ordinary stock shortage coverage", async t => {
  if (!reference.available) return t.skip(reference.reason);
  const f = fixture(), source = { ...f.station, stationID: f.station.stationID + 1 };
  f.state.industryJobs["LEI-00000001"] = { jobID: "LEI-00000001", stationID: source.stationID,
    corporationID: owner.corporationID, productTypeID: 99, status: "reserving", activity: "manufacturing",
    inputs: [{ typeID: 34, quantity: 468 }], reservedInputTypeIDs: [] };
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("FACTORY_INPUT_TEST_MARKET_FORBIDDEN"); } } });
  const nowMs = 1_800_000_000_000;
  runtime._testing.setRuntimeStateForTest(f.state, nowMs);
  const plan = await runtime._testing.buildPulsePort().planStockInputs({
    stockMap: new Map(), stations: [f.station, source],
    workerIndex: require(root + "livingEconomyIndustrialWorkforce").createWorkerIndex(f.state),
    getStockRow: (_map, stationID, typeID) => ({ quantity: stationID === source.stationID && typeID === 34 ? 468 : 0, price: 1 }),
  }, nowMs);
  assert.ok(plan.factoryBatches.some(batch => batch.station.stationID === source.stationID && batch.good.typeID === 99));
  const row = plan.rows.find(row => row.typeID === 34);
  assert.ok(row); assert.equal(row.routableQuantity, 0); assert.equal(row.supplyStatus, "blocked_inputs");
});
