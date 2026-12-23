"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

function fixture(options = {}) {
  const rows = {}, receipts = new Map(), calls = { cargo: [], demands: [] };
  let fence = true, adapters;
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true };
  const api = createLivingUniverseRuntime({ config,
    log: options.log,
    spaceRuntime: { scenes: new Map() },
    npcData: { getNpcProfile: () => ({ profileID: "fixture", shipTypeID: 50, combatStrength: 1 }),
      getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    deploymentSupply: { resolveFit: () => ({ items: [{ typeID: 50, quantity: 1 }] }),
      canDepart: actors => actors.every(actor => actor.stockDrawn === true) },
    livingStateStore: { writeState: () => ({ success: true }), flushDurably() {
      options.onFlush?.(); return { success: fence };
    } },
    worldData: { ...require("../src/space/worldData"), getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: 1 } : null,
      getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
    capsuleerStorage: { list: c => structuredClone(rows[c] || {}), put(c, id, row) {
      options.onPut?.();
      (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } },
    corporationStockLedger: { deployments: { lose(details) {
      receipts.set(details.operationID, structuredClone(details)); return { success: true }; },
      getIssue: (_corp, token) => ({ status: "lost", token, actorID: "a", stationID: 100,
        shipTypeID: 50, items: [{ typeID: 50, quantity: 1 }], lossSettlement: { receiptID: token } }) } },
    livingEconomyRuntime: { registerReplacementLoss: details => { calls.demands.push(details); return [details.encounterID]; },
      notifyCapsuleerCargoLoss: (...args) => { calls.cargo.push(args); return true; },
      registerSalvageOpportunity() {}, getFlightCargo: () => [] },
    livingConflictRuntime: { tick(_state, _now, ports) { adapters = ports; return { changed: false }; } },
  });
  const dead = world.actor("a", { role: "police", flightID: "f", corporationID: 999,
    pilot: { characterID: 42 }, homeStationID: 100, homeSystemID: 1, currentSystemID: 3,
    shipTypeID: 50, stockDrawn: true, stockReservationID: "original", stockGeneration: 0 });
  const survivor = world.actor("b", { ...dead, actorID: "b", pilot: { characterID: 43 }, stockReservationID: "survivor" });
  const flight = world.flight("f", [dead, survivor], { family: "police", routeID: "r", homeStationID: 100,
    homeSystemID: 1, currentSystemID: 3, encounterID: "battle", phase: "virtual_transit", entityIDs: [] });
  const encounter = { encounterID: "battle", kind: "patrol", targetSystemID: 3, attackerFlightID: "f",
    victimActorIDs: ["a"], participantSnapshots: {}, targetPosition: { x: 0, y: 0, z: 0 } };
  const { state } = world.installUniverse({ runtime: api, actors: [dead, survivor], flights: [flight], encounters: { battle: encounter } });
  api.pass.dispatchConflict({ scenes: new Map() }, 1000);
  return { api, dead, survivor, flight, encounter, state, receipts, calls, adapters, fence: value => { fence = value; } };
}

test("production off-grid conflict freezes the original life, clones one casualty, and keeps its survivor in place", () => {
  const f = fixture();
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 1000), true);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  assert.equal(f.dead.currentSystemID, 1); assert.equal(f.dead.pilot.characterID, 42);
  assert.equal(f.dead.capsuleerRecovery.homeStationID, 100);
  assert.equal(f.survivor.currentSystemID, 3); assert.equal(f.flight.currentSystemID, 3);
  assert.equal(f.survivor.stockReservationID, "survivor"); assert.equal(f.survivor.stockDrawn, true);
  assert.equal(f.dead.stockDrawn, false); assert.equal(f.dead.losses, 1); assert.equal(f.dead.replacementCount, 1);
  assert.equal(f.receipts.size, 1); assert.equal([...f.receipts.values()][0].token, "original");
  f.adapters.finalizeEncounter(f.encounter, ["a"], 2000);
  assert.equal(f.receipts.size, 1); assert.equal(f.calls.demands.length, 1); assert.equal(f.dead.losses, 1);
});

test("production recovery queue summaries attribute actual durable flushes only to their queue visit", t => {
  let clockMs = 0, flushes = 0;
  t.mock.method(performance, "now", () => clockMs);
  const lines = [];
  const f = fixture({ log: { info: line => lines.push(line), warn() {}, debug() {} },
    onFlush() { clockMs += 7; flushes++; } });
  f.fence(false);
  f.api.capsuleers.lose(f.dead, "physical", { lossID: "summary-death", entityID: 77, systemID: 3, nowMs: 1000 });
  const row = f.api.capsuleers.get(f.dead);
  assert.equal(row.phase, "settling");
  const id = row.id.slice(0, -1) + "b";
  f.api.capsuleers.storage.put("pilots", id, { ...row, id, ownerPilotID: "b", phase: "home",
    lossID: "unvisited-deadline", readyAtMs: 400_000, nextWakeAtMs: 61_000 });
  f.api.capsuleers.clear();
  f.api.capsuleers.tick(0, { limit: 0 });
  const before = flushes;
  f.fence(true);
  assert.equal(f.api.capsuleers.tick(61_001, { limit: 1 }).visited, 1);
  assert.equal(flushes - before, 1);
  const summaries = lines.filter(line => line.startsWith("[CapsuleerRecovery] event=queue "));
  assert.equal(summaries.length, 1);
  assert.match(summaries[0], /passes=2 visits=1 visitsPerPassAvg=0\.50 visitsPerPassMax=1 visitMsAvg=7\.000 visitMsMax=7\.000 /);
  assert.match(summaries[0], /checkpointVisits=1 checkpointVisitsMs=7\.000 checkpointCalls=1 checkpointMs=7\.000 checkpointFailures=0 /);
  assert.match(summaries[0], /queued=2 overdue=1 oldestOverdueMs=1 dueTravelling=0 dueBoarding=0 dueHome=1 /);
  assert.equal(f.api.capsuleers.get(f.dead).phase, "home");
  assert.equal(f.api.capsuleers.get(f.dead).nextWakeAtMs, row.readyAtMs);
  assert.equal(f.receipts.size, 1); assert.equal(f.dead.losses, 1);
});

test("an interrupted conflict checkpoint cannot settle stock; replay retains the home frozen before it failed", () => {
  const f = fixture(); f.fence(false);
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 1000), false);
  assert.throws(() => f.adapters.finalizeEncounter(f.encounter, ["a"], 1000), /CHECKPOINT_PENDING/);
  assert.equal(f.receipts.size, 0); assert.equal(f.dead.stockDrawn, true);
  f.dead.homeStationID = 200; f.dead.homeSystemID = 2; f.fence(true);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 2000);
  assert.equal(f.dead.currentSystemID, 1); assert.equal(f.dead.capsuleerRecovery.homeStationID, 100);
  assert.equal(f.receipts.size, 1); assert.equal(f.dead.losses, 1);
});

test("an encounter adopts an already settled native death instead of killing its replacement", () => {
  const f = fixture();
  f.api.capsuleers.lose(f.dead, "physical", { lossID: "native-death", entityID: 77, systemID: 3, nowMs: 900 });
  const before = f.api.capsuleers.get(f.dead);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  assert.equal(f.encounter.capsuleerLossIntents.a.lossID, "native-death");
  assert.equal(f.api.capsuleers.get(f.dead).lossID, before.lossID);
  assert.equal(f.dead.losses, 1); assert.equal(f.receipts.size, 1); assert.equal(f.calls.demands.length, 1);
});

test("a retiring casualty uses the capsuleer owner and preserves its original retirement loss receipt", () => {
  const f = fixture();
  f.dead.retirementOperationID = "retire"; f.flight.retirementOperationID = "retire";
  f.state.retirements = { retire: { operationID: "retire", outgoingFlightID: "f", outgoingActorIDs: ["a", "b"],
    state: "returning_to_base", heldEquipment: [{ actorID: "a", token: "original", status: "held" }] } };
  f.api.machines.recordShipDestruction(f.dead, "physical", { nowMs: 1000, entityID: 77, lossID: "retiring-death" });
  assert.equal(f.dead.currentSystemID, 1); assert.equal(f.dead.pilot.characterID, 42);
  assert.equal(f.dead.capsuleerRecovery.homeStationID, 100); assert.equal(f.dead.stockDrawn, false);
  assert.equal(f.receipts.size, 1); assert.equal(f.dead.losses, 1);
  const retirement = f.state.retirements.retire;
  assert.equal(retirement.capsuleerLosses.a.token, "original");
  assert.equal(retirement.heldEquipment[0].status, "confirmed_lost");
  assert.equal(retirement.equipmentSettledAtMs, 0);
  f.api._testing.progressRetirements(2100);
  assert.equal(f.api._testing.getRuntimeStateForTest().actors.a, f.dead);
  assert.equal(f.dead.capsuleerRecovery.homeStationID, 100);
  f.api.machines.recordShipDestruction(f.dead, "physical", { nowMs: 2000, entityID: 77, lossID: "retiring-death" });
  assert.equal(f.receipts.size, 1); assert.equal(f.calls.demands.length, 1);
});

test("production historical-fit reconciliation returns only at its issuer and adopts a lost population checkpoint", () => {
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const stockRows = new Map(), rows = {};
  const deployments = createDeploymentStock({ read: (key, fallback) => stockRows.get(key) || fallback,
    write: (key, row) => { stockRows.set(key, structuredClone(row)); return true; } });
  const ledger = { deployments }, items = [{ typeID: 50, quantity: 1 }];
  const supply = createDeploymentSupply({ getLedger: () => ledger, markActorDirty() {},
    getSkillTier: () => "", resolveFit: () => ({ items }) });
  const pilot = world.actor("a", { role: "hauler", flightID: "f", corporationID: 999,
    pilot: { characterID: 42 }, doctrineID: "fixture", homeStationID: 100, homeSystemID: 1,
    currentSystemID: 3, shipTypeID: 50, primaryShipTypeID: 50, state: "recovering", losses: 1, stockGeneration: 1 });
  assert.equal(deployments.credit({ corporationID: 999, stationID: 200, token: "existing-off-home-fit", items }).success, true);
  assert.equal(supply.draw(pilot, 50, { stationID: 200, nowMs: 1 }), "drawn");
  const oldToken = pilot.stockReservationID, stalePilot = structuredClone(pilot);
  let fence = true, flushCalls = 0;
  function make(actor) {
    const api = createLivingUniverseRuntime({ config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: true },
      spaceRuntime: { scenes: new Map() }, deploymentSupply: supply, corporationStockLedger: ledger,
      npcData: { getNpcProfile: () => ({ shipTypeID: 50 }), getNpcLoadout: () => ({ modules: [], cargo: [] }) },
      // Migration commits first; lose the population reply after the issuer's return.
      livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: fence && ++flushCalls !== 2 }) },
      worldData: { ...require("../src/space/worldData"), getStationByID: id => [100, 200].includes(id)
        ? { stationID: id, solarSystemID: id / 100 } : null, getSolarSystemByID: () => ({ security: 0.8 }),
        getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
      capsuleerStorage: { list: c => structuredClone(rows[c] || {}), put(c, id, row) {
        (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } },
    });
    world.installUniverse({ runtime: api, actors: [actor], flights: [world.flight("f", [actor],
      { family: "hauler", routeID: "r", homeStationID: 100, homeSystemID: 1, currentSystemID: 3, phase: "grounded" })] });
    return api;
  }
  const first = make(pilot); first.capsuleers.migrate(100); first.capsuleers.tick(100);
  assert.equal(deployments.getIssue(999, oldToken).status, "returned");
  assert.equal(deployments.get(999).bases[200][50], 1);
  assert.equal(first.capsuleers.get(pilot).blocker, "CAPSULEER_HISTORICAL_FIT_RETURN_PENDING");
  assert.equal(pilot.capsuleerHistoricalFitReturn.status, "checkpoint_pending");
  fence = true;
  const restarted = make(stalePilot); restarted.capsuleers.migrate(60100); restarted.capsuleers.tick(60100);
  assert.equal(deployments.get(999).bases[200][50], 1, "the issuer return is not credited twice");
  assert.equal(deployments.get(999).bases[100]?.[50] || 0, 0, "no correction or spare grant supplies home");
  assert.equal(stalePilot.stockGeneration, 2); assert.equal(stalePilot.stockDrawn, false);
  assert.equal(restarted.capsuleers.get(stalePilot).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT");
  assert.equal(deployments.credit({ corporationID: 999, stationID: 100, token: "real-home-delivery", items }).success, true);
  restarted.capsuleers.wake(stalePilot, 60101); restarted.capsuleers.tick(60101);
  assert.equal(deployments.getIssue(999, stalePilot.stockReservationID).stationID, 100);
  assert.equal(deployments.getIssue(999, stalePilot.stockReservationID).status, "issued");
  assert.equal(deployments.get(999).bases[100][50], 0);
  assert.equal(deployments.get(999).bases[200][50], 1);
  assert.equal(stalePilot.losses, 1); assert.equal(stalePilot.pilot.characterID, 42);
  assert.equal(restarted.capsuleers.get(stalePilot).phase, "complete");
});

const counters = (f) => {
  const metrics = f.api._testing.getRuntimeStateForTest().metrics;
  return [Number(metrics.replacements) || 0, Number(metrics.playerCreditedConflictLosses) || 0];
};
const killCredit = require("../src/space/npc/ambientTraffic/livingKillCreditLedger");

test("C-M3: a booked conflict loss counts once, with its player credit", (t) => {
  t.mock.method(killCredit, "consumeKillCredit", () => 90000001);
  const f = fixture();
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  f.adapters.finalizeEncounter(f.encounter, ["a"], 2000);
  assert.deepEqual(counters(f), [1, 1]);
});

test("C-M3: a refused loss is not counted", (t) => {
  t.mock.method(killCredit, "consumeKillCredit", () => 90000001);
  const f = fixture();
  assert.equal(f.adapters.prepareResolution(f.encounter, ["a"], 1000), true);
  // Another path booked this hull under a later generation: the encounter's frozen intent is stale.
  f.api.capsuleers.lose(f.dead, "physical", { lossID: "native-death", entityID: 77, issueToken: "other",
    generation: 5, systemID: 3, nowMs: 900 });
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  assert.deepEqual(counters(f), [0, 0]);
});

test("C-M3: a loss whose save is pending counts when it lands", (t) => {
  t.mock.method(killCredit, "consumeKillCredit", () => 90000001);
  let failing = true;
  const f = fixture({ onPut: () => { if (failing) throw Error("CAPSULEER_RECORD_WRITE_FAILED"); } });
  f.adapters.finalizeEncounter(f.encounter, ["a"], 1000);
  assert.deepEqual(counters(f), [0, 0], "nothing booked yet");
  failing = false;
  f.api.capsuleers.tick(61_001, { limit: 10 });
  f.api.capsuleers.tick(122_002, { limit: 10 });
  assert.equal(f.dead.losses, 1, "the retry booked it");
  assert.deepEqual(counters(f), [1, 1]);
});
