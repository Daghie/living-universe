"use strict";
// b22 A2 follow-up (SPEC-b22-A2-ROW-SHIPLOSS-QUEUE-ON): one LU actor on a flight loses its hull through the
// REAL runtime recordShipDestruction, over the REAL gameStore + persistence worker, with the durable fence queue
// set by SL_QUEUE ("1" ON, "0" the documented rollback). Modes (SL_MODE): "loss" = lose, report, wait for the ack,
// tick; "recover" = a new process on the same store replays. The parent may SIGKILL the child at "called".
const queue = process.env.SL_QUEUE !== "0";
require("../helpers/testEnv")({ durableFenceQueue: queue, persistenceDirect: true, testWorld: true });
const reference = require("../helpers/referenceData").linkWorldData();
const assert = require("node:assert/strict");
const fs = require("node:fs"), { setTimeout: delay } = require("node:timers/promises");
const { performance } = require("node:perf_hooks");
const database = require("../../src/gameStore");
{
  const realFlushTableSync = database.flushTableSync;
  database.flushTableSync = (...args) => {
    const syncStart = performance.now();
    try { return realFlushTableSync.apply(database, args); } finally { syncSamples.push(performance.now() - syncStart); }
  };
}
const universeStore = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const catalog = require("../../src/space/npc/ambientTraffic/livingEconomyCatalog");
const { createDeploymentStock } = require("../../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../../src/space/npc/ambientTraffic/livingDeploymentSupply");
const { createLivingUniverseRuntime } = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime");
const NOW = 1790938200000, CORP = 1000135, FACTION = 500020, HQ = 60012859;
const send = row => process.send?.(row);
// Count the bounded sync-fence give-ups (waitDirect returning timedOut) so the parent can assert the tick
// bar by COUNT (<= 1 per recovery tick) instead of by wall time alone (#343, Perf ruling).
let giveUps = 0, maxWaitMs = 0;   // maxWaitMs: the longest single sync wait, timed from its OWN start
// b22.x A2 (Perf cost bar): every synchronous fence / fallback (flushTableSync) and every worker wait (waitDirect),
// count + wait ms, so a row can show the fix added no game-thread wait. Reported in every row as syncCost.
const syncSamples = [], directWaitSamples = [];
const costOf = samples => { const sorted = [...samples].sort((a, b) => a - b);
  const at = q => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] * 10) / 10 : 0;
  return { count: sorted.length, p50Ms: at(0.5), p99Ms: at(0.99), maxMs: at(1) }; };
{
  const persistenceWorker = require("../../src/gameStore/persistenceWorker");
  const realWaitDirect = persistenceWorker.waitDirect;
  persistenceWorker.waitDirect = (...args) => {
    const waitStart = performance.now();
    const result = realWaitDirect(...args);
    directWaitSamples.push(performance.now() - waitStart);
    maxWaitMs = Math.max(maxWaitMs, performance.now() - waitStart);
    if (result && result.timedOut === true) giveUps += 1;
    return result;
  };
}
const errors = [];
let asyncFlushes = 0;
for (const level of ["warn", "error"]) {
  const original = console[level];
  console[level] = (...args) => { errors.push(args.join(" ")); original.apply(console, args); };
}
(async () => {
  if (!reference.available) { send({ phase: "skip", reason: reference.reason }); return; }
  const world = require("../../src/space/worldData");
  const hull = catalog.GOODS.find(good => good.name === "Mammoth");
  assert.ok(hull, "hull");
  const recover = process.env.SL_MODE === "recover";
  const token = "shiploss-original-fit";
  const items = [{ typeID: hull.typeID, quantity: 1 }];
  assert.ok(database.ensureTable("livingCorporationStock"));
  const deployments = createDeploymentStock({
    read: (key, fallback) => database.read("livingCorporationStock", key).data ?? fallback,
    write: (key, value) => database.write("livingCorporationStock", key, value).success &&
      database.flushTableSync("livingCorporationStock").success,
    now: () => NOW });
  let lossCalls = 0;
  const ledger = { deployments: { ...deployments, lose(details) { lossCalls++; return deployments.lose(details); } } };
  let state;
  if (recover) state = universeStore.readState();
  else {
    state = universeStore.buildDefaultState(); state.createdAtMs = NOW;
    const actor = { actorID: "living_actor_shiploss_1", role: "escort", factionID: FACTION, corporationID: CORP,
      homeStationID: HQ, homeSystemID: world.getStationByID(HQ).solarSystemID, currentSystemID: world.getStationByID(HQ).solarSystemID,
      shipTypeID: hull.typeID, primaryShipTypeID: hull.typeID, stockDrawn: true, stockReservationID: token, stockGeneration: 0,
      losses: 0, replacementCount: 0, flightID: "shiploss-flight", liveEntityID: 910001,
      pilot: { characterID: 500020001, characterName: "Loss Pilot" } };
    state.actors[actor.actorID] = actor;
    state.flights["shiploss-flight"] = { flightID: "shiploss-flight", actorIDs: [actor.actorID], family: "patrol", phase: "duty",
      currentSystemID: actor.currentSystemID, homeSystemID: actor.homeSystemID, homeStationID: HQ,
      materialized: true, entityIDs: [910001] };
    assert.ok(deployments.credit({ corporationID: CORP, stationID: HQ, token: "genesis", items }).success);
    const original = { corporationID: CORP, stationID: HQ, actorID: actor.actorID, shipTypeID: hull.typeID, token, items };
    assert.ok(deployments.reserve(original).success); assert(deployments.issue(original).success);
    assert.ok(universeStore.writeState(state, { fullRewrite: true }).success);
    if (process.env.SL_MIGRATION_INFLIGHT) {
      // SL-Q1m: leave the first v2-migration save IN FLIGHT (held in the worker) when the loss arrives.
      fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, "1");
      assert.ok(database.flushTableAsync("npcRuntimeState").success);
    } else assert.ok(database.flushAllSync().success);
  }
  const supply = createDeploymentSupply({ getLedger: () => ledger, markActorDirty() {}, getReserveDepth: () => 2,
    getSkillTier: () => "", resolveFit: () => ({ items }) });
  const runtime = createLivingUniverseRuntime({
    config: { ...require("../../src/config"), livingUniverseCorporationStockEnabled: true, livingConflictEnabled: false },
    corporationStockLedger: ledger, deploymentSupply: supply,
    livingEconomyRuntime: { registerReplacementLoss: () => [], actorCarriesFreight: () => false, getFlightCargo: () => [],
      registerSalvageOpportunity() {} },
    log: { info() {}, warn: line => errors.push(String(line)), error: line => errors.push(String(line)), debug() {} },
  });
  runtime._testing.setRuntimeStateForTest(state, NOW);
  const actor = () => runtime._testing.getRuntimeStateForTest?.().actors.living_actor_shiploss_1 ?? state.actors.living_actor_shiploss_1;
  const view = () => {
    const a = state.actors.living_actor_shiploss_1, row = runtime.capsuleers.get(a);
    const issue = deployments.getIssue(CORP, token);
    return { losses: a.losses, replacementCount: a.replacementCount, recPhase: row?.phase ?? null, blocker: row?.blocker ?? null,
      issueStatus: issue?.status ?? null, stockHullsLost: state.metrics?.stockHullsLost || 0,
      shipLosses: state.metrics?.shipLosses || 0, shipLossLog: (state.shipLossLog || []).length,
      lostReceipts: (deployments.get(CORP)?.receipts || []).filter(r => r.kind === "lost").length,
      ledgerLoseCalls: lossCalls, asyncFlushes,
      // The runtime's own view of the recovery intent and the store's persistence status (no DB file is opened).
      intent: row ? { lossID: row.lossID, phase: row.phase, lostIssueToken: row.lostIssueToken, blocker: row.blocker ?? null } : null,
      journalEpoch: universeStore.journalEpoch?.() ?? null,
      syncCost: { sync: costOf(syncSamples), directWaits: costOf(directWaitSamples), giveUps,
        handoffSyncFallbacks: (() => { const f = require("../../src/gameStore/durableHandoff").getFenceStats();
          return { byTable: f.syncFallbacks, p99Ms: Math.round(f.syncFallbackP99Ms * 10) / 10 }; })() },
      persistence: (() => { try { return JSON.parse(JSON.stringify(universeStore.getPersistenceStatus?.() ?? null)); } catch (_) { return null; } })(), errors: errors.filter(e => /CHECKPOINT_PENDING|fail|FAIL|timed out/i.test(e)) };
  };
  const loss = { nowMs: NOW + 1, entityID: 910001, systemID: state.actors.living_actor_shiploss_1.currentSystemID, lossID: "shiploss-death" };
  if (!recover) {
    // SL_ARM=1: hold the worker's NEXT commit (the recovery-row fence). SL_ARM_AFTER=<table>: hold the first
    // commit after that table's synchronous flush returns (the queued LU-state checkpoint, with the recovery
    // row and the stock settlement already durable).
    if (process.env.SL_ARM) fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, String(process.env.SL_ARM));
    let sync = 0, fenced = false, t0 = performance.now(); const flushSync = database.flushTableSync;
    database.flushTableSync = (...args) => {
      sync++; const result = flushSync.apply(database, args);
      if (args[0] === 'capsuleerRecoveryState' && result?.success) fenced = true;
      if (process.env.SL_TRACE) console.error('TRACE sync', args[0], result?.success, Math.round(performance.now()-t0));
      if (process.env.SL_ARM_AFTER && args[0] === process.env.SL_ARM_AFTER && result?.success)
        fs.writeFileSync(process.env.SAVEFIX_COMMIT_ARM, "1");
      return result;
    };
    const asyncFlush = database.flushTableAsync;
    database.flushTableAsync = (...args) => { asyncFlushes++; if (process.env.SL_TRACE) console.error('TRACE async', args[0], Math.round(performance.now()-t0)); return asyncFlush.apply(database, args); };
    t0 = performance.now(); let threw = null, result;
    try { result = runtime.machines.recordShipDestruction(state.actors.living_actor_shiploss_1, "physical", loss); }
    catch (error) { threw = String(error.message || error); }
    const callMs = performance.now() - t0;
    // SL_REQUIRE_FENCE=1: the pass cadence re-offers a loss that was not fenced (result false, nothing durable yet);
    // do the same until the recovery-row fence has returned durable, so a kill never lands before a fence exists.
    const firstResult = result; let attempts = 1;
    // b22.x A2: `fenced` used to flip on ANY successful sync flush of capsuleerRecoveryState, and the first one is
    // the store's one-time migration-marker fence (state.js migrate(), run on first use INSIDE this call, before the
    // loss row exists). The loop then stopped at attempts 1 with the loss row still unacknowledged, and a kill that
    // beat the worker's commit lost it (a correct rollback the row misread as a durability failure). Under
    // SL_REQUIRE_FENCE the flag is now the loss row's own fence: the store's handoff fence over the recovery table
    // answers durable, which on the direct lane means the worker acknowledged the batch that carries the row.
    const syncFenced = fenced;
    if (process.env.SL_REQUIRE_FENCE) {
      const { handoffFence } = require("../../src/gameStore/durableHandoff");
      const rowFenced = () => handoffFence(database, "capsuleerRecoveryState").durable === true;
      fenced = rowFenced();
      const until = performance.now() + 10000;
      while (!fenced && performance.now() < until) {
        await delay(100); attempts++;
        try { result = runtime.machines.recordShipDestruction(state.actors.living_actor_shiploss_1, "physical", loss); }
        catch (error) { threw = String(error.message || error); }
        fenced = rowFenced();
      }
    }
    // The store's own view at the kill point: is the batch carrying the recovery row still unacknowledged?
    const recoveryInFlight = database.isTableFlushInFlight("capsuleerRecoveryState");
    send({ phase: "called", result, firstResult, threw, callMs, sync, fenced, syncFenced, recoveryInFlight, attempts, ...view() });
    if (process.env.SL_STOP_AT === "called") { await delay(60000); return; }
  } else {
    runtime.capsuleers.wake(state.actors.living_actor_shiploss_1, NOW + 2);
  }
  // Wait for the worker's ack, ticking the recovery owner the way the pass cadence does.
  const waitStart = performance.now(); let at = NOW + 2, acked = null, ticks = 0, maxTickMs = 0, maxGiveUpsPerTick = 0;
  // Outer hang guard only (the 5 s booking bar is asserted by the parent from ackedMs).
  while (performance.now() - waitStart < 100000) {
    const giveUpsBefore = giveUps;
    const tickStart = performance.now(); runtime.capsuleers.tick(at, { budgetMs: 1000 }); at += 1000; ticks++;
    maxTickMs = Math.max(maxTickMs, performance.now() - tickStart);
    maxGiveUpsPerTick = Math.max(maxGiveUpsPerTick, giveUps - giveUpsBefore);
    if (process.env.SL_STOP_AT === "holding" && fs.existsSync(process.env.SAVEFIX_COMMIT_SIGNAL + ".1")) {
      send({ phase: "holding", ...view() }); await delay(120000); return;
    }
    const v = view();
    if (v.recPhase && v.recPhase !== "settling") { acked = performance.now() - waitStart; break; }
    // SL_EXPECT_ROLLBACK (SL-Q2p): the restart found no recovery row (the crash beat the ack), nothing to wait for.
    if (process.env.SL_EXPECT_ROLLBACK && recover && !v.recPhase && ticks >= 3) break;
    await delay(20);
  }
  send({ phase: "acked", ackedMs: acked, ticks, maxTickMs, maxGiveUpsPerTick, giveUps, maxWaitMs, ...view() });
  for (let i = 0; i < 3; i++) { runtime.capsuleers.tick(at, { budgetMs: 1000 }); at += 1000; await delay(20); }
  send({ phase: "after3", ...view() });
  database.flushAllSync();
  await database._shutdownPersistenceWorkerForTests?.();
  database._closeSqliteForTests?.(); process.disconnect?.();
})().catch(error => { console.error(error.stack); process.exitCode = 1; process.disconnect?.(); });
