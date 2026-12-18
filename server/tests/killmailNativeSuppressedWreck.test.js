"use strict";

// #56: two killmail fallbacks could never fire for a native NPC and failed silently.
//   1. the native wreck path: a native wreck record carries wreckID, never itemID, so the
//      item-store location scan found nothing and said nothing (the native wreck path now
//      attaches its item tree as lootOutcome; only a native wreck that still reaches the
//      item resolution WITHOUT lootOutcome logs the named miss -- a normal native kill does not);
//   2. the suppressed-wreck path: destroyShipEntityWithoutWreck returned lootOutcome
//      { items: [] } for a native hull, so a kill report read as "this ship had no modules on
//      it" although the fit burned. It now lists the fit and cargo as destroyed (nothing drops
//      from a suppressed wreck).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const native = require("../src/space/npc/nativeNpcStore");
const registry = require("../src/space/npc/npcRegistry");
const space = require("../src/space/runtime");
const sceneEntities = require("../src/space/runtime/scene/dynamicEntities");
const shipDestruction = require("../src/space/shipDestruction");
const killmailTracker = require("../src/space/combat/killmailTracker");
const logger = require("../src/utils/logger");

let sequence = 9_830_000_000;

function fixture(t) {
  const entityID = ++sequence;
  const entity = { itemID: entityID, entityID, typeID: 621, kind: "ship", nativeNpc: true, systemID: 30_000_142 };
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

test("#56: a native suppressed wreck reports its fit and cargo as destroyed, not nothing", (t) => {
  const f = fixture(t);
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

// The pipeline order in recordKillmailFromDestruction: the eager location scan, then the item
// resolution that prefers lootOutcome. Both rows drive that order, so the warn is judged by what
// the kill report really ends up with.
function resolveAsPipeline(target, destroyResult) {
  const ids = killmailTracker._testing.resolveLootLocationIDs(target, destroyResult);
  return { ids, items: killmailTracker._testing.resolveKillmailItems(destroyResult, ids) };
}

test("#56: a native wreck with no lootOutcome logs exactly one miss", (t) => {
  const warns = [];
  t.mock.method(logger, "warn", (line) => { warns.push(String(line)); });
  const { ids, items } = resolveAsPipeline({ kind: "ship", itemID: 1 },
    { success: true, data: { wreck: { wreckID: 77_123, nativeNpc: true } } });
  assert.deepEqual(ids, [], "wreckID is not an item-store location");
  assert.deepEqual(items, [], "nothing in the item store can credit a native wreck");
  assert.equal(warns.filter((line) => /native wreck 77123/.test(line) && /lootOutcome/.test(line)).length, 1,
    `the dead fallback names its miss once (${JSON.stringify(warns)})`);
});

test("#56: a normal native kill (items in lootOutcome) logs no miss", (t) => {
  const warns = [];
  t.mock.method(logger, "warn", (line) => { warns.push(String(line)); });
  const { ids, items } = resolveAsPipeline({ kind: "ship", itemID: 2 }, { success: true, data: {
    wreck: { wreckID: 77_124, nativeNpc: true },
    lootOutcome: { items: [{ typeID: 3634, flag: 27, singleton: 1, qtyDropped: 0, qtyDestroyed: 1 }] },
  } });
  assert.deepEqual(ids, [], "a native wreck still has no item-store location");
  assert.equal(items.length, 1, "the kill report's items come from lootOutcome");
  assert.deepEqual(warns, [], `a kill whose items are present logs no miss (${JSON.stringify(warns)})`);
});
