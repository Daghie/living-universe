"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test.after(async () => {
  if (!reference.available) return;
  // Lethal hits start asynchronous killmail enrichment. Drain it before the
  // scratch store is removed, then release the workers that keep Node alive.
  await require("../src/services/killmail/killmailWorkerPool").shutdown();
  await require("../src/gameStore")._shutdownPersistenceWorkerForTests();
});

function fight(t, { mode = "ffa", amount = 2, prime = false, chat = false } = {}) {
  const service = require("../src/space/npc/npcTestService");
  const space = require("../src/space/runtime");
  const scene = space.ensureScene(30000142);
  const catalog = service.__testing.buildNpcTestCombatCatalog();
  const entry = catalog.find((candidate) => !candidate.isMissile &&
    candidate.engagementRangeMeters > 7000);
  assert.ok(entry, "a fitted turret NPC is available");
  let anchor = {
    itemID: 0, position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 },
  };
  if (mode === "player" || chat) {
    const types = require("../src/services/inventory/itemTypeRegistry");
    const hull = types.listShipTypeIDs().map((row) => types.resolveItemByTypeID(row.typeID))
      .find((row) => row.name === "Badger" && row.published);
    assert.ok(hull, "the player target hull exists");
    anchor = space._testing.buildShipEntityForTesting({ characterID: 92000991, corporationID: 1000035 }, {
      itemID: 9988400012652, typeID: hull.typeID, groupID: hull.groupID, categoryID: 6,
      spaceState: { position: anchor.position, mode: "STOP" }, radius: 50,
    }, scene.systemID);
    scene.dynamicEntities.set(anchor.itemID, anchor);
    t.after(() => scene.dynamicEntities.delete(anchor.itemID));
  }
  const options = { mode, amount, entries: Array(amount).fill(entry), catalog: [entry],
    prime, clearExisting: false };
  const result = chat
    ? service.spawnNpcTestForSession({ _space: { systemID: scene.systemID, shipID: anchor.itemID } }, options)
    : service.stageNpcFight(scene, anchor, options);
  assert.equal(result.success, true, result.errorMsg);
  t.after(() => result.data.scenario.dispose());
  // `scenario` is named rather than spread: it is a lazily-built test affordance
  // and deliberately non-enumerable, so a live `/npctest` never allocates it.
  return { ...result.data, scenario: result.data.scenario, scene, anchor };
}

test("duel staging places two fitted opponents on the real grid", { skip }, (t) => {
  const { scenario } = fight(t);
  const snapshot = scenario.observe();
  assert.equal(snapshot.ships.length, 2);
  assert.ok(snapshot.ships.every((ship) => ship.alive));
  assert.deepEqual(snapshot.losses, []);
});

test("duel controllers acquire and complete their own target locks", { skip }, (t) => {
  const { scenario } = fight(t);
  const snapshot = scenario.step(200);
  assert.ok(snapshot.ships.every((ship) => {
    const opponent = snapshot.ships.find((other) => other.entityID !== ship.entityID);
    return ship.targetID === opponent.entityID && ship.locks.includes(opponent.entityID);
  }), JSON.stringify(snapshot));
});

test("duel controllers cycle their fitted weapons", { skip }, (t) => {
  const { scenario, spawned } = fight(t);
  const equipment = require("../src/space/npc/npcEquipment");
  const snapshot = scenario.step(200);
  assert.ok(snapshot.ships.every((ship, index) =>
    equipment.getNpcWeaponModules(spawned[index].entity)
      .some((module) => ship.cycling.includes(module.itemID))), JSON.stringify(snapshot));
});

test("a peaceful escort follows its miner then locks and fires at an arriving pirate", { skip }, t => {
  const { scenario, spawned, scene } = fight(t, { amount: 3 });
  const npc = require("../src/space/npc/npcService");
  const relations = require("../src/space/npc/npcCombatRelations");
  const equipment = require("../src/space/npc/npcEquipment");
  const { createProtectionCombat } = require("../src/space/npc/ambientTraffic/livingProtectionCombat");
  const [miner, escort, pirate] = spawned.map(row => row.entity);
  for (const entity of [miner, escort, pirate]) {
    require("../src/space/npc/npcBehaviorLoop").clearManualOrder(entity.itemID);
    npc.setBehaviorOverrides(entity.itemID, { autoAggro: false, autoActivateWeapons: false,
      returnToHomeWhenIdle: false });
    const controller = npc.getControllerByEntityID(entity.itemID);
    controller.runtimeKind = "nativeAmbient";
    controller.combatGroupID = entity === pirate ? "escort-test:pirate" : "escort-test:miners";
  }
  relations.set("escort-test:pirate", "escort-test:miners", "hostile");
  t.after(() => relations.set("escort-test:pirate", "escort-test:miners", null));
  const client = { materialized: true, entityIDs: [miner.itemID] };
  const guard = { entityIDs: [escort.itemID] };
  const combat = createProtectionCombat({ npc: () => npc, scene: () => scene,
    live: f => f.entityIDs.map(id => scene.getEntityByID(id)).filter(Boolean),
    entity: (_f, id) => scene.getEntityByID(id) });
  combat.engage(client, [guard], { ownerID: "escort-test" }, Date.now());
  assert.equal(npc.getControllerByEntityID(escort.itemID).manualOrder.type, "follow");
  pirate.livingUniversePirate = true;
  combat.engage(client, [guard], { ownerID: "escort-test" }, Date.now());
  const snapshot = scenario.step(200);
  const defending = snapshot.ships.find(ship => ship.entityID === escort.itemID);
  assert.equal(defending.targetID, pirate.itemID);
  assert.ok(defending.locks.includes(pirate.itemID), JSON.stringify(defending));
  assert.ok(equipment.getNpcWeaponModules(escort).some(module => defending.cycling.includes(module.itemID)),
    JSON.stringify(defending));
});

test("duel weapon cycles damage an opponent", { skip }, (t) => {
  const { scenario } = fight(t);
  const initial = scenario.observe();
  let damaged = false;
  for (let tick = 0; tick < 400 && !damaged; tick += 1) {
    const current = scenario.step();
    damaged = current.losses.length > 0 || current.ships.some((ship, index) =>
      ship.condition.shieldCharge < initial.ships[index].condition.shieldCharge ||
      ship.condition.armorDamage > initial.ships[index].condition.armorDamage ||
      ship.condition.damage > initial.ships[index].condition.damage);
  }
  assert.equal(damaged, true, JSON.stringify(scenario.observe()));
});

test("a lethal duel hit removes its victim and reports the loss", { skip }, (t) => {
  const { scenario, spawned, scene } = fight(t);
  for (const { entity } of spawned) {
    entity.conditionState.shieldCharge = 0;
    entity.conditionState.armorDamage = 1;
    entity.conditionState.damage = 0.999999;
  }
  let snapshot;
  for (let tick = 0; tick < 400; tick += 1) {
    snapshot = scenario.step();
    if (snapshot.losses.length) break;
  }
  assert.ok(snapshot.losses.length > 0, JSON.stringify(snapshot));
  assert.equal(scene.getEntityByID(snapshot.losses[0]), null);
});

test("disposing a duel removes only its staged ships", { skip }, (t) => {
  const { scenario, spawned, scene } = fight(t);
  scenario.dispose();
  for (const { entity } of spawned) assert.equal(scene.getEntityByID(entity.itemID), null);
  assert.throws(() => scenario.step(), /disposed/);
});

test("a player-facing gang acquires the player instead of its gang mates", { skip }, (t) => {
  const { scenario, anchor } = fight(t, { mode: "player", amount: 3, chat: true });
  const snapshot = scenario.step(100);
  assert.ok(snapshot.ships.every((ship) => ship.targetID === anchor.itemID), JSON.stringify(snapshot));
  assert.ok(snapshot.ships.every((ship) => ship.locks.includes(anchor.itemID)), JSON.stringify(snapshot));
});

test("the chat duel adapter preserves immediate lock priming and its result counts", { skip }, (t) => {
  const result = fight(t, { prime: true, chat: true });
  assert.equal(result.mode, "ffa");
  assert.equal(result.operatorKind, "npctest2");
  assert.equal(result.requestedAmount, 2);
  assert.equal(result.spawnedAmount, 2);
  assert.equal(result.duelPrime.primedPairs.length, 2);
  assert.ok(result.scenario.observe().ships.every((ship) => ship.locks.length === 1));
});
