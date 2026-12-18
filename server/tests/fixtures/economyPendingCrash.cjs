"use strict";
// Fresh attested fixture records only, read through owning product APIs.
require("../helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const assert = require("node:assert/strict");
const store = require("../../src/gameStore"), A = "../../src/space/npc/ambientTraffic/";
const operation = process.argv[2], mode = process.argv[3], NOW = 100;
let table, seed, before, apply, snapshot;

if (operation === "economy" || operation === "economy-unmarked") {
  table = "npcRuntimeState";
  const stateStore = require(A + "livingEconomyState"), treasury = require("../../src/_secondary/factionMarkets/treasury");
  const runtime = require(A + "livingEconomyRuntime").createLivingEconomyRuntime({ stateStore });
  let state;
  seed = () => {
    state = stateStore.buildDefaultState(); state.createdAtMs = NOW;
    const funds = { factionID: 500001, cashISK: 1000, escrowISK: 0 };
    treasury.ensureLedger(funds, NOW); state.procurement.factions = { 500001: funds };
    runtime._testing.setRuntimeStateForTest(state, NOW);
    return runtime._testing.persistStateForTest({ force: true, durable: true, fullRewrite: true });
  };
  if (mode !== "seed") {
    state = stateStore.readState({ strict: true }); runtime._testing.setRuntimeStateForTest(state, NOW);
  }
  snapshot = () => structuredClone({ trade: state.stationTrades["430b-trade"] || null,
    funds: state.procurement.factions[500001], balanced: treasury.balance(state.procurement.factions[500001]),
    unitsReserved: state.metrics.unitsReserved });
  let prepared = false;
  apply = () => {
    if (!state.stationTrades["430b-trade"]) {
      const funds = state.procurement.factions[500001];
      treasury.noteSink(funds, "broker", 200, NOW); funds.cashISK -= 2;
      state.metrics.unitsReserved += 3;
      state.stationTrades["430b-trade"] = { tradeID: "430b-trade", status: "placing", quantity: 3, price: 2, createdAtMs: NOW };
    }
    const commit = runtime._testing.buildPulsePort().commitFactionSource;
    const intent = { sourceRecords: [{ collection: "stationTrades", id: "430b-trade" }] };
    if (operation === "economy-unmarked" && !prepared) {
      prepared = true;
      const original = stateStore.flushDurably;
      stateStore.flushDurably = () => ({ success: false, pending: true, busy: true, timedOut: true });
      try { commit(intent); } catch (error) { if (!error.pending) throw error; }
      finally { stateStore.flushDurably = original; }
      state.stationTrades["430b-trade"].status = "placing-updated";
    }
    commit(intent);
    return true;
  };
} else if (operation === "source") {
  table = "livingEconomyEventJournal";
  const source = require(A + "livingEconomyState");
  seed = () => source.replaceSourceJournal({ createdAtMs: NOW, nextEventNumber: 1, events: [] }, { durable: true, nowMs: NOW });
  snapshot = () => { const row = source.readSourceJournal({ strict: true }); return { events: row.events, nextEventNumber: row.nextEventNumber }; };
  apply = () => {
    if (snapshot().events.length === 0) source.appendSourceEvent({ eventID: "LEE-00000001", kind: "output", occurredAtMs: NOW, quantity: 3 },
      { sourceEpochMs: NOW, nextEventNumber: 2, nowMs: NOW });
    return source.flushSourceJournalDurably({ background: true });
  };
} else if (operation === "stock") {
  table = "livingCorporationStock";
  const owner = require("../../src/services/corporation/empireEmployers").EMPLOYERS.find(e => e.specialty === "industry");
  const ledger = require(A + "livingCorporationStock").createCorporationStockLedger({ authorizeFactionBase: () => true, now: () => NOW });
  const pool = ledger.factionResources;
  const entry = { corporationID: owner.corporationID, stationID: 10, nowMs: NOW, token: "430b-output", items: [{ typeID: 34, quantity: 3 }] };
  seed = () => { ledger.clear(); return pool.credit({ ...entry, token: "430b-opening", items: [{ typeID: 34, quantity: 10 }] }); };
  snapshot = () => ({ available: pool.available(owner.factionID, 34, 10),
    operations: pool.listCustody().sort((a, b) => a.token.localeCompare(b.token)), receipts: pool.listReceipts() });
  const economy = require(A + "livingFactionEconomy").createFactionEconomy({ ledger, commitFactionSource() {} });
  apply = () => economy.adjustStock({ corporationID: owner.corporationID, station: { stationID: 10 },
    good: { typeID: 34, priceAnchor: 2 }, deltaQuantity: 3, adjustmentID: entry.token, nowMs: NOW });
} else if (operation === "xEve") {
  table = "xEveRuntime";
  const state = require("../../src/services/xEve/xEveState").createStateStore();
  const { XEveRuntime } = require("../../src/services/xEve/xEveRuntime");
  const runtime = new XEveRuntime({ stateStore: state, clock: () => 1000, options: { enabled: true } });
  runtime.started = true; runtime.persistenceHealthy = true; runtime.lastDurableHandoffAtMs = NOW;
  seed = () => { state.ensureInitialized(NOW); state.removeReceipt("430b-isk"); return state.flushDurably(); };
  snapshot = () => ({ receipt: state.getReceipt("430b-isk") || null });
  apply = () => {
    if (!state.getReceipt("430b-isk")) state.saveReceipt({ operationID: "430b-isk", recordedAtMs: NOW, amountCents: 200 });
    return runtime.maintainPersistence(1000, { force: true });
  };
} else throw Error("unknown operation");

// The production worker is unref'ed. A real server has its tick/timers; this
// stand-alone child must stay alive while an async queued handoff is pending.
setInterval(() => {}, 1000);
(async () => {
  if (mode === "seed") {
    seed(); assert.equal(store.flushTableSync(table).success, true); console.log("SEED durable"); process.exit(0);
  }
  before = snapshot();
  if (mode === "crash") console.log("INTERRUPT economy pending fence");
  for (let n = 0; n < 8; n++) {
    let result;
    try { result = apply(); } catch (error) { if (!error.pending) throw error; result = error; }
    await store.waitForTableFlush(table);
    if (result === true || result?.success === true && result?.pending !== true) {
      if (mode === "crash" && process.env.EVEJS_TEST_DIRECT_KILL === `after-ack:${table}`) process.kill(process.pid, "SIGKILL");
      break;
    }
  }
  if (mode === "crash") throw Error("worker kill point did not fire");
  // Load-hardening (#457): each of the three once-only replays goes through the same bounded (resumable) fence as the
  // loop above, so on a slow worker it may answer pending (FLUSH_PENDING: pending/busy/timedOut), the designed retry
  // signal. Accept pending by its flag only and retry that replay until it gets a real answer (bounded, 8 tries); any
  // other error, or a replay still pending after 8 tries, fails the child. apply() is idempotent (once-only token).
  for (let n = 0; n < 3; n++) {
    for (let tries = 1; ; tries++) {
      try { apply(); break; } catch (error) { if (!error.pending || tries >= 8) throw error; }
      await store.waitForTableFlush(table);
    }
    await store.waitForTableFlush(table);
  }
  console.log("RESULT " + JSON.stringify({ before, after: snapshot() })); process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
