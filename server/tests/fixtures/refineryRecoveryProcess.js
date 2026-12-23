"use strict";
require("../helpers/testEnv")();
const assert = require("node:assert/strict");
const database = require("../../src/gameStore");
const stateStore = require("../../src/space/npc/ambientTraffic/livingEconomyState");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const runtimeModule = require("../../src/space/npc/ambientTraffic/livingEconomyRuntime");
const refinery = require("../../src/space/npc/ambientTraffic/livingEconomyReprocessing");
const { createFactionEconomy } = require("../../src/space/npc/ambientTraffic/livingFactionEconomy");
const catalog = require("../../src/space/npc/ambientTraffic/livingEconomyCatalog");
const NOW = 1_792_174_610_000, ID = "LER-REPRO-000159", CORP = 98190101, FACTION = 500001;
const DOCK = 60000322, OLD_DOCK = 60000622;
let clock = NOW;
const ledger = createCorporationStockLedger({ authorizeFactionBase: () => true, now: () => clock });
const pool = ledger.factionResources;
const phase = process.argv[2];

async function run() {
  assert.notEqual(Number(process.env.EVEJS_MARKET_DAEMON_PORT), 40111);
  if (phase === "seed" || phase === "seed-conflict") {
    clock = NOW - 100_000;
    for (const [typeID, quantity] of [[35, 101], [36, 31]]) pool.credit({ corporationID: CORP, stationID: OLD_DOCK,
      token: `${ID}:mineral:${typeID}`, items: [{ typeID, quantity }] });
    clock = NOW;
    pool.credit({ corporationID: CORP, stationID: DOCK, token: "mined-ore", items: [{ typeID: 17459, quantity: 205_500 }] });
    const state = stateStore.buildDefaultState();
    state.catalogRevision = runtimeModule.CATALOG_REVISION;
    state.createdAtMs = NOW;
    state.nextReprocessingRunNumber = 160;
    state.reprocessingRuns[ID] = { runID: ID, status: "pending", corporationID: CORP, stationID: DOCK,
      oreTypeID: 17459, oreUnits: 205_500, orePortions: 2055, efficiency: 0.5,
      outputs: [{ typeID: 35, quantity: 100 }, { typeID: 36, quantity: 30 }],
      creditedTypeIDs: [], oreDebitedAtMs: 0, createdAtMs: NOW };
    if (phase === "seed-conflict") {
      const debit = { corporationID: CORP, stationID: DOCK, token: `${ID}:ore:17459`,
        items: [{ typeID: 17459, quantity: 205_500 }] };
      pool.transaction(() => { pool.reserve(debit); pool.consume(debit); });
      Object.assign(state.reprocessingRuns[ID], { status: "adjustment_conflict", oreDebitedAtMs: NOW });
    }
    assert.equal(stateStore.writeState(state, { fullRewrite: true, force: true }).success, true);
    assert.equal(stateStore.flushDurably().success, true);
  } else {
    const runtime = runtimeModule.createLivingEconomyRuntime({ stateStore, corporationStockLedger: ledger,
      marketDaemonClient: { call: async () => { throw Error("PUBLIC_MARKET_USED"); } },
      config: { xEveEnabled: false }, log: { warn() {}, info() {}, error() {} } });
    runtime.getStatus();
    const state = runtime._testing.getRuntimeState(), port = runtime._testing.buildPulsePort();
    const supply = createFactionEconomy({ ...port, catalog, ledger });
    const deps = { ...supply, getStation: stationID => ({ stationID, corporationID: CORP }), reportFailure: () => {},
      stations: [] };
    if (phase === "pulse") {
      const stage = require("../../src/space/npc/ambientTraffic/livingEconomyPulseStages/18-oreReprocessing");
      const { createWorkBudget } = require("../../src/space/npc/ambientTraffic/livingEconomyWorkBudget");
      // The test dock is no station in the reference data: the same stand-in as above, nothing else replaced.
      const standIn = Object.create(port, { catalog: { value: Object.create(port.catalog, { getStation: { value: deps.getStation } }) } });
      for (let i = 0; i < 5; i++) {
        clock = NOW + 1 + i;
        await stage.run({ port: standIn, pass: new Map([["stockMap", new Map()]]), nowMs: clock, workBudget: createWorkBudget() });
      }
    }
    if (phase === "release-unsaved-crash" || phase === "release-crash") {
      await refinery.releaseOwedRuns(state, deps, NOW + 1);
      assert.equal(state.reprocessingRuns[ID].status, "pending");
      if (phase === "release-crash") {
        port.markEconomyMetaDirty();
        assert.equal(port.persistState(NOW + 2, { force: true, durable: true }), true);
      }
      process.exit(86);
    }
    if (["partial-correction-crash", "unfenced-correction-crash", "all-credits-crash"].includes(phase)) {
      // partial: crash once the first correction credit is durable. Economy credits run inside a
      // stock transaction that writes and fences only when it returns (#430b), so the exit waits
      // for the outermost transaction; a bare credit fences itself and exits at once.
      // unfenced: crash the moment credit() returns, before its transaction writes or fences.
      const credit = pool.credit, transaction = pool.transaction;
      let depth = 0, crashAfterFence = false, left = phase === "all-credits-crash" ? 2 : 1;
      pool.credit = request => {
        const result = credit(request);
        if (result.success && !result.replayed && request.token.includes(":correction:") && --left === 0) {
          if (depth === 0 || phase === "unfenced-correction-crash") process.exit(86);
          crashAfterFence = true;
        }
        return result;
      };
      pool.transaction = (run, options) => {
        depth++;
        let result;
        try { result = transaction(run, options); } finally { depth--; }
        if (depth === 0 && crashAfterFence) process.exit(86);
        return result;
      };
    }
    for (let i = 0; i < (phase === "pulse" ? 0 : phase === "debit-crash" ? 1 : phase === "prepare" ? 2 : 5); i++) {
      clock = NOW + 1 + i;
      await refinery.process(state, new Map(), deps, clock);
    }
    if (phase === "debit-crash") {
      // Crash once the ore debit is durable but before the run checkpoints it. Under load the
      // debit can still be a queued stock save when the pass returns (#272), so wait for the
      // consumed row to reach disk rather than assume one pass made it durable.
      const { DatabaseSync } = require("node:sqlite"), path = require("node:path");
      const file = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
      const durable = () => {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
          return db.prepare("SELECT json FROM livingCorporationStock").all().map(row => JSON.parse(row.json))
            .some(row => row.token === `${ID}:ore:17459` && row.status === "consumed");
        } finally { db.close(); }
      };
      for (const deadline = Date.now() + 20_000; !durable();) {
        if (Date.now() > deadline) { console.error("DEBIT_NEVER_DURABLE"); process.exit(1); }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (process.env.REFINERY_FIXTURE_TRACE) console.log("DEBIT_DURABLE");
      process.exit(86);
    }
    port.markEconomyMetaDirty();
    assert.equal(port.persistState(NOW + 10, { force: true, durable: true }), true);
  }
  assert.equal(database.flushTableSync("npcRuntimeState").success, true);
  assert.equal(database.flushTableSync("livingCorporationStock").success, true);
  const state = stateStore.readState();
  console.log("REFINERY_RECOVERY_RESULT " + JSON.stringify({ run: state.reprocessingRuns[ID],
    ore: pool.available(FACTION, 17459, DOCK), pyerite: pool.available(FACTION, 35, DOCK),
    mexallon: pool.available(FACTION, 36, DOCK), custody: pool.listCustody() }));
  database._closeSqliteForTests();
}
run().catch(error => { console.error(error); process.exitCode = 1; });
