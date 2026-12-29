"use strict";

// #56: destroyShipEntityWithoutWreck reported nothing for a native hull, so an LU ship's kill report
// read as "this ship had no modules on it" although the fit burned. An LU ship lists its fit and
// cargo as destroyed (nothing drops from a suppressed wreck). A stock NPC lists nothing, as in stock.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const native = require("../src/space/npc/nativeNpcStore");
const registry = require("../src/space/npc/npcRegistry");
const space = require("../src/space/runtime");
const sceneEntities = require("../src/space/runtime/scene/dynamicEntities");
const shipDestruction = require("../src/space/shipDestruction");
const killmailTracker = require("../src/space/combat/killmailTracker");

let sequence = 9_830_000_000;

function fixture(t, mark = {}) {
  const entityID = ++sequence;
  const entity = { itemID: entityID, entityID, typeID: 621, kind: "ship", nativeNpc: true, systemID: 30_000_142, ...mark };
  assert.equal(native.upsertNativeEntity(entity).success, true);
  const controller = { entityID, systemID: entity.systemID, runtimeKind: "native", operatorKind: "npc", entityType: "npc" };
  assert.equal(native.upsertNativeController(controller).success, true);
  registry.registerController(controller);
  // One fitted module and one cargo stack; both burn with the hull.
  assert.equal(native.upsertNativeModule({ moduleID: entityID + 100, entityID, typeID: 3634, flagID: 27,
    moduleState: { online: true } }).success, true);
  assert.equal(native.upsertNativeCargo({ cargoID: entityID + 200, entityID, moduleID: 0, flagID: 5,
    typeID: 1230, quantity: 125 }).success, true);
  let live = true;
  const scene = { systemID: entity.systemID, sceneKey: `solarSystem:${entity.systemID}`, sceneKind: "solarSystem",
    getEntityByID: (id) => live && Number(id) === entityID ? entity : null,
    getCurrentSimTimeMs: () => 100, ensurePublicGridComposition() {} };
  Object.assign(scene, { dynamicEntities: new Map([[entityID, entity]]),
    positionAuthority: { unregisterEntity() {} }, clearAllTargetingForEntity() {},
    deferRemovalWhileEvolving: () => false, isGlobalBall: () => false, removeBallFromGridBubbles() {},
    unindexDynamicEntityExpiry() {}, unindexCommandBurstExpiry() {}, broadcastRemoveBall() {}, ...sceneEntities });
  scene.sceneDescriptor = { sceneKind: "solarSystem", sceneKey: scene.sceneKey,
    locationID: entity.systemID, solarSystemID: entity.systemID };
  t.mock.method(space, "ensureScene", () => scene);
  t.mock.method(space, "getSceneByDescriptor", () => scene);
  t.mock.method(space, "getSceneForSession", () => scene);
  t.mock.method(space, "findSceneContainingDynamicEntity", () => live ? scene : null);
  t.mock.method(space, "removeDynamicEntity", (_system, id, options) => {
    const result = scene.removeDynamicEntity(id, options);
    if (result.success) live = false;
    return result;
  });
  t.after(() => { registry.unregisterController(entityID); native.removeNativeEntityCascade(entityID, { capsuleerRemoval: "handoff" }); });
  return { entity, entityID, scene };
}

test("#56: an LU ship's suppressed wreck reports its fit and cargo as destroyed, not nothing", (t) => {
  const f = fixture(t, { operatorKind: "industrial_hireling" });
  const result = shipDestruction.destroyShipEntityWithoutWreck(f.entity.systemID, f.entity,
    { scene: f.scene, suppressWreck: true });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.data.wreckSuppressed, true);
  assert.equal(result.data.wreck, null);
  const items = result.data.lootOutcome.items;
  const module = items.find((item) => item.typeID === 3634);
  assert.ok(module, `the fitted module is in the kill report (${JSON.stringify(items)})`);
  assert.equal(module.flag, 27);
  assert.equal(module.singleton, 1);
  assert.equal(module.qtyDropped, 0, "a suppressed wreck drops nothing");
  assert.equal(module.qtyDestroyed, 1);
  const cargo = items.find((item) => item.typeID === 1230);
  assert.ok(cargo, "the cargo stack is in the kill report");
  assert.equal(cargo.flag, 5);
  assert.equal(cargo.qtyDropped, 0);
  assert.equal(cargo.qtyDestroyed, 125);
});

test("a stock NPC's suppressed wreck reports nothing, as in stock", (t) => {
  const f = fixture(t);
  const result = shipDestruction.destroyShipEntityWithoutWreck(f.entity.systemID, f.entity,
    { scene: f.scene, suppressWreck: true });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual(result.data.lootOutcome.items, []);
});

test("#56: a native kill's report takes its items from lootOutcome", () => {
  const items = killmailTracker._testing.resolveKillmailItems({ success: true, data: {
    wreck: { wreckID: 77_124, nativeNpc: true },
    lootOutcome: { items: [{ typeID: 3634, flag: 27, singleton: 1, qtyDropped: 0, qtyDestroyed: 1 }] },
  } }, []);
  assert.equal(items.length, 1);
  assert.equal(items[0].typeID, 3634);
});
