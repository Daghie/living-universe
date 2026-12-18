"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const dormancy = require("../src/space/npc/npcCombatDormancy");
const relevance = require("../src/space/npc/npcAnchorRelevance");
const transition = require("../src/space/npc/livingCombatTransition");
const registry = require("../src/space/npc/npcRegistry");
const store = require("../src/space/npc/nativeNpcStore");
const service = require("../src/space/npc/nativeNpcService");
const { createNpcGrid } = require("./helpers/npcGrid");

function fixture(t) {
  const operators = ["livingUniverse", "industrial_hireling", "allianceAi", "beltRat"];
  const entities = operators.map((_, i) => ({ itemID: 8101 + i,
    position: { x: 200, y: 0, z: 0 }, kind: "ship" }));
  const scene = createNpcGrid({ entities });
  const controllers = operators.map((operatorKind, i) => registry.registerController({
    entityID: entities[i].itemID, systemID: scene.systemID, operatorKind,
    runtimeKind: "nativeAmbient", entityType: "npc", homePosition: entities[i].position,
  }));
  controllers.forEach((controller, i) => transition.promote({ controller, entity: entities[i], arm: false }));
  t.after(() => controllers.forEach(c => registry.unregisterController(c.entityID)));
  const removed = [];
  t.mock.method(service, "dematerializeNativeController", (controller, options) => {
    removed.push({ entityID: controller.entityID, reason: options.reason });
    scene.dynamicEntities.delete(controller.entityID);
    registry.unregisterController(controller.entityID);
    return { success: true };
  });
  return { scene, controllers, entities, removed };
}

test("startup combat dormancy excludes all external lifecycle owners", () => {
  const scene = createNpcGrid();
  for (const operatorKind of ["livingUniverse", "industrial_hireling", "allianceAi", "player_corp_op"]) {
    assert.equal(dormancy.isCombatStartupRuleDormancyEligible(scene, {
      operatorKind: ` ${operatorKind} `, runtimeKind: "nativeCombat", entityType: "npc",
      startupRuleID: "owned-rule",
    }), false, operatorKind);
  }
  assert.equal(dormancy.isCombatStartupRuleDormancyEligible(scene, {
    operatorKind: "beltRat", runtimeKind: "nativeCombat", entityType: "npc",
  }), true);
});

test("last observer departure dematerializes ordinary rats and preserves promoted external owners", t => {
  const f = fixture(t);
  f.scene.sessions.set(1, {});
  assert.equal(dormancy.dematerializeDormantCombatControllersForScene(f.scene).data.dematerializedCount, 0);
  f.scene.sessions.clear();
  assert.equal(dormancy.dematerializeDormantCombatControllersForScene(f.scene).data.dematerializedCount, 1);
  assert.deepEqual(f.removed, [{ entityID: f.entities[3].itemID, reason: "combat-dormancy" }]);
  f.controllers.slice(0, 3).forEach((controller, i) => {
    assert.equal(controller.runtimeKind, "nativeCombat");
    assert.equal(f.scene.getEntityByID(controller.entityID), f.entities[i]);
    assert.equal(dormancy.isCombatDormantControllerRecord(controller), false);
  });
});

test("anchor relevance excludes promoted external owners even with another observed grid", t => {
  const f = fixture(t);
  t.mock.method(store, "listNativeControllersForSystem", () => f.controllers);
  f.scene.sessions.set(1, {});
  // 261028: a relevance key is a Grid bubble id; the rats' home is in the bubble "belt".
  f.scene.getGridBubbleIDForPosition = () => "belt";
  const result = relevance.syncRelevantStartupControllersForScene(f.scene, {
    relevantClusterKeys: ["gate"], includeSceneSessions: false,
    materializeAmbientStartup: false, materializeDormantCombat: false,
    dematerializeAmbientStartup: false,
  });
  assert.equal(result.success, true);
  assert.equal(result.data.combat.dematerializedCount, 1);
  assert.deepEqual(f.removed, [{ entityID: f.entities[3].itemID, reason: "anchor-relevance" }]);
  f.entities.slice(0, 3).forEach(entity => assert.equal(f.scene.getEntityByID(entity.itemID), entity));
});

test("ordinary rats in active combat remain physical", t => {
  const f = fixture(t), rat = f.controllers[3], entity = f.entities[3];
  entity.activeModuleEffects.set(7, {});
  assert.equal(dormancy.canDematerializeDormantCombatController(f.scene, rat, entity), false);
  entity.activeModuleEffects.clear();
  rat.currentTargetID = 9;
  assert.equal(dormancy.canDematerializeDormantCombatController(f.scene, rat, entity), false);
});
