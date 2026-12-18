"use strict";
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const base = require("../src/space/npc/ambientTraffic/livingEconomyState");
const runtimeModule = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
const refinery = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionEconomy } = require("../src/space/npc/ambientTraffic/livingFactionEconomy");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const owner = owners.getEmployer(98190101);
const NOW = 1_792_174_610_000;
const OLD_DOCK = 60000622, DOCK = 60000322;
const ORE = 17459, OLD_ORE = 17460, PYERITE = 35, MEXALLON = 36;
const ID = "LER-REPRO-000159";

// The real faction ledger and adapter, with synchronous durable after-images.
// Reconstructing this fixture discards uncheckpointed source/stock changes.
function fixture(saved) {
  let rows = structuredClone(saved?.rows || {}), durableRows = structuredClone(rows);
  let state = structuredClone(saved?.state || base.buildDefaultState()), durableState = structuredClone(state);
  let atMs = NOW, refuseCheckpoint = false, loseCreditReply = false;
  let scans = 0;
  const calls = [];
  const read = (id, fallback) => {
    if (["/factionCustodyByID", "/factionReceiptsByID"].includes(id)) scans++;
    let value = rows;
    for (const key of id.split("/").filter(Boolean)) value = value?.[key];
    return value === undefined ? fallback : value;
  };
  const write = (id, value) => {
    const keys = id.split("/").filter(Boolean);
    let target = rows;
    for (const key of keys.slice(0, -1)) target = target[key] ||= {};
    target[keys.at(-1)] = structuredClone(value);
    return true;
  };
  const pool = createFactionResources({ read, write, remove: id => {
    const keys = id.split("/").filter(Boolean); let target = rows;
    for (const key of keys.slice(0, -1)) target = target?.[key];
    if (target) delete target[keys.at(-1)]; return true;
  }, authorize: () => true, now: () => atMs, flush: () => { durableRows = structuredClone(rows); } });
  const ledger = { factionResources: pool, factionAccess: { authorize: () => true, active: () => false } };
  const checkpoint = () => {
    if (refuseCheckpoint) throw Error("injected source checkpoint failure");
    durableState = structuredClone(state);
  };
  const supply = createFactionEconomy({ ledger, catalog, getStockRow: () => ({ quantity: 0 }),
    adjustStock: () => { throw Error("PUBLIC_MARKET_USED"); }, commitFactionSource: checkpoint });
  const deps = { ...supply, getStation: stationID => ({ stationID, corporationID: owner.corporationID }),
    reportFailure: () => {}, adjustStocks: async entries => {
      calls.push(...entries.map(entry => ({ id: entry.adjustmentID, delta: entry.deltaQuantity })));
      const results = await supply.adjustStocks(entries);
      if (loseCreditReply && entries.some(entry => entry.deltaQuantity > 0 && results[entries.indexOf(entry)].success)) {
        loseCreditReply = false;
        throw Error("injected lost credit acknowledgement");
      }
      return results;
    } };
  const store = { ...base, readState: () => structuredClone(durableState),
    writeState: value => { state = value; durableState = structuredClone(value); return { success: true }; },
    flushDurably: () => ({ success: true }) };
  return { pool, ledger, deps, calls, store,
    get state() { return state; }, set state(value) { state = value; },
    get scans() { return scans; },
    clock: value => { atMs = value; }, checkpoint,
    refuseCheckpoint: value => { refuseCheckpoint = value; },
    loseCreditReply: () => { loseCreditReply = true; },
    saved: () => structuredClone({ rows: durableRows, state: durableState }),
  };
}

function pending(overrides = {}) {
  return { runID: ID, status: "pending", corporationID: owner.corporationID, stationID: DOCK,
    oreTypeID: ORE, orePortions: 2055, oreUnits: 205_500, efficiency: 0.5,
    // Fixed synthetic output: the live run's complete frozen output is not projected.
    outputs: [{ typeID: PYERITE, quantity: 100 }, { typeID: MEXALLON, quantity: 30 }],
    creditedTypeIDs: [], oreDebitedAtMs: 0, createdAtMs: NOW, ...overrides };
}
function seedOld(h, run = pending()) {
  h.clock(NOW - 100_000);
  const oldOre = { corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: `${ID}:ore:${OLD_ORE}`, items: [{ typeID: OLD_ORE, quantity: 184_900 }] };
  h.pool.credit({ ...oldOre, token: "old-mined-ore" });
  h.pool.transaction(() => { h.pool.reserve(oldOre); h.pool.consume(oldOre); });
  for (const output of run.outputs) h.pool.credit({ corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: `${ID}:mineral:${output.typeID}`, items: [{ typeID: output.typeID, quantity: output.quantity + 1 }] });
  h.clock(NOW);
  h.pool.credit({ corporationID: owner.corporationID, stationID: DOCK, token: "mined-ore",
    items: [{ typeID: ORE, quantity: 205_500 }] });
  h.state.reprocessingRuns[ID] = run;
  h.checkpoint();
  return run;
}
async function settle(h, atMs = NOW + 1) {
  h.clock(atMs);
  await refinery.settleRuns(h.state, new Map(), h.deps, atMs);
}
function boot(h) {
  return runtimeModule.createLivingEconomyRuntime({ stateStore: h.store, corporationStockLedger: h.ledger,
    marketDaemonClient: { call: async () => { throw Error("PUBLIC_MARKET_USED"); } },
    config: { xEveEnabled: false }, log: { info() {}, warn() {}, error() {}, debug() {} } });
}

test("catalog and schema rebuilds preserve refinery numbers and unfinished debit/credit intents", () => {
  for (const migration of ["catalog", "schema"]) {
    const h = fixture(), run = seedOld(h);
    run.oreDebitedAtMs = NOW;
    run.creditedTypeIDs = [PYERITE];
    h.state.nextReprocessingRunNumber = 901;
    h.state.catalogRevision = runtimeModule.CATALOG_REVISION;
    h.state.schemaVersion = base.SCHEMA_VERSION;
    if (migration === "catalog") h.state.catalogRevision--;
    else h.state.schemaVersion--;
    h.checkpoint();
    boot(h).getStatus();
    assert.equal(h.state.nextReprocessingRunNumber, 901, migration);
    assert.deepEqual(h.state.reprocessingRuns[ID], run, "a rebuild must not erase owed minerals");
    assert.deepEqual(h.saved().state.reprocessingRuns[ID], run);
  }
});

test("load repairs a stale allocator above permanent custody, receipt-only history and retained runs once", async () => {
  const h = fixture();
  seedOld(h);
  const saved = h.saved();
  saved.rows.factionReceiptsByID ||= {};
  saved.rows.factionReceiptsByID.history = { token: "LER-REPRO-002500:mineral:35" };
  saved.state.reprocessingRuns["LER-REPRO-003000"] = pending({ runID: "LER-REPRO-003000", status: "settled" });
  saved.state.catalogRevision = runtimeModule.CATALOG_REVISION;
  saved.state.nextReprocessingRunNumber = 1;
  const loaded = fixture(saved), runtime = boot(loaded);
  runtime.getStatus();
  assert.equal(loaded.state.nextReprocessingRunNumber, 3001);
  const scans = loaded.scans;
  runtime.getStatus();
  await settle(loaded);
  await settle(loaded, NOW + 3);
  assert.equal(loaded.scans, scans, "settlement must not rescan historical custody or receipts");
});

test("a reused run with another station's mineral receipt pays only its newly consumed ore", async t => {
  const h = fixture(), run = seedOld(h);
  const originals = h.pool.listCustody().filter(row => row.token.includes(":mineral:"));
  await settle(h);
  assert.equal(run.oreDebitedAtMs, NOW + 1);
  assert.equal(h.pool.available(owner.factionID, ORE, DOCK), 0);
  await settle(h, NOW + 2);
  await settle(h, NOW + 60_002);
  t.diagnostic(JSON.stringify({ status: run.status, error: run.lastError, calls: h.calls }));
  assert.equal(run.status, "settled");
  assert.deepEqual(run.creditedTypeIDs, [PYERITE, MEXALLON]);
  for (const output of run.outputs) {
    assert.equal(h.pool.available(owner.factionID, output.typeID, DOCK), output.quantity);
    assert.equal(h.pool.available(owner.factionID, output.typeID, OLD_DOCK), output.quantity + 1);
  }
  for (const original of originals) assert.deepEqual(h.pool.getOperation(original.corporationID, original.token), original);
  const callCount = h.calls.length;
  await settle(h, NOW + 120_002);
  assert.equal(h.calls.length, callCount, "completed recovery stops retrying");
  assert.equal(h.calls.filter(row => row.delta < 0).length, 1);
});

test("a crash after the ore commit recovers the original debit and correction identity", async () => {
  let h = fixture();
  seedOld(h);
  await settle(h);
  // Source was checkpointed before the debit; stock committed afterwards.
  assert.equal(h.saved().state.reprocessingRuns[ID].oreDebitedAtMs, 0);
  h = fixture(h.saved());
  for (let i = 0; i < 4; i++) await settle(h, NOW + 2 + i);
  assert.equal(h.state.reprocessingRuns[ID].status, "settled");
  assert.equal(h.pool.available(owner.factionID, ORE, DOCK), 0);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.available(owner.factionID, MEXALLON, DOCK), 30);
});

test("an untouched run with matching old credits replays without any correction or stock", async () => {
  let h = fixture();
  const run = pending();
  h.state.reprocessingRuns[ID] = run;
  h.pool.credit({ corporationID: owner.corporationID, stationID: DOCK, token: "mined-ore",
    items: [{ typeID: ORE, quantity: run.oreUnits }] });
  await settle(h);
  await settle(h, NOW + 2);
  h = fixture(h.saved());
  await settle(h, NOW + 3);
  assert.equal(h.state.reprocessingRuns[ID].status, "settled");
  assert.equal(h.pool.available(owner.factionID, ORE, DOCK), 0);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.listCustody().filter(row => row.token.includes(":correction:")).length, 0);
});

test("a source checkpoint refusal before correction credit cannot lose or duplicate the minerals", async () => {
  let h = fixture();
  seedOld(h);
  await settle(h);
  await settle(h, NOW + 2);
  h.refuseCheckpoint(true);
  await settle(h, NOW + 3);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 0);
  h = fixture(h.saved());
  for (let i = 0; i < 4; i++) await settle(h, NOW + 4 + i);
  assert.equal(h.state.reprocessingRuns[ID].status, "settled");
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
});

test("a restart after correction commits but before the run checkpoint replays the same corrections", async () => {
  let h = fixture();
  seedOld(h);
  await settle(h);
  await settle(h, NOW + 2);
  h.loseCreditReply();
  await settle(h, NOW + 3);
  const saved = h.saved();
  assert.deepEqual(saved.state.reprocessingRuns[ID].creditedTypeIDs, []);
  const corrections = structuredClone(saved.state.reprocessingRuns[ID].mineralCorrectionIDs);
  assert.equal(Object.keys(corrections).length, 2);
  h = fixture(saved);
  await settle(h, NOW + 4);
  await settle(h, NOW + 5);
  assert.equal(h.state.reprocessingRuns[ID].status, "settled");
  assert.deepEqual(h.state.reprocessingRuns[ID].mineralCorrectionIDs, corrections);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.available(owner.factionID, MEXALLON, DOCK), 30);
  assert.equal(h.pool.listCustody().filter(row => row.token.includes(":correction:")).length, 2);
});

test("a matching mineral receipt is acknowledged while only the conflicting co-product is corrected", async () => {
  const h = fixture(), run = seedOld(h);
  await settle(h);
  h.pool.credit({ corporationID: owner.corporationID, stationID: DOCK,
    token: `${ID}:mineral:${PYERITE}:r1`, items: [{ typeID: PYERITE, quantity: 100 }] });
  // A previously recorded market salt is replayed, never replaced by another.
  run.adjustmentCollisionEpoch = 1;
  h.clock(NOW - 50_000);
  h.pool.credit({ corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: `${ID}:mineral:${MEXALLON}:r1`, items: [{ typeID: MEXALLON, quantity: 31 }] });
  await settle(h, NOW + 2);
  await settle(h, NOW + 3);
  assert.equal(run.status, "settled");
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.available(owner.factionID, MEXALLON, DOCK), 30);
  assert.equal(run.mineralCorrectionIDs[PYERITE], undefined);
  assert.ok(run.mineralCorrectionIDs[MEXALLON]);
});

test("an older identical ore debit cannot authorize a new mineral correction", async () => {
  const h = fixture(), run = seedOld(h);
  h.clock(NOW - 1);
  const debit = { corporationID: owner.corporationID, stationID: DOCK,
    token: `${ID}:ore:${ORE}`, items: [{ typeID: ORE, quantity: run.oreUnits }] };
  h.pool.transaction(() => { h.pool.reserve(debit); h.pool.consume(debit); });
  await settle(h);
  await settle(h, NOW + 2);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(h.state.reprocessingRuns[ID], run, "the unresolved run is retained for reconciliation");
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 0);
  assert.equal(h.pool.listCustody().filter(row => row.token.includes(":correction:")).length, 0);
  assert.equal(run.adjustmentCollisionEpoch, undefined);
});

test("a faction debit collision is quarantined without salting or consuming another portion", async () => {
  const h = fixture(), run = seedOld(h);
  const debit = { corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: `${ID}:ore:${ORE}`, items: [{ typeID: ORE, quantity: 100 }] };
  h.pool.credit({ ...debit, token: "other-ore" });
  h.pool.transaction(() => { h.pool.reserve(debit); h.pool.consume(debit); });
  await settle(h);
  await settle(h, NOW + 2);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(run.oreDebitedAtMs, 0);
  assert.equal(h.pool.available(owner.factionID, ORE, DOCK), 205_500);
  assert.equal(h.calls.length, 1);
});

test("a correction identity conflict never creates a second correction or forgets the debt", async () => {
  const h = fixture(), run = seedOld(h);
  await settle(h);
  await settle(h, NOW + 2);
  h.pool.credit({ corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: run.mineralCorrectionIDs[PYERITE], items: [{ typeID: PYERITE, quantity: 1 }] });
  const identities = structuredClone(run.mineralCorrectionIDs);
  await settle(h, NOW + 3);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(h.state.reprocessingRuns[ID], run);
  assert.deepEqual(run.mineralCorrectionIDs, identities);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 0);
  assert.equal(h.pool.available(owner.factionID, MEXALLON, DOCK), 30);
  const calls = h.calls.length;
  await settle(h, NOW + 4);
  assert.equal(h.calls.length, calls);
});

test("each durable history source supplies a floor and the recovered counter must checkpoint before startup", () => {
  for (const source of ["custody", "receipt", "run"]) {
    const h = fixture();
    const saved = h.saved();
    if (source === "custody") saved.rows.factionCustodyByID = { old: { token: "LER-REPRO-004001:ore:1230" } };
    if (source === "receipt") saved.rows.factionReceiptsByID = { old: { token: "LER-REPRO-004001:mineral:34" } };
    if (source === "run") saved.state.reprocessingRuns.old = { runID: "LER-REPRO-004001", status: "settled" };
    saved.state.catalogRevision = runtimeModule.CATALOG_REVISION;
    const loaded = fixture(saved);
    boot(loaded).getStatus();
    assert.equal(loaded.state.nextReprocessingRunNumber, 4002, source);
    assert.equal(loaded.saved().state.nextReprocessingRunNumber, 4002, source);
  }
  const h = fixture();
  seedOld(h);
  h.state.catalogRevision = runtimeModule.CATALOG_REVISION;
  h.checkpoint();
  h.store.writeState = () => ({ success: false, errorMsg: "injected refused counter repair" });
  assert.throws(() => boot(h).getStatus(), /LIVING_ECONOMY_REPROCESSING_COUNTER_PERSIST_FAILED/);
  assert.equal(h.saved().state.nextReprocessingRunNumber, 1);
});

test("a changed output of the same conversion cannot authorize extra minerals", async () => {
  const h = fixture(), run = pending();
  h.state.reprocessingRuns[ID] = run;
  h.pool.credit({ corporationID: owner.corporationID, stationID: DOCK, token: "mined-ore",
    items: [{ typeID: ORE, quantity: run.oreUnits }] });
  await settle(h);
  await settle(h, NOW + 2);
  // Model damaged/stale source metadata after a credit, without changing custody.
  run.status = "pending";
  run.creditedTypeIDs = [];
  run.outputs[0].quantity++;
  await settle(h, NOW + 3);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(run.mineralCorrectionIDs, undefined);
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.available(owner.factionID, MEXALLON, DOCK), 30);
});

test("rebuild then refining cannot reuse another station's old receipt and retry forever", async t => {
  const h = fixture(), firstID = "LER-REPRO-000001";
  h.clock(NOW - 100_000);
  h.pool.credit({ corporationID: owner.corporationID, stationID: OLD_DOCK,
    token: `${firstID}:mineral:${PYERITE}`, items: [{ typeID: PYERITE, quantity: 99 }] });
  h.clock(NOW);
  h.pool.credit({ corporationID: owner.corporationID, stationID: DOCK, token: "mined-ore",
    items: [{ typeID: ORE, quantity: 100 }] });
  h.state.catalogRevision = runtimeModule.CATALOG_REVISION - 1;
  h.state.nextReprocessingRunNumber = 2;
  h.checkpoint();
  boot(h).getStatus();
  const counterAfterRebuild = h.state.nextReprocessingRunNumber;
  const runs = await refinery.planRuns(h.state, new Map(), { ...h.deps, stations: [{ stationID: DOCK,
    corporationID: owner.corporationID }], refineAll: true, factionScoped: true,
    resolveEfficiency: () => 1, maxRunsPerPulse: 1,
    reprocessing: { getReprocessingProfile: typeID => typeID === ORE ? { portionSize: 100 } : null,
      getTypeMaterials: () => [{ materialTypeID: PYERITE, quantity: 100 }] } }, NOW);
  assert.equal(runs.length, 1);
  for (let i = 0; i < 3; i++) await settle(h, NOW + 1 + i * 60_000);
  t.diagnostic(JSON.stringify({ counterAfterRebuild, runID: runs[0].runID, status: runs[0].status,
    error: runs[0].lastError, calls: h.calls }));
  assert.equal(runs[0].status, "settled");
  assert.equal(counterAfterRebuild, 2);
  assert.equal(runs[0].runID, "LER-REPRO-000002");
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 100);
  assert.equal(h.pool.available(owner.factionID, PYERITE, OLD_DOCK), 99);
});
