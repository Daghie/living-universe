"use strict";
require("./helpers/testEnv")({ durableFenceQueue: true });

// Pilots lost in one pass share one durable save of the Living Universe state.
//
// Live, 12 Guristas lost in one tick froze the server for 0.92 s: every lost
// pilot wrote the whole LU state durably on its own (afterLoss -> checkpoint).
// Losses booked in one flights pass or one recovery pass now commit their
// effects with one save. The order per pilot is unchanged: the recovery row is
// fenced in "settling", stock and pilot effects apply, the state is saved, and
// only then does the row move on. These tests use the real recovery owner, the
// real Living Universe port and the real deployment ledger; the LU state and
// both stores are in memory, with "durable" copies taken where the server
// would have fenced them.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingCapsuleerRecovery } = require("../src/space/npc/ambientTraffic/livingCapsuleerRecovery");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");

const PREPARATION_MS = 5 * 60_000;
const CORPORATION = 999, HOME = 100, HULL = 50;
const clone = value => structuredClone(value);

function buildState(count) {
  const state = { createdAtMs: 2, actors: {}, flights: {}, metrics: { stockHullsLost: 0 }, shipLossLog: [] };
  for (let index = 0; index < count; index++) {
    const actorID = `p${index}`, flightID = `f${Math.floor(index / 3)}`;
    state.actors[actorID] = { actorID, flightID, role: "escort", corporationID: CORPORATION, factionID: 500010,
      pilot: { characterID: 1000 + index }, homeStationID: HOME, homeSystemID: 1, currentSystemID: 3,
      shipTypeID: HULL, primaryShipTypeID: HULL, stockReservationID: `fit:${actorID}`, stockDrawn: true,
      stockGeneration: 0, losses: 0, replacementCount: 0, liveEntityID: 7000 + index };
    const flight = state.flights[flightID] ||= { flightID, routeID: "r", actorIDs: [], family: "patrol",
      currentSystemID: 3, homeSystemID: 1, homeStationID: HOME, currentNodeIndex: 1, phase: "virtual_transit",
      missionJourney: { casualties: [], hulls: {} } };
    flight.actorIDs.push(actorID);
    flight.missionJourney.hulls[actorID] = { shield: 1 };
  }
  return state;
}

// One server process over durable stores. `restart()` drops everything the
// process held in memory and comes back from what was durable.
function world(count) {
  const durable = { lu: buildState(count), recovery: { pilots: {}, holds: {} }, ledger: new Map() };
  const saves = { attempts: 0, committed: 0, queued: [] };
  const boarded = [], warnings = [];
  let saveFault = null;
  const server = {};
  function boot() {
    const state = clone(durable.lu);
    const ledger = createDeploymentStock({ read: (key, fallback) => clone(durable.ledger.get(key) ?? fallback),
      write: (key, value) => { durable.ledger.set(key, clone(value)); return true; }, now: () => 0 });
    const issues = new Map();
    const travelWorld = { getStationByID: id => id % 100 === 0 && id > 0 ? { stationID: id, solarSystemID: id / 100 } : null,
      getStaticSceneForSystem: s => [{ itemID: s * 100, stationID: s * 100, systemID: s, kind: "station", position: { x: s * 1e6, y: 0, z: 0 } }],
      // The same three-system line the topology and gates below describe, as low-sec: a pirate pilot (500010)
      // travels only the road the world's own map allows (C32), so the stub world has to hold that map.
      getSolarSystems: () => [1, 2, 3].map(solarSystemID => ({ solarSystemID, security: 0.3 })),
      getStargatesForSystem: s => [s - 1, s + 1].filter(t => t >= 1 && t <= 3)
        .map(t => ({ itemID: s * 10 + t, systemID: s, kind: "stargate", destinationSolarSystemID: t })) };
    const runtime = { scenes: new Map() };
    const d = {
      log: { warn: line => warnings.push(line) },
      storage: { list: c => clone(durable.recovery[c] || {}),
        put: (c, id, row) => { (durable.recovery[c] ||= {})[id] = clone(row); return clone(row); } },
      state: () => state, world: travelWorld, live: () => [], storedHull: () => null, runtime: () => runtime,
      preparationMs: () => PREPARATION_MS, stockEnabled: () => true, markActor() {}, markFlight() {}, presenceDirty() {},
      workplace: () => 200, rendezvous: flight => ({ itemID: flight.currentSystemID * 100, stationID: flight.currentSystemID * 100 }),
      // Old fits settle in the real ledger; replacement issues are this fixture's.
      ledger: () => ({ deployments: { lose: details => ledger.lose(details),
        getIssue: (corporationID, token, options) => issues.get(token) || ledger.getIssue(corporationID, token, options) } }),
      board(pilot, stationID, now) {
        const token = `new:${pilot.actorID}:${pilot.stockGeneration}`;
        if (!issues.has(token)) {
          issues.set(token, { actorID: pilot.actorID, stationID, status: "issued" });
          boarded.push({ actorID: pilot.actorID, now });
        }
        pilot.stockDrawn = true; pilot.stockReservationID = token;
        return { success: true, issueToken: token, shipTypeID: HULL };
      },
      // The LU state's own loss records, as recordShipLossTelemetry keeps them.
      telemetry(pilot) {
        state.metrics.stockHullsLost += 1;
        state.shipLossLog.push(pilot.actorID);
      },
      clearLostCargo() {},
      checkpoint(_now, options) {
        saves.queued.push(options?.queue === true);
        saves.attempts++;
        if (saveFault) saveFault(state);
        durable.lu = clone(state);
        saves.committed++;
        return true;
      },
      cleanup: flight => { flight.materialized = false; flight.entityIDs = []; },
      transferHull: () => true, holdWork: () => true, releaseWork: () => true,
      travelPorts: { worldData: travelWorld, nativeNpcStore: {}, nativeNpcService: {}, getSpaceRuntime: () => runtime,
        marketTopology: { getShortestPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + Math.sign(t - s) * i) },
        getSceneAnchor: () => null, getLiveEntities: () => [], getGate: (s, t) => ({ itemID: s * 10 + t, systemID: s, kind: "stargate" }),
        estimate: () => 100, transitMs: () => 50, observed: () => false, pinned: () => false,
        landed: () => true, cleanup: flight => { flight.materialized = false; flight.entityIDs = []; },
        roamingKernel: {}, getState: () => state, markRoaming() {}, getFlightSortieActors: () => [] },
    };
    Object.assign(server, { state, ledger, recovery: createLivingCapsuleerRecovery(d) });
  }
  boot();
  // Every pilot's fit is a real issued deployment before the fight.
  server.ledger.credit({ corporationID: CORPORATION, stationID: HOME, token: "stock",
    items: [{ typeID: HULL, quantity: count }] });
  for (const actor of Object.values(server.state.actors)) {
    const details = { corporationID: CORPORATION, stationID: HOME, token: actor.stockReservationID,
      actorID: actor.actorID, shipTypeID: HULL, items: [{ typeID: HULL, quantity: 1 }] };
    assert.equal(server.ledger.reserve(details).success, true);
    assert.equal(server.ledger.issue(details).success, true);
  }
  return {
    durable, saves, boarded, warnings, server, restart: boot,
    fault: fault => { saveFault = fault; },
    pilots: () => Object.values(server.state.actors),
    // What the flights pass does around its journeys (livingUniverseRuntime
    // runPopulation). Without the batch every loss saves on its own.
    pass(nowMs, action) {
      return server.recovery.batchLosses ? server.recovery.batchLosses(nowMs, action) : action();
    },
    lose(actor, nowMs = 0) {
      return server.recovery.lose(actor, "physical", { lossID: `death:${actor.actorID}`, nowMs, entityID: actor.liveEntityID });
    },
    tick: nowMs => server.recovery.tick(nowMs, { limit: 64, budgetMs: 1e9 }),
    row: actor => server.recovery.get(actor),
    lostReceipts() {
      const row = clone(durable.ledger.get(`/deploymentsByCorporationID/${CORPORATION}`));
      return { lost: row.hulls[HULL].lost, receipts: row.receipts.filter(receipt => receipt.kind === "lost").length };
    },
  };
}

function assertBookedOnce(w, count) {
  for (const actor of w.pilots()) {
    assert.equal(actor.losses, 1, `${actor.actorID} losses`);
    assert.equal(actor.replacementCount, 1, `${actor.actorID} replacements`);
    assert.equal(actor.capsuleerLastLossID, `death:${actor.actorID}`);
    assert.equal(actor.stockGeneration, 1);
    const journey = w.server.state.flights[actor.flightID].missionJourney;
    assert.equal(journey.casualties.filter(id => id === actor.actorID).length, 1, `${actor.actorID} casualty once`);
    assert.equal(journey.hulls[actor.actorID], undefined);
  }
  assert.equal(w.server.state.metrics.stockHullsLost, count);
  assert.deepEqual([...w.server.state.shipLossLog].sort(), w.pilots().map(actor => actor.actorID).sort());
  assert.deepEqual(w.lostReceipts(), { lost: count, receipts: count }, "each fit settles lost exactly once");
}

function assertBoardsOnceAtPreparationEnd(w, lostAtMs = 0) {
  w.tick(lostAtMs + PREPARATION_MS - 1);
  assert.equal(w.boarded.length, 0, "no clone boards before its five minutes");
  w.tick(lostAtMs + PREPARATION_MS);
  assert.deepEqual(w.boarded.map(entry => entry.now), w.pilots().map(() => lostAtMs + PREPARATION_MS));
  assert.deepEqual(w.boarded.map(entry => entry.actorID).sort(), w.pilots().map(actor => actor.actorID).sort());
  w.tick(lostAtMs + PREPARATION_MS + 60_000);
  assert.equal(w.boarded.length, w.pilots().length, "nobody boards twice");
}

test("fifteen pilots lost in one pass share one durable LU-state save", () => {
  const w = world(15);
  w.pass(0, () => { for (const actor of w.pilots()) assert.equal(w.lose(actor).success, true); });

  assert.equal(w.saves.attempts, 1, "one save for the whole pass");
  for (const actor of w.pilots()) {
    const row = w.row(actor);
    assert.equal(row.phase, "home");
    assert.equal(row.lossSettled, true);
    assert.equal(row.readyAtMs, PREPARATION_MS);
  }
  assertBookedOnce(w, 15);
  assert.equal(w.durable.lu.metrics.stockHullsLost, 15, "the one save carried every pilot's loss");
  assertBoardsOnceAtPreparationEnd(w);
});

test("a shared save that fails leaves the whole batch settling and books each loss once on retry", () => {
  const w = world(15);
  // The save that would make the eighth or a later loss durable fails once.
  let failed = 0;
  w.fault(state => {
    const booked = Object.values(state.actors).filter(actor => actor.capsuleerLastLossID).length;
    if (booked >= 8 && failed === 0) {
      failed++;
      throw Object.assign(Error("database is locked"), { code: "SQLITE_BUSY" });
    }
  });
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });

  assert.equal(failed, 1);
  assert.deepEqual(w.pilots().map(actor => w.row(actor).phase), w.pilots().map(() => "settling"),
    "no pilot advanced past settling without its save");
  for (const actor of w.pilots()) {
    assert.equal(w.row(actor).blocker, "database is locked");
    assert.equal(w.row(actor).nextWakeAtMs, 60_000);
  }
  assertBookedOnce(w, 15);
  assert.equal(w.durable.lu.metrics.stockHullsLost, 0, "nothing of the batch is durable yet");

  const attempts = w.saves.attempts;
  w.tick(60_000);
  assert.equal(w.saves.attempts - attempts, 1, "the retry pass shares one save too");
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "home");
  assertBookedOnce(w, 15);
  assert.equal(w.durable.lu.metrics.stockHullsLost, 15);
  assertBoardsOnceAtPreparationEnd(w);
});

test("a crash before the shared save replays every fenced loss exactly once after restart", () => {
  const w = world(15);
  let image = null;
  // The process dies inside the save that would make all fifteen losses durable.
  w.fault(state => {
    if (Object.values(state.actors).every(actor => actor.capsuleerLastLossID)) {
      image = clone({ lu: w.durable.lu, recovery: w.durable.recovery, ledger: [...w.durable.ledger] });
      throw Error("PROCESS_CRASHED");
    }
  });
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });
  assert.ok(image, "the crash happened");
  const savesBeforeCrash = w.saves.committed;
  assert.equal(savesBeforeCrash, 0, "no save happened before the shared one");

  // Restart from exactly what was durable at the crash.
  w.durable.lu = image.lu; w.durable.recovery = image.recovery; w.durable.ledger = new Map(image.ledger);
  w.fault(null);
  w.restart();
  for (const actor of w.pilots()) {
    assert.equal(actor.losses, 0, "the unsaved effects are gone with the process");
    assert.equal(w.row(actor).phase, "settling", "every loss outcome was fenced before its effects");
  }
  assert.deepEqual(w.lostReceipts(), { lost: 15, receipts: 15 }, "stock settled before the crash");

  w.tick(1000);
  assert.equal(w.saves.committed - savesBeforeCrash, 1, "the replay pass shares one save");
  assertBookedOnce(w, 15);
  assert.equal(w.durable.lu.metrics.stockHullsLost, 15, "lost once, booked once");
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "home");
  assertBoardsOnceAtPreparationEnd(w);
});

test("a loss outside any pass still saves on its own", () => {
  const w = world(2);
  w.lose(w.pilots()[0]);
  assert.equal(w.saves.attempts, 1);
  assert.equal(w.row(w.pilots()[0]).phase, "home");
  w.lose(w.pilots()[1]);
  assert.equal(w.saves.attempts, 2);
});


test("a queued loss checkpoint resumes only after ack without writing a blocker or repeating the loss", async () => {
  const w = world(15);
  let acknowledge;
  const completion = new Promise(resolve => { acknowledge = resolve; });
  w.fault(() => { throw Object.assign(Error("DURABLE_FLUSH_PENDING"), { pending: true, completion }); });
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });
  assert.equal(w.saves.attempts, 1);
  for (const actor of w.pilots()) {
    assert.equal(w.row(actor).phase, "settling");
    assert.equal(w.row(actor).blocker, null, "a queued save must not force a synchronous blocker write");
  }
  w.tick(1000);
  assert.equal(w.saves.attempts, 1, "waiting visits do no more checkpoint work");
  assert.equal(w.durable.lu.metrics.stockHullsLost, 0);
  assert.equal(w.boarded.length, 0);
  // The journal/worker has now made the original staged after-image durable.
  w.durable.lu = clone(w.server.state); w.saves.committed++;
  w.fault(null); acknowledge(); await Promise.resolve();
  w.tick(1000);
  assert.equal(w.saves.attempts, 1, "ack resumes the existing checkpoint, not a fresh population rewrite");
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "home");
  assertBookedOnce(w, 15); assertBoardsOnceAtPreparationEnd(w);
});

test("a crash while a loss checkpoint is queued replays its durable settling rows once", () => {
  const w = world(15);
  const completion = new Promise(() => {});
  w.fault(() => { throw Object.assign(Error("DURABLE_FLUSH_PENDING"), { pending: true, completion }); });
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });
  assert.equal(w.durable.lu.metrics.stockHullsLost, 0);
  w.server.recovery.clear(); w.fault(null); w.restart();
  w.tick(1000);
  assertBookedOnce(w, 15);
  assert.equal(w.durable.lu.metrics.stockHullsLost, 15);
  assertBoardsOnceAtPreparationEnd(w);
});

test("only the loss batch opts into queued population checkpoints", () => {
  const w = world(2);
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });
  assert.deepEqual(w.saves.queued, [true], "the shared loss save explicitly opts in");
  assertBookedOnce(w, 2);
  assertBoardsOnceAtPreparationEnd(w);
  for (let turn = 1; turn <= 12 && w.pilots().some(actor => w.row(actor).phase !== "complete"); turn++)
    w.tick(PREPARATION_MS + turn * 60_000);
  assert.ok(w.pilots().every(actor => w.row(actor).phase === "complete"), "the supplied clones reach their ordinary rejoin");
  assert.ok(w.saves.queued.length > 1, "rejoining also reaches its population checkpoint");
  assert.ok(w.saves.queued.slice(1).every(queued => queued === false), "later custody transitions keep synchronous fences");
});

test("an old loss awaiting a normal batch ack emits no spurious overdue warning", async () => {
  const w = world(2), now = PREPARATION_MS + 61_000;
  let acknowledge;
  const completion = new Promise(resolve => { acknowledge = resolve; });
  w.fault(() => { throw Object.assign(Error("DURABLE_FLUSH_PENDING"), { pending: true, completion }); });
  // The intent is old, but this shared checkpoint has only just been queued.
  w.pass(now, () => { for (const actor of w.pilots()) w.lose(actor, 0); });
  w.tick(now + 1);
  assert.deepEqual(w.warnings, []);
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "settling");
  w.durable.lu = clone(w.server.state); w.fault(null); acknowledge(); await Promise.resolve();
  w.tick(now + 2);
  assert.deepEqual(w.warnings, [], "normal acknowledgment must not invent a blocker/overdue warning");
  assertBookedOnce(w, 2);
});

test("a truly slow batch ack warns once per waiting pilot with its exact wait", async () => {
  const w = world(2);
  let acknowledge;
  const completion = new Promise(resolve => { acknowledge = resolve; });
  w.fault(() => { throw Object.assign(Error("DURABLE_FLUSH_PENDING"), { pending: true, completion }); });
  w.pass(0, () => { for (const actor of w.pilots()) w.lose(actor); });
  w.tick(60_000);
  assert.deepEqual(w.warnings, [], "the same overdue threshold must be exceeded");
  w.tick(120_000);
  assert.equal(w.warnings.length, 2);
  for (const actor of w.pilots()) assert.equal(w.warnings.filter(line =>
    line === `[CapsuleerRecovery] CAPSULEER_CHECKPOINT_ACK_SLOW pilot=${actor.actorID} phase=settling waitedMs=120000`).length, 1);
  w.tick(180_000);
  assert.equal(w.warnings.length, 2, "each queued save warns only once per row");
  w.durable.lu = clone(w.server.state); w.fault(null); acknowledge(); await Promise.resolve();
  w.tick(180_001);
  assert.equal(w.warnings.length, 2);
  assertBookedOnce(w, 2);
});


test("a loss batch resumes when another caller synchronously saves its queued population checkpoint", async () => {
  const store = require("../src/gameStore");
  const lu = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const { startBusyFlush } = require("./helpers/busyFlush");
  const w = world(2), table = "npcRuntimeState";
  store.ensureTable(table);
  startBusyFlush(store, table);
  w.fault(state => {
    assert.equal(store.write(table, "/lossBatchSyncAck", clone(state)).success, true);
    const result = lu.flushDurably({ queue: true });
    assert.equal(result.pending, true);
    throw Object.assign(Error("DURABLE_FLUSH_PENDING"), { pending: true, completion: result.completion });
  });
  w.pass(0, () => { for (const actor of w.pilots()) assert.equal(w.lose(actor).success, true); });
  assert.equal(w.saves.attempts, 1);
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "settling");
  assert.equal(store.flushTableSync(table).success, true);
  assert.equal(store.readPersisted(table, "/lossBatchSyncAck").data.metrics.stockHullsLost, 2);
  await Promise.resolve();
  w.tick(1);
  for (const actor of w.pilots()) assert.equal(w.row(actor).phase, "home", "the original save ack must release recovery");
  assert.equal(w.saves.attempts, 1, "ack resumes recovery without reapplying or saving the loss again");
  assertBookedOnce(w, 2);
});
