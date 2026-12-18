"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { getNpcCombatPort, buildNpcPseudoSession } = require("../src/space/npc/npcScenePort");
const { createNpcGrid } = require("./helpers/npcGrid");

test("production commands retain scene receiver, scope, options and failure result", () => {
  const entity = { itemID: 42, pilotCharacterID: 73, systemID: 30000142,
    sceneKind: "abyssal", sceneKey: "abyssal-run:91", evejsAbyssalInstanceID: 91 };
  const options = { targetID: 67, bankModuleIDs: [2, 3], repeat: 1 };
  const moduleItem = { itemID: 2 };
  const failure = { success: false, errorMsg: "NOT_ENOUGH_CAPACITOR" };
  const scene = { activateGenericModule(session, item, effect, actualOptions) {
    assert.equal(this, scene);
    assert.deepEqual(session, buildNpcPseudoSession(entity));
    assert.equal(session._space.sceneDescriptor.sceneKey, "abyssal-run:91");
    assert.equal(session._space.shipID, 42);
    assert.equal(item, moduleItem);
    assert.equal(effect, "projectileFired");
    assert.equal(actualOptions, options);
    return failure;
  } };
  const port = getNpcCombatPort(scene);
  assert.equal(port, getNpcCombatPort(scene));
  assert.equal(port.activateGenericModule(entity, moduleItem, "projectileFired", options), failure);
});

test("legacy NPC callers retain their distinct pilot and superweapon session fields", () => {
  const entity = { itemID: 42, pilotCharacterID: 73, npcPilotCharacterID: 74, systemID: 30000142 };
  const sessions = [];
  const scene = { stop(session) { sessions.push(session); } };
  for (const profile of ["capital", "testNpc", "mining", "miningOperations", "remoteRepair", "titan", "superweapon"]) {
    getNpcCombatPort(scene, profile).stop(entity);
  }
  assert.deepEqual(sessions.map(s => s.characterID), [73, 0, 73, 74, 73, 0, 73]);
  assert.equal(sessions[5].shipItem, entity);
  assert.equal(sessions[5].solarsystemid2, entity.systemID);
  assert.equal(sessions[5].sendNotification(), false);
});

test("mining hooks keep their receiver and read fresh identity on each command", () => {
  const sessions = [];
  const scene = { stop(session) { sessions.push(session); } };
  const hooks = { characterID: 73, buildNpcPseudoSession(entity) {
    return { characterID: this.characterID, _space: { shipID: entity.itemID } };
  } };
  const entity = { itemID: 42 };
  const port = getNpcCombatPort(scene, hooks);
  assert.equal(port, getNpcCombatPort(scene, hooks));
  port.stop(entity);
  hooks.characterID = 74;
  entity.itemID = 43;
  port.stop(entity);
  assert.deepEqual(sessions, [
    { characterID: 73, _space: { shipID: 42 } },
    { characterID: 74, _space: { shipID: 43 } },
  ]);
});

for (const adapter of ["scene", "grid"]) {
  test(`${adapter} adapter finds bank membership and observes effect changes`, () => {
    const effects = new Map();
    const entity = { itemID: 42, activeModuleEffects: effects };
    const scene = adapter === "grid" ? createNpcGrid({ entities: [entity] }) : {};
    const port = getNpcCombatPort(scene);
    const effect = { moduleID: 99, bankModuleIDs: [2, 3], targetID: 67 };
    assert.equal(port.hasEffects(entity), false);
    effects.set(99, effect);
    assert.equal(port.bankEffect(entity, [2, 3]), effect);
    assert.equal(port.bankEffect(entity, [4]), null);
    assert.equal(port.hasEffects(entity), true);
    effects.delete(99);
    assert.equal(port.bankEffect(entity, [2, 3]), null);
  });
}

test("grid locks complete once, stale targets disappear, and clearing cancels pending locks", () => {
  const entity = { itemID: 42 }, target = { itemID: 67 };
  const scene = createNpcGrid({ entities: [entity, target] });
  const port = getNpcCombatPort(scene);
  port.addTarget(entity, target.itemID);
  port.addTarget(entity, target.itemID);
  assert.equal(port.pendingLocks(entity).length, 1);
  scene.advance(1_999);
  assert.deepEqual(port.targets(entity), []);
  scene.advance(1);
  assert.deepEqual(port.targets(entity), [67]);
  scene.dynamicEntities.delete(67);
  scene.advance(1);
  assert.deepEqual(port.targets(entity), []);
  assert.equal(port.addTarget(entity, 67).success, false);
  scene.dynamicEntities.set(67, target);
  port.addTarget(entity, 67);
  port.clearTargets(entity);
  scene.advance(5_000);
  assert.deepEqual(port.targets(entity), []);
  assert.deepEqual(port.pendingLocks(entity), []);
});
