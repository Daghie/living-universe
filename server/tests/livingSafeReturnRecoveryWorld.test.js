"use strict";

require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const world = require("./helpers/livingWorld");
const { finishPendingSave, waitForSave } = require("./helpers/finishPending");
const checkpoint = action => finishPendingSave(() => { action(); }, {
  pendingErrors: ["CAPSULEER_DESTRUCTION_INTAKE_PENDING", "CAPSULEER_TASK_HOLD_PENDING",
    "CAPSULEER_CONFLICT_OUTCOME_CHECKPOINT_PENDING"],
  // A refused recovery write is acknowledged by the worker between owner passes.
  tables: ["npcRuntimeState", "capsuleerRecoveryState"],
});

let probeEpoch=7000;
async function stockedMiner(t, options = {}) {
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
  const belt = worldData.getAsteroidBeltsForSystem(homeSystem)[0];
  assert.ok(home); assert.ok(belt);
  const route = { routeID: "miner-home", kind: "duty", systemID: homeSystem,
    systemIDs: [homeSystem], stationID: home.itemID, station: home,
    dutyAnchorID: belt.itemID, dutyAnchor: belt, resourceFamily: "ore" };
  const scene = space.ensureScene(homeSystem);
  scene.broadcastAddBalls = () => {};
  const calls = { demand: [], salvage: [], logs: [], warnings: [] };
  const makeRuntime = () => createLivingUniverseRuntime({ spaceRuntime: space,
    config: { livingUniverseMaterializationsPerTick: 10 },
    log: { info: line => calls.logs.push(line), warn: line => {
      calls.warnings.push(line);
      assert.ok(options.allowWarning?.test(line), line);
    }, debug() {} },
    livingEconomyRuntime: {
      actorCarriesFreight: () => false, isFlightCargoHull: () => false, getFlightCargo: () => [],
      shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
      shouldHoldMiningFlight: () => false,
      registerReplacementLoss: event => { calls.demand.push(event); return ["miner-replacement"]; },
      registerSalvageOpportunity: event => calls.salvage.push(event),
    },
  });
  const runtime = makeRuntime();
  const actor = world.actor("miner-pilot", { ...governance, skillTier: "specialist",
    homeStationID: home.itemID, flightID: "miner-probe", role: "miner", profileID,
    shipTypeID: profile.shipTypeID, currentSystemID: homeSystem,
    pilot: { characterID: 990001 }, corporationID: 1000035, factionID: 500001 });
  const flight = world.flight("miner-probe", [actor], { routeID: "miner-home",
    spawnGroupID: require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").LIVING_UNIVERSE_GROUPS.minerStandard,
    homeStationID: home.itemID, homeSystemID: homeSystem,
    roleWorkContracts: require("../src/space/npc/ambientTraffic/livingRoleWorkContracts")
      .buildFlightDeclarations(["miner"], route, { hostingFamily: "miner" }),
    currentSystemID: homeSystem, currentNodeIndex: 0, direction: 1, phase: "docked",
    materialized: false, entityIDs: [], nextTransitionAtMs: 1 });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight], createdAtMs: ++probeEpoch });
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 1);
  assert.equal(actor.doctrineID, actor.miningFits.ore.doctrineID,
    "start in the current ore fit so recovery tests its own departure fences");
  runtime._testing.setRouteDefinitionsForTest([route]);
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
    assert.deepEqual((flight.missionJourney || flight.lastMissionJourney).casualties, []);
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
    state, token, now, noLoss, virtualized, modules, route,
    restart() {
      const fresh = makeRuntime(); fresh._testing.setRuntimeStateForTest(state, now);
      fresh._testing.setRouteDefinitionsForTest([route]);
      return fresh;
    } };
}




function oreCargo(f, quantity=125) {
 const ore=require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar",{includeSuggestions:false}).match;
 assert.ok(ore);
 const before=Number(f.ledger.deployments.get(f.actor.corporationID).bases[f.actor.homeStationID]?.[ore.typeID]||0);
 const allocated=f.store.allocateCargoID({transient:true});assert.equal(allocated.success,true);
 assert.equal(f.store.upsertNativeCargo({cargoID:allocated.data,entityID:f.entity.itemID,typeID:ore.typeID,quantity,flagID:5,moduleID:0,transient:true}).success,true);
 f.oreTypeID = ore.typeID;
 return ()=>Number(f.ledger.deployments.get(f.actor.corporationID).bases[f.actor.homeStationID]?.[ore.typeID]||0)-before;
}
function cleanOriginal(t,f) {
 t.after(()=>{
  f.scene.removeDynamicEntity(f.entity.itemID,{capsuleerRemoval:"handoff",persistSpaceState:false});
  f.store.removeNativeEntityCascade(f.entity.itemID,{capsuleerRemoval:"handoff"});
  require("../src/space/npc/npcRegistry").unregisterController(f.entity.itemID);
  require("../src/_secondary/capsuleerRecovery/nativeOwners").forget(f.entity.itemID);
 });
}

async function flyAgain(f, runtime = f.runtime, now = f.now + 600000, ordinaryDuty = false) {
  const pilotID = f.actor.pilot.characterID, token = f.actor.stockReservationID, generation = f.actor.stockGeneration;
  const fit = structuredClone(f.ledger.deployments.getIssue(f.actor.corporationID, token));
  const bases = structuredClone(f.ledger.deployments.get(f.actor.corporationID).bases);
  if (f.actor.shipEquipment && !f.actor.shipEquipment.rearmed) {
    const { normalizeItems } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
    const remaining = normalizeItems(require("../src/space/npc/ambientTraffic/livingDeploymentCondition").remainingItems(f.actor));
    assert.deepEqual(remaining, fit.items, "the returning fit needs no replacement hull, module, charge or drone");
    // Ordinary departure records this existing rearm receipt even when the
    // complete surviving fit consumes zero stock (livingDeploymentSupply).
    (fit.recoveries ||= {})[f.actor.shipEquipment.snapshotID] = JSON.stringify([f.actor.homeStationID, remaining]);
    // That rearm writes exactly one new receipt, and the operation names the
    // latest receipt: the serial moves by one, never more.
    const last = /^(LDS-.+-)(\d+)$/.exec(String(fit.receiptID || ""));
    assert.ok(last, "the issued fit carries its latest receipt: " + fit.receiptID);
    fit.receiptID = last[1] + (Number(last[2]) + 1);
  }
  assert.equal(runtime.safeReturns.blocked(f.actor), false);
  assert.equal(runtime.machines.shouldHoldFlightAwaitingStock(f.flight, now), false);
  if (ordinaryDuty) {
    // The loss keeps its manufacturing-demand link; an unrelated new mission
    // cannot steal that flight. Its supplied pilot resumes ordinary duty.
    for (let i = 0; i < 64 && !f.actor.liveEntityID; i++) {
      const atMs = now + i * 61000;
      await checkpoint(() => runtime.pass.runCapsuleers(f.space, atMs));
      await checkpoint(() => runtime.machines.tickVirtual(f.space, f.route, f.flight, atMs));
    }
  } else {
    const assigned = runtime.journeys.assign(f.flight.flightID, { ownerID: "recovered-work", kind: "mining",
      destination: { systemID: f.scene.systemID, anchorID: f.actor.homeStationID } }, now);
    assert.equal(assigned.success, true, assigned.errorMsg);
    await checkpoint(() => runtime.journeys.tick(f.space, f.flight, now));
    await checkpoint(() => runtime.journeys.tick(f.space, f.flight, now + 5000));
  }
  const ship = f.scene.getEntityByID(f.actor.liveEntityID);
  assert.ok(ship, "ordinary progression must put the pilot back in space: " + JSON.stringify({
    phase: f.flight.phase, reason: f.flight.lastTransitionReason, error: f.flight.lastError,
    detached: f.actor.capsuleerDetached, due: f.flight.nextTransitionAtMs, now }));
  assert.notEqual(ship.capsuleerProjectionID, f.entity.capsuleerProjectionID);
  assert.equal(ship.typeID, f.actor.shipTypeID);
  assert.equal(ship.npcProfileID, f.actor.profileID);
  assert.deepEqual(f.store.listNativeModulesForEntity(ship.itemID)
    .map(module => [module.flagID, module.typeID]).sort(), f.modules);
  assert.equal(f.actor.pilot.characterID, pilotID);
  assert.equal(f.actor.stockReservationID, token); assert.equal(f.actor.stockGeneration, generation);
  assert.deepEqual(f.ledger.deployments.getIssue(f.actor.corporationID, token), fit, "flight reuses the issued fit with only the exact departure receipt");
  assert.deepEqual(f.ledger.deployments.get(f.actor.corporationID).bases, bases, "departure consumes no extra fit or cargo stock");
  return ship;
}

for (const boundary of ["first write", "credit", "population fence", "native removal", "index read", "partial index read"]) {
  test(`${boundary} failure clears through ordinary owner passes and the pilot flies with exact cargo/fit conservation`, { skip }, async t => {
    const f = await stockedMiner(t); cleanOriginal(t, f);
    const available = oreCargo(f), condition = structuredClone(f.entity.conditionState);
    const originalFit = structuredClone(f.ledger.deployments.getIssue(f.actor.corporationID, f.token));
    const generation = f.actor.stockGeneration, pilotID = f.actor.pilot.characterID;
    let fault, runtime = f.runtime;
    if (boundary === "first write") {
      const storage = runtime.capsuleers.storage, put = storage.put;
      fault = t.mock.method(storage, "put", function(group, ...args) {
        if (group === "returns") throw Error("INVARIANT_FIRST_WRITE");
        return put.call(this, group, ...args);
      });
    } else if (boundary === "credit") {
      fault = t.mock.method(f.ledger.deployments, "safeReturnIssuedFit", () => { throw Error("INVARIANT_CREDIT"); });
    } else if (boundary === "native removal") {
      const database = require("../src/gameStore"), flush = database.flushTableSync;
      fault = t.mock.method(database, "flushTableSync", function(table, ...args) {
        return table === "npcCargo" ? { success: false, errorMsg: "INVARIANT_NATIVE_REMOVAL" } : flush.call(this, table, ...args);
      });
    } else {
      fault = t.mock.method(require("../src/space/npc/ambientTraffic/livingUniverseState"), "flushDurably",
        () => ({ success: false, errorMsg: "INVARIANT_POPULATION_FENCE" }));
    }
    assert.equal(runtime.safeReturns.prepare(f.entity, { nowMs: f.now + 7000 }).success, false);
    assert.equal(runtime.safeReturns.blocked(f.actor), true);
    const frozen = runtime.safeReturns.lookup(f.entity);
    assert.equal(frozen.phase, "prepared");
    assert.equal(frozen.shipCondition.armorDamage, condition.armorDamage);
    assert.equal(available(), ["first write", "credit"].includes(boundary) ? 0 : 125);
    fault.mock.restore();
    if (boundary.includes("index read")) {
      runtime = f.restart();
      const storage = runtime.capsuleers.storage, entries = storage.entries;
      fault = t.mock.method(storage, "entries", function*(group) {
        if (group !== "returns") { yield* entries.call(this, group); return; }
        if (boundary === "partial index read") {
          // Yield an unrelated first row; the saved pilot must not disappear
          // from the published index when the remaining read fails.
          yield ["unrelated", { ...frozen, id: "unrelated", actorID: "other", phase: "complete" }];
        }
        throw Error("INVARIANT_INDEX_READ");
      });
      assert.throws(() => runtime.pass.runCapsuleers(f.space, f.now + 8000), /INVARIANT_INDEX_READ/);
      assert.throws(() => runtime.safeReturns.blocked(f.actor), /INVARIANT_INDEX_READ/);
      fault.mock.restore();
    }
    for (let i = 0; i < 8 && runtime.safeReturns.blocked(f.actor); i++)
      await checkpoint(() => runtime.pass.runCapsuleers(f.space, f.now + 9000 + i * 61000));
    assert.equal(runtime.safeReturns.blocked(f.actor), false);
    assert.equal(runtime.safeReturns.lookup(f.entity).phase, "complete");
    assert.equal(available(), 125);
    assert.equal(f.actor.stockReservationID, f.token); assert.equal(f.actor.stockGeneration, generation);
    assert.equal(f.actor.pilot.characterID, pilotID);
    assert.deepEqual(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).items, originalFit.items);
    assert.equal(f.actor.shipCondition.armorDamage, condition.armorDamage);
    assert.deepEqual(f.actor.shipEquipment.modules.map(m => [m.flagID, m.typeID]).sort(), f.modules);
    assert.equal(f.scene.getEntityByID(f.entity.itemID), null); assert.equal(f.store.getStoredNativeHull(f.entity.itemID), null);
    f.noLoss();
    const ship = await flyAgain(f, runtime);
    assert.equal(ship.conditionState.armorDamage, condition.armorDamage);
    assert.deepEqual(f.store.listNativeModulesForEntity(ship.itemID).map(m => [m.flagID, m.typeID]).sort(), f.modules);
    assert.equal(f.store.listNativeCargoForEntity(ship.itemID).filter(row => !row.moduleID && row.flagID !== 87).length, 0);
    assert.equal(available(), 125);
    console.log("RETURN_RECOVERY_INVARIANT=" + JSON.stringify({ boundary, returnedCargo: available(),
      issueToken: f.token, generation, losses: f.state.metrics.shipLosses, flying: Boolean(ship) }));
  });
}

for (const delayedLoss of [false, true]) {
test("a pre-fix uncredited return yields to combat loss" + (delayedLoss ? " while its fit settlement retries" : "") + " and ordinary clone recovery flies again", { skip }, async t => {
  // The diagnostic format names the same two expected refusal paths precisely.
  const f = await stockedMiner(t, { allowWarning: new RegExp("^\\[CapsuleerRecovery\\] miner-pilot faction=500001 corporation=1000035 " +
    "phase=(?:settling blocker=CAPSULEER_LOSS_SETTLEMENT_PENDING|boarding blocker=CAPSULEER_NATIVE_DESTRUCTION_PENDING) " +
    "home=[1-9]\\d* waitingMs=\\d+$") });
  cleanOriginal(t, f); const available = oreCargo(f);
  t.mock.method(f.scene, "getCurrentSimTimeMs", () => f.now + 8000);
  const generation = f.actor.stockGeneration || 0, pilotID = f.actor.pilot.characterID;
  const storage = f.runtime.capsuleers.storage, put = storage.put;
  const fault = t.mock.method(storage, "put", function(group, ...args) {
    if (group === "returns") throw Error("PRE_FIX_FIRST_WRITE");
    return put.call(this, group, ...args);
  });
  assert.equal(f.runtime.safeReturns.prepare(f.entity, { nowMs: f.now + 7000 }).success, false);
  fault.mock.restore();
  const lossFault = delayedLoss ? t.mock.method(f.ledger.deployments, "lose", () => ({ success: false,
    errorMsg: "INVARIANT_LOSS_SETTLEMENT" })) : null;
  // Reconstruct only the old incoming predicate. Real damage, destruction,
  // wreck custody, loss settlement and ordinary recovery remain production.
  const oldPredicate = t.mock.method(f.runtime.capsuleerOutcomes, "safeReturnPending", () => false);
  const damage = require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(f.scene, null, f.entity,
    { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 }, f.now + 8000);
  oldPredicate.mock.restore();
  assert.equal(damage.destroyResult.success, true);
  const outcome = f.runtime.capsuleerOutcomes.get(f.entity.itemID);
  assert.ok(outcome); const lossID = outcome.id;
  const drops = damage.destroyResult.data.lootOutcome.items.find(item => item.typeID === f.oreTypeID && item.flag === 5);
  assert.equal(drops.qtyDropped + drops.qtyDestroyed, 125, "cargo is wholly wreck/destroyed custody");
  const wreckID = damage.destroyResult.data.wreck.wreckID;
  const wreckCargo = () => f.store.listNativeWreckItemsForWreck(wreckID);
  const originalWreck = structuredClone(wreckCargo());
  if (delayedLoss) {
    assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).status, "issued");
    assert.equal(f.runtime.capsuleerOutcomes.get(f.entity.itemID).phase, "confirmed");
    // Ordinary return work precedes loss recovery. It must yield cargo to the
    // confirmed wreck immediately, without waiting for the refused stock write.
    for (let i = 0; i < 3; i++) await checkpoint(() => f.runtime.pass.runCapsuleers(f.space, f.now + 9000 + i * 1000));
    assert.equal(f.runtime.capsuleerOutcomes.get(f.entity.itemID).phase, "complete");
    assert.equal(available(), 0);
    assert.equal(f.runtime.safeReturns.blocked(f.actor), false);
    assert.equal(f.runtime.capsuleers.get(f.actor).phase, "settling");
    assert.equal(f.actor.stockGeneration || 0, generation);
    assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).status, "issued");
    assert.deepEqual(wreckCargo(), originalWreck);
    lossFault.mock.restore();
  }
  for (let i = 0; i < 12; i++) await checkpoint(() => f.runtime.pass.runCapsuleers(f.space, f.now + 9000 + i * 61000));
  const row = [...storage.entries("returns")].find(([, r]) => r.worldCreatedAtMs === f.state.createdAtMs)[1];
  assert.equal(row.phase, "complete"); assert.equal(row.resolution, "combat-loss"); assert.equal(row.lossID, lossID);
  assert.equal(f.runtime.safeReturns.blocked(f.actor), false);
  assert.equal(available(), 0, "no frozen wreck cargo is credited home");
  assert.deepEqual(wreckCargo(), originalWreck, "reconciliation never loots or removes wreck inventory");
  assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.token).status, "lost");
  assert.equal(f.state.metrics.shipLosses, 1); assert.equal(f.actor.losses, 1);
  assert.equal(f.actor.stockGeneration, generation + 1); assert.equal(f.actor.pilot.characterID, pilotID);
  assert.equal(f.runtime.capsuleers.get(f.actor).phase, "complete");
  assert.notEqual(f.actor.stockReservationID, f.token, "normal finite spare stock supplies the replacement");
  assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, f.actor.stockReservationID).status, "issued");
  // The existing mining-task/group policy waits one hour after a casualty.
  // Advance its ordinary owner passes through that deadline; do not release
  // the hold or reattach the returned clone directly from the test.
  for (let i = 0; i < 8; i++) await checkpoint(() => f.runtime.pass.runCapsuleers(f.space, f.now + 4000000 + i * 61000));
  assert.equal(f.flight.capsuleerGroupRecovery, undefined);
  assert.equal(f.flight.capsuleerTaskHold, undefined);
  const oldLostFit = structuredClone(f.ledger.deployments.getIssue(f.actor.corporationID, f.token));
  await flyAgain(f, f.runtime, f.now + 4500000, true);
  assert.deepEqual(f.ledger.deployments.getIssue(f.actor.corporationID, f.token), oldLostFit);
  assert.deepEqual(f.flight.replacementDemandIDs, ["miner-replacement"]);
  assert.equal(f.calls.demand.length, 1); assert.equal(f.calls.salvage.length, 1);
  assert.equal(available(), 0); assert.deepEqual(wreckCargo(), originalWreck);
  console.log("RETURN_COMBAT_RECONCILIATION=" + JSON.stringify({ phase: row.phase, lossID, returnedCargo: available(),
    wreckCargoUnits: drops.qtyDropped, destroyedCargoUnits: drops.qtyDestroyed, losses: f.actor.losses, flying: true }));
});
}

for(const missing of ["scene", "native", "both"]){
 test("pending return completes when original "+missing+" custody has disappeared",{skip},async t=>{
  const f=await stockedMiner(t);cleanOriginal(t,f);const available=oreCargo(f);
  const flush=t.mock.method(require("../src/space/npc/ambientTraffic/livingUniverseState"),"flushDurably",()=>({success:false,errorMsg:"REVIEW_POPULATION_REFUSED"}));
  const returned=f.runtime.safeReturns.prepare(f.entity,{nowMs:f.now+7000});flush.mock.restore();assert.equal(returned.success,false);
  assert.equal(f.runtime.safeReturns.blocked(f.actor),true);assert.equal(available(),125);
  if(missing==="scene"||missing==="both")assert.equal(f.scene.removeDynamicEntity(f.entity.itemID,{capsuleerRemoval:"handoff",persistSpaceState:false}).success,true);
  if(missing==="native"||missing==="both")assert.equal(f.store.removeNativeEntityCascade(f.entity.itemID,{capsuleerRemoval:"handoff"}).success,true);
  let at=f.now+9000;
  const result=await finishPendingSave(() => f.runtime.safeReturns.tick(at+=1000,{limit:1,budgetMs:100}),
   {accept: result => result.pending === 0, label: "missing-custody return"});
  console.log("REVIEW_MISSING_CUSTODY="+JSON.stringify({missing,result,available:available(),blocked:f.runtime.safeReturns.blocked(f.actor),actorState:f.actor.state}));
  assert.deepEqual(result,{visited:1,completed:1,pending:0});assert.equal(f.runtime.safeReturns.blocked(f.actor),false);
  assert.equal(f.actor.state,"docked");assert.equal(available(),125);assert.equal(f.store.getStoredNativeHull(f.entity.itemID),null);
  assert.equal(f.scene.getEntityByID(f.entity.itemID),null);f.noLoss();
 });
}
test("a persisted pending return excludes subsequent incoming lethal combat and completes",{skip},async t=>{
 const f=await stockedMiner(t);cleanOriginal(t,f);const available=oreCargo(f);
 const flush=t.mock.method(require("../src/space/npc/ambientTraffic/livingUniverseState"),"flushDurably",()=>({success:false,errorMsg:"REVIEW_POPULATION_REFUSED"}));
 assert.equal(f.runtime.safeReturns.prepare(f.entity,{nowMs:f.now+7000}).success,false);flush.mock.restore();
 const damage=require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(f.scene,null,f.entity,{em:100000000,thermal:100000000,kinetic:100000000,explosive:100000000},f.now+8000);
 console.log("REVIEW_PERSISTED_RETURN_COMBAT="+JSON.stringify({destroyResult:damage.destroyResult,damageSuccess:damage.damageResult?.success}));
 assert.equal(damage.destroyResult.success,false);assert.equal(damage.destroyResult.errorMsg,"CAPSULEER_SAFE_RETURN_PENDING");
 let at=f.now+9000;
 assert.deepEqual(await finishPendingSave(() => f.runtime.safeReturns.tick(at+=1000,{limit:1,budgetMs:100}),
  {accept: result => result.pending === 0, label: "persisted safe return"}),{visited:1,completed:1,pending:0});
 assert.equal(available(),125);f.noLoss();
});
test("a refused initial return write cannot leave a permanent pilot hold after combat",{skip},async t=>{
 const f=await stockedMiner(t, { allowWarning: new RegExp("^\\[CapsuleerRecovery\\] miner-pilot faction=500001 corporation=1000035 " +
   "phase=boarding blocker=CAPSULEER_NATIVE_DESTRUCTION_PENDING home=[1-9]\\d* waitingMs=\\d+$") });
 cleanOriginal(t,f);const available=oreCargo(f),storage=f.runtime.capsuleers.storage;
 const original=storage.put;let failed=false;
 const write=t.mock.method(storage,"put",function(group,id,row){if(group==="returns"&&!failed){failed=true;throw Error("REVIEW_RETURN_WRITE_REFUSED");}return original.call(this,group,id,row);});
 const returned=f.runtime.safeReturns.prepare(f.entity,{nowMs:f.now+7000});write.mock.restore();
 assert.equal(returned.success,false);assert.equal(returned.errorMsg,"REVIEW_RETURN_WRITE_REFUSED");assert.equal(f.runtime.safeReturns.lookup(f.entity).phase,"prepared");
 const before={blocked:f.runtime.safeReturns.blocked(f.actor),quiesced:!!f.entity.capsuleerSafeReturnID,credited:available()};
 const damage=require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(f.scene,null,f.entity,{em:100000000,thermal:100000000,kinetic:100000000,explosive:100000000},f.now+8000);
 assert.equal(damage.destroyResult.success, false);
 assert.equal(damage.destroyResult.errorMsg, "CAPSULEER_SAFE_RETURN_PENDING");
 const visits=[];
 for(let i=0;i<8;i++){
  const now=f.now+9000+i*61000;
  await checkpoint(() => f.runtime.pass.runCapsuleers(f.space,now));
  visits.push({blocked:f.runtime.safeReturns.blocked(f.actor), state:f.actor.state});
 }
 const row=[...storage.entries("returns")].find(([,r])=>r.worldCreatedAtMs===f.state.createdAtMs)?.[1];
 const result={returned,before,damageSuccess:damage.damageResult?.success,destroyResult:damage.destroyResult,
  visits,phase:row?.phase,actorState:f.actor.state,recovery:f.runtime.capsuleers.get(f.actor),blocked:f.runtime.safeReturns.blocked(f.actor),
  oldIssue:f.ledger.deployments.getIssue(f.actor.corporationID,f.token).status,credited:available(),nativeHull:!!f.store.getStoredNativeHull(f.entity.itemID),shipLosses:f.state.metrics.shipLosses,warnings:f.calls.warnings};
 console.log("REVIEW_RETURN_WRITE_COMBAT="+JSON.stringify(result));
 assert.equal(result.blocked,false,"after the write refusal clears, the return must finish or yield to the recorded combat loss");
 assert.equal(result.phase, "complete"); assert.equal(available(),125); f.noLoss();
 await flyAgain(f);
});
