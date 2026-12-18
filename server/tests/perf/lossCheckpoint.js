"use strict";

// Kill-burst profiling harness (diagnostic only, not a lane test: the name has
// no `.test.js`, so neither lane picks it up).
//
// Reproduces the 23 Oct 2026 H-PA29 freeze: LU Guristas pilots from a real
// population plan (POP pilots, real flights and territories, fresh-world
// genesis), materialized into one scene and destroyed one after another in one
// synchronous block (one space tick), then the journey ticks that book each
// [LivingFlightLoss].
//
//   POP=5000 KILLS=15 OUT=/tmp/x.json \
//     node --env-file=tests/world.env --test --test-isolation=none \
//       --cpu-prof --cpu-prof-dir=<dir> tests/perf/killBurstProfile.js
//
// Run it only inside a capped one-core unit with EVEJS_DATA_ROOT pointing at a
// scratch store; it writes nothing outside that store and OUT.

require("../helpers/testEnv")();
// SEED=<copied gamestore.sqlite>: start from a copy of a real world. The copy
// goes into this process's own attested throwaway store root, never back.
const SEED = process.env.SEED || "";
if (SEED) {
  const fs0 = require("node:fs"), path0 = require("node:path");
  const root0 = process.env.EVEJS_TEST_STORE_ROOT;
  if (!root0 || !process.env.EVEJS_GAMESTORE_DATA_DIR) throw Error("no isolated store root");
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs0.existsSync(SEED + suffix)) fs0.copyFileSync(SEED + suffix, path0.join(root0, "gamestore.sqlite" + suffix));
  }
}
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { performance } = require("node:perf_hooks");
const reference = require("../helpers/referenceData").linkWorldData();

const POP = Math.max(100, Number(process.env.POP || 1000));
const KILLS = Math.max(1, Number(process.env.KILLS || 15));
const FACTION = Number(process.env.FACTION || 500010);
const ATTACKER = process.env.ATTACKER || "player";
const PROBE = process.env.PROBE === "1";
const BYSTANDERS = Math.max(0, Number(process.env.BYSTANDERS || 0));
const KILLMAIL = process.env.KILLMAIL !== "0";
const OUT = process.env.OUT || "";

function msSince(start) { return Math.round((performance.now() - start) * 1000) / 1000; }
const root = "../../src/space/npc/ambientTraffic/";

test("kill burst profile", { skip: reference.available ? false : reference.reason, timeout: 170000 }, t => {
  const space = require("../../src/space/runtime");
  const gameStore = require("../../src/gameStore");
  const blockLedger = require("../../src/utils/mainThreadBlockLedger");
  const damageApp = require("../../src/space/runtime/targetDamageApplication");
  const now = process.env.SEED ? Number(process.env.NOW_MS || Date.now()) : 1_800_000_000_000;
  const logs = [], warnings = [];
  // dirtysave instrumentation: npcRuntimeState journal batches and full/partial diffs.
  const sqliteStore = require("../../src/gameStore/sqliteStore");
  const nrsBatches = [];
  const enqueue0 = sqliteStore.enqueuePersistenceOperation;
  sqliteStore.enqueuePersistenceOperation = (table, upserts, deletes, fence) => {
    if (table === "npcRuntimeState") {
      let bytes = 0; const groups = {};
      for (const [key, json] of upserts) { bytes += json.length; const g = String(key).split(sqliteStore.ROW_KEY_SEP)[0]; groups[g] = (groups[g] || 0) + 1; }
      nrsBatches.push({ rows: upserts.length, deletes: deletes.length, bytes, groups, stage: currentStage });
    }
    return enqueue0(table, upserts, deletes, fence);
  };
  let currentStage = "setup";
  // Which npcRuntimeState flushes diff the whole table (explodeToRows runs only on the full path)
  // and how long a synchronous flush waits for the in-flight worker batch.
  const nrsEvents = [];
  const explode0 = sqliteStore.explodeToRows;
  sqliteStore.explodeToRows = (table, snapshot) => {
    const t0 = performance.now(); const rows = explode0(table, snapshot);
    if (table === "npcRuntimeState") nrsEvents.push({ stage: currentStage, ev: "fullDiff", rows: Object.keys(rows).length, ms: Math.round((performance.now() - t0) * 1000) / 1000 });
    return rows;
  };
  const pw = require("../../src/gameStore/persistenceWorker");
  const reconcile0 = pw.reconcileWrite;
  pw.reconcileWrite = (...args) => {
    const t0 = performance.now(); try { return reconcile0(...args); }
    finally { nrsEvents.push({ stage: currentStage, ev: "reconcileWrite", ms: Math.round((performance.now() - t0) * 1000) / 1000 }); }
  };
  const flushStats = gameStore._flushStatsForTests;
  const statMark = () => ({ partial: flushStats.partial, full: flushStats.full });
  const statDiff = (a) => ({ partial: flushStats.partial - a.partial, full: flushStats.full - a.full });
  // Count durable LU-state saves (persistStateDurably ends in flushDurably).
  const stateModule = require(root + "livingUniverseState");
  const flushDurably = stateModule.flushDurably;
  let durableSaves = 0;
  stateModule.flushDurably = (...args) => { durableSaves++; return flushDurably(...args); };
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  // The real economy runtime, fenced from the market: any market call throws.
  let marketCalls = 0;
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { marketCalls++; throw Error("KILL_PROFILE_MARKET_CALL"); } },
  });
  economy._testing.setRuntimeStateForTest(require(root + "livingEconomyState").buildDefaultState(), now);
  const runtime = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space, corporationStockLedger: ledger,
    config: { livingUniverseMaterializationsPerTick: 500 },
    log: { info: line => logs.push(String(line)), warn: line => warnings.push(String(line)), debug() {} },
    livingEconomyRuntime: economy,
  });
  const tPlan = performance.now();
  let population, genesis = null, genesisMs = 0;
  if (SEED) {
    population = require(root + "livingUniverseState").readState();
    runtime._testing.setRuntimeStateForTest(population, now);
    economy._testing.setRuntimeStateForTest(require(root + "livingEconomyState").readState(), now);
    ledger.factionAccess.configure(population);
  } else {
    population = runtime.plan.buildPopulationPlan(POP, now);
    runtime._testing.setRuntimeStateForTest(population, now);
    ledger.factionAccess.configure(population);
    const tGen = performance.now();
    genesis = runtime.machines.ensureCorporationStockGenesis(population, now);
    genesisMs = msSince(tGen);
  }
  const planMs = msSince(tPlan);
  const actors = Object.values(population.actors);
  const flights = Object.values(population.flights);
  const factionOf = f => Number(f.homeFactionID || population.actors[f.actorIDs[0]]?.factionID || 0);
  const candidates = flights.filter(f => factionOf(f) === FACTION && f.actorIDs.length > 0 && !f.materialized &&
    f.actorIDs.every(id => ["police", "defence", "patrol", "combat", "escort"].includes(String(population.actors[id]?.role || ""))));
  if (PROBE) {
    const sample = flights.filter(f => factionOf(f) === FACTION).slice(0, 5).map(f => ({ ...f,
      actors: f.actorIDs.map(id => { const a = population.actors[id]; return { role: a.role, profileID: a.profileID,
        homeStationID: a.homeStationID, currentSystemID: a.currentSystemID, state: a.state, shipTypeID: a.shipTypeID }; }) }));
    const roles = {}; for (const a of actors) if (Number(a.factionID) === FACTION) roles[a.role] = (roles[a.role] || 0) + 1;
    const families = {}; for (const f of flights) if (factionOf(f) === FACTION) families[f.family] = (families[f.family] || 0) + 1;
    console.log(JSON.stringify({ actors: actors.length, flights: flights.length, genesis, roles, families,
      candidates: candidates.length, sample }, null, 1).slice(0, 12000));
    return;
  }
  assert.ok(candidates.length > 0, "Guristas combat flights");

  // Pick victim flights whose pilots share one home system, so all of them fit
  // in one scene the way the live fight had them.
  const bySystem = new Map();
  for (const f of candidates) {
    const sys = Number(SEED ? (f.homeSystemID || f.currentSystemID) : f.currentSystemID);
    if (!bySystem.has(sys)) bySystem.set(sys, []);
    bySystem.get(sys).push(f);
  }
  const ranked = [...bySystem.entries()].sort((a, b) =>
    b[1].reduce((n, f) => n + f.actorIDs.length, 0) - a[1].reduce((n, f) => n + f.actorIDs.length, 0));
  const preferred = Number(process.env.SYSTEM_ID || 0);
  if (preferred && bySystem.has(preferred)) ranked.unshift([preferred, bySystem.get(preferred)]);
  const [systemID] = ranked[0];
  const victimFlights = [];
  let pilots = 0;
  for (const [, list] of ranked) {
    for (const f of list) {
      if (pilots > KILLS) break; // one spare pilot is the shooter
      victimFlights.push(f); pilots += f.actorIDs.length;
    }
    if (pilots > KILLS) break; // one spare pilot is the shooter
  }
  const scene = space.ensureScene(systemID);
  scene.broadcastAddBalls = () => {};
  const observer = 920000401;
  scene.sessions.set(observer, { characterID: observer });

  // Materialize every victim flight in that one system.
  const matStart = performance.now();
  const homeStation = population.actors[victimFlights[0].actorIDs[0]].homeStationID;
  const materializeErrors = [];
  for (const f of victimFlights) {
    const assigned = runtime.journeys.assign(f.flightID, { ownerID: "probe", kind: "reinforcement",
      destination: { systemID, anchorID: homeStation } }, now);
    if (!assigned.success) { materializeErrors.push([f.flightID, assigned.errorMsg]); continue; }
    runtime.journeys.tick(space, f, now);
    runtime.journeys.tick(space, f, now + 5000);
    if (!f.materialized) materializeErrors.push([f.flightID, f.lastError || f.phase]);
  }
  // Bystanders: other pilots in the same system, materialized so the scene
  // holds about as many ships as the live fight did (124 entities, 87 ships).
  let bystanderShips = 0;
  if (BYSTANDERS > 0) {
    const victimSet = new Set(victimFlights.map(f => f.flightID));
    for (const f of flights) {
      if (bystanderShips >= BYSTANDERS) break;
      if (victimSet.has(f.flightID) || Number(f.currentSystemID) !== Number(systemID)) continue;
      const anchor = population.actors[f.actorIDs[0]]?.homeStationID || homeStation;
      const assigned = runtime.journeys.assign(f.flightID, { ownerID: "probe", kind: "reinforcement",
        destination: { systemID, anchorID: anchor } }, now);
      if (!assigned.success) continue;
      runtime.journeys.tick(space, f, now);
      runtime.journeys.tick(space, f, now + 5000);
      if (f.materialized) bystanderShips += f.entityIDs.length;
    }
  }
  const materializeMs = msSince(matStart);
  let victims = victimFlights.flatMap(f => f.actorIDs.map(id => population.actors[id]))
    .map(a => a.liveEntityID && scene.getEntityByID(a.liveEntityID)).filter(Boolean);
  assert.ok(victims.length > 0, `no victims materialized: ${JSON.stringify(materializeErrors).slice(0, 2000)}`);
  victims = victims.slice(0, KILLS);
  for (const e of victims) { e.mode = "STOP"; e.speedFraction = 0; e.velocity = { x: 0, y: 0, z: 0 }; }

  // Attacker: a separate real hull in the scene (another faction's living
  // pilot), given a player session so the killer reads char:<id> as live.
  let attacker = null;
  if (ATTACKER === "player") {
    attacker = scene.getEntityByID(victimFlights.flatMap(f => f.actorIDs)
      .map(id => population.actors[id].liveEntityID).find(id => !victims.some(v => v.itemID === id)) || 0);
    if (!attacker) {
      // Spend one more victim-faction pilot as the shooter.
      attacker = victims.pop();
    }
    // A stored character so bounty and killmail paths book as they do live.
    assert.equal(gameStore.write("characters", "/140000005", { characterID: 140000005,
      characterName: "Tester", corporationID: 1000009, securityStatus: 0, balance: 0 }).success, true);
    attacker.session = { characterID: 140000005, characterName: "Tester", corporationID: 1000009,
      allianceID: 0, warFactionID: 0, shipID: attacker.itemID, solarsystemid2: systemID, solarsystemid: systemID,
      sendNotification() {}, sendServiceNotification() {} };
  }

  // PERSIST_BEFORE=1: the LU state is in the store before the burst, as in a
  // world that has been running (a fresh plan is only written at its first loss).
  let persistBeforeMs = 0;
  if (process.env.PERSIST_BEFORE === "1") {
    const s0 = performance.now();
    const st = require(root + "livingUniverseState");
    currentStage = "persist-before";
    assert.notEqual(st.writeState(population)?.success, false);
    st.flushDurably();
    currentStage = "setup-after";
    persistBeforeMs = msSince(s0);
  }
  // SIZES=0 skips the whole-table JSON size probes, which only cost heap.
  const tableSize = process.env.SIZES === "0" ? () => -1 : name => { try { return JSON.stringify(gameStore.read(name, "/").data || null).length; } catch { return -1; } };
  const TABLES = ["npcRuntimeState", "npcEntities", "npcModules", "npcCargo", "npcControllers", "npcWrecks", "npcWreckItems", "items"];
  const sizesBefore = Object.fromEntries(TABLES.map(n => [n, tableSize(n)]));

  // One synchronous block = one space tick.
  currentStage = "burst";
  const burstStat = statMark();
  blockLedger.beginWindow(performance.now());
  const perKill = [];
  const burstStart = performance.now();
  // Named so the CPU profile analyzer can isolate this window.
  (function KILL_BURST_WINDOW() {
  for (const [i, e] of victims.entries()) {
    const s = performance.now();
    const r = damageApp.applyWeaponDamageToTarget(scene, attacker, e,
      { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 }, now + 7000 + i);
    let killmail = null;
    if (KILLMAIL && r.destroyResult && r.destroyResult.success) {
      // What weaponCycle/missileEntity do right after a lethal hit.
      killmail = require("../../src/space/combat/killmailTracker").recordKillmailFromDestruction(e, r.destroyResult, { attackerEntity: attacker, whenMs: now + 7000 + i });
    }
    perKill.push({ i, ms: msSince(s), bounty: e.bounty || 0, killmail: killmail ? (killmail.success !== false) : null,
      destroyed: !!(r.destroyResult && r.destroyResult.success),
      err: r.destroyResult && r.destroyResult.errorMsg || null });
  }
  })();
  const burstMs = msSince(burstStart);
  const burstBlocking = blockLedger.summarizeWindow();
  const burstFlushStats = statDiff(burstStat);
  currentStage = "loss";

  // Next ticks: the journey ticks that book each loss.
  const lossTicks = [];
  // Garbage collection inside each loss tick, so a GC pause is not read as save cost.
  const { PerformanceObserver } = require("node:perf_hooks");
  const gcEntries = [];
  const gcObserver = new PerformanceObserver(list => gcEntries.push(...list.getEntries()));
  gcObserver.observe({ entryTypes: ["gc"] });
  const gcWithin = (from, to) => {
    gcEntries.push(...gcObserver.takeRecords());
    return Math.round(gcEntries.filter(e => e.startTime >= from && e.startTime < to)
      .reduce((sum, e) => sum + e.duration, 0) * 1000) / 1000;
  };
  // The live flights pass (runPopulation) wraps its journeys in the recovery
  // owner's loss batch when the build has one; without it each loss saves alone.
  const batched = typeof runtime.capsuleers?.batchLosses === "function";
  const lossPass = batched ? (nowMs, fn) => runtime.capsuleers.batchLosses(nowMs, fn) : (_nowMs, fn) => fn();
  for (const dt of [8000, 9000, 10000]) {
    blockLedger.beginWindow(performance.now());
    const s = performance.now();
    const saves0 = durableSaves;
    const perFlight = [];
    (function LOSS_TICK_WINDOW() {
    lossPass(now + dt, () => {
    for (const f of victimFlights) {
      const fs0 = performance.now();
      runtime.journeys.tick(space, f, now + dt);
      perFlight.push(msSince(fs0));
    }
    });
    })();
    const ms = msSince(s);
    lossTicks.push({ dt, ms, gcMs: gcWithin(s, s + ms), durableSaves: durableSaves - saves0, perFlight, blocking: blockLedger.summarizeWindow() });
  }
  const sizesAfter = Object.fromEntries(TABLES.map(n => [n, tableSize(n)]));
  const result = {
    batched, pop: POP, actors: actors.length, flights: flights.length, kills: victims.length, attacker: ATTACKER,
    systemID, victimFlights: victimFlights.length, bystanderShips, persistBeforeMs,
    sceneEntities: scene.dynamicEntities ? scene.dynamicEntities.size : null, planMs, genesisMs, genesis, materializeMs, materializeErrors,
    burstMs, perKillMeanMs: burstMs / victims.length, perKill,
    destroyed: perKill.filter(k => k.destroyed).length, burstBlocking, lossTicks,
    flightLossLines: logs.filter(l => l.startsWith("[LivingFlightLoss]")).length,
    shipLosses: population.metrics.shipLosses, sizesBefore, sizesAfter, burstFlushStats, nrsEvents,
    nrsBatches: nrsBatches.filter(b => b.stage !== "setup"), setupBatches: nrsBatches.filter(b => b.stage === "setup").map(b => [b.rows, b.bytes]),
    warningCount: warnings.length, warnings: warnings.slice(0, 30), marketCalls,
    heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1e6),
  };
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ pop: POP, bystanderShips, sceneEntities: result.sceneEntities, kills: victims.length, burstMs, perKillMeanMs: result.perKillMeanMs,
    destroyed: result.destroyed, batched, burstFlushStats, firstKillMs: perKill[0]?.ms, loss: lossTicks.map(x => x.ms), lossGcMs: lossTicks.map(x => x.gcMs), lossSaves: lossTicks.map(x => x.durableSaves), flightLossLines: result.flightLossLines,
    warningCount: warnings.length, materializeErrors: materializeErrors.length, heapUsedMB: result.heapUsedMB }));
  assert.equal(result.destroyed, KILLS);
  assert.equal(result.shipLosses, KILLS);
  assert.equal(result.flightLossLines, KILLS);
  assert.equal(result.marketCalls, 0);
  assert.deepEqual(result.materializeErrors, []);
  t.after(() => { scene.sessions.clear(); });
});
