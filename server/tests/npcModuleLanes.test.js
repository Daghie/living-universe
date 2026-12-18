"use strict";

// Real module classification and selective teardown. The combat coordinator
// has behavioral permission and cadence coverage in npcCombatExecution.test.js.

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const { createNpcGrid } = require("./helpers/npcGrid");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const BEHAVIOR_LOOP_PATH = path.join(
  repoRoot,
  "server/src/space/npc/npcBehaviorLoop.js",
);
const { createNpcCombatExecution, LANE_INTERFACE } = require(
  path.join(repoRoot, "server/src/space/npc/npcCombatExecution"),
);

// The seam between the coordinator and the module half, asserted from both
// sides. This replaced a regular expression that counted `npcCombatExecution
// .execute(` in the behaviour loop's source text: that only ever said the
// extraction had not been textually undone, and it said nothing at all about
// what the two halves owe each other.
//
// Driving every lane permission through a recording proxy is the honest version
// of the same question. If a later change reaches past the seam for one more
// thing, this fails naming it, and no amount of reformatting the caller can
// make it pass or fail by accident.
test("the coordinator reads nothing off the lanes beyond LANE_INTERFACE", () => {
  const touched = new Set();
  const stub = {
    combatModuleIDs: () => new Set([9_700_001]),
    weapons() {},
    hostiles() {},
    assist: () => true,
    self() {},
  };
  const lanes = new Proxy(stub, {
    get(target, key) {
      touched.add(String(key));
      return target[key];
    },
  });
  const owner = createNpcCombatExecution({
    tickProfiler: { now: () => 0, add() {} },
    logNpcCombatDebug() {},
    summarizeNpcCombatEntity: value => value,
    getSurfaceDistance: () => 100,
    syncCapitalNpcSystems() {},
    lanes,
    clearNpcEntityMissileOffensiveEffect() {},
  });
  const entity = { itemID: 9_700_101, nativeNpc: true };
  const target = { itemID: 9_700_102, kind: "ship" };
  const scene = createNpcGrid({ entities: [entity, target] });

  // Every lane permission, so a member only one combination reaches still shows.
  for (let bits = 0; bits < 16; bits += 1) {
    const controller = {};
    // Re-seeded each pass: a combination that withholds the lock sweeps the
    // locks it found, and the guns and EWAR below run only on a standing one.
    const locks = scene.getTargetsForEntity(entity);
    if (!locks.includes(target.itemID)) locks.push(target.itemID);
    const intent = {
      lanes: Object.fromEntries(["lock", "weapons", "hostiles", "assist"]
        .map((lane, index) => [lane, Boolean(bits & (1 << index))])),
      assistTargetID: target.itemID,
    };
    owner.execute({
      scene, entity, controller, behaviorProfile: {}, desiredTarget: target, intent,
      capitalEngagement: null, drifterEngagement: {}, movementDirective: {}, now: 10_000,
      combatMaintenanceTargetChanged: owner.prepareTarget(controller, target.itemID),
    });
  }
  owner.assistWithoutTarget(scene, entity, {}, { assistTargetID: target.itemID });
  owner.deactivate(scene, entity);

  assert.deepEqual(
    [...touched].sort(),
    [...LANE_INTERFACE].sort(),
    "the coordinator's demand on the module half changed: either it reached past " +
      "LANE_INTERFACE, or a member of LANE_INTERFACE is no longer reachable and " +
      "the list is now wider than the seam it describes",
  );
});

if (!reference.available) {
  test("the npc module lane teardown needs the item registry", { skip: reference.reason }, () => {});
  return;
}

const npcEquipment = require(path.join(repoRoot, "server/src/space/npc/npcEquipment"));
const { createNpcModuleLanes } = require(path.join(repoRoot, "server/src/space/npc/npcModuleLanes"));
const { deactivateNpcWeapons, npcCombatExecution } = require(BEHAVIOR_LOOP_PATH).__testing;

// The other half of the seam: the provider answers every name the consumer
// declared. A lane renamed on this side without the list moving with it fails
// here rather than as a TypeError inside a fight.
test("createNpcModuleLanes supplies every member of LANE_INTERFACE", () => {
  const lanes = createNpcModuleLanes({
    getSurfaceDistance: () => 0,
    resolveCombatActorClass: () => "npc",
  });
  for (const member of LANE_INTERFACE) {
    assert.equal(typeof lanes[member], "function", `the lanes object owes ${member}()`);
  }
});
const { resolveItemByName } = require(
  path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
);

function typeIDForName(name) {
  const resolved = resolveItemByName(name);
  const typeID = Number(resolved && resolved.match && resolved.match.typeID) || 0;
  assert.ok(typeID > 0, `${name} is not in this build's item registry`);
  return typeID;
}

const HULL_ID = 9_600_001;
const SHIP_TYPE_ID = typeIDForName("Rokh");

// One real module per lane, chosen because each classifies into exactly one
// lane -- asserted below rather than assumed, since the whole point of these
// cases is that a module reaches the lane that owns it.
const LANE_MODULES = Object.freeze({
  weapon: { itemID: 9_600_101, typeID: typeIDForName("125mm Railgun I"), flagID: 27 },
  hostile: { itemID: 9_600_102, typeID: typeIDForName("Warp Scrambler I"), flagID: 28 },
  assistance: { itemID: 9_600_103, typeID: typeIDForName("Large Remote Armor Repairer I"), flagID: 29 },
  self: { itemID: 9_600_104, typeID: typeIDForName("Multispectrum Shield Hardener II"), flagID: 20 },
});

function makeEntity() {
  return {
    itemID: HULL_ID,
    kind: "ship",
    nativeNpc: true,
    typeID: SHIP_TYPE_ID,
    fittedItems: Object.values(LANE_MODULES).map((module) => ({
      ...module,
      locationID: HULL_ID,
      online: true,
    })),
    // Everything on, which is the state a sweep is asked to reduce.
    activeModuleEffects: new Map(
      Object.values(LANE_MODULES).map((module) => [module.itemID, { moduleID: module.itemID }]),
    ),
  };
}

function makeScene(entity) {
  const deactivated = [];
  const activated = [];
  const scene = createNpcGrid({
    entities: [entity],
    onCommand({ command, args }) {
      if (command === "deactivate") deactivated.push(args[0]);
      if (command === "activate") activated.push({ moduleID: args[0].itemID, targetID: args[2].targetID });
    },
  });
  return Object.assign(scene, { deactivated, activated });
}

test("each lane's module resolves into that lane and no other", () => {
  const entity = makeEntity();
  const laneOf = {
    weapon: npcEquipment.getNpcWeaponModules(entity)
      .map((moduleItem) => moduleItem.itemID),
    hostile: npcEquipment.getNpcHostileModules(entity)
      .map((entry) => entry.moduleItem.itemID),
    assistance: npcEquipment.getNpcAssistanceModules(entity)
      .map((entry) => entry.moduleItem.itemID),
    self: npcEquipment.getNpcSelfModules(entity)
      .map((entry) => entry.moduleItem.itemID),
  };
  for (const [lane, module] of Object.entries(LANE_MODULES)) {
    assert.deepEqual(
      laneOf[lane],
      [module.itemID],
      `the ${lane} fixture must resolve into the ${lane} lane alone, or every case below ` +
        `is measuring something other than what it says`,
    );
  }
});

test("the default sweep is combat exit and takes all four lanes", () => {
  const entity = makeEntity();
  const scene = makeScene(entity);
  deactivateNpcWeapons(scene, entity);
  assert.deepEqual(
    scene.deactivated.slice().sort(),
    Object.values(LANE_MODULES).map((module) => module.itemID).sort(),
    "clearNpcCombatState calls this with no options at all, and that means everything off",
  );
  assert.equal(entity.activeModuleEffects.size, 0);
});

// The four options, one case each. Each asserts BOTH halves: the excluded lane
// survives, and every other lane still goes down -- because an option that
// switched off the whole sweep would pass a test that only checked the first.
for (const [option, lane] of Object.entries({
  deactivateAssistance: "assistance",
  deactivateSelf: "self",
  deactivateHostile: "hostile",
})) {
  test(`${option}: false spares the ${lane} lane and sweeps the rest`, () => {
    const entity = makeEntity();
    const scene = makeScene(entity);
    deactivateNpcWeapons(scene, entity, { [option]: false });

    assert.ok(
      !scene.deactivated.includes(LANE_MODULES[lane].itemID),
      `${option}: false must leave the ${lane} lane cycling`,
    );
    for (const [otherLane, module] of Object.entries(LANE_MODULES)) {
      if (otherLane === lane) continue;
      assert.ok(
        scene.deactivated.includes(module.itemID),
        `${option}: false also spared the ${otherLane} lane, so the sweep is not ` +
          `lane-independent and one option is switching off more than it names`,
      );
    }
  });
}

test("excludeModuleIDs spares a named module and nothing else", () => {
  const entity = makeEntity();
  const scene = makeScene(entity);
  // The drifter superweapon path passes its preserved scramble this way.
  deactivateNpcWeapons(scene, entity, {
    excludeModuleIDs: [LANE_MODULES.hostile.itemID],
  });
  assert.ok(!scene.deactivated.includes(LANE_MODULES.hostile.itemID));
  assert.equal(scene.deactivated.length, Object.keys(LANE_MODULES).length - 1);
});

test("the in-combat no-lock sweep spares the tank and the reps together", () => {
  // The real call at the weapons-blocked branch: still in the fight, not cleared
  // to shoot. Both flags are false at once there, and the pair is what the
  // performance fix rested on -- sweeping the tank cost two full dogma recomputes
  // per ship per think for no net change.
  const entity = makeEntity();
  const scene = makeScene(entity);
  deactivateNpcWeapons(scene, entity, {
    deactivateAssistance: false,
    deactivateSelf: false,
    deactivateHostile: false,
  });
  assert.deepEqual(
    scene.deactivated,
    [LANE_MODULES.weapon.itemID],
    "only the guns come down when a hull is held in a fight it may not shoot in",
  );
});

test("a sweep with no combat modules fitted does nothing rather than throwing", () => {
  const entity = makeEntity();
  entity.fittedItems = [];
  const scene = makeScene(entity);
  deactivateNpcWeapons(scene, entity);
  assert.deepEqual(scene.deactivated, []);
});

function combatFixture({ locked = false } = {}) {
  const entity = makeEntity();
  Object.assign(entity, { npcEntityType: "npc", position: { x: 0, y: 0, z: 0 }, corporationID: 100, factionID: 500, bubbleID: 1 });
  entity.activeModuleEffects.clear();
  const friend = { ...entity, itemID: HULL_ID + 1, conditionState: { armorDamage: 0.5 }, position: { x: 10, y: 0, z: 0 } };
  const enemy = { ...friend, itemID: HULL_ID + 2, factionID: 501, corporationID: 101 };
  const scene = makeScene(entity);
  scene.dynamicEntities.set(friend.itemID, friend);
  scene.dynamicEntities.set(enemy.itemID, enemy);
  const targets = scene.getTargetsForEntity(entity);
  if (locked) targets.push(enemy.itemID);
  else scene.port.addTarget(entity, enemy.itemID);
  const { activated } = scene;
  const controller = {};
  const input = {
    scene, entity, controller, desiredTarget: enemy, behaviorProfile: {},
    intent: { lanes: { lock: true, weapons: false, hostiles: true, assist: true }, assistTargetID: friend.itemID },
    capitalEngagement: null, drifterEngagement: {}, movementDirective: {}, now: 10_000,
    combatMaintenanceTargetChanged: npcCombatExecution.prepareTarget(controller, enemy.itemID),
  };
  return { entity, friend, enemy, scene, controller, input, activated, targets };
}

test("real remote repair and tank modules activate while the enemy lock is pending", () => {
  const f = combatFixture();
  npcCombatExecution.execute(f.input);
  assert.deepEqual(f.activated.map(entry => entry.moduleID).sort(), [LANE_MODULES.assistance.itemID, LANE_MODULES.self.itemID].sort());
  assert.ok(f.targets.includes(f.friend.itemID), "assistance acquired its own friendly lock");
  assert.equal(f.activated.find(entry => entry.moduleID === LANE_MODULES.assistance.itemID).targetID, f.friend.itemID);
  assert.equal(f.entity.activeModuleEffects.size, 2, "the blocked-gun sweep preserves both active modules");
});

test("real tackle, repairs and tank coexist with guns disabled", () => {
  const f = combatFixture({ locked: true });
  npcCombatExecution.execute(f.input);
  assert.deepEqual(f.activated.map(entry => entry.moduleID).sort(), [LANE_MODULES.hostile.itemID, LANE_MODULES.assistance.itemID, LANE_MODULES.self.itemID].sort());
  assert.equal(f.activated.find(entry => entry.moduleID === LANE_MODULES.hostile.itemID).targetID, f.enemy.itemID);
  npcCombatExecution.deactivate(f.scene, f.entity);
  assert.equal(f.entity.activeModuleEffects.size, 0);
});

test("targetless repair falls back to a damaged friendly when the named patient is gone", () => {
  const f = combatFixture();
  assert.equal(npcCombatExecution.assistWithoutTarget(f.scene, f.entity, f.controller, { assistTargetID: HULL_ID + 999 }), true);
  assert.deepEqual(f.activated, [{ moduleID: LANE_MODULES.assistance.itemID, targetID: f.friend.itemID }]);
});

test("real guns start after lock completion and an active bank is not fired twice", () => {
  const f = combatFixture();
  f.input.intent.lanes.weapons = true;
  npcCombatExecution.execute(f.input);
  assert.ok(!f.activated.some(entry => entry.moduleID === LANE_MODULES.weapon.itemID));
  f.scene.advance(2_000);
  npcCombatExecution.execute({ ...f.input, now: 12_000 });
  assert.equal(f.activated.filter(entry => entry.moduleID === LANE_MODULES.weapon.itemID).length, 1);
  require(BEHAVIOR_LOOP_PATH).__testing.syncNpcWeapons(f.scene, f.entity, f.enemy);
  assert.equal(f.activated.filter(entry => entry.moduleID === LANE_MODULES.weapon.itemID).length, 1);
});

test("real guns cease the old cycle before retargeting and wait outside weapon range", () => {
  const f = combatFixture({ locked: true });
  const { syncNpcWeapons } = require(BEHAVIOR_LOOP_PATH).__testing;
  syncNpcWeapons(f.scene, f.entity, f.enemy);
  assert.equal(f.activated.length, 1);
  syncNpcWeapons(f.scene, f.entity, f.friend);
  assert.deepEqual(f.scene.deactivated, [LANE_MODULES.weapon.itemID]);
  assert.equal(f.activated.length, 1);
  syncNpcWeapons(f.scene, f.entity, f.friend);
  assert.equal(f.activated.at(-1).targetID, f.friend.itemID);
  f.scene.port.deactivateGenericModule(f.entity, LANE_MODULES.weapon.itemID);
  f.friend.position = { x: 1_000_000_000, y: 0, z: 0 };
  syncNpcWeapons(f.scene, f.entity, f.friend);
  assert.equal(f.activated.length, 2);
});

test("activation rejection leaves real guns eligible to retry on the next sync", () => {
  const f = combatFixture({ locked: true });
  const { syncNpcWeapons } = require(BEHAVIOR_LOOP_PATH).__testing;
  let attempts = 0;
  const scene = createNpcGrid({ entities: [f.entity, f.enemy], activate() {
    attempts += 1;
    return attempts === 1 ? { success: false, errorMsg: "NOT_ENOUGH_CAPACITOR" } : { success: true };
  } });
  syncNpcWeapons(scene, f.entity, f.enemy);
  assert.equal(scene.port.hasEffects(f.entity), false);
  syncNpcWeapons(scene, f.entity, f.enemy);
  assert.equal(attempts, 2);
  assert.equal(scene.port.hasEffects(f.entity), true);
});

test("fitted propulsion chases at distance, stops close, and restarts for flight", () => {
  const f = combatFixture();
  const { syncNpcPropulsion, syncNpcFleePropulsion } = require(BEHAVIOR_LOOP_PATH).__testing;
  const moduleID = HULL_ID + 200;
  f.entity.fittedItems = [{ itemID: moduleID, typeID: typeIDForName("100MN Afterburner I"),
    locationID: HULL_ID, flagID: 20, online: true }];
  assert.equal(npcEquipment.getNpcPropulsionModules(f.entity).length, 1);
  f.enemy.position = { x: 50_000, y: 0, z: 0 };
  syncNpcPropulsion(f.scene, f.entity, f.enemy, { useChasePropulsion: true });
  assert.equal(f.activated.length, 1);
  syncNpcPropulsion(f.scene, f.entity, f.enemy, { useChasePropulsion: true });
  assert.equal(f.activated.length, 1);
  f.enemy.position = { x: 10, y: 0, z: 0 };
  syncNpcPropulsion(f.scene, f.entity, f.enemy, { useChasePropulsion: true });
  assert.deepEqual(f.scene.deactivated, [moduleID]);
  syncNpcFleePropulsion(f.scene, f.entity);
  assert.equal(f.activated.length, 2);
});

test("capital superweapon dispatch observes active cycles and its rearm deadline", () => {
  const f = combatFixture({ locked: true });
  const { syncCapitalNpcSystems } = require("../src/space/npc/capitals/capitalNpcBehavior");
  const moduleTypeID = typeIDForName("'Judgment' Electromagnetic Doomsday");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  f.entity.typeID = itemTypeIDByName("Avatar", "capital port test");
  f.entity.fittedItems = [{ itemID: HULL_ID + 300, typeID: moduleTypeID }];
  const profile = { capitalSuperweaponModuleTypeID: moduleTypeID };
  assert.equal(syncCapitalNpcSystems(f.scene, f.entity, f.controller, profile, f.enemy, { nowMs: 10_000 }), true);
  assert.equal(f.activated.at(-1).targetID, f.enemy.itemID);
  assert.equal(syncCapitalNpcSystems(f.scene, f.entity, f.controller, profile, f.enemy, { nowMs: 10_001 }), false);
  assert.equal(f.activated.length, 1);
});

test("Drifter superweapon waits for a lock, then suppresses ordinary guns during its cycle", () => {
  const f = combatFixture();
  const { syncDrifterCombatSystems } = require(BEHAVIOR_LOOP_PATH).__testing;
  const { DRIFTER_VARIANTS } = require("../src/space/npc/trigDrifter/trigDrifterNpcCatalog");
  f.entity.typeID = DRIFTER_VARIANTS.find(variant => variant.label === "Drifter Battleship").shipTypeID;
  f.entity.fittedItems = [];
  f.entity.mode = "STOP";
  const modules = npcEquipment.getNpcSuperweaponModules(f.entity);
  assert.equal(modules.length, 1, "the fixture must carry a real hull superweapon");
  f.controller.drifterCombatState = { nextSuperweaponReadyAtMs: 1, turboShieldState: 0 };
  f.scene.broadcastSlimItemChanges = () => {};
  const waiting = syncDrifterCombatSystems(f.scene, f.entity, f.controller, {}, f.enemy, { nowMs: 10_000 });
  assert.equal(waiting.forceMaintainLock, true);
  assert.equal(f.activated.length, 0);
  f.scene.advance(2_000);
  const firing = syncDrifterCombatSystems(f.scene, f.entity, f.controller, {}, f.enemy, { nowMs: 12_000 });
  assert.equal(firing.suppressWeapons, true);
  assert.ok(f.activated.some(entry => entry.moduleID === modules[0].itemID));
  const count = f.activated.length;
  const cycling = syncDrifterCombatSystems(f.scene, f.entity, f.controller, {}, f.enemy, { nowMs: 12_001 });
  assert.equal(cycling.suppressWeapons, true);
  assert.equal(f.activated.length, count);
});


test("an ended Protection command cannot reopen either final offensive module lane; a new ordinary command can", t => {
  const f = combatFixture({ locked: true });
  Object.assign(f.entity, { livingUniverseActorID: "ended-defense-actor",
    livingUniverseFlightID: "ended-defense-wing", maxTargetRange: 100_000 });
  const registry = require("../src/space/npc/npcRegistry");
  const orders = require("../src/space/npc/npcOrders");
  const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");
  const command = { ...orders.normalizeOrder({ type: "attack", targetID: f.enemy.itemID,
    allowWeapons: true, keepLock: true, movementMode: "stop" }), orderID: "consumer-unit-native-receipt" };
  const controller = registry.registerController({ entityID: f.entity.itemID,
    systemID: f.scene.systemID, currentTargetID: f.enemy.itemID,
    preferredTargetID: f.enemy.itemID, manualOrder: command });
  const owner = timing.createOwner();
  timing.bind(controller, f.entity, { owner, flightID: f.entity.livingUniverseFlightID,
    materializationID: f.entity.itemID, sceneKey: f.scene.sceneKey, nowMs: f.scene.getCurrentSimTimeMs() });
  t.after(() => { timing.detach(controller); timing.releaseOwner(owner);
    registry.unregisterController(f.entity.itemID); });
  const record = timing.selectController(controller, f.enemy.itemID);
  // Consumer regression only: this helper-owned receipt is not evidence that
  // the native Protection producer admitted a world-backed employer defense.
  assert.ok(timing.beginDefense(record, { ownerID: "consumer-unit-owner", clientFlightID: "unit-client",
    clientProjectionID: "unit-projection", clientID: f.friend.itemID, targetID: f.enemy.itemID,
    commandID: command.orderID, nowMs: f.scene.getCurrentSimTimeMs() }));
  timing.cancel(controller);
  assert.equal(record.nativeStayStage, 2);
  assert.equal(controller.manualOrder.orderID, command.orderID, "END keeps the same raw receipt in this consumer scene");
  const lanes = createNpcModuleLanes({ getSurfaceDistance: () => 10, resolveCombatActorClass: () => "npc" });
  for (let visit = 0; visit < 4; visit++) {
    lanes.weapons(f.scene, f.entity, f.enemy);
    lanes.hostiles(f.scene, f.entity, f.enemy);
    f.scene.advance(1000);
  }
  assert.deepEqual(f.activated, [], "neither final lane may reinterpret the ended receipt as an ordinary opening");
  controller.manualOrder = { ...command, orderID: "consumer-unit-new-ordinary-command" };
  for (let visit = 0; visit < 6; visit++) {
    lanes.weapons(f.scene, f.entity, f.enemy);
    lanes.hostiles(f.scene, f.entity, f.enemy);
    f.scene.advance(1000);
  }
  assert.ok(f.activated.some(row => row.moduleID === LANE_MODULES.weapon.itemID),
    "a genuinely distinct ordinary command can request its own weapon activation with the parent lock");
  assert.ok(f.activated.some(row => row.moduleID === LANE_MODULES.hostile.itemID),
    "the fresh ordinary command can also request its own native tackle lane");
});

// b21 item 1: which friend a logistics hull flies with. Read-only; the lane's own cadence and range rules still decide the reps.
test("resolveLogisticsAnchor: running cycle, repair order, then worst-off wing-mate; reach never excludes; centre; wrong wing and the dead are rejected", () => {
  const { ENTITY_TYPE } = require(path.join(repoRoot, "server/src/space/entityConstants"));
  const lanes = createNpcModuleLanes({
    getSurfaceDistance: (a, b) => Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z),
    resolveCombatActorClass: () => ENTITY_TYPE.NPC,
  });
  const f = combatFixture();
  const { entity, scene, controller } = f;
  const wing = id => ({ ...f.friend, itemID: id, livingUniverseFlightID: "wing-1", conditionState: { armorDamage: 0 }, position: { x: 100 * (id - HULL_ID), y: 0, z: 0 } });
  entity.livingUniverseFlightID = "wing-1";
  scene.dynamicEntities.delete(f.enemy.itemID);
  scene.dynamicEntities.delete(f.friend.itemID);
  const near = wing(HULL_ID + 10), mid = wing(HULL_ID + 11), far = { ...wing(HULL_ID + 12), position: { x: 900_000, y: 0, z: 0 } };
  const stranger = { ...wing(HULL_ID + 13), livingUniverseFlightID: "other-wing", conditionState: { armorDamage: 1 }, position: { x: 5, y: 0, z: 0 } };
  for (const hull of [near, mid, far, stranger]) scene.dynamicEntities.set(hull.itemID, hull);
  const anchor = (options) => lanes.resolveLogisticsAnchor(scene, entity, controller, options);
  assert.ok(anchor().reachMeters > 0, "the hull knows its rep reach");
  // Nobody wounded in the wing (the other wing's casualty does not count): no patient, the wing's centre.
  let found = anchor();
  assert.equal(found.patient, null, "a wrong-wing casualty is never the patient");
  assert.equal(found.wingCount, 3);
  assert.equal(found.centre.x, (1000 + 1100 + 900_000) / 3, "centre is the mean of the wing-mates");
  // Only a wing-mate beyond reach is wounded: it is still the movement candidate.
  far.conditionState = { armorDamage: 0.3 };
  found = anchor();
  assert.equal(found.patient, far);
  assert.equal(lanes.resolvePreferredAssistanceTarget(scene, entity, controller, "remoteArmor", found.reachMeters, far.itemID), null, "the lane itself would not take it as a patient from here");
  // Worst-off wins over distance; equal need falls to the nearer.
  near.conditionState = { armorDamage: 0.5 };
  assert.equal(anchor().patient, near);
  mid.conditionState = { armorDamage: 0.5 };
  assert.equal(anchor().patient, near, "equal need: the nearer wing-mate");
  // A repair order outranks the worst-off; a running cycle outranks the order.
  assert.equal(anchor({ preferredTargetID: far.itemID }).patient, far);
  entity.activeModuleEffects = new Map([[LANE_MODULES.assistance.itemID, { moduleID: LANE_MODULES.assistance.itemID, targetID: mid.itemID }]]);
  assert.equal(anchor({ preferredTargetID: far.itemID }).patient, mid, "the friend a cycle is already on");
  entity.activeModuleEffects = new Map();
  // Dead, departed and healed wing-mates drop out.
  near.destroyed = true;
  scene.dynamicEntities.delete(mid.itemID);
  assert.equal(anchor().patient, far);
  // Nobody left but the hull itself: no patient, no centre, nothing to follow.
  scene.dynamicEntities.delete(far.itemID);
  scene.dynamicEntities.delete(near.itemID);
  scene.dynamicEntities.delete(stranger.itemID);
  found = anchor();
  assert.equal(found.patient, null);
  assert.equal(found.centre, null);
  assert.equal(found.wingCount, 0);
  // A hull with no remote repairer answers null: every other hull flies as before.
  entity.fittedItems = entity.fittedItems.filter(item => item.itemID !== LANE_MODULES.assistance.itemID);
  assert.equal(anchor(), null);
});
