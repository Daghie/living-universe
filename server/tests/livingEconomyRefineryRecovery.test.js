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
  let scans = 0, dockUsable = true;
  const calls = [], lines = [], events = [];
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
  }, authorize: () => dockUsable, now: () => atMs, flush: () => { durableRows = structuredClone(rows); } });
  const ledger = { factionResources: pool, factionAccess: { authorize: () => true, active: () => false } };
  const checkpoint = () => {
    if (refuseCheckpoint) throw Error("injected source checkpoint failure");
    durableState = structuredClone(state);
  };
  const supply = createFactionEconomy({ ledger, catalog, getStockRow: () => ({ quantity: 0 }),
    adjustStock: () => { throw Error("PUBLIC_MARKET_USED"); }, commitFactionSource: checkpoint });
  const deps = { ...supply, getStation: stationID => ({ stationID, corporationID: owner.corporationID }),
    reportFailure: () => {}, stations: [], log: { info: line => lines.push(line) },
    addEvent: type => events.push(type), adjustStocks: async entries => {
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
  return { pool, ledger, deps, calls, store, lines, events,
    dock: value => { dockUsable = value; },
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

// ---- IND-M1: a set-aside run whose minerals are owed gets them by itself -------

async function pulse(h, atMs = NOW + 1) {
  h.clock(atMs);
  await refinery.process(h.state, new Map(), h.deps, atMs);
}
async function pulses(h, count = 4, from = 1) {
  for (let i = 0; i < count; i++) await pulse(h, NOW + from + i);
}
const restart = h => { h.checkpoint(); return fixture(h.saved()); };
const token = (typeID, suffix = "") => `${ID}:mineral:${typeID}${suffix}`;
const at = (h, typeID) => h.pool.available(owner.factionID, typeID, DOCK);
const credit = (h, atMs, id, typeID, quantity, stationID = DOCK) => {
  h.clock(atMs);
  h.pool.credit({ corporationID: owner.corporationID, stationID, token: id, items: [{ typeID, quantity }] });
};
// The ore of the run, mined and consumed by the run's own debit token.
function debit(h, { atMs = NOW + 1, mined = NOW, stationID = DOCK, quantity = 205_500 } = {}) {
  credit(h, mined, `mined:${atMs}`, ORE, quantity, stationID);
  h.clock(atMs);
  const op = { corporationID: owner.corporationID, stationID, token: `${ID}:ore:${ORE}`,
    items: [{ typeID: ORE, quantity }] };
  h.pool.transaction(() => { h.pool.reserve(op); h.pool.consume(op); });
}
function setAside(h, overrides = {}) {
  const run = pending({ status: "adjustment_conflict", oreDebitedAtMs: NOW + 1, ...overrides });
  h.state.reprocessingRuns[run.runID] = run;
  h.checkpoint();
  return run;
}
function refuseCredit(h, typeID) {
  const real = h.deps.adjustStocks;
  let armed = true;
  h.deps.adjustStocks = async entries => {
    const kept = entries.filter(e => !(armed && e.deltaQuantity > 0 && e.good.typeID === typeID));
    if (kept.length === entries.length) return real(entries);
    armed = false;
    const results = await real(kept);
    return entries.map(e => kept.includes(e) ? results[kept.indexOf(e)]
      : { success: false, retryable: true, errorMsg: "save busy" });
  };
}
// Pyerite's token holds a newer, different credit; Mexallon's an older one.
function mixed(h, refuseMexallon = false) {
  credit(h, NOW - 100_000, token(MEXALLON), MEXALLON, 31, OLD_DOCK);
  credit(h, NOW + 5, token(PYERITE), PYERITE, 7, OLD_DOCK);
  debit(h);
  const run = pending({ oreDebitedAtMs: NOW + 1 });
  h.state.reprocessingRuns[ID] = run;
  h.checkpoint();
  if (refuseMexallon) refuseCredit(h, MEXALLON);
  return run;
}

test("R1: one unprovable mineral does not strand the provable one of the same run", async () => {
  const h = fixture(), run = mixed(h);
  await pulses(h, 5, 10);
  assert.equal(at(h, MEXALLON), 30);
  assert.equal(at(h, PYERITE), 0);
  assert.equal(run.status, "adjustment_conflict");
  assert.equal(h.events.filter(type => type === "ore_reprocessing_conflict").length, 1);
});

test("R2: a provable mineral refused by a busy save is paid on a later pass", async () => {
  const h = fixture(), run = mixed(h, true);
  await pulses(h, 6, 10);
  assert.equal(at(h, MEXALLON), 30);
  assert.equal(at(h, PYERITE), 0);
  assert.equal(run.status, "adjustment_conflict");
});

test("R3+R4: a saved set-aside run with a proven debit is paid once, also over a second start", async () => {
  let h = fixture();
  seedOld(h);
  debit(h, { mined: NOW });
  h.state.reprocessingRuns[ID] = pending({ status: "adjustment_conflict", oreDebitedAtMs: NOW + 1 });
  h.checkpoint();
  const ore = at(h, ORE);
  await pulses(h, 5, 10);
  assert.equal(h.state.reprocessingRuns[ID].status, "settled");
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON), at(h, ORE)], [100, 30, ore]);
  assert.equal(h.lines.length, 1, h.lines.join("\n"));
  assert.match(h.lines[0], /released at station 60000322: 100 x .+, 30 x .+ is owed/);
  const rows = h.pool.listCustody();
  h = restart(h);
  await pulses(h, 3, 100);
  await pulses(h, 3, 200);
  assert.deepEqual(h.pool.listCustody(), rows);
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON), h.calls.length, h.lines.length], [100, 30, 0, 0]);
});

test("R6: no release without this run's own consumed ore, although the mineral tokens are free", async () => {
  for (const [name, arrange] of [
    ["ore row older than the run", h => debit(h, { atMs: NOW - 1, mined: NOW - 2 })],
    ["ore row missing while the run says debited", () => {}],
    ["ore row from another dock", h => debit(h, { stationID: OLD_DOCK })],
  ]) {
    const h = fixture();
    arrange(h);
    const run = setAside(h);
    await pulses(h, 3, 10);
    assert.equal(run.status, "adjustment_conflict", name);
    assert.deepEqual([at(h, PYERITE), at(h, MEXALLON), h.calls.length, h.events.length, h.lines.length],
      [0, 0, 0, 0, 0], name);
  }
});

test("R7: an amount changed after the credit is not owed", async () => {
  const h = fixture();
  debit(h);
  for (const [typeID, quantity] of [[PYERITE, 100], [MEXALLON, 30]]) credit(h, NOW + 2, token(typeID), typeID, quantity);
  const run = setAside(h, { outputs: [{ typeID: PYERITE, quantity: 101 }, { typeID: MEXALLON, quantity: 30 }] });
  await pulses(h, 3, 10);
  assert.equal(run.status, "adjustment_conflict");
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON), h.calls.length, h.events.length], [100, 30, 0, 0]);
});

test("R8: a collided ore debit is never released: no stock call and no event", async () => {
  const h = fixture();
  debit(h, { atMs: NOW - 1, mined: NOW - 2, stationID: OLD_DOCK, quantity: 100 });
  credit(h, NOW, "shelf", ORE, 205_500);
  const run = setAside(h, { oreDebitedAtMs: 0 });
  await pulses(h, 3, 10);
  assert.equal(run.status, "adjustment_conflict");
  assert.deepEqual([at(h, ORE), h.calls.length, h.events.length, h.lines.length], [205_500, 0, 0, 0]);
});

test("R9: an exact credit under the base token counts while the run is on r1", async () => {
  const h = fixture();
  debit(h);
  for (const [typeID, quantity] of [[PYERITE, 100], [MEXALLON, 30]]) credit(h, NOW + 2, token(typeID), typeID, quantity);
  const run = setAside(h, { adjustmentCollisionEpoch: 1 });
  await pulses(h, 3, 10);
  assert.equal(run.status, "adjustment_conflict");
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON), h.calls.length, h.lines.length], [100, 30, 0, 0]);
});

test("R10: an unprovable run makes one conflict event and no stock call afterwards", async () => {
  const h = fixture();
  debit(h);
  for (const typeID of [PYERITE, MEXALLON]) credit(h, NOW + 2, token(typeID), typeID, 7, OLD_DOCK);
  const run = pending({ oreDebitedAtMs: NOW + 1 });
  h.state.reprocessingRuns[ID] = run;
  h.checkpoint();
  await pulses(h, 3, 10);
  assert.equal(run.status, "adjustment_conflict");
  assert.deepEqual([h.calls.length, h.events.filter(t => t === "ore_reprocessing_conflict").length, h.lines.length], [0, 1, 0]);
});

test("R-1: a released run on r1 pays only the owed mineral, not one credited under the base token", async () => {
  const h = fixture();
  debit(h);
  credit(h, NOW + 2, token(PYERITE), PYERITE, 100);
  const run = setAside(h, { adjustmentCollisionEpoch: 1 });
  await pulses(h, 3, 10);
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON)], [100, 30]);
  assert.equal(run.status, "settled");
  assert.deepEqual(h.calls.map(call => call.id), [token(MEXALLON, ":r1")]);
});

test("R-1: a mineral possibly delivered under the base token is not paid on a free r1 token, also after a crash", async () => {
  let h = fixture();
  debit(h);
  credit(h, NOW + 2, token(PYERITE), PYERITE, 99);
  setAside(h, { adjustmentCollisionEpoch: 1 });
  refuseCredit(h, MEXALLON);
  await pulse(h, NOW + 10);
  assert.equal(h.state.reprocessingRuns[ID].status, "pending");
  assert.equal(refinery.listPromisedMinerals(h.state).get(PYERITE), undefined, "a held mineral is not promised");
  assert.equal(refinery.listPromisedMinerals(h.state).get(MEXALLON), 30);
  h.state.reprocessingRuns[ID].earmarks = [{ stationID: OLD_DOCK, typeID: PYERITE, quantity: 100 }];
  assert.equal(require("../src/space/npc/ambientTraffic/livingRefineEarmarks").pendingFor(h.state, OLD_DOCK, PYERITE), 0);
  h = restart(h);
  await pulses(h, 3, 100);
  assert.deepEqual([at(h, PYERITE), at(h, MEXALLON)], [99, 30]);
  assert.equal(h.state.reprocessingRuns[ID].status, "adjustment_conflict");
  assert.equal(h.calls.filter(call => call.id.includes(`:mineral:${PYERITE}`)).length, 0);
  const calls = h.calls.length;
  h = restart(h);
  await pulses(h, 3, 200);
  assert.deepEqual([h.state.reprocessingRuns[ID].status, h.calls.length, h.events.length, h.lines.length, calls > 0],
    ["adjustment_conflict", 0, 0, 0, true]);
});

test("R-2: a recorded correction whose token holds something else is never released", async () => {
  for (const [name, atMs] of [["newer row", NOW + 2], ["older row", NOW - 5]]) {
    const h = fixture();
    debit(h);
    credit(h, atMs, "recorded", PYERITE, 1, OLD_DOCK);
    credit(h, NOW + 2, token(MEXALLON), MEXALLON, 30);
    const run = setAside(h, { mineralCorrectionIDs: { [PYERITE]: "recorded" } });
    await pulses(h, 3, 10);
    assert.equal(run.status, "adjustment_conflict", name);
    assert.deepEqual([h.calls.length, h.events.length, h.lines.length], [0, 0, 0], name);
  }
});

// A released run that is set aside again stays set aside, also over a restart.
async function releasedThenDamaged(damage) {
  let h = fixture();
  seedOld(h);
  debit(h);
  h.state.reprocessingRuns[ID] = pending({ status: "adjustment_conflict", oreDebitedAtMs: NOW + 1 });
  h.checkpoint();
  await pulse(h, NOW + 10); // released; both base tokens collide, corrections recorded
  const run = h.state.reprocessingRuns[ID];
  assert.equal(run.status, "pending");
  assert.equal(Object.keys(run.mineralCorrectionIDs).length, 2);
  damage(h, run);
  await pulses(h, 3, 20);
  assert.equal(run.status, "adjustment_conflict");
  const balances = [at(h, PYERITE), at(h, MEXALLON)];
  for (const from of [100, 200]) {
    h = restart(h);
    await pulses(h, 3, from);
    assert.deepEqual([h.state.reprocessingRuns[ID].status, h.calls.length, h.events.length, h.lines.length],
      ["adjustment_conflict", 0, 0, 0]);
    assert.deepEqual([at(h, PYERITE), at(h, MEXALLON)], balances);
  }
  return balances;
}

test("never repeating: the recorded correction collides after the release", async () => {
  assert.deepEqual(await releasedThenDamaged((h, run) =>
    credit(h, NOW + 11, run.mineralCorrectionIDs[PYERITE], PYERITE, 1, OLD_DOCK)), [0, 30]);
});

test("never repeating: the amount changes after the released run was paid in part", async () => {
  assert.deepEqual(await releasedThenDamaged((h, run) => {
    credit(h, NOW + 11, run.mineralCorrectionIDs[PYERITE], PYERITE, 100);
    run.outputs = [{ typeID: PYERITE, quantity: 101 }, { typeID: MEXALLON, quantity: 30 }];
  }), [100, 30]);
});

test("an unusable dock keeps the run set aside; once usable, the next start releases it once", async () => {
  let h = fixture();
  debit(h);
  const run = setAside(h);
  h.dock(false);
  await pulses(h, 3, 10);
  assert.deepEqual([run.status, h.calls.length, h.events.length, h.lines.length], ["adjustment_conflict", 0, 0, 0]);
  h.dock(true);
  await pulses(h, 3, 20);
  assert.deepEqual([run.status, h.calls.length], ["adjustment_conflict", 0], "one look per server start");
  h = restart(h);
  await pulses(h, 3, 100);
  assert.deepEqual([h.state.reprocessingRuns[ID].status, at(h, PYERITE), at(h, MEXALLON), h.lines.length],
    ["settled", 100, 30, 1]);
});

test("a correction ID lost from the run is still read as credited", async () => {
  let h = fixture();
  seedOld(h);
  await pulses(h, 4);
  const run = h.state.reprocessingRuns[ID];
  assert.equal(run.status, "settled");
  delete run.mineralCorrectionIDs;
  run.creditedTypeIDs = [];
  run.status = "pending";
  h = restart(h);
  await pulses(h, 3, 100);
  assert.deepEqual([h.state.reprocessingRuns[ID].status, h.calls.length, at(h, PYERITE), at(h, MEXALLON)],
    ["settled", 0, 100, 30]);
});

test("release is bounded per pulse and its log lines per start; a pending save retries the same run", async () => {
  const h = fixture();
  const ids = Array.from({ length: 27 }, (_, i) => `LER-REPRO-${String(500 + i).padStart(6, "0")}`);
  for (const runID of ids) {
    credit(h, NOW, `mined:${runID}`, ORE, 100);
    h.clock(NOW + 1);
    const op = { corporationID: owner.corporationID, stationID: DOCK, token: `${runID}:ore:${ORE}`,
      items: [{ typeID: ORE, quantity: 100 }] };
    h.pool.transaction(() => { h.pool.reserve(op); h.pool.consume(op); });
    h.state.reprocessingRuns[runID] = pending({ runID, status: "adjustment_conflict", oreUnits: 100,
      outputs: [{ typeID: PYERITE, quantity: 2 }], oreDebitedAtMs: NOW + 1 });
  }
  const released = () => ids.filter(id => h.state.reprocessingRuns[id].status !== "adjustment_conflict").length;
  const real = h.deps.getReprocessingVerdicts;
  let busy = true;
  h.deps.getReprocessingVerdicts = run => {
    if (busy && run.status === "adjustment_conflict") {
      busy = false;
      throw require("../src/_secondary/persistencePending").pendingError("test.release");
    }
    return real(run);
  };
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 9);
  assert.equal(released(), 0, "a pending save stops the look");
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 10);
  assert.equal(released(), refinery.RELEASES_PER_PULSE);
  for (let i = 0; i < 6; i++) await pulse(h, NOW + 11 + i);
  assert.equal(released(), 27);
  assert.equal(at(h, PYERITE), 54);
  assert.equal(h.lines.length, refinery.RELEASE_LOG_LINES);
});

test("one pulse examines a bounded number of set-aside runs", async () => {
  const h = fixture();
  for (let i = 0; i < 27; i++) {
    const runID = `LER-REPRO-${String(500 + i).padStart(6, "0")}`;
    h.state.reprocessingRuns[runID] = pending({ runID, status: "adjustment_conflict" });
  }
  const real = h.deps.getReprocessingVerdicts;
  let looks = 0;
  h.deps.getReprocessingVerdicts = run => { looks++; return real(run); };
  await refinery.releaseOwedRuns(h.state, h.deps, NOW);
  assert.equal(looks, refinery.RELEASE_LOOKS_PER_PULSE);
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 1);
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 2);
  assert.equal(looks, 27);
});

// The real stock ledger over an in-memory table, with a save that stays owed while `busy`.
function owedSaveLedger() {
  const table = {}, fences = [];
  let busy = false, atMs = NOW;
  const walk = id => {
    const keys = id.split("/").filter(Boolean);
    let target = table;
    for (const key of keys.slice(0, -1)) target = target[key] ||= {};
    return [target, keys.at(-1)];
  };
  const repo = { ensureTable() {},
    read: (_table, id) => { if (id === "/") return { success: true, data: table };
      const [target, key] = walk(id); return { success: true, data: target[key] }; },
    write: (_table, id, value) => { const [target, key] = walk(id); target[key] = value; return { success: true }; },
    remove: (_table, id) => { const [target, key] = walk(id); delete target[key]; return { success: true }; },
    flushTableSync: (_table, options = {}) => { fences.push(options.syncWaitMs);
      return busy ? { success: false, errorMsg: "TIMEOUT", timedOut: true } : { success: true }; } };
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock")
    .createCorporationStockLedger({ repo, authorizeFactionBase: () => true, now: () => atMs });
  const pool = ledger.factionResources;
  const supply = createFactionEconomy({ ledger, catalog, getStockRow: () => ({ quantity: 0 }),
    adjustStock: () => { throw Error("PUBLIC_MARKET_USED"); }, commitFactionSource: () => {} });
  const state = base.buildDefaultState(), events = [];
  const deps = { ...supply, getStation: stationID => ({ stationID, corporationID: owner.corporationID }),
    reportFailure: () => {}, addEvent: type => events.push(type) };
  // Pending runs whose ore this ledger really consumed.
  const addRuns = count => {
    for (let i = 0; i < count; i++) {
      const runID = `LER-REPRO-${String(500 + i).padStart(6, "0")}`;
      const op = { corporationID: owner.corporationID, stationID: DOCK, token: `${runID}:ore:${ORE}`,
        items: [{ typeID: ORE, quantity: 100 }] };
      atMs = NOW; pool.credit({ ...op, token: `mined:${runID}` });
      atMs = NOW + 1; pool.transaction(() => { pool.reserve(op); pool.consume(op); });
      state.reprocessingRuns[runID] = pending({ runID, oreUnits: 100, oreDebitedAtMs: NOW + 1,
        outputs: [{ typeID: PYERITE, quantity: 2 }] });
    }
  };
  // Another custody move runs into the busy save, so its fence stays owed.
  const oweSave = () => {
    busy = true;
    assert.throws(() => pool.transaction(() => pool.credit({ corporationID: owner.corporationID, stationID: DOCK,
      token: "another-move", items: [{ typeID: ORE, quantity: 1 }] }), { syncWaitMs: 250 }));
    fences.length = 0;
  };
  return { pool, deps, state, events, fences, addRuns, oweSave, saveLands: () => { busy = false; } };
}

test("save busy: custody reads wait within the budget, end at the first pending one, and settle later", async () => {
  const h = owedSaveLedger();
  h.addRuns(8);
  h.oweSave();
  const before = structuredClone(h.state.reprocessingRuns);
  await refinery.settleRuns(h.state, new Map(), h.deps, NOW + 2);
  assert.equal(h.fences.length, 1, "one wait for the whole loop");
  assert.ok(h.fences[0] > 0 && h.fences[0] <= 1000, `bounded wait, got ${h.fences[0]}`);
  assert.deepEqual(h.state.reprocessingRuns, before);
  assert.equal(h.events.length, 0);
  h.saveLands();
  await refinery.settleRuns(h.state, new Map(), h.deps, NOW + 3);
  assert.deepEqual(Object.values(h.state.reprocessingRuns).map(run => run.status), Array(8).fill("settled"));
  assert.equal(h.pool.available(owner.factionID, PYERITE, DOCK), 16);
});

test("save busy: a correction read waits within the budget and no run is set aside", async () => {
  const h = owedSaveLedger();
  h.addRuns(2);
  // Both credits collide, and the save is owed again when the results come back.
  h.deps.adjustStocks = async entries => {
    h.oweSave();
    return entries.map(() => ({ success: false, errorMsg: "FACTION_TOKEN_COLLISION" }));
  };
  await refinery.settleRuns(h.state, new Map(), h.deps, NOW + 2);
  assert.equal(h.fences.length, 1, "one wait for all collisions");
  assert.ok(h.fences[0] > 0 && h.fences[0] <= 1000, `bounded wait, got ${h.fences[0]}`);
  assert.deepEqual(Object.values(h.state.reprocessingRuns).map(run => [run.status, run.mineralCorrectionIDs]),
    [["pending", undefined], ["pending", undefined]]);
  assert.equal(h.events.length, 0);
});

test("a set-aside run whose station is gone is not released", async () => {
  const h = fixture();
  debit(h);
  const run = setAside(h);
  h.deps.getStation = () => null;
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 10);
  assert.deepEqual([run.status, h.lines.length], ["adjustment_conflict", 0]);
});

test("one bad set-aside run does not stop the look at the next", async () => {
  const h = fixture();
  debit(h);
  h.state.reprocessingRuns["LER-REPRO-000001"] = pending({ runID: "LER-REPRO-000001", status: "adjustment_conflict" });
  const run = setAside(h);
  const real = h.deps.getReprocessingVerdicts, failures = [];
  h.deps.getReprocessingVerdicts = row => {
    if (row.runID !== ID) throw Error("damaged run row");
    return real(row);
  };
  h.deps.reportFailure = (_stage, item) => failures.push(item.runID);
  await refinery.releaseOwedRuns(h.state, h.deps, NOW + 10);
  assert.equal(run.status, "pending");
  assert.deepEqual(failures, ["LER-REPRO-000001"]);
});

// IND-M1 SHOW: set-aside and long-waiting refinery runs are reported; reporting itself repairs nothing.
const HOUR = 3_600_000;
const { collectUniverse, invalidateUniverseCache } =
  require("../src/_secondary/luMonitor/server").__testing;

function shown(runs, jobs = {}) {
  const h = fixture(), warnings = [];
  h.state.catalogRevision = runtimeModule.CATALOG_REVISION;
  h.state.schemaVersion = base.SCHEMA_VERSION;
  h.state.reprocessingRuns = Object.fromEntries(runs.map((run, index) => {
    const runID = `LER-REPRO-${String(index + 1).padStart(6, "0")}`;
    return [runID, pending({ runID, ...run })];
  }));
  h.state.industryJobs = jobs;
  h.checkpoint();
  const runtime = runtimeModule.createLivingEconomyRuntime({ stateStore: h.store, corporationStockLedger: h.ledger,
    marketDaemonClient: { call: async () => { throw Error("PUBLIC_MARKET_USED"); } },
    config: { xEveEnabled: false, livingEconomyEnabled: true },
    log: { info() {}, warn: line => warnings.push(String(line)), error() {}, debug() {} } });
  invalidateUniverseCache();
  const text = runtime.formatStatus();
  const monitor = collectUniverse({ livingEconomy: runtime,
    livingUniverse: { getStatus: () => ({ enabled: true }) } }, Date.now()).economy;
  const lines = () => warnings.filter(line => /refinery run\(s\) set aside/.test(line));
  return { runtime, text, monitor, lines };
}
const setAsideRow = () => ({ status: "adjustment_conflict", oreDebitedAtMs: Date.now() - 2 * HOUR,
  lastError: "refinery-credit-debit-proof-conflict", creditedTypeIDs: [PYERITE] });
const waiting = () => ({ oreDebitedAtMs: Date.now() - 2 * HOUR });
const FIELDS = ["refineryRunsSetAside", "refineryRunsWaiting", "factoryJobsSetAside"];
const fields = monitor => FIELDS.map(name => monitor[name]);

test("refinery runs: nothing set aside or waiting shows nothing", () => {
  const view = shown([{ oreDebitedAtMs: Date.now() - 60_000 }, {},
    { status: "settled", oreDebitedAtMs: Date.now() - 2 * HOUR, settledAtMs: Date.now() }]);
  assert.doesNotMatch(view.text, /set aside|minerals delivered/);
  assert.equal(view.monitor.running, true);
  for (const name of FIELDS) assert.ok(!(name in view.monitor), name);
  assert.equal(view.lines().length, 0);
});

test("refinery runs: one set aside is shown", () => {
  const view = shown([setAsideRow()]);
  assert.match(view.text, /1 refinery run\(s\) set aside\./);
  assert.deepEqual(fields(view.monitor), [1, undefined, undefined]);
  assert.equal(view.lines().length, 1);
  assert.match(view.lines()[0], new RegExp(`LER-REPRO-000001 station ${DOCK} ore ${ORE} ` +
    `\\(refinery-credit-debit-proof-conflict\\) not marked delivered ${MEXALLON} x 30$`));
});

test("refinery runs: one waiting over an hour with its ore taken is shown", () => {
  // The second run is partly delivered: Pyerite arrived, Mexallon did not.
  const view = shown([waiting(), { ...waiting(), creditedTypeIDs: [PYERITE] },
    { oreDebitedAtMs: Date.now() - HOUR / 2 }]);
  assert.match(view.text, /2 refinery run\(s\) with ore taken and not all minerals delivered for over 1 h\./);
  assert.doesNotMatch(view.text, /set aside/);
  assert.deepEqual(fields(view.monitor), [undefined, 2, undefined]);
  assert.equal(view.lines().length, 0);
});

test("refinery runs: set aside, waiting and factory jobs are shown apart; settled is not counted", () => {
  const view = shown([setAsideRow(), waiting(),
    { status: "settled", oreDebitedAtMs: Date.now() - 2 * HOUR, settledAtMs: Date.now() }],
  { "LEI-1": { jobID: "LEI-1", status: "adjustment_conflict" } });
  assert.match(view.text, /1 refinery run\(s\) set aside, 1 refinery run\(s\) with ore taken and not all minerals delivered for over 1 h, 1 factory job\(s\) set aside\./);
  assert.doesNotMatch(view.text, /will be paid|owed/);
  assert.deepEqual(fields(view.monitor), [1, 1, 1]);
});

test("refinery runs: 25 set aside give one log line per start, 20 named", async (t) => {
  // The full pulse's restock stage uses the default market client, not the runtime's stub.
  t.mock.method(require("../src/services/market/marketDaemonClient").marketDaemonClient, "call",
    async () => { throw Error("PUBLIC_MARKET_USED"); });
  const view = shown(Array.from({ length: 25 }, setAsideRow));
  view.runtime.getStatus();
  for (let pulse = 1; pulse <= 3; pulse++) {
    view.runtime.tick(null, Date.now() + pulse * HOUR);
    assert.ok(view.runtime.getPulsePromise(), `pulse ${pulse} ran`);
    await view.runtime.getPulsePromise();
  }
  assert.equal(view.lines().length, 1);
  assert.equal(view.lines()[0].match(/LER-REPRO-\d{6}/g).length, 20);
  assert.match(view.lines()[0], /25 refinery run\(s\) set aside:.*; \+5 more$/);
});
