"use strict";

require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const world = require("./helpers/livingWorld");
const { finishPendingSave, waitForSave } = require("./helpers/finishPending");
// b22.x A2 (#410): a fence over a batch the worker has not acknowledged is pending until the ack (it used to
// answer durable early). Production's tick loop runs on the event loop, so the ack lands between ticks; this
// tick-by-tick drive gives it the same turn: after each step, wait (bounded) until no batch is in flight.
const database = require("../src/gameStore");
async function letAcksLand() {
  const until = Date.now() + 10000;
  while (database.isTableFlushInFlight() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 5));
  // Never continue silently past the bound: a batch the worker never acknowledges is a failure, not a wait.
  assert.equal(database.isTableFlushInFlight(), false, "a save batch stayed un-acknowledged past the 10 s fixture bound");
}
const checkpoint = action => finishPendingSave(async () => { action(); await letAcksLand(); }, {
  pendingErrors: ["CAPSULEER_DESTRUCTION_INTAKE_PENDING", "CAPSULEER_TASK_HOLD_PENDING",
    "CAPSULEER_CONFLICT_OUTCOME_CHECKPOINT_PENDING"],
});

// A loss booking that waits for the worker acknowledgment is parked in the capsuleer retry queue (production
// visits it on every tick); the tick-by-tick journey drive below must give that queue its visits too.
// Bounded: at most 4 visits of the real capsuleers.tick, stopping as soon as the loss is booked; fails if it is not.
async function settleLossBooking(runtime, state, expectedLosses = 1, maxVisits = 4) {
  for (let i = 0; i < maxVisits && state.metrics.shipLosses < expectedLosses; i++) {
    await checkpoint(() => runtime.capsuleers.tick(Date.now() + 1000 + i * 1000, { limit: 64, budgetMs: 8 }));
  }
  assert.ok(state.metrics.shipLosses >= expectedLosses, `loss not booked within ${maxVisits} capsuleer queue visits`);
}

async function stockedMiner(t) {
  await waitForSave();
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const store = require("../src/space/npc/nativeNpcStore");
  const npcService = require("../src/space/npc/npcService");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID(require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog")
      .getMiningFits("specialist").ore.doctrineID);
  const npcData = require("../src/space/npc/npcData");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const homeSystem = 30000140, now = 1800000000000;
  const home = worldData.getStationsForSystem(homeSystem)[0];
  const scene = space.ensureScene(homeSystem);
  scene.broadcastAddBalls = () => {};
  const calls = { demand: [], salvage: [], logs: [] };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseMaterializationsPerTick: 10 },
    log: { info: line => calls.logs.push(line), warn: line => assert.fail(line), debug() {} },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [],
      registerReplacementLoss: event => { calls.demand.push(event); return ["miner-replacement"]; },
      registerSalvageOpportunity: event => calls.salvage.push(event),
    },
  });
  const actor = world.actor("miner-pilot", { ...governance, skillTier: "specialist",
    homeStationID: home.itemID, flightID: "miner-probe", role: "miner", profileID,
    shipTypeID: profile.shipTypeID, currentSystemID: homeSystem,
    pilot: { characterID: 990001 }, corporationID: 1000035, factionID: 500001 });
  const flight = world.flight("miner-probe", [actor], { routeID: "miner-home",
    currentSystemID: homeSystem, currentNodeIndex: 0, direction: 1, phase: "docked",
    materialized: false, entityIDs: [], nextTransitionAtMs: 1 });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight] });
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 1);
  assert.equal(actor.doctrineID, actor.miningFits.ore.doctrineID, "start in the current ore fit so return completion tests its own departure fence");
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "miner-home", kind: "duty",
    systemIDs: [homeSystem], stationID: home.itemID, dutyAnchorID: home.itemID }]);
  const observer = 920000401;
  scene.sessions.set(observer, { characterID: observer });
  t.after(() => {
    runtime.machines.cleanupPhysicalFlight(flight);
    scene.sessions.clear();
    require("../src/services/character/factionHostilityRuntime")._reset();
  });
  assert.equal(runtime.journeys.assign(flight.flightID, { ownerID: "mining-probe",
    kind: "mining", destination: { systemID: homeSystem, anchorID: home.itemID } }, now).success, true);
  await checkpoint(() => runtime.journeys.tick(space, flight, now));
  await checkpoint(() => runtime.journeys.tick(space, flight, now + 5000));
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.missionJourney.status, "arrived");
  const entity = scene.getEntityByID(actor.liveEntityID);
  assert.ok(entity.capsuleerProjectionID);
  assert.equal(store.getNativeEntity(entity.itemID).capsuleerProjectionID, entity.capsuleerProjectionID);
  const controller = npcService.getControllerByEntityID(entity.itemID);
  const hostile = require("../src/services/character/factionHostilityRuntime");
  hostile.markHostile(observer, actor.factionID);
  runtime.machines.syncHostilityPostures(space, now + 6000);
  assert.equal(controller.runtimeKind, "nativeCombat");
  assert.equal(controller.operatorKind, "livingUniverse");
  assert.equal(controller.lastAggressedAtMs || 0, 0, "faction promotion does not invent a hit");
  entity.mode = "STOP"; entity.speedFraction = 0;
  entity.velocity = { x: 0, y: 0, z: 0 };
  // A pre-existing condition distinguishes preservation from a fresh hull.
  entity.conditionState.armorDamage = 0.31;
  const token = actor.stockReservationID;
  const modules = store.listNativeModulesForEntity(entity.itemID).map(m => [m.flagID, m.typeID]).sort();
  assert.ok(modules.length > 0);
  function noLoss() {
    assert.equal(state.metrics.shipLosses, 0);
    assert.deepEqual(state.shipLossLog, []);
    assert.equal(ledger.deployments.getIssue(actor.corporationID, token).status, "issued");
    assert.equal(ledger.deployments.get(actor.corporationID).receipts.filter(r => r.kind === "lost").length, 0);
    assert.deepEqual(calls.demand, []);
    assert.deepEqual(calls.salvage, []);
    assert.deepEqual(flight.replacementDemandIDs || [], []);
    assert.deepEqual(flight.missionJourney.casualties, []);
  }
  function virtualized() {
    assert.equal(flight.materialized, false);
    assert.deepEqual(flight.entityIDs, []);
    assert.equal(actor.liveEntityID, 0);
    assert.equal(scene.getEntityByID(entity.itemID), null);
    assert.equal(flight.missionJourney.status, "arrived");
    assert.equal(flight.currentSystemID, homeSystem);
    assert.equal(flight.missionJourney.hulls[actor.actorID].typeID, profile.shipTypeID);
    assert.equal(flight.missionJourney.hulls[actor.actorID].condition.conditionState.armorDamage, 0.31);
    assert.deepEqual(flight.missionJourney.hulls[actor.actorID].modules.map(m => [m.flagID, m.typeID]).sort(), modules);
    assert.equal(actor.shipCondition.armorDamage, 0.31);
    noLoss();
  }
  return { runtime, space, scene, actor, flight, controller, entity, store, ledger, calls,
    state, token, now, noLoss, virtualized, modules };
}

for (const withCargo of [false, true]) {
  test(`an unfinished safe return fences real flight progress${withCargo ? " and older cargo replay" : ""}`, { skip }, async t => {
    const f = await stockedMiner(t);
    const service = require("../src/space/npc/nativeNpcService"), npc = require("../src/space/npc/npcService");
    const ore = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar", { includeSuggestions: false }).match;
    assert.ok(ore);
    const available = () => Number(f.ledger.deployments.get(f.actor.corporationID).bases[f.actor.homeStationID]?.[ore.typeID] || 0);
    const baseline = available();
    const add = (entity, quantity) => {
      const id = f.store.allocateCargoID({ transient: true }); assert.equal(id.success, true);
      assert.equal(f.store.upsertNativeCargo({ cargoID: id.data, entityID: entity.itemID,
        typeID: ore.typeID, quantity, flagID: 5, moduleID: 0, transient: true }).success, true);
    };
    if (withCargo) add(f.entity, 125);
    t.after(() => {
      f.scene.removeDynamicEntity(f.entity.itemID, { capsuleerRemoval: "handoff", persistSpaceState: false });
      f.store.removeNativeEntityCascade(f.entity.itemID, { capsuleerRemoval: "handoff" });
      require("../src/_secondary/capsuleerRecovery/nativeOwners").forget(f.entity.itemID);
    });
    const flush = t.mock.method(require("../src/space/npc/ambientTraffic/livingUniverseState"), "flushDurably",
      () => ({ success: false, errorMsg: "INJECTED_RETURN_POPULATION_FENCE" }));
    const removed = service.destroyNativeNpcController(f.controller, { scene: f.scene, nowMs: f.now + 7000 });
    flush.mock.restore();
    assert.equal(removed.success, false);
    const oldReturn = f.runtime.safeReturns.lookup(f.entity);
    assert.equal(oldReturn.phase, "prepared");
    // Advance the actual journey and departure gate before any retry or restart.
    let later = f.now + 310000;
    const hold = f.runtime.machines.shouldHoldFlightAwaitingStock(f.flight, later);
    const assigned = f.runtime.journeys.assign(f.flight.flightID, { ownerID: "next-sortie", kind: "mining",
      destination: { systemID: f.scene.systemID, anchorID: f.actor.homeStationID } }, later);
    await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, later));
    await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, later + 5000));
    assert.equal(hold, true, "unfinished return prevents reattachment even with spare fits");
    assert.equal(assigned.success, false, "unfinished return prevents a new journey");
    assert.equal(f.runtime.machines.canMaterialize(f.flight, { ignoreMaterializationBatchLimit: true }), false);
    assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity);
    assert.ok(f.store.getStoredNativeHull(f.entity.itemID));
    assert.equal(f.controller.controllerPaused, true, "the frozen projection cannot mine or fight");
    assert.equal(f.entity.speedFraction, 0);
    assert.equal(available() - baseline, withCargo ? 125 : 0);
    assert.equal(f.state.metrics.shipLosses, 0);
    // The ordinary bounded owner pass finishes both physical and backing custody.
    await finishPendingSave(() => {
      f.runtime.pass.runCapsuleers(f.space, later + 6000);
      later += 1000;
      return f.runtime.safeReturns.lookup(f.entity).phase === "complete";
    }, { label: "ordinary safe return owner pass" });
    assert.equal(f.runtime.safeReturns.lookup(f.entity).phase, "complete");
    assert.equal(f.scene.getEntityByID(f.entity.itemID), null);
    assert.equal(f.store.getStoredNativeHull(f.entity.itemID), null);
    assert.equal(npc.getControllerByEntityID(f.entity.itemID), null);
    assert.equal(f.runtime.machines.shouldHoldFlightAwaitingStock(f.flight, later + 7000), false);
    assert.equal(f.runtime.journeys.assign(f.flight.flightID, { ownerID: "next-sortie", kind: "mining",
      destination: { systemID: f.scene.systemID, anchorID: f.actor.homeStationID } }, later + 7000).success, true);
    await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, later + 7000));
    await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, later + 12000));
    const second = f.scene.getEntityByID(f.actor.liveEntityID); assert.ok(second);
    assert.notEqual(second.capsuleerProjectionID, f.entity.capsuleerProjectionID);
    // A stale return must never clear the newer projection of this same pilot/fit.
    assert.equal(f.runtime.safeReturns.prepare(f.entity).success, true);
    assert.equal(f.scene.getEntityByID(second.itemID), second);
    assert.equal(f.actor.liveEntityID, second.itemID);
    if (withCargo) {
      add(second, 50);
      assert.equal(service.destroyNativeNpcController(npc.getControllerByEntityID(second.itemID),
        { scene: f.scene, nowMs: later + 13000 }).success, true);
      f.runtime.safeReturns.resume();
      assert.equal(f.runtime.safeReturns.prepare(f.entity).success, true);
      assert.equal(available() - baseline, 175, "125 plus 50 stays 175 after the old return replay");
      assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).status, "issued");
      assert.equal(f.state.metrics.shipLosses, 0);
    }
  });
}

test("an unshot promoted miner survives the last observer and LU virtualizes its intact journey", { skip }, async t => {
  const f = await stockedMiner(t);
  f.scene.sessions.clear();
  const result = require("../src/space/npc/npcCombatDormancy")
    .dematerializeDormantCombatControllersForScene(f.scene, { nowMs: f.now + 7000 });
  assert.equal(result.success, true);
  assert.equal(result.data.dematerializedCount, 0);
  assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity);
  // Promotion alone cannot pin a quiet flight; even before demotion, LU owns
  // the condition/fit capture and all entity identity clearing.
  assert.equal(f.controller.runtimeKind, "nativeCombat");
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 7000));
  f.virtualized();
  f.scene.sessions.set(920000401, {});
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 8000));
  const restored = f.scene.getEntityByID(f.actor.liveEntityID);
  assert.equal(restored.typeID, f.entity.typeID);
  assert.equal(restored.conditionState.armorDamage, 0.31);
  assert.deepEqual(f.store.listNativeModulesForEntity(restored.itemID).map(m => [m.flagID, m.typeID]).sort(), f.modules);
  f.noLoss();
});

test("an observer on another grid cannot remove the promoted miner, and quiet promotion releases", { skip }, async t => {
  const f = await stockedMiner(t);
  // Native promotion is live-only; use a stored combat record as well to cover
  // the anchor sweep's store admission and its subsequent live-controller gate.
  const saved = f.store.getNativeController(f.entity.itemID);
  assert.equal(f.store.upsertNativeController({ ...saved, runtimeKind: "nativeCombat" }, { transient: true }).success, true);
  const result = require("../src/space/npc/npcAnchorRelevance").syncRelevantStartupControllersForScene(f.scene, {
    relevantClusterKeys: ["another-grid"], includeSceneSessions: false,
    materializeAmbientStartup: false, materializeDormantCombat: false,
    dematerializeAmbientStartup: false, nowMs: f.now + 7000,
  });
  assert.equal(result.success, true);
  assert.equal(result.data.combat.dematerializedCount, 0);
  f.noLoss();
  f.scene.sessions.clear();
  f.runtime.machines.syncHostilityPostures(f.space, f.now + 11000);
  assert.equal(f.controller.runtimeKind, "nativeAmbient");
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 11000));
  f.virtualized();
});

test("native observer dematerialization leaves an active LU hull to its journey owner", { skip }, async t => {
  const f = await stockedMiner(t), lines = [];
  t.mock.method(require("../src/utils/logger"), "info", line => lines.push(line));
  const result = require("../src/space/npc/nativeNpcService").dematerializeNativeController(f.controller,
    { persistState: true, reason: "regression-probe" });
  assert.equal(result.success, true);
  // Owner decision, 4 October: external cleanups skip active LU pilots where
  // possible. The journey still owns the ordinary captured handoff below.
  assert.equal(result.data.skippedLivingUniverse, true);
  assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity);
  assert.ok(f.store.getStoredNativeHull(f.entity.itemID));
  assert.deepEqual(lines, []);
  f.noLoss();
  f.scene.sessions.clear();
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 7000));
  f.virtualized();
  assert.equal(f.store.getStoredNativeHull(f.entity.itemID), null, "LU cleanup removes the old projection after capturing it");
});

test("a stock rat's dematerialization is logged at debug, not info", { skip }, async t => {
  const f = await stockedMiner(t), info = [], debug = [];
  t.mock.method(require("../src/utils/logger"), "info", line => info.push(String(line)));
  t.mock.method(require("../src/utils/logger"), "debug", line => debug.push(String(line)));
  const service = require("../src/space/npc/nativeNpcService");
  // A changed operator label cannot turn an LU-owned pilot into a stock rat.
  // Spawn an independent native hull so this remains a stock logging check.
  const spawned = service.spawnNativeNpcEntityInSystem(f.scene.systemID, {
    profileQuery: f.actor.profileID, anchorEntity: f.entity, transient: true,
    operatorKind: "stockSpawner", skipInitialBehaviorTick: true,
  });
  assert.equal(spawned.success, true, spawned.errorMsg);
  const rat = spawned.data.entity;
  const controller = require("../src/space/npc/npcService").getControllerByEntityID(rat.itemID);
  t.after(() => f.store.removeNativeEntityCascade(rat.itemID));
  const result = service.dematerializeNativeController(controller,
    { persistState: true, reason: "regression-probe" });
  assert.equal(result.success, true);
  const line = `[NpcDematerialization] entity=${rat.itemID} operatorKind=stockSpawner reason=regression-probe`;
  assert.ok(!info.some(entry => entry.includes("[NpcDematerialization]")), "nothing at info for a non-LU controller");
  assert.ok(debug.includes(line));
  assert.equal(f.scene.getEntityByID(rat.itemID), null);
  assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity);
  f.noLoss();
});

test("direct noncombat removal returns the real LU miner's issued fit and native cargo home once", { skip }, async t => {
  const f = await stockedMiner(t);
  const ore = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar", { includeSuggestions: false }).match;
  assert.ok(ore);
  const deployments = f.ledger.deployments;
  const available = () => Number(deployments.get(f.actor.corporationID).bases[f.actor.homeStationID]?.[ore.typeID] || 0);
  const before = available();
  const cargoID = f.store.allocateCargoID({ transient: true });
  assert.equal(cargoID.success, true);
  assert.equal(f.store.upsertNativeCargo({ cargoID: cargoID.data, entityID: f.entity.itemID,
    typeID: ore.typeID, quantity: 125, flagID: 5, moduleID: 0, transient: true }).success, true);
  const issue = structuredClone(deployments.getIssue(f.actor.corporationID, f.token));
  assert.ok(issue);
  const service = require("../src/space/npc/nativeNpcService");
  const result = service.destroyNativeNpcController(f.controller, { scene: f.scene, nowMs: f.now + 7000 });
  assert.equal(result.success, true, result.errorMsg);
  assert.equal(f.actor.state, "docked");
  assert.equal(f.actor.currentSystemID, f.scene.systemID);
  assert.equal(f.actor.capsuleerDetached.stationID, f.actor.homeStationID);
  assert.equal(f.actor.stockReservationID, f.token);
  assert.equal(f.actor.shipTypeID, issue.shipTypeID);
  assert.equal(f.actor.shipCondition.armorDamage, 0.31);
  assert.deepEqual(f.actor.shipEquipment.modules.map(m => [m.flagID, m.typeID]).sort(), f.modules);
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.flight.lastMissionJourney.status, "safe-returned");
  assert.equal(f.store.getStoredNativeHull(f.entity.itemID), null);
  assert.equal(f.scene.getEntityByID(f.entity.itemID), null);
  assert.equal(available(), before + 125);
  const returned = deployments.getIssue(f.actor.corporationID, f.token);
  assert.equal(returned.status, "issued"); assert.deepEqual(returned.items, issue.items);
  assert.equal(f.state.metrics.shipLosses, 0); assert.deepEqual(f.state.shipLossLog, []);
  assert.deepEqual(f.calls.demand, []); assert.deepEqual(f.calls.salvage, []);
  assert.equal(f.runtime.capsuleers.get(f.actor), null);
  assert.deepEqual([...f.runtime.capsuleers.storage.entries("holds")], []);
  assert.equal(f.runtime.safeReturns.prepare(f.entity).success, true);
  assert.equal(available(), before + 125);
});

test("genuine native combat destruction still books one loss and one lost equipment receipt", { skip }, async t => {
  const f = await stockedMiner(t);
  const damage = require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(
    f.scene, null, f.entity, { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 },
    f.now + 7000,
  );
  assert.equal(damage.damageResult.success, true);
  assert.equal(damage.destroyResult.success, true);
  assert.equal(f.store.getStoredNativeHull(f.entity.itemID), null);
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 8000));
  await checkpoint(() => f.runtime.journeys.tick(f.space, f.flight, f.now + 9000));
  await settleLossBooking(f.runtime, f.state);
  assert.equal(f.state.metrics.shipLosses, 1);
  assert.equal(f.state.shipLossLog.length, 1);
  assert.equal(f.calls.demand.length, 1);
  assert.equal(f.calls.salvage.length, 1);
  assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).status, "lost");
  assert.equal(f.ledger.deployments.get(f.actor.corporationID).receipts.filter(r => r.kind === "lost").length, 1);
  assert.equal(f.calls.logs.filter(line => line.startsWith("[LivingFlightLoss]")).length, 1);
});

test("a journey respawns only surviving pilots with their damaged hulls and remaining ammunition", { skip }, async () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const store = require("../src/space/npc/nativeNpcStore");
  const npcService = require("../src/space/npc/npcService");
  const npcData = require("../src/space/npc/npcData");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_standard_caracal_v1");
  const profile = npcData.getNpcProfile(profileID);
  assert.ok(profile);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const homeSystem = 30000140, middleSystem = 30000142, targetSystem = 30001363;
  const home = worldData.getStationsForSystem(homeSystem)[0];
  const target = worldData.getStationsForSystem(targetSystem)[0];
  const scenes = [homeSystem, middleSystem, targetSystem].map(id => space.ensureScene(id));
  for (const scene of scenes) scene.broadcastAddBalls = () => {};
  const demands = [];
  // Corporation stock is deliberately ON here, and the genesis assertion below
  // is why. Two branches disagreed about this line and git merged them without a
  // conflict: one had switched the gate off so the respawn could be tested
  // without the supply layer in the way, the other added
  // `ensureCorporationStockGenesis(...).issued === 2`, which returns a flat zero
  // when the gate is off. The combination asserted that a disabled subsystem had
  // issued two hulls. The genesis check is the stricter of the two and it holds
  // with the shipped default, so it is the one that stays.
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseMaterializationsPerTick: 10 },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, getFlightCargo: () => [],
      registerReplacementLoss: event => { demands.push(event); return ["lost-wingmate"]; },
    },
  });
  let actors = ["pilot-a", "pilot-b"].map(actorID => world.actor(actorID, {
    ...governance, skillTier: "specialist", homeStationID: home.itemID,
    flightID: "patrol", role: "police", profileID, shipTypeID: profile.shipTypeID,
    currentSystemID: homeSystem, pilot: { characterID: actorID === "pilot-a" ? 990001 : 990002 },
    corporationID: 1000035, factionID: 500001,
  }));
  let flight = world.flight("patrol", actors, { family: "police", routeID: "home-route",
    currentSystemID: homeSystem, currentNodeIndex: 0, direction: 1, phase: "docked",
    entityIDs: [], materialized: false, nextTransitionAtMs: 1,
  });
  const now = 1800000000000;
  let { state } = world.installUniverse({ runtime, actors, flights: [flight] });
  runtime.machines.getCorporationStockLedger().clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2);
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "home-route", kind: "network",
    systemIDs: [homeSystem, middleSystem], endpointStationIDs: [home.itemID, worldData.getStationsForSystem(middleSystem)[0].itemID] }]);
  assert.equal(runtime.journeys.assign("patrol", { ownerID: "escort", kind: "escort",
    destination: { systemID: targetSystem, anchorID: target.itemID } }, now).success, true);
  assert.deepEqual(flight.missionJourney.systemIDs, [homeSystem, middleSystem, targetSystem]);
  await checkpoint(() => runtime.journeys.tick(space, flight, now));
  await checkpoint(() => runtime.journeys.tick(space, flight, flight.nextTransitionAtMs));
  assert.equal(flight.currentSystemID, middleSystem);
  const middle = scenes[1];
  middle.sessions.set(999999, {});
  await checkpoint(() => runtime.journeys.tick(space, flight, flight.nextTransitionAtMs));
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.entityIDs.length, 2);
  const survivor = middle.getEntityByID(actors[0].liveEntityID);
  assert.equal(survivor.npcPilotCharacterID, 990001);
  survivor.conditionState.armorDamage = 0.61;
  survivor.conditionState.damage = 0.2;
  survivor.capacitorChargeRatio = 0.37;
  const originalType = survivor.typeID;
  const charges = store.listNativeCargoForEntity(survivor.itemID).filter(c => c.moduleID);
  assert.ok(charges.length > 0, "probe carries loaded ammunition");
  const charge = { ...charges[0], quantity: 7 };
  store.upsertNativeCargo(charge, { transient: true });
  const expectedCargo = store.listNativeCargoForEntity(survivor.itemID).map(c => [c.typeID, c.quantity]).sort();
  const casualtyID = actors[1].liveEntityID;
  // The #257 destruction fence requires a committed combat outcome. Removing
  // a controller is dematerialization/cleanup and cannot prove a pilot died.
  const casualty = middle.getEntityByID(casualtyID);
  const destroyed = require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(
    middle, null, casualty, { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 }, now + 899000);
  assert.equal(destroyed.destroyResult.success, true);
  // Tackle keeps the surviving entity on this scene after the kill is booked.
  survivor.lockedTargets = new Map([[123456, {}]]);
  await checkpoint(() => runtime.journeys.tick(space, flight, now + 900000));
  await settleLossBooking(runtime, state);
  assert.equal(state.metrics.shipLosses, 1);
  assert.equal(demands.length, 1);
  assert.equal(middle.getEntityByID(survivor.itemID), survivor);
  assert.deepEqual(flight.missionJourney.casualties, [actors[1].actorID]);
  survivor.lockedTargets.clear();
  middle.sessions.clear();
  await checkpoint(() => runtime.journeys.tick(space, flight, now + 901000));
  assert.equal(flight.materialized, false);
  // Use the actual split-row store and the startup recovery function, including
  // clearing transient entity identities after reload.
  const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(stateStore.writeState(state).success, true);
  state = stateStore.readState();
  runtime._testing.setRuntimeStateForTest(state, now + 902000);
  runtime._testing.recoverLoadedState(state, now + 902000);
  flight = state.flights.patrol;
  actors = [state.actors["pilot-a"], state.actors["pilot-b"]];
  await checkpoint(() => runtime.journeys.tick(space, flight, flight.nextTransitionAtMs));
  assert.equal(flight.currentSystemID, targetSystem);
  scenes[2].sessions.set(999999, {});
  await checkpoint(() => runtime.journeys.tick(space, flight, flight.nextTransitionAtMs));
  assert.equal(flight.entityIDs.length, 1, JSON.stringify({ error: flight.lastError, journey: flight.missionJourney }));
  const returnedHull = scenes[2].getEntityByID(actors[0].liveEntityID);
  assert.equal(returnedHull.typeID, originalType);
  assert.equal(returnedHull.npcPilotCharacterID, 990001);
  assert.equal(returnedHull.conditionState.armorDamage, 0.61);
  assert.equal(returnedHull.conditionState.damage, 0.2);
  assert.equal(returnedHull.capacitorChargeRatio, 0.37);
  assert.deepEqual(store.listNativeCargoForEntity(returnedHull.itemID).map(c => [c.typeID, c.quantity]).sort(), expectedCargo);
  assert.equal(state.metrics.shipLosses, 1);
  assert.equal(demands.length, 1);
  runtime.machines.cleanupPhysicalFlight(flight);
  scenes[2].sessions.clear();
});

test("security response arrival requires the journey, and encounter completion orders a real return", { skip }, async () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime");
  const worldData = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_standard_caracal_v1");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const homeSystem = 30000140, middleSystem = 30000142, targetSystem = 30001363;
  const home = worldData.getStationsForSystem(homeSystem)[0];
  let adapters;
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space,
    // On for the same reason as the case above, and it buys more here: with the
    // gate off, the protection layer's `available` check short-circuits past
    // `canDepart`, so a responder with no hull in stock would still be
    // dispatched and this case would never notice.
    config: { livingUniverseMaterializationsPerTick: 10 },
    livingConflictRuntime: { ...require("../src/space/npc/ambientTraffic/livingConflictRuntime"),
      tick(_state, _now, value) { adapters = value; return { changed: false }; } },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false,
      actorCarriesFreight: () => false, getFlightCargo: () => [], registerSalvageOpportunity: () => {} },
  });
  const corporationID = Number(home.corporationID || home.ownerID);
  const factionID = Number(worldData.getSolarSystemByID(homeSystem).factionID);
  const buildActor = (id, flightID, role = "police") => world.actor(id, {
    ...governance, skillTier: "specialist", flightID, role, profileID,
    homeStationID: home.itemID, corporationID, factionID,
    shipTypeID: profile.shipTypeID, currentSystemID: homeSystem });
  const actor = buildActor("responder", "response");
  const wingmate = buildActor("wingmate", "response");
  const homeActor = buildActor("home-cover", "home-cover");
  const client = buildActor("client", "client", "hauler");
  const attacker = buildActor("attacker", "attacker", "pirate");
  const flight = world.flight("response", [actor, wingmate], {
    homeCorporationID: corporationID, operationalBaseStationID: home.itemID,
    family: "police", routeID: "patrol-corridor",
    currentSystemID: homeSystem, currentNodeIndex: 0, direction: 1, phase: "docked", entityIDs: [] });
  const now = 1800000000000;
  const encounter = { encounterID: "distress", phase: "active", targetSystemID: targetSystem,
    distressBeaconActive: true, defenderFlightID: "client", attackerFlightID: "attacker",
    endsAtMs: now + 1000000, attackerActorIDs: [], defenderActorIDs: [], victimActorIDs: [] };
  const homeFlight = world.flight("home-cover", [homeActor], { ...flight,
    flightID: "home-cover", actorIDs: [homeActor.actorID] });
  const clientFlight = world.flight("client", [client], { routeID: "patrol-corridor", currentSystemID: targetSystem });
  // The raiding flight works for another faction: police do not answer a call
  // against their own employer's ships, so a same-corporation raid is no test.
  const attackerFlight = world.flight("attacker", [attacker], { homeCorporationID: 1000127,
    currentSystemID: targetSystem, materialized: true });
  for (const other of [homeFlight, clientFlight, attackerFlight]) other.nextTransitionAtMs = now + 1e12;
  const { state } = world.installUniverse({ runtime,
    actors: [actor, wingmate, homeActor, client, attacker],
    flights: [flight, homeFlight, clientFlight, attackerFlight], encounters: { distress: encounter },
    corporateTerritories: { corporations: [{ corporationID, bases: [{ stationID: home.itemID,
      systemID: homeSystem, operatingSystemIDs: [homeSystem, middleSystem, targetSystem] }] }] } });
  runtime.machines.getCorporationStockLedger().clear();
  runtime.machines.ensureCorporationStockGenesis(state, now);
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "patrol-corridor", kind: "network",
    systemIDs: [homeSystem, middleSystem], endpointStationIDs: [home.itemID, worldData.getStationsForSystem(middleSystem)[0].itemID] }]);
  const roaming = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
  state.roamingConflict = roaming.createState({ createdAtMs: now });
  roaming.upsertTaskGroup(state.roamingConflict, { groupID: "patrol-group", memberFlightIDs: [flight.flightID],
    route: { routeID: "patrol-corridor", systemIDs: [homeSystem, middleSystem] } }, now);
  flight.roamingGroupID = "patrol-group";
  runtime.pass.dispatchConflict(space, now);
  const response = adapters.dispatchResponse(encounter, now);
  assert.equal(response.success, true, JSON.stringify(response));
  encounter.response = { ...response, status: "enroute" };
  assert.equal(flight.encounterID, "distress");
  assert.equal(response.trackedJourney, true);
  assert.equal(state.roamingConflict.groups["patrol-group"], undefined);
  const eta = response.arrivesAtMs;
  assert.equal(adapters.arriveResponse(encounter, eta + 999999).pending, true);
  assert.equal(flight.currentSystemID, homeSystem, "an elapsed ETA never relocates a flight");
  // Drive the production scheduler, including the encounter reservation. This
  // used to skip a response entirely because encounterID owned its timer.
  let tick = Math.max(now, flight.nextTransitionAtMs);
  for (let i = 0; i < 20 && flight.missionJourney.status !== "arrived"; i++) {
    await checkpoint(() => runtime.machines.runScheduledFlights(space, tick));
    tick = Math.max(tick + 1000, flight.nextTransitionAtMs);
  }
  assert.equal(flight.missionJourney.status, "arrived");
  assert.equal(flight.currentSystemID, targetSystem);
  assert.equal(adapters.arriveResponse(encounter, tick).success, true);
  encounter.response.status = "arrived";
  await checkpoint(() => adapters.finalizeEncounter(encounter, [], tick));
  assert.equal(flight.currentSystemID, targetSystem);
  assert.equal(flight.encounterID, null);
  assert.equal(flight.missionJourney.pending.returning, true);
  for (let i = 0; i < 20 && flight.missionJourney; i++) {
    runtime.machines.runScheduledFlights(space, tick);
    tick = Math.max(tick + 1000, flight.nextTransitionAtMs);
  }
  assert.equal(flight.missionJourney, null);
  assert.equal(flight.currentSystemID, homeSystem);
  assert.equal(flight.currentNodeIndex, 0);
  assert.equal(flight.roamingGroupID, undefined);
  assert.equal(state.roamingConflict.groups["patrol-group"], undefined,
    "a returning patrol does not restart the retired static route assignment");
});
