"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createLivingCapsuleerRecovery } = require("../src/space/npc/ambientTraffic/livingCapsuleerRecovery");
const { resolveActorPresence } = require("../src/space/npc/ambientTraffic/livingUniverseInspector");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
// b25: the closing " event=done " line of a warned pilot is asserted by its own tests below; the
// transition counts here keep checking exactly the warning and boarding lines they checked before.
const transitionLogs = f => f.calls.logs.filter(([, line]) => !line.includes(" event=overdue ") && !line.includes(" event=done "));
const doneLogs = f => f.calls.logs.filter(([, line]) => line.includes(" event=done "));
const overdueLogs = f => f.calls.logs.filter(([, line]) => line.includes(" event=overdue "));
// Early wakes no longer drop a home deadline, so the missing-entry diagnostics
// remove it from the owner's actual queue, as an unknown future fault would.
function loseWithQueue(t, f) {
  let queue;
  const schedule = DeadlineQueue.prototype.schedule;
  const spy = t.mock.method(DeadlineQueue.prototype, "schedule", function (key, ...rest) {
    if (String(key).startsWith("pilot:")) queue = this;
    return schedule.call(this, key, ...rest);
  });
  f.lose(); spy.mock.restore();
  return queue;
}

function fixture(role = "escort") {
  const pilot = { actorID: "a", flightID: "f", role, corporationID: 999, pilot: { characterID: 42 },
    homeStationID: 100, homeSystemID: 1, currentSystemID: 3, shipTypeID: 50,
    primaryShipTypeID: 50, stockReservationID: "old-fit", stockDrawn: true, stockGeneration: 0 };
  const parent = { flightID: "f", routeID: "r", actorIDs: ["a"], family: "patrol", currentSystemID: 3,
    homeSystemID: 1, homeStationID: 100, currentNodeIndex: 1, phase: "virtual_transit", freightJobID: "old-job" };
  const state = { createdAtMs: 2, actors: { a: pilot }, flights: { f: parent } }, rows = { pilots: {}, holds: {} };
  const calls = { draws: [], losses: [], telemetry: 0, checkpoints: 0, cargo: 0, holdings: [], logs: [] }, issues = new Map();
  let enabled = true, stock = 1, checkpoint = true, recovery;
  const anchor = (s, id = s * 100) => ({ itemID: id, stationID: id, systemID: s,
    kind: "station", position: { x: s * 1e6, y: 0, z: 0 } });
  const world = { getStationByID: id => id % 100 === 0 && id > 0 ? { stationID: id, solarSystemID: id / 100 } : null,
    getStaticSceneForSystem: s => [anchor(s)], getStargatesForSystem: () => [] };
  const runtime = { scenes: new Map() };
  const d = { storage: { list: c => structuredClone(rows[c] || {}), put: (c, id, row) => {
    (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row);
  } }, state: () => state, world, live: () => [], storedHull: () => null, runtime: () => runtime,
    log: { warn: line => calls.logs.push(["WARN", line]), info: line => calls.logs.push(["INFO", line]) },
    preparationMs: () => 1000, stockEnabled: () => enabled, markActor() {}, markFlight() {}, presenceDirty() {},
    workplace: () => 200, rendezvous: () => anchor(parent.currentSystemID),
    ledger: () => ({ deployments: { lose: details => { calls.losses.push(details); return { success: true }; },
      getIssue: (_corp, token) => issues.get(token) } }),
    board(p, stationID) {
      const token = `new:${p.stockGeneration}`;
      if (!issues.has(token)) {
        if (!stock) return { success: false };
        stock--; issues.set(token, { actorID: p.actorID, stationID, status: "issued" }); calls.draws.push(stationID);
      }
      p.stockDrawn = true; p.stockReservationID = token;
      return { success: true, issueToken: token, shipTypeID: 50 };
    },
    telemetry() { calls.telemetry++; }, clearLostCargo() { calls.cargo++; },
    checkpoint() { calls.checkpoints++; return checkpoint; }, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    transferHull: () => true, holdWork: row => { calls.holdings.push(row); return true; }, releaseWork: () => true,
    travelPorts: { worldData: world, nativeNpcStore: {}, nativeNpcService: {}, getSpaceRuntime: () => runtime,
      marketTopology: { getShortestPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + Math.sign(t - s) * i) },
      getSceneAnchor: () => null, getLiveEntities: () => [], getGate: (s, t) => ({ ...anchor(s, s * 10 + t), kind: "stargate" }),
      estimate: () => 100, transitMs: () => 50, observed: () => false, pinned: () => false,
      landed: () => true, cleanup: f => { f.materialized = false; f.entityIDs = []; },
      roamingKernel: {}, getState: () => state, markRoaming() {}, getFlightSortieActors: () => [pilot] },
  };
  const restart = () => { recovery = createLivingCapsuleerRecovery(d); recovery.migrate(0); };
  recovery = createLivingCapsuleerRecovery(d);
  return { pilot, parent, state, rows, calls, d, get recovery() { return recovery; }, restart,
    lose: () => recovery.lose(pilot, "physical", { lossID: "death", nowMs: 0, entityID: 7 }),
    enabled: v => { enabled = v; }, stock: v => { stock = v; }, checkpoint: v => { checkpoint = v; } };
}

test("recovery diagnostics log each pilot's distinct blocker once and its eventual boarding wait", () => {
  const f = fixture("hauler"); f.pilot.factionID = 500010;
  f.enabled(false); f.lose();
  assert.deepEqual(f.calls.logs, [], "preparation alone is quiet");
  for (const now of [1000, 61_000, 121_000]) f.recovery.tick(now);
  assert.deepEqual(transitionLogs(f), [["WARN", "[CapsuleerRecovery] a faction=500010 corporation=999 phase=boarding blocker=CAPSULEER_FINITE_STOCK_DISABLED home=100 waitingMs=0"]]);
  assert.equal(overdueLogs(f).length, 1, "an overdue audit is separate from the once-per-reason warning");
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 181_000);
  f.enabled(true); f.stock(0);
  f.recovery.tick(181_000); f.recovery.tick(241_000);
  assert.deepEqual(transitionLogs(f)[1], ["WARN", "[CapsuleerRecovery] a faction=500010 corporation=999 phase=boarding blocker=CAPSULEER_WAITING_FOR_FINITE_FIT home=100 waitingMs=180000"]);
  f.enabled(false); f.recovery.tick(301_000);
  assert.equal(transitionLogs(f).length, 2, "returning to an already logged reason stays quiet");
  assert.equal(f.recovery.get(f.pilot).blocker, "CAPSULEER_FINITE_STOCK_DISABLED");
  f.enabled(true); f.stock(1); f.recovery.tick(361_000);
  assert.deepEqual(transitionLogs(f)[2], ["INFO", "[CapsuleerRecovery] a faction=500010 corporation=999 phase=boarded home=100 waitingMs=360000"]);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  assert.deepEqual(f.calls.draws, [100]);
  f.recovery.tick(421_000);
  assert.equal(transitionLogs(f).length, 3); assert.equal(overdueLogs(f).length, 1);
  f.enabled(false);
  f.recovery.lose(f.pilot, "physical", { lossID: "second-death", nowMs: 422_000, entityID: 8 });
  f.recovery.tick(423_000); f.recovery.tick(483_000);
  assert.equal(transitionLogs(f).length, 4, "a later loss starts a fresh diagnostic history");
  assert.match(transitionLogs(f)[3][1], /blocker=CAPSULEER_FINITE_STOCK_DISABLED/);
});

test("recovery diagnostics stay quiet for normal boarding", () => {
  const f = fixture("hauler"); f.lose(); f.recovery.tick(1000); f.recovery.tick(61_000);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  assert.deepEqual(f.calls.draws, [100]);
  assert.deepEqual(f.calls.logs, []);
});

test("recovery queue summaries format one INFO only while deadline work remains overdue", () => {
  const f = fixture("hauler"); f.lose();
  f.recovery.tick(1000, { limit: 0 });
  f.recovery.tick(61_000, { limit: 0 });
  assert.deepEqual(f.calls.logs, [["INFO", "[CapsuleerRecovery] event=queue windowMs=60000 passes=2 visits=0" +
    " visitsPerPassAvg=0.00 visitsPerPassMax=0 visitMsAvg=0.000 visitMsMax=0.000" +
    " checkpointVisits=0 checkpointVisitsMs=0.000 checkpointCalls=0 checkpointMs=0.000 checkpointFailures=0" +
    " queued=1 overdue=1 oldestOverdueMs=60000 dueTravelling=0 dueBoarding=0 dueHome=1" +
    " dueSettling=0 dueMigrating=0 dueRejoining=0 dueHolds=0 dueRetries=0 dueOther=0"]]);
  f.recovery.tick(61_001, { limit: 0 });
  assert.equal(f.calls.logs.length, 1);
  f.recovery.tick(62_000);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  f.recovery.tick(121_000);
  assert.equal(f.calls.logs.length, 1, "normal boarding and a drained queue add no summary");
});

test("recovery diagnostics distinguish pilots sharing a blocker in one owner", () => {
  const f = fixture("hauler"), other = { ...f.pilot, actorID: "b" };
  f.state.actors.b = other; f.parent.actorIDs.push("b"); f.enabled(false);
  f.lose(); f.recovery.lose(other, "physical", { lossID: "other-death", nowMs: 0, entityID: 8 });
  f.recovery.tick(1000); f.recovery.tick(61_000); f.recovery.tick(121_000);
  assert.equal(transitionLogs(f).length, 2); assert.equal(overdueLogs(f).length, 2);
  assert.match(transitionLogs(f)[0][1], /^\[CapsuleerRecovery\] a .*blocker=CAPSULEER_FINITE_STOCK_DISABLED/);
  assert.match(transitionLogs(f)[1][1], /^\[CapsuleerRecovery\] b .*blocker=CAPSULEER_FINITE_STOCK_DISABLED/);
});

test("recovery diagnostics deduplicate pre-boarding retry phases and retain the wait to boarding", () => {
  const f = fixture("hauler"); f.checkpoint(false); f.lose();
  for (const now of [60_000, 120_000, 180_000]) f.recovery.tick(now);
  assert.deepEqual(transitionLogs(f), [["WARN", "[CapsuleerRecovery] a faction=0 corporation=999 phase=settling blocker=CAPSULEER_LOSS_EFFECTS_PENDING home=100 waitingMs=0"]]);
  assert.equal(overdueLogs(f).length, 1);
  f.checkpoint(true); f.recovery.tick(240_000);
  assert.deepEqual(transitionLogs(f)[1], ["INFO", "[CapsuleerRecovery] a faction=0 corporation=999 phase=boarded home=100 waitingMs=239000"]);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  assert.equal(f.calls.draws.length, 1);
});

test("recovery diagnostics include and deduplicate the initial persistence fence retries", () => {
  const f = fixture("hauler"), put = f.d.storage.put;
  let failing = true;
  f.d.storage.put = (...args) => {
    if (failing) throw Object.assign(Error("database busy"), { code: "SQLITE_BUSY" });
    return put(...args);
  };
  assert.equal(f.lose().success, false);
  f.recovery.tick(0); f.recovery.tick(60_000); f.recovery.tick(120_000);
  assert.deepEqual(f.calls.logs, [["WARN", "[CapsuleerRecovery] a faction=0 corporation=999 phase=settling blocker=database busy home=100 waitingMs=0"]]);
  assert.deepEqual(f.calls.draws, []);
  failing = false; f.recovery.tick(180_000); f.recovery.tick(181_000);
  // Was length 2: b25 adds the warned pilot's closing done line after its boarding line.
  assert.equal(f.calls.logs.length, 3);
  assert.match(f.calls.logs[1][1], /phase=boarded home=100 waitingMs=179000$/);
  assert.match(f.calls.logs[2][1], /phase=done event=done outcome=home home=100 waitingMs=179000$/);
});

test("recovery diagnostics observe current time while a frozen initial intent is replayed", () => {
  const f = fixture("hauler"), put = f.d.storage.put;
  let failing = true;
  f.d.storage.put = (...args) => {
    if (failing) throw Object.assign(Error("database busy"), { code: "SQLITE_BUSY" });
    return put(...args);
  };
  assert.equal(f.lose().success, false);
  failing = false; f.checkpoint(false); f.recovery.tick(60_000);
  assert.deepEqual(transitionLogs(f)[1], ["WARN", "[CapsuleerRecovery] a faction=0 corporation=999 phase=settling blocker=CAPSULEER_LOSS_EFFECTS_PENDING home=100 waitingMs=59000"]);
  assert.equal(f.recovery.get(f.pilot).lostAtMs, 0);
  assert.equal(f.recovery.get(f.pilot).readyAtMs, 1000);
  f.checkpoint(true); f.recovery.tick(120_000);
  assert.deepEqual(transitionLogs(f)[2], ["INFO", "[CapsuleerRecovery] a faction=0 corporation=999 phase=boarded home=100 waitingMs=119000"]);
});

test("recovery diagnostics discard history on clear and report resumed stalled boarding once", () => {
  const f = fixture("hauler"); f.enabled(false); f.lose(); f.recovery.tick(1000);
  f.enabled(true); f.stock(0); f.recovery.tick(61_000);
  assert.equal(f.calls.logs.length, 2);
  f.recovery.clear(); f.enabled(false); f.recovery.tick(121_000);
  assert.equal(transitionLogs(f).length, 3, "a different saved blocker does not suppress a new owner's first observation");
  assert.equal(overdueLogs(f).length, 1);
  f.enabled(true); f.stock(1); f.recovery.tick(181_000);
  assert.equal(transitionLogs(f).length, 4);
  assert.deepEqual(transitionLogs(f)[3], ["INFO", "[CapsuleerRecovery] a faction=0 corporation=999 phase=boarded home=100 waitingMs=180000"]);
});

test("recovery diagnostics keep blocker messages on one bounded line", () => {
  const f = fixture("hauler");
  f.d.board = () => ({ success: false, errorMsg: "refit\nwaiting\r\n" + "x".repeat(2000) });
  f.lose(); f.recovery.tick(1000); f.recovery.tick(61_000);
  assert.equal(f.calls.logs.length, 1);
  assert.equal(f.calls.logs[0][0], "WARN");
  assert.doesNotMatch(f.calls.logs[0][1], /[\r\n]/);
  assert.match(f.calls.logs[0][1], /blocker=refit waiting /);
  assert.ok(f.calls.logs[0][1].length < 450);
});

test("recovery diagnostics detect a lost home deadline once without repairing it", t => {
  const f = fixture("hauler"), queue = loseWithQueue(t, f);
  queue.remove("pilot:LU%3A2%3Aa"); f.recovery.tick(500);
  assert.equal(f.recovery.status().queued, 0);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 1000);
  f.recovery.tick(61_001, { isObserved: systemID => systemID === 1 });
  const warning = "[CapsuleerRecovery] a faction=0 corporation=999 phase=home event=overdue blocker=none home=100 waitingMs=60001 nextWakeAtMs=1000 queueKey=pilot:LU%3A2%3Aa queued=false queueDueAtMs=none homeObserved=true";
  assert.deepEqual(f.calls.logs, [["WARN", warning]]);
  for (const now of [62_000, 121_001, 181_001]) f.recovery.tick(now);
  assert.deepEqual(f.calls.logs, [["WARN", warning]], "one warning for the whole stall");
  assert.equal(f.recovery.status().queued, 0, "the audit never repairs or reschedules recovery");
  assert.deepEqual(f.calls.draws, []);
  f.recovery.wake(f.pilot, 182_000); f.recovery.tick(182_000);
  assert.deepEqual(f.calls.logs[1], ["INFO", "[CapsuleerRecovery] a faction=0 corporation=999 phase=boarded home=100 waitingMs=181000"]);
  assert.equal(f.recovery.get(f.pilot).phase, "complete");
  f.recovery.lose(f.pilot, "physical", { lossID: "second-death", nowMs: 183_000, entityID: 8 });
  queue.remove("pilot:LU%3A2%3Aa"); f.recovery.tick(183_500); f.recovery.tick(244_001);
  assert.equal(overdueLogs(f).length, 2, "a later lost ship owns a new stall warning");
});

test("recovery diagnostics report a future queued deadline from the active rows only", t => {
  const f = fixture("hauler"); f.lose(); const row = f.recovery.get(f.pilot);
  f.rows.pilots[row.id].nextWakeAtMs = 300_000;
  for (let i = 0; i < 11_000; i++) {
    const id = encodeURIComponent(`LU:2:old${i}`);
    f.rows.pilots[id] = { id, version: 1, ownerPilotID: `old${i}`, phase: "complete", lossID: `old-loss${i}` };
  }
  Object.defineProperty(f.state.actors, "unrelated", { enumerable: true, get() { throw Error("ROSTER_SCAN"); } });
  f.recovery.clear();
  let queueReads = 0, observations = 0;
  const get = DeadlineQueue.prototype.get;
  t.mock.method(DeadlineQueue.prototype, "get", function (key) { queueReads++; return get.call(this, key); });
  const options = { isObserved() { observations++; return false; } };
  f.recovery.tick(61_001, options);
  assert.deepEqual(f.calls.logs, [["WARN", "[CapsuleerRecovery] a faction=0 corporation=999 phase=home event=overdue blocker=none home=100 waitingMs=60001 nextWakeAtMs=300000 queueKey=pilot:LU%3A2%3Aa queued=true queueDueAtMs=300000 homeObserved=false"]]);
  for (let now = 62_000; now <= 120_000; now += 1000) f.recovery.tick(now, options);
  f.recovery.tick(121_001, options);
  assert.equal(queueReads, 1); assert.equal(observations, 1);
  assert.equal(f.recovery.status().queued, 1);
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 300_000);
  assert.deepEqual(f.calls.draws, []);
  assert.equal(f.recovery.status().loadedRows, 11_001);
});

test("recovery diagnostics wait more than sixty seconds and audit at most once a minute", t => {
  const f = fixture("hauler"); loseWithQueue(t, f).remove("pilot:LU%3A2%3Aa"); f.recovery.tick(500);
  f.recovery.tick(60_500); // 59.5 seconds overdue: starts the next audit interval.
  f.recovery.tick(61_000); f.recovery.tick(61_001);
  assert.deepEqual(f.calls.logs, []);
  f.recovery.tick(120_500);
  assert.equal(overdueLogs(f).length, 1);
  assert.match(overdueLogs(f)[0][1], /waitingMs=119500 /);
});

test("recovery diagnostics never label normal return travel as a boarding stall", () => {
  const f = fixture(); f.lose(); f.recovery.tick(1000);
  f.recovery.tick(61_001); f.recovery.tick(121_001);
  assert.equal(f.calls.draws.length, 1);
  assert.deepEqual(f.calls.logs, []);
});

test("an early ship-fetch boarding wake keeps the clone's preparation deadline and boards once at readiness", () => {
  const { createShipFetch } = require("../src/space/npc/ambientTraffic/livingShipFetch");
  const f = fixture("hauler"); f.lose();
  const ledger = f.d.ledger, fetchedIssue = { status: "issued", actorID: "a", stationID: 300 };
  f.d.ledger = () => ({ deployments: { ...ledger().deployments,
    getIssue: (corp, token) => token === "fetched" ? fetchedIssue : ledger().deployments.getIssue(corp, token) } });
  // The runtime's onBoard, less its gauge: the remote draw wakes recovery at once.
  let wakes = 0;
  const onBoard = (actor, nowMs) => { wakes++; f.recovery.wake(actor, nowMs); };
  const fetch = createShipFetch({ onBoard, worldData: f.d.world, deploymentSupply: { draw(actor) {
    actor.stockDrawn = true; actor.stockReservationID = "fetched"; return "drawn"; } } });
  f.pilot.fetch = { phase: "outbound", token: "fetched", shipTypeID: 50, sourceStationID: 300,
    originStationID: 100, arriveAtMs: 500, travelMs: 60_000 };
  fetch.advance(f.state, f.pilot, 500);
  assert.equal(wakes, 1); assert.equal(f.pilot.fetch.phase, "returning");
  f.recovery.tick(500);
  for (const now of [600, 700, 999]) { onBoard(f.pilot, now); f.recovery.tick(now); }
  assert.equal(f.recovery.get(f.pilot).phase, "home", "no boarding before preparation ends");
  assert.equal(f.recovery.status().queued, 1, "early wakes neither lose nor duplicate the deadline");
  f.recovery.tick(1000);
  const row = f.recovery.get(f.pilot);
  assert.equal(row.phase, "travelling"); assert.equal(row.boardedIssueToken, "fetched");
  assert.deepEqual(f.calls.draws, [], "the fetched hull boards; no second home draw");
  f.recovery.tick(61_001); f.recovery.tick(121_001);
  assert.deepEqual(f.calls.logs, [], "no overdue warning");
});

test("an overdue clone refused for want of a hull boards on the pass after the hull arrives", () => {
  const f = fixture("hauler"); f.stock(0); f.lose();
  for (const now of [1000, 61_000, 121_000]) f.recovery.tick(now);
  assert.equal(f.recovery.get(f.pilot).phase, "boarding");
  assert.equal(f.recovery.get(f.pilot).nextWakeAtMs, 181_000);
  assert.equal(overdueLogs(f).length, 1);
  f.stock(1); f.recovery.wake(f.pilot, 130_000); f.recovery.tick(130_000);
  assert.notEqual(f.recovery.get(f.pilot).phase, "boarding", "boards 50 s before the next retry");
  assert.deepEqual(f.calls.draws, [100]);
  // Was logs.at(-1): b25 appends the closing done line after the boarding line.
  assert.match(f.calls.logs.at(-2)[1], /phase=boarded home=100 waitingMs=129000$/);
  assert.match(f.calls.logs.at(-1)[1], /phase=done event=done outcome=home home=100 waitingMs=129000$/);
});

function observedSpace(f, ports = {}) {
  const runtime = f.d.runtime();
  let serial = 100;
  for (const systemID of [1, 2, 3]) runtime.scenes.set(systemID, { systemID, staticEntities: [], dynamicEntities: new Map(),
    getCurrentSimTimeMs: () => 0, getEntityByID(id) { return this.dynamicEntities.get(id); } });
  const live = flight => (flight.entityIDs || []).map(id => runtime.scenes.get(flight.currentSystemID)?.getEntityByID(id)).filter(Boolean);
  f.d.live = live;
  // A player sits in the home system: movers materialize and approach their
  // first gate without reaching it, as the live physical journey does.
  f.d.travelPorts = { ...f.d.travelPorts, observed: () => true, canMaterialize: () => true,
    getLiveEntities: (_rt, flight) => live(flight), nearTarget: () => false, approach: () => true,
    nativeNpcStore: { listNativeCargoForEntity: () => [], listNativeModulesForEntity: () => [] },
    nativeNpcService: { spawnNativeNpcEntityInSystem(systemID) {
      const entity = { itemID: ++serial, typeID: 50, kind: "ship", position: { x: systemID * 1e6, y: 0, z: 0 } };
      runtime.scenes.get(systemID).dynamicEntities.set(entity.itemID, entity); return { success: true, data: { entity } }; } },
    adopt(_scene, flight, result) { flight.entityIDs = result.data.spawned.map(r => r.entity.itemID); flight.materialized = true; return true; },
    cleanup(flight) { for (const id of flight.entityIDs || []) runtime.scenes.get(flight.currentSystemID)?.dynamicEntities.delete(id);
      flight.materialized = false; flight.entityIDs = []; },
    ...ports };
  f.restart();
}

test("an observed travelling capsule cannot starve a clone due to board in the same system", () => {
  const f = fixture(), b = { ...structuredClone(f.pilot), actorID: "b", pilot: { characterID: 43 },
    stockReservationID: "old-fit-b", stockGeneration: 10 }; // its own fixture issue token
  f.state.actors.b = b; f.parent.actorIDs.push("b"); f.stock(2);
  observedSpace(f);
  f.lose(); f.recovery.tick(1000, { isObserved: () => true });
  assert.equal(f.recovery.get(f.pilot).phase, "travelling"); assert.equal(f.recovery.get(f.pilot).mover.materialized, true);
  f.recovery.lose(b, "physical", { lossID: "death-b", nowMs: 2000, entityID: 8 });
  assert.equal(f.recovery.get(b).readyAtMs, 3000);
  // Each visit costs the whole pass budget: exactly one row per pass.
  let elapsed = 0;
  const options = { isObserved: () => true, budgetMs: 8, clock: () => (elapsed += 20) };
  let boardedAt = 0;
  for (let now = 3000; now <= 12_000 && !boardedAt; now += 1000) {
    assert.equal(f.recovery.tick(now, options).visited, 1);
    if (f.recovery.get(b).boardedIssueToken) boardedAt = now;
  }
  assert.ok(boardedAt && boardedAt <= 5000, `boarded at ${boardedAt}`);
  assert.equal(f.recovery.get(f.pilot).phase, "travelling", "the traveller keeps flying");
  assert.ok(f.recovery.get(f.pilot).nextWakeAtMs >= boardedAt - 1000, "its deadline follows the clock");
  assert.equal(f.calls.draws.length, 2);
});

test("an observed travelling capsule is visited at most once per pass", () => {
  const f = fixture(); observedSpace(f);
  f.lose(); f.recovery.tick(1000, { isObserved: () => true });
  for (const now of [2000, 30_000, 31_000]) {
    assert.deepEqual(f.recovery.tick(now, { isObserved: () => true, budgetMs: 1e9 }), { visited: 1, queued: 1 });
    assert.ok(f.recovery.get(f.pilot).nextWakeAtMs > now);
  }
});

test("same pilot clones at home, draws a finite home fit, and crosses gates back off-grid", () => {
  const f = fixture(); f.lose();
  assert.equal(f.pilot.currentSystemID, 1); assert.equal(f.parent.currentSystemID, 3);
  assert.equal(f.pilot.pilot.characterID, 42); assert.equal(f.calls.draws.length, 0);
  const presence = resolveActorPresence(f.state, f.pilot);
  // Owner order 28 Oct 2026: a shipless pilot waiting in a station is in Local
  // like every docked pilot (this asserted false before).
  assert.equal(presence.stationID, 100); assert.equal(presence.localVisible, true);
  // Mission legs have a one-second floor even when a warp estimate is shorter.
  for (const now of [1000, 2000, 2050, 3050, 3100, 4100]) f.recovery.tick(now);
  assert.deepEqual(f.calls.draws, [100]); assert.equal(f.pilot.currentSystemID, 3);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.pilot.losses, 1);
  assert.equal(f.calls.losses[0].token, "old-fit"); assert.equal(f.calls.telemetry, 1);
});

for (const family of ["ice", "gas"]) for (const role of ["miner", "mining_support"]) {
  for (const status of ["mining", "returning"]) {
    test(`${role} killed in ${family} fit ${status === "mining" ? "rejoins the active wing" : "waits at home for the returning wing"} after restart`, () => {
      const f = fixture(role);
      f.pilot.miningFits = { ore: {}, ice: {}, gas: {} }; f.pilot.miningFitRole = family;
      f.parent.family = "miner";
      f.parent[family === "gas" ? "gasExpedition" : "knownSpaceIceExpedition"] = {
        ownerID: `${family}-task`, status, miningStartedAtMs: 0, gasMiningCursor: { a: 50 } };
      const board = f.d.board, families = [];
      f.d.board = (pilot, stationID, now, lossID, row) => {
        families.push(f.recovery.miningTaskActive(row) ? row.continuation.miningFitRole : "ore");
        return board(pilot, stationID, now, lossID);
      };
      f.lose(); f.restart();
      for (const now of [1000, 2000, 2050, 3050, 3100, 4100]) f.recovery.tick(now);
      assert.deepEqual(families, [status === "mining" ? family : "ore"]);
      assert.equal(f.calls.holdings.length, 0, "a multi-role casualty never holds the continuing alternate task for an hour");
      assert.equal(f.pilot.capsuleerRecovery, undefined);
      assert.equal(f.pilot.currentSystemID, status === "mining" ? 3 : 1);
      assert.equal(f.pilot.capsuleerDetached?.stationID, status === "mining" ? undefined : 100);
      assert.equal(f.calls.draws.length, 1); assert.equal(f.pilot.pilot.characterID, 42);
      if (family === "gas") {
        const cursor = f.parent.gasExpedition.gasMiningCursor.a;
        assert.ok(status === "mining" ? cursor >= 1000 : cursor === 50,
          "a rejoining gas hull cannot harvest the interval spent cloning and travelling");
        f.restart(); assert.equal(f.parent.gasExpedition.gasMiningCursor.a, cursor);
      }
    });
  }
}
for (const role of ["miner", "mining_support", "ice_miner", "salvager", "shuttle", "courier", "market_operator", "hauler", "manufacturer"]) {
  test(`${role} does not resume the lost pilot's old job`, () => {
    const f = fixture(role); f.lose(); f.recovery.tick(1000);
    if (role === "manufacturer") for (const now of [2000, 2050, 3050]) f.recovery.tick(now);
    assert.equal(f.pilot.capsuleerDetached.stationID, role === "manufacturer" ? 200 : 100);
    assert.equal(f.calls.holdings.length, ["hauler", "manufacturer"].includes(role) ? 0 : 1);
    assert.equal(f.parent.currentSystemID, 3);
    assert.equal(f.calls.holdings[0]?.holdUntilMs || 3600000, 3600000);
  });
}
test("a returned Manufacturer re-attaches when its flight is docked at its workplace, and only there", () => {
  for (const [berth, attached] of [[200, true], [100, false], [0, false]]) {
    const f = fixture("manufacturer"); f.d.dockedAt = flight => flight === f.parent ? berth : 0;
    f.restart(); f.lose();
    for (const now of [1000, 2000, 2050, 3050, 3100, 4100]) f.recovery.tick(now);
    assert.equal(f.pilot.capsuleerRecovery, undefined, `berth ${berth}`);
    assert.equal(f.pilot.currentSystemID, 2, `berth ${berth}`);
    assert.equal(f.pilot.capsuleerDetached === undefined, attached, `berth ${berth}`);
    if (!attached) assert.deepEqual([f.pilot.capsuleerDetached.stationID, f.pilot.capsuleerDetached.workplace], [200, true]);
    assert.equal(f.calls.draws.length, 1); assert.equal(f.calls.holdings.length, 0);
  }
});
test("an employer change during recovery boards from the employer's finite stock at the frozen home", () => {
  const f = fixture(); const issuers = [];
  const board = f.d.board; f.d.board = (p, stationID, now) => { issuers.push(p.corporationID); return board(p, stationID, now); };
  f.lose(); f.pilot.corporationID = 777;
  for (const now of [1000, 2000, 2050, 3050, 3100, 4100]) f.recovery.tick(now);
  assert.equal(f.calls.losses[0].corporationID, 999, "the lost fit settles with its original issuer");
  assert.deepEqual(issuers, [777]); assert.deepEqual(f.calls.draws, [100]);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.pilot.currentSystemID, 3);
  const g = fixture(); g.stock(0); g.lose(); g.pilot.corporationID = 777; g.recovery.tick(1000);
  assert.equal(g.recovery.get(g.pilot).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT");
  assert.equal(g.pilot.currentSystemID, 1);
});
test("stock disabled or empty never produces a free hull, including after restart", () => {
  const f = fixture(); f.enabled(false); f.lose(); f.restart(); f.recovery.tick(1000);
  assert.equal(f.recovery.get(f.pilot).blocker, "CAPSULEER_FINITE_STOCK_DISABLED");
  f.enabled(true); f.stock(0); f.recovery.wake(f.pilot, 2000); f.recovery.tick(2000);
  assert.equal(f.calls.draws.length, 0); assert.equal(f.pilot.currentSystemID, 1);
});
test("legacy casualties awaiting stock at a dock adopt a full task hold without another loss or grant", () => {
  const f = fixture("miner"); f.pilot.stockDrawn = false; f.pilot.awaitingStockShipTypeID = 50;
  f.pilot.stockGeneration = 2; f.pilot.losses = 2; f.parent.phase = "docked";
  f.enabled(false); f.recovery.migrate(100); f.recovery.tick(100);
  assert.equal(f.calls.draws.length, 0); assert.equal(f.calls.telemetry, 0);
  assert.equal(f.pilot.losses, 2); assert.equal(f.pilot.stockGeneration, 2);
  assert.equal(f.pilot.currentSystemID, 1);
  assert.equal(f.calls.holdings[0].holdUntilMs, 3600100);
  f.restart(); f.recovery.tick(101); assert.equal(f.calls.holdings.length, 1);
});
test("recovery receipt ignores old worlds and holds at frozen home despite a changed home", () => {
  const f = fixture("shuttle"); f.lose(); f.pilot.homeStationID = 200; f.pilot.homeSystemID = 2;
  f.rows.pilots.old = { id: "old", version: 1, ownerPilotID: "a", phase: "home", nextWakeAtMs: 0 };
  f.restart(); f.recovery.tick(1000);
  assert.deepEqual(f.calls.draws, [100]); assert.equal(f.pilot.capsuleerDetached.stationID, 100);
  assert.equal(f.recovery.status().pilots, 1);
});
test("grounded migration never books a new loss or grants replacement stock", () => {
  const f = fixture("hauler"); f.pilot.stockDrawn = false; f.pilot.stockReservationID = null;
  f.pilot.awaitingStockShipTypeID = 50; f.stock(0); f.restart(); f.recovery.tick(0);
  assert.equal(f.calls.losses.length, 0); assert.equal(f.calls.telemetry, 0); assert.equal(f.calls.draws.length, 0);
});
test("legacy dead miners migrate to home and a durable task hold without another loss or ship grant", () => {
  const f = fixture("miner"); f.pilot.state = "dead"; f.pilot.losses = 1;
  f.pilot.stockDrawn = false; f.pilot.stockReservationID = null; f.stock(0);
  f.restart(); f.recovery.tick(500);
  assert.equal(f.pilot.currentSystemID, 1); assert.equal(f.calls.holdings.length, 1);
  assert.equal(f.calls.holdings[0].holdUntilMs, 3600000);
  f.restart(); f.recovery.tick(60000);
  assert.equal(f.calls.losses.length, 0); assert.equal(f.calls.telemetry, 0);
  assert.equal(f.calls.draws.length, 0); assert.equal(f.calls.holdings.length, 1);
});
for (const role of ["police", "combat", "highsec_pirate", "traffic"]) {
  test(`${role} keeps its pilot and travels to the continuing group's actual rendezvous`, () => {
    const f = fixture(role); f.lose();
    for (const now of [1000, 2000, 2050, 3050, 3100, 4100]) f.recovery.tick(now);
    assert.equal(f.pilot.currentSystemID, 3); assert.equal(f.pilot.capsuleerDetached, undefined);
    assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.calls.draws.length, 1);
  });
}
test("a rejoining escort whose convoy moved on after a failed hull transfer travels to the new system", () => {
  const f = fixture("escort"); let transfers = 0;
  const put = f.d.storage.put;
  // Stands in for an observed arrival: the mover and the convoy are both on grid.
  f.d.storage.put = (collection, id, row) => {
    if (collection === "pilots" && row.phase === "rejoining" && row.mover) row.mover.materialized = true;
    return put(collection, id, row);
  };
  f.d.transferHull = () => { transfers++; return false; };
  f.restart(); f.lose(); f.parent.materialized = true;
  for (let now = 1000; now <= 8000; now += 50) f.recovery.tick(now);
  assert.equal(f.recovery.get(f.pilot).phase, "rejoining"); assert.equal(transfers > 0, true);
  assert.equal(f.pilot.currentSystemID, 3);
  f.parent.currentSystemID = 4; f.parent.materialized = false;
  for (let now = 8050; now <= 200000 && f.pilot.capsuleerRecovery; now += 50) f.recovery.tick(now);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.pilot.currentSystemID, 4);
  assert.equal(f.rows.pilots[Object.keys(f.rows.pilots)[0]].phase, "complete");
  assert.equal(f.pilot.capsuleerDetached, undefined); assert.equal(f.calls.draws.length, 1);
});
test("migration adopts an already issued finite home hull without a second draw or loss", () => {
  const f = fixture("hauler"); f.pilot.state = "recovering"; f.pilot.losses = 1;
  f.d.board = () => ({ success: true, issueToken: "old-fit", shipTypeID: 50 });
  f.d.ledger = () => ({ deployments: { getIssue: () => ({ status: "issued", actorID: "a", stationID: 100 }) } });
  f.restart(); f.recovery.tick(0); f.restart(); f.recovery.tick(1);
  assert.deepEqual(f.calls.draws, []); assert.equal(f.calls.losses.length, 0);
  assert.equal(f.pilot.capsuleerDetached.stationID, 100); assert.equal(f.pilot.losses, 1);
});
test("a checkpointed rejoin is adopted after its final recovery-row write is interrupted", () => {
  const f = fixture("hauler"); let cleanups = 0, interrupted = false;
  const put = f.d.storage.put;
  f.d.storage.put = (collection, id, row) => {
    if (collection === "pilots" && row.phase === "complete" && !interrupted) {
      interrupted = true; throw Error("INTERRUPTED_FINAL_REJOIN_WRITE");
    }
    return put(collection, id, row);
  };
  f.d.cleanup = () => { cleanups++; };
  f.restart(); f.lose(); f.recovery.tick(1000);
  assert.equal(f.pilot.capsuleerRejoinedLossID, "death"); assert.equal(cleanups, 1);
  f.restart(); f.recovery.tick(61000);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(cleanups, 1);
  assert.equal(f.calls.draws.length, 1); assert.equal(f.pilot.losses, 1);
});
test("observed clone travel waits for budget, uses each gate, and never joins the distant wing before arrival", t => {
  const f = fixture(), runtime = f.d.runtime(), spawnedAt = [], gates = [];
  let allowed = false, serial = 100;
  for (const systemID of [1, 2, 3]) runtime.scenes.set(systemID, { systemID, staticEntities: [], dynamicEntities: new Map(),
    getCurrentSimTimeMs: () => 0, getEntityByID(id) { return this.dynamicEntities.get(id); } });
  const live = flight => (flight.entityIDs || []).map(id => runtime.scenes.get(flight.currentSystemID)?.getEntityByID(id)).filter(Boolean);
  f.d.live = live;
  f.d.travelPorts = { ...f.d.travelPorts, observed: () => true, canMaterialize: () => allowed,
    getLiveEntities: (_rt, flight) => live(flight), nearTarget: () => true,
    nativeNpcStore: { listNativeCargoForEntity: () => [], listNativeModulesForEntity: () => [] },
    nativeNpcService: { spawnNativeNpcEntityInSystem(systemID) { spawnedAt.push(systemID);
      const entity = { itemID: ++serial, typeID: 50, kind: "ship", position: { x: systemID * 1e6, y: 0, z: 0 } };
      runtime.scenes.get(systemID).dynamicEntities.set(entity.itemID, entity); return { success: true, data: { entity } }; } },
    adopt(_scene, flight, result) { flight.entityIDs = result.data.spawned.map(r => r.entity.itemID); flight.materialized = true;
      f.pilot.liveEntityID = flight.entityIDs[0]; return true; },
    cleanup(flight) { for (const id of flight.entityIDs || []) runtime.scenes.get(flight.currentSystemID)?.dynamicEntities.delete(id);
      flight.materialized = false; flight.entityIDs = []; f.pilot.liveEntityID = 0; },
  };
  const { hunterIntel } = require("../src/space/npc/npcBehaviorLoop");
  t.mock.method(hunterIntel, "witnessGate", (scene, _ship, gate) => gates.push([scene.systemID, gate.itemID]));
  f.restart(); f.lose(); f.recovery.tick(1000); f.recovery.tick(2000);
  assert.deepEqual(spawnedAt, []); assert.equal(f.pilot.currentSystemID, 1); assert.equal(f.parent.currentSystemID, 3);
  allowed = true;
  for (let now = 3000; now <= 25000 && f.pilot.capsuleerRecovery; now += 1000) f.recovery.tick(now, { observedSystemIDs: [1, 2, 3] });
  assert.deepEqual(spawnedAt, [1, 2, 3]); assert.equal(gates.length, 2);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.pilot.currentSystemID, 3);
  assert.equal(f.calls.draws.length, 1); assert.equal(f.parent.actorIDs.length, 1);
});

test("historical off-home issued replacement is returned at its issuer before finite home boarding", () => {
  const f = fixture("hauler"), parked = [];
  f.pilot.state = "recovering"; f.pilot.losses = 1; f.pilot.stockBaseStationID = 200;
  f.d.ledger = () => ({ deployments: { getIssue: (_corp, token) => token === "old-fit"
    ? { status: "issued", actorID: "a", stationID: 200 } : { status: "issued", actorID: "a", stationID: 100 } } });
  f.d.parkHistoricalFit = (pilot, row, issue, now) => {
    parked.push({ stationID: issue.stationID, token: pilot.stockReservationID, lossID: row.lossID, now });
    pilot.stockReservationID = null; pilot.stockDrawn = false; pilot.stockGeneration++;
    return true;
  };
  f.restart(); f.recovery.tick(0); f.restart(); f.recovery.tick(1);
  assert.equal(parked.length, 1); assert.equal(parked[0].stationID, 200);
  assert.deepEqual(f.calls.draws, [100]); assert.equal(f.pilot.capsuleerRecovery, undefined);
  assert.equal(f.calls.losses.length, 0); assert.equal(f.calls.telemetry, 0); assert.equal(f.pilot.losses, 1);
});

test("a historical off-home fit cannot authorize home boarding while its custody checkpoint fails", () => {
  const f = fixture("hauler"); f.pilot.state = "recovering"; f.pilot.losses = 1;
  f.d.ledger = () => ({ deployments: { getIssue: () => ({ status: "issued", actorID: "a", stationID: 200 }) } });
  f.d.parkHistoricalFit = () => false;
  f.restart(); f.recovery.tick(0);
  assert.equal(f.recovery.get(f.pilot).blocker, "CAPSULEER_HISTORICAL_FIT_RETURN_PENDING");
  assert.deepEqual(f.calls.draws, []); assert.equal(f.pilot.stockReservationID, "old-fit");
});

test("retiring legacy casualties retain their identity and adopt clone recovery without another loss", () => {
  const f = fixture("police"); f.pilot.retirementOperationID = "retire";
  f.parent.retirementOperationID = "retire"; f.pilot.state = "dead";
  f.pilot.stockDrawn = false; f.pilot.stockReservationID = null; f.pilot.losses = 1;
  f.pilot.awaitingStockShipTypeID = 50; f.stock(0);
  f.restart(); f.recovery.tick(0);
  assert.equal(f.pilot.capsuleerRecovery.homeStationID, 100);
  assert.equal(f.pilot.pilot.characterID, 42); assert.equal(f.calls.draws.length, 0);
  assert.equal(f.calls.losses.length, 0); assert.equal(f.pilot.losses, 1);
});

test("historical fit migration and boarding wait for pending destruction of the same life", () => {
  const f = fixture("hauler"); let pending = true;
  f.pilot.state = "recovering"; f.pilot.losses = 1;
  f.d.pendingNative = () => pending;
  f.restart(); f.recovery.tick(0);
  assert.equal(f.recovery.get(f.pilot), null); assert.deepEqual(f.calls.draws, []);
  pending = false; f.recovery.migrate(1); pending = true; f.recovery.tick(1);
  assert.equal(f.recovery.get(f.pilot).blocker, "CAPSULEER_NATIVE_DESTRUCTION_PENDING");
  assert.deepEqual(f.calls.draws, []); assert.equal(f.pilot.stockReservationID, "old-fit");
});

function provisionalRecovery(f, characterID) {
  f.pilot.stockDrawn = false; f.pilot.stockReservationID = null;
  f.pilot.state = "grounded"; f.pilot.awaitingStockShipTypeID = 50;
  const row = f.recovery.adoptGrounded(f.pilot, { nowMs: 0, continuation: { taskID: "original-work" } });
  delete f.rows.pilots[row.id];
  const id = encodeURIComponent(`LU:2:a:${characterID}`);
  f.rows.pilots[id] = { ...row, id, lossID: `migration:${id}:0` };
  f.pilot.capsuleerRecovery.id = id;
  return f.rows.pilots[id];
}

for (const legacyID of [0, 2_120_000_042]) test(`legacy adoption ${legacyID} keeps one recovery after character repair`, () => {
  const f = fixture("hauler"), old = provisionalRecovery(f, legacyID);
  f.pilot.pilot = { characterID: 42 };
  f.restart();
  const row = f.recovery.get(f.pilot);
  assert.equal(row.id, encodeURIComponent("LU:2:a"));
  assert.equal(row.lossID, old.lossID); assert.equal(row.homeStationID, old.homeStationID);
  assert.equal(f.rows.pilots[old.id].phase, "rekeyed");
  assert.equal(f.rows.pilots[old.id].redirectID, row.id);
  assert.equal(row.identityRekey.phase, "complete");
  f.recovery.tick(0); f.restart(); f.recovery.tick(60_000);
  assert.equal(f.calls.draws.length, 1); assert.equal(f.calls.losses.length, 0);
  assert.equal(f.calls.telemetry, 0); assert.equal(f.pilot.capsuleerRecovery, undefined);
  assert.equal(f.pilot.corporationID, 999); assert.equal(f.pilot.role, "hauler");
  assert.equal(Object.values(f.rows.pilots).filter(r => r.phase !== "rekeyed").length, 1);
});

for (const boundary of ["prepared", "copied", "rekeyed", "complete"]) {
  for (const written of [false, true]) test(`identity rekey restarts ${written ? "after" : "before"} ${boundary} fence`, () => {
    const f = fixture("hauler"), old = provisionalRecovery(f, 0), put = f.d.storage.put;
    let interrupted = false;
    f.d.storage.put = (collection, id, row) => {
      const hit = !interrupted && (boundary === "rekeyed" ? row.phase === "rekeyed" :
        row.identityRekey?.phase === boundary);
      if (hit && !written) { interrupted = true; throw Error("TEST_REKEY_FENCE_FAILURE"); }
      const result = put(collection, id, row);
      if (hit) { interrupted = true; throw Error("TEST_REKEY_FENCE_FAILURE"); }
      return result;
    };
    assert.throws(f.restart, /TEST_REKEY_FENCE_FAILURE/);
    assert.equal(f.calls.draws.length, 0, "no identity-dependent boarding escapes a failed fence");
    f.d.storage.put = put;
    f.restart(); f.recovery.tick(0); f.restart(); f.recovery.tick(60_000);
    assert.equal(f.recovery.get(f.pilot).lossID, old.lossID);
    assert.equal(f.calls.draws.length, 1); assert.equal(f.calls.losses.length, 0);
    assert.equal(f.rows.pilots[old.id].phase, "rekeyed");
    assert.equal(f.pilot.capsuleerRecovery, undefined);
  });
}

// b25 (R1 gap 4): an ice/gas casualty whose wing is on a mining road the return trip may not use
// went on retrying every 60 s until the trip ended. It now goes home and joins the next job.
for (const family of ["ice", "gas"]) {
  test(`${family} casualty whose road to the mining wing is refused goes home once and joins the next job`, () => {
    const f = fixture("miner");
    f.pilot.miningFits = { ore: {}, ice: {}, gas: {} }; f.pilot.miningFitRole = family;
    f.parent.family = "miner";
    f.parent[family === "gas" ? "gasExpedition" : "knownSpaceIceExpedition"] = {
      ownerID: `${family}-task`, status: "mining", miningStartedAtMs: 0, gasMiningCursor: { a: 50 } };
    // The wing sits in system 3; no road the return trip may use leads there.
    f.d.travelPorts.validateJourneyPath = (_flight, systemIDs) => !systemIDs.includes(3);
    f.restart(); f.lose();
    for (const now of [1000, 2000, 2050, 3050, 3100, 4100, 61_000, 121_000]) f.recovery.tick(now);
    assert.equal(f.pilot.capsuleerRecovery, undefined, "recovery ends instead of waiting for the mining trip");
    assert.equal(f.pilot.currentSystemID, 1);
    assert.equal(f.pilot.capsuleerDetached?.stationID, 100, "waits docked at home for the roster's next job");
    assert.equal(f.calls.draws.length, 1, "one replacement hull, no second draw");
    assert.equal(f.calls.logs.filter(([, line]) => line.includes("JOURNEY_ROUTE_UNAVAILABLE") && line.includes("blocker=")).length, 0,
      "no minute-by-minute retry warning");
    const fallback = f.calls.logs.filter(([, line]) => line.includes(" event=home_fallback "));
    assert.equal(fallback.length, 1);
    assert.match(fallback[0][1], /reason=JOURNEY_ROUTE_UNAVAILABLE wing=f /);
    assert.equal(doneLogs(f).length, 1);
    assert.match(doneLogs(f)[0][1], /phase=done event=done outcome=home fallback=home home=100 /);
    const row = f.rows.pilots[Object.keys(f.rows.pilots)[0]];
    assert.equal(row.phase, "complete"); assert.equal(row.continuation.homeFallback, true);
  });
}

test("a non-mining casualty with a refused road still waits for its wing (fallback is ice/gas only)", () => {
  const f = fixture("escort");
  f.d.travelPorts.validateJourneyPath = (_flight, systemIDs) => !systemIDs.includes(3);
  f.restart(); f.lose();
  for (const now of [1000, 61_000, 121_000]) f.recovery.tick(now);
  assert.notEqual(f.pilot.capsuleerRecovery, undefined);
  assert.equal(f.recovery.get(f.pilot).phase, "travelling");
  assert.equal(transitionLogs(f).filter(([, line]) => /blocker=JOURNEY_ROUTE_UNAVAILABLE/.test(line)).length, 1);
  assert.equal(doneLogs(f).length, 0);
  assert.equal(f.calls.logs.filter(([, line]) => line.includes(" event=home_fallback ")).length, 0);
});

test("a warned pilot logs one closing done line, even when it finishes after a restart", () => {
  const f = fixture(); f.stock(0); f.lose();
  f.recovery.tick(1000);
  assert.match(transitionLogs(f)[0][1], /blocker=CAPSULEER_WAITING_FOR_FINITE_FIT/);
  f.stock(1); f.recovery.wake(f.pilot, 61_000); f.recovery.tick(61_000);
  assert.equal(f.recovery.get(f.pilot).phase, "travelling");
  assert.equal(f.recovery.get(f.pilot).blocker, null);
  assert.equal(f.recovery.get(f.pilot).reported, true, "the warning is remembered on the row");
  f.restart();
  for (let now = 61_050; now <= 300_000 && f.pilot.capsuleerRecovery; now += 50) f.recovery.tick(now);
  assert.equal(f.pilot.capsuleerRecovery, undefined); assert.equal(f.pilot.currentSystemID, 3);
  assert.equal(doneLogs(f).length, 1);
  assert.match(doneLogs(f)[0][1], /^\[CapsuleerRecovery\] a faction=0 corporation=999 phase=done event=done outcome=rejoined home=100 waitingMs=\d+$/);
});
