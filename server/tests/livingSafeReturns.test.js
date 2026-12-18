"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const native = require("../src/space/npc/nativeNpcStore");
const owners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
const registry = require("../src/space/npc/npcRegistry");
const npc = require("../src/space/npc/npcService");
const nativeService = require("../src/space/npc/nativeNpcService");
const space = require("../src/space/runtime");
const sceneEntities = require("../src/space/runtime/scene/dynamicEntities");
const { createLivingSafeReturns } = require("../src/space/npc/ambientTraffic/livingSafeReturns");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const employer = require("../src/services/corporation/empireEmployers").EMPLOYERS[0];
const copy = value => value == null ? value : structuredClone(value);
let sequence = 980060000000;

function fixture(t, failure = "", freight = false) {
  const entityID = ++sequence;
  let cache = new Map(), disk = new Map(), rows = {}, rowDisk = {}, failed = false, actorDisk, pending = false;
  let actor = { actorID: "a", flightID: "f", corporationID: employer.corporationID, factionID: employer.factionID,
    homeStationID: 20, homeSystemID: 30000140, currentSystemID: 30000142, liveEntityID: entityID,
    shipTypeID: 50, profileID: "kept", doctrineID: "same-fit", role: "miner", pilot: { characterID: 444 },
    stockReservationID: "fit", stockGeneration: 2, stockDrawn: true, losses: 3, replacementCount: 3,
    miningHold: { ore: [{ typeID: 1230, quantity: 125 }], volumeM3: 12.5 },
    droneBay: [{ typeID: 53, quantity: 2 }], remainingDroneBay: [{ typeID: 53, quantity: 2 }] };
  let others = {};
  let flight = { flightID: "f", actorIDs: ["a"], entityIDs: [entityID], leadEntityID: entityID, materialized: true,
    miningManifest: { ore: [{ typeID: 1230, quantity: 125 }], totalVolumeM3: 12.5 } };
  actorDisk = copy(actor); let flightDisk = copy(flight), live = true;
  const entity = { itemID: entityID, entityID, typeID: 50, kind: "ship", nativeNpc: true, systemID: actor.currentSystemID,
    conditionState: { damage: 0.2, armorDamage: 0.3 }, livingUniverseActorID: "a", livingUniverseFlightID: "f",
    capsuleerIssueToken: "fit", capsuleerStockGeneration: 2 };
  assert.equal(native.upsertNativeEntity(entity).success, true);
  const controller = { entityID, systemID: entity.systemID, runtimeKind: "native", operatorKind: "livingUniverse", entityType: "npc" };
  assert.equal(native.upsertNativeController(controller).success, true); registry.registerController(controller);
  assert.equal(native.upsertNativeModule({ moduleID: entityID + 100000000, entityID, typeID: 51, flagID: 27,
    moduleState: { damage: 0.15, online: true } }).success, true);
  for (const row of [{ cargoID: entityID + 200000000, moduleID: 0, flagID: 5, typeID: 1230, quantity: 125 },
    { cargoID: entityID + 200000001, moduleID: entityID + 100000000, flagID: 27, typeID: 52, quantity: 7 },
    { cargoID: entityID + 200000002, moduleID: 0, flagID: 87, typeID: 53, quantity: 2 }])
    assert.equal(native.upsertNativeCargo({ ...row, entityID }).success, true);
  const scene = { systemID: entity.systemID, sceneKey: `solarSystem:${entity.systemID}`, sceneKind: "solarSystem",
    getEntityByID: id => live && Number(id) === entityID ? entity : null,
    getCurrentSimTimeMs: () => 100, ensurePublicGridComposition() {} };
  // The scene methods unregisterDynamicEntity calls. Upstream's retail-Destiny scene replaced the public-grid and
  // bubble calls with the Ball's Grid bubble (isGlobalBall, removeBallFromGridBubbles) and defers a removal made
  // inside Evolve (deferRemovalWhileEvolving); this scene is between ticks, so a removal is the real one.
  Object.assign(scene, { dynamicEntities: new Map([[entityID, entity]]),
    positionAuthority: { unregisterEntity() {} }, clearAllTargetingForEntity() {},
    deferRemovalWhileEvolving: () => false, isGlobalBall: () => false, removeBallFromGridBubbles() {},
    unindexDynamicEntityExpiry() {}, unindexCommandBurstExpiry() {}, broadcastRemoveBall() {}, ...sceneEntities });
  scene.sceneDescriptor = { sceneKind: "solarSystem", sceneKey: scene.sceneKey, locationID: entity.systemID, solarSystemID: entity.systemID };
  t.mock.method(space, "ensureScene", () => scene);
  t.mock.method(space, "getSceneByDescriptor", () => scene);
  t.mock.method(space, "getSceneForSession", () => scene);
  t.mock.method(space, "getActiveShipEntityForSession", () => ({ position: { x: 0, y: 0, z: 0 } }));
  t.mock.method(space, "findSceneContainingDynamicEntity", () => live ? scene : null);
  t.mock.method(space, "removeDynamicEntity", (_system, id, options) => {
    const result = scene.removeDynamicEntity(id, options); if (result.success) live = false; return result;
  });
  const hit = kind => { if (failure === kind && !failed) { failed = true; throw Error("INJECTED_" + kind); } };
  const poolPorts = {
    read: id => {
      if (cache.has(id)) return copy(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
    },
    write: (id, row) => { if (row?.safeReturn) hit("stock-write"); cache.set(id, copy(row)); return true; },
    remove: id => { cache.delete(id); return true; }, authorize: () => true, isMiningOre: () => true,
    flush: () => { if ([...cache.values()].some(row => row?.safeReturn)) hit("stock-flush");
      disk = new Map([...cache].map(([key, row]) => [key, copy(row)]));
      if ([...cache.values()].some(row => row?.safeReturn)) hit("stock-reply"); },
  };
  let pool = createFactionResources(poolPorts);
  const fit = { corporationID: employer.corporationID, stationID: 10, token: "fit", actorID: "a", shipTypeID: 50,
    items: [{ typeID: 50, quantity: 1 }, { typeID: 51, quantity: 1 }, { typeID: 52, quantity: 10 },
      { typeID: 53, quantity: 2 }] };
  pool.credit({ ...fit, token: "seed" }); pool.reserve(fit); pool.issue(fit);
  let freightRow = null, freightComplete = false;
  if (freight) {
    const original = { corporationID: employer.corporationID, stationID: 10, destinationStationID: 30,
      token: "job", items: [{ typeID: 1230, quantity: 125 }] };
    pool.credit({ ...original, token: "cargo-seed" }); pool.transfer(original);
    freightRow = { ...original, originalItems: original.items, portionID: "job:a:fit", jobID: "job", actorID: "a", factionLogistics: true };
  }
  const storage = {
    get: (c, id) => copy(rows[c]?.[id] || null), entries: c => Object.entries(rows[c] || {}),
    put(c, id, row) { if (row.phase === "prepared") hit("prepare-write"); (rows[c] ||= {})[id] = copy(row);
      if (row.phase === "prepared") hit("prepare-flush"); else hit("complete-flush");
      rowDisk = copy(rows); return copy(row); },
  };
  const ports = { storage, state: () => ({ createdAtMs: 100, actors: { ...others, a: actor }, flights: { f: flight } }), native,
    ledger: () => ({ factionResources: pool, deployments: {
      getIssue: (corporationID, token) => pool.getOperation(corporationID, token),
      safeReturnIssuedFit: details => pool.safeReturnIssuedFit(details),
    } }), home: () => ({ stationID: 20, systemID: 30000140 }), pending: () => pending,
    entity: () => null, releaseBudget() {}, markActor() {}, markFlight() {},
    settleMiningCargo: row => require("../src/services/mining/miningNpcOperations").settleSafeReturnCargo(row),
    economy: () => ({ describeSafeReturnCargo: () => freightRow,
      completeSafeReturnCargo: () => { freightComplete = true; return true; } }),
    checkpoint() { hit("population"); actorDisk = copy(actor); flightDisk = copy(flight); return true; },
    removeProjection: () => {
      if (!scene.dynamicEntities.has(entityID)) return true;
      const result = scene.removeDynamicEntity(entityID, { capsuleerRemoval: "handoff", persistSpaceState: false });
      if (result.success) live = false; return result.success;
    },
  };
  let returns = createLivingSafeReturns(ports);
  const register = () => owners.register(entity, { safeReturn: (...args) => returns.prepare(...args),
    safeReturnPending: () => Boolean(returns.lookup(entity)), lookup: () => null });
  register();
  t.after(() => { owners.forget(entityID); registry.unregisterController(entityID);
    native.removeNativeEntityCascade(entityID, { capsuleerRemoval: "handoff" }); });
  return { entity, controller, scene, storage, fit, get actor() { return actor; }, get flight() { return flight; },
    get pool() { return pool; }, get rows() { return rows; }, get returns() { return returns; }, get live() { return live; },
    get freightComplete() { return freightComplete; }, pending: value => { pending = value; },
    settleFreight() {
      pool.settleTransferPortion({ ...freightRow, disposition: "delivered", arrivedStationID: 30, nowMs: 50 });
      freightRow.settled = true;
    },
    addCompanion() {
      const other = others.b = { ...copy(actor), actorID: "b", liveEntityID: entityID + 10,
        miningHold: { ore: [{ typeID: 1230, quantity: 25 }], volumeM3: 2.5 } };
      flight.actorIDs.push("b"); flight.entityIDs.push(other.liveEntityID); return other;
    },
    restart() { cache = new Map([...disk].map(([key, row]) => [key, copy(row)])); rows = copy(rowDisk);
      actor = copy(actorDisk); flight = copy(flightDisk); pool = createFactionResources(poolPorts);
      returns = createLivingSafeReturns(ports); register(); },
  };
}

function conserved(f) {
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
  assert.equal(f.pool.available(employer.factionID, 50), 0);
  const issue = f.pool.getOperation(employer.corporationID, "fit");
  assert.equal(issue.status, "issued"); assert.equal(issue.heldStationID, 20); assert.deepEqual(issue.items, f.fit.items);
  assert.equal(f.actor.stockReservationID, "fit"); assert.equal(f.actor.stockGeneration, 2); assert.equal(f.actor.stockDrawn, true);
  assert.equal(f.actor.shipTypeID, 50); assert.equal(f.actor.profileID, "kept"); assert.equal(f.actor.doctrineID, "same-fit");
  assert.equal(f.actor.pilot.characterID, 444); assert.equal(f.actor.losses, 3); assert.equal(f.actor.replacementCount, 3);
  assert.equal(f.actor.state, "docked"); assert.equal(f.actor.currentSystemID, 30000140);
  assert.equal(f.actor.capsuleerDetached.stationID, 20); assert.equal(f.actor.capsuleerRecovery, undefined);
  assert.deepEqual(f.actor.shipCondition, { damage: 0.2, armorDamage: 0.3 });
  assert.equal(f.actor.shipEquipment.modules[0].moduleState.damage, 0.15); assert.equal(f.actor.shipEquipment.charges[0].quantity, 7);
  assert.deepEqual(f.actor.remainingDroneBay, [{ typeID: 53, quantity: 2 }]);
  assert.equal(f.pool.available(employer.factionID, 53), 0, "issued drones stay in the fit, not available cargo stock");
  assert.deepEqual(f.actor.miningHold.ore, []); assert.deepEqual(f.flight.miningManifest.ore, []);
  assert.deepEqual(f.storage.get("pilots", "a"), null); assert.deepEqual(f.storage.get("holds", "a"), null);
  assert.equal(f.live, false);
}

for (const [label, remove] of [
  ["native controller", f => nativeService.destroyNativeNpcController(f.controller, { scene: f.scene })],
  ["NPC facade", f => npc.destroyNpcControllerByEntityID(f.entity.itemID)],
  ["NPC runtime despawn", f => require("../src/space/npc/npcRuntime").despawn(f.entity.itemID)],
  ["native bulk controller", f => nativeService.destroyNativeNpcControllersBulk([f.controller])],
  ["single backing cascade", f => native.removeNativeEntityCascade(f.entity.itemID)],
  ["bulk backing cascade", f => native.removeNativeEntitiesCascade([f.entity.itemID])],
  ["direct entity row", f => native.removeNativeEntity(f.entity.itemID)],
  ["direct controller row", f => native.removeNativeController(f.entity.itemID)],
  ["scene remove", f => f.scene.removeDynamicEntity(f.entity.itemID)],
  ["scene unregister", f => ({ success: Boolean(f.scene.unregisterDynamicEntity(f.entity)) })],
  ["runtime remove", f => space.removeDynamicEntity(f.entity.systemID, f.entity.itemID)],
]) test(`${label} safely docks the original fit and returns cargo once`, t => {
  const f = fixture(t);
  const result = remove(f); assert.equal(result.success, true, result.errorMsg); conserved(f);
  assert.equal(native.getNativeEntity(f.entity.itemID), null); assert.deepEqual(native.listNativeCargoForEntity(f.entity.itemID), []);
  f.restart(); f.returns.resume(); conserved(f);
});

for (const removal of ["observer dematerialization", "empty scene disposal"])
  test(`${removal} leaves active LU pilots under their operator's control`, t => {
    const f = fixture(t);
    if (removal === "observer dematerialization") {
      const result = nativeService.dematerializeNativeController(f.controller);
      assert.equal(result.success, true); assert.equal(result.data.skippedLivingUniverse, true);
    } else {
      f.scene.sessions = new Map();
      const result = require("../src/space/runtime/spaceRuntime/sceneDisposal")
        .prepareEmptySolarSystemSceneForDisposal.call({}, f.scene);
      assert.equal(result.success, false); assert.equal(result.errorMsg, "SCENE_HAS_ACTIVE_LU_PILOTS");
    }
    assert.ok(native.getNativeEntity(f.entity.itemID)); assert.equal(f.live, true);
    assert.equal(f.actor.liveEntityID, f.entity.itemID); assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
  });

test("a stale topology purge cannot remove an active LU hull without its owner fence", t => {
  const f = fixture(t);
  assert.equal(f.scene.purgeDestroyedShipEntityTopology(f.entity.itemID), false);
  assert.equal(f.scene.getEntityByID(f.entity.itemID), f.entity);
  assert.ok(native.getNativeEntity(f.entity.itemID));
  assert.equal(f.actor.liveEntityID, f.entity.itemID);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
});

test("a removal deferred inside Evolve meets the fence at bringOutTheDeads, whose refusal stays inside the sweep", t => {
  const f = fixture(t), evolveScene = require("../src/space/runtime/scene/evolve");
  Object.assign(f.scene, { getDestinyPark: evolveScene.getDestinyPark, isEvolving: evolveScene.isEvolving,
    deferRemovalWhileEvolving: evolveScene.deferRemovalWhileEvolving, bringOutTheDeads: evolveScene.bringOutTheDeads,
    nextDestinyStamp: 5, stopAllFollowers() {} });
  const park = f.scene.getDestinyPark(); park.inEvolve = true; park.currentTime = 4;
  f.pending(true);
  assert.equal(f.scene.removeDynamicEntity(f.entity.itemID).success, true, "inside Evolve the removal only marks the Ball");
  assert.equal(f.entity.isMoribund, true); assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), true);
  park.inEvolve = false;
  let swept; assert.doesNotThrow(() => { swept = f.scene.bringOutTheDeads(); });
  assert.equal(swept, 1); assert.equal(f.entity.isMoribund, false);
  assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), true, "the refused Ball stays in the scene");
  assert.ok(native.getNativeEntity(f.entity.itemID)); assert.equal(f.actor.liveEntityID, f.entity.itemID);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
  f.pending(false); park.inEvolve = true;
  assert.equal(f.scene.removeDynamicEntity(f.entity.itemID).success, true);
  park.inEvolve = false; assert.equal(f.scene.bringOutTheDeads(), 1);
  conserved(f);
});

test("combat removal uses the owning outcome port and refuses a different intent", t => {
  const f = fixture(t), intent = { id: "canonical", phase: "prepared", sourceEntityID: f.entity.itemID };
  owners.register(f.entity, { resume: () => intent });
  assert.equal(owners.beforeRemove(f.entity, { capsuleerRemoval: "combat", capsuleerOutcomeID: intent.id }).success, true);
  assert.equal(owners.beforeRemove(f.entity, { capsuleerRemoval: "combat", capsuleerOutcomeID: "different" }).success, false);
  assert.equal(f.actor.liveEntityID, f.entity.itemID);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
});

test("one safe return leaves the surviving wing at work and removes only the returned pilot's cargo", t => {
  const f = fixture(t), other = f.addCompanion(), saved = copy(other);
  f.flight.phase = "duty_live"; f.flight.currentSystemID = 30000142;
  f.flight.salvageManifest = { outputs: [{ typeID: 1230, quantity: 150 }] };
  f.flight.missionJourney = { ownerID: "work", casualties: [], bookedCasualties: [],
    hulls: { a: { cargo: [{ typeID: 1230, quantity: 125, flagID: 5 },
      { typeID: 52, quantity: 7, flagID: 27, moduleID: f.entity.itemID + 100000000 }] } } };
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true);
  assert.deepEqual(other, saved); assert.equal(f.flight.materialized, true);
  assert.equal(f.flight.phase, "duty_live"); assert.equal(f.flight.currentSystemID, 30000142);
  assert.deepEqual(f.flight.entityIDs, [other.liveEntityID]);
  assert.equal(f.actor.currentSystemID, 30000140); assert.equal(f.actor.state, "docked");
  assert.deepEqual(f.flight.miningManifest.ore, other.miningHold.ore);
  assert.deepEqual(f.flight.salvageManifest.outputs, [{ typeID: 1230, quantity: 25 }]);
  assert.equal(f.flight.missionJourney.hulls.a.cargo.length, 1);
  f.returns.prepare(f.entity);
  assert.deepEqual(f.flight.salvageManifest.outputs, [{ typeID: 1230, quantity: 25 }]);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
});

test("safe return settles the tracked ore as delivered without another credit or a pruning loss", t => {
  const f = fixture(t), ops = require("../src/services/mining/miningNpcOperations");
  const store = require("../src/services/mining/miningCustodyStore").getDefaultMiningCustodyStore();
  store.saveHolding(f.entity.itemID, { 1230: 125 });
  store.saveLedger({ version: 1, minedUnitsByTypeID: { 1230: 125 }, deliveredUnitsByTypeID: {},
    writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: { 1230: 125 }, deliveryCount: 0 });
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true);
  f.returns.prepare(f.entity);
  assert.equal(ops._testing.oreCustody.writeOffEntityHold(f.entity.itemID), null);
  const rows = store.load();
  assert.deepEqual(rows.ledger.writtenOffUnitsByTypeID, {});
  assert.deepEqual(rows.ledger.deliveredUnitsByTypeID, { 1230: 125 });
  assert.deepEqual(rows.ledger.outstandingUnitsByTypeID, {});
  assert.equal(rows.ledger.deliveryCount, 1); assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
});

test("a mining custody fence failure retains native cargo until the same return can be committed", t => {
  const f = fixture(t), database = require("../src/gameStore");
  const store = require("../src/services/mining/miningCustodyStore").getDefaultMiningCustodyStore();
  store.saveHolding(f.entity.itemID, { 1230: 125 });
  store.saveLedger({ version: 1, minedUnitsByTypeID: { 1230: 125 }, deliveredUnitsByTypeID: {},
    writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: { 1230: 125 }, deliveryCount: 0 });
  database.registerTableFlushPrerequisite(store.CUSTODY_TABLE, "safe-return-test", () => ({ success: false }));
  t.after(() => database.unregisterTableFlushPrerequisite(store.CUSTODY_TABLE, "safe-return-test"));
  const first = native.removeNativeEntityCascade(f.entity.itemID);
  assert.equal(first.success, false); assert.equal(first.errorMsg, "SAFE_RETURN_MINING_FENCE_FAILED");
  assert.equal(f.live, true); assert.equal(native.listNativeCargoForEntity(f.entity.itemID).length, 3);
  database.unregisterTableFlushPrerequisite(store.CUSTODY_TABLE, "safe-return-test");
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
  assert.equal(store.load().ledger.deliveryCount, 1);
});

test("scene combat fallback and explicit no-wreck combat cannot safely return a killed ship", t => {
  const f = fixture(t);
  const result = f.scene.removeDynamicEntity(f.entity.itemID, { terminalDestructionEffectID: 17 });
  assert.equal(result.success, false); assert.equal(result.errorMsg, "CAPSULEER_COMBAT_OUTCOME_REQUIRED");
  const destruction = require("../src/space/shipDestruction");
  const noWreck = destruction.destroyShipEntityWithoutWreck(f.entity.systemID, f.entity, { scene: f.scene });
  assert.equal(noWreck.success, false); assert.equal(noWreck.errorMsg, "CAPSULEER_COMBAT_OUTCOME_REQUIRED");
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
  assert.equal(f.actor.liveEntityID, f.entity.itemID); assert.equal(f.live, true);
});

for (const path of ["managed", "managed by owner", "miner clear", "expiry", "departing", "external hauling", "response expiry"])
  test(`mining ${path} preserves active LU hulls and cargo`, t => {
    const f = fixture(t), ops = require("../src/services/mining/miningNpcOperations");
    const fleet = ops._testing.createMiningFleetRecord({ scene: f.scene, systemID: f.entity.systemID,
      operatorKind: "livingUniverse", operatorID: "f", minerEntityIDs: [f.entity.itemID], source: "livingUniverse" });
    ops._testing.miningFleetStateByID.set(fleet.fleetID, fleet);
    t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
    const owner = { operatorKind: fleet.operatorKind, operatorID: fleet.operatorID, scene: f.scene };
    if (path === "managed") assert.equal(ops.destroyManagedMiningFleet(fleet.fleetID, owner).data.destroyedCount, 0);
    else if (path === "managed by owner") assert.equal(ops.destroyManagedMiningFleetsByOwner(owner).data.destroyedCount, 0);
    else if (path === "miner clear") assert.equal(ops.handleMiningFleetClearCommand({ _space: { systemID: f.entity.systemID } }).success, true);
    else if (path === "external hauling") {
      fleet.state = "external_hauling"; fleet.nextThinkAtMs = 0; fleet.haulCompleteAtMs = 1;
      ops._testing.tickMiningFleet(f.scene, fleet, 10000, {});
    } else if (path === "response expiry") {
      fleet.responseEntityIDs = [f.entity.itemID]; assert.equal(ops._testing.destroyResponseWing(fleet), 0);
    } else {
      fleet.state = path === "departing" ? "departing" : "mining";
      fleet.expiresAtMs = 1; fleet.departDespawnAtMs = 1;
      assert.equal(ops._testing.advanceMiningFleetDeparture(f.scene, fleet, 10000, {}), false);
    }
    assert.equal(ops._testing.miningFleetStateByID.get(fleet.fleetID), fleet);
    assert.equal(f.live, true); assert.equal(f.actor.liveEntityID, f.entity.itemID);
    assert.equal(native.listNativeCargoForEntity(f.entity.itemID).length, 3);
    assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
  });

for (const failure of ["prepare-write", "prepare-flush", "stock-write", "stock-flush", "stock-reply", "population", "complete-flush"])
  test(`safe return restarts after ${failure} without another unit or hull`, t => {
    const f = fixture(t, failure);
    const first = native.removeNativeEntityCascade(f.entity.itemID);
    assert.equal(first.success, false); assert.match(first.errorMsg, /INJECTED/);
    if (failure === "complete-flush") {
      // docs/LIVING-ECONOMY-PERSISTENCE.md: completion now follows durable
      // native removal; a refused completion still fences this pilot/issue.
      assert.equal(native.getNativeEntity(f.entity.itemID), null);
      assert.equal(native.listNativeCargoForEntity(f.entity.itemID).length, 0);
      assert.equal(f.returns.blocked(f.actor), true);
    } else {
      assert.ok(native.getNativeEntity(f.entity.itemID)); assert.equal(native.listNativeCargoForEntity(f.entity.itemID).length, 3);
    }
    f.restart();
    if (failure === "complete-flush") f.returns.resume();
    const second = native.removeNativeEntityCascade(f.entity.itemID);
    assert.equal(second.success, true, second.errorMsg); conserved(f);
    f.restart(); f.returns.resume(); conserved(f);
    assert.equal(Object.values(f.rows.returns).length, 1);
    assert.equal(Object.values(f.rows.returns)[0].cargo, undefined, "completed records shed native inventory payloads");
  });

test("a native-removal fence failure keeps the original pilot blocked until bounded owner retry", t => {
  const f = fixture(t);
  const flush = t.mock.method(native, "flushNativeRemoval", () => ({ success: false }));
  assert.equal(f.returns.prepare(f.entity, { nowMs: 100 }).success, false);
  assert.equal(f.returns.blocked(f.actor), true);
  assert.equal(f.actor.state, "safe_return_pending");
  assert.equal(f.storage.get("returns", f.returns.lookup(f.entity).id).phase, "prepared");
  assert.equal(native.getNativeEntity(f.entity.itemID), null);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
  flush.mock.restore();
  assert.deepEqual(f.returns.tick(2000, { limit: 1, budgetMs: 100 }), { visited: 1, completed: 1, pending: 0 });
  assert.equal(f.returns.blocked(f.actor), false);
  conserved(f);
});

test("a stale native freight projection cannot duplicate a completed destination delivery", t => {
  const f = fixture(t, "", true); f.settleFreight();
  assert.equal(f.pool.available(employer.factionID, 1230, 30), 125);
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true);
  f.returns.prepare(f.entity);
  assert.equal(f.pool.available(employer.factionID, 1230, 30), 125);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
  assert.equal(f.pool.getOperation(employer.corporationID, "fit").status, "issued");
  assert.equal(f.actor.state, "docked"); assert.equal(f.actor.losses, 3);
});

test("a canonical combat intent blocks safe return and generic store deletion", t => {
  const f = fixture(t); f.pending(true);
  const result = native.removeNativeEntityCascade(f.entity.itemID);
  assert.equal(result.success, false); assert.equal(result.errorMsg, "CAPSULEER_NATIVE_DESTRUCTION_PENDING");
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 0); assert.ok(native.getNativeEntity(f.entity.itemID));
  assert.equal(f.actor.liveEntityID, f.entity.itemID);
});

test("an interrupted safe return prevents combat from creating a wreck for cargo already credited home", t => {
  const f = fixture(t, "population");
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, false);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
  const combat = require("../src/space/npc/nativeNpcWreckService").destroyNativeNpcEntityWithWreck(f.entity.systemID, f.entity);
  assert.equal(combat.success, false); assert.equal(combat.errorMsg, "CAPSULEER_SAFE_RETURN_PENDING");
  assert.ok(native.getNativeEntity(f.entity.itemID));
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true);
  assert.equal(f.pool.available(employer.factionID, 1230, 20), 125);
});

test("faction freight returns its debited carrier portion home immediately without a hold", t => {
  const f = fixture(t, "", true);
  assert.equal(native.removeNativeEntityCascade(f.entity.itemID).success, true); conserved(f);
  const op = f.pool.getOperation(employer.corporationID, "job");
  const portion = Object.values(op.transferPortions)[0];
  assert.equal(portion.status, "safe-returned"); assert.equal(portion.holdUntilMs, undefined);
  assert.equal(portion.arrivedStationID, 20); assert.equal(op.status, "settled-by-portions"); assert.equal(f.freightComplete, true);
  assert.equal(f.pool.available(employer.factionID, 1230, 10), 0); assert.equal(f.pool.available(employer.factionID, 1230, 30), 0);
  f.restart(); f.returns.resume(); conserved(f);
});

for (const [label, clear] of [
  ["system", f => npc.clearNpcControllersInSystem(f.entity.systemID)],
  ["async system", f => npc.clearNpcControllersInSystemAsync(f.entity.systemID)],
  ["scene", f => npc.clearNpcControllersInScene(f.scene)],
  ["async scene", f => npc.clearNpcControllersInSceneAsync(f.scene)],
  ["radius", f => npc.clearNpcControllersForSessionRadius({ _space: { systemID: f.entity.systemID } }, { radiusMeters: 1000 })],
  ["async radius", f => npc.clearNpcControllersForSessionRadiusAsync({ _space: { systemID: f.entity.systemID } }, { radiusMeters: 1000 })],
]) test(`generic ${label} clear skips active LU pilots`, async t => {
  const f = fixture(t); f.entity.position = { x: 0, y: 0, z: 0 };
  const result = await clear(f); assert.equal(result.success, true, result.errorMsg);
  assert.ok(native.getNativeEntity(f.entity.itemID)); assert.equal(f.live, true);
  assert.equal(f.actor.liveEntityID, f.entity.itemID); assert.equal(f.pool.available(employer.factionID, 1230, 20), 0);
});
