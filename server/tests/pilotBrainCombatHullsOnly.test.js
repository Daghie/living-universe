"use strict";

// The pilot brain flies a corp's combat op hulls only. The corp opts in its
// whole operator kind (player_corp_op), which its mining-op miners and
// haulers, explorers, salvagers and PI hulls carry too; the combat squads mark
// their own hulls, and only marked hulls run the brain's tank, propulsion and
// escape. Everything else keeps its stock behaviour.

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const test = require("node:test");

const brain = require("../src/_secondary/pilotBrain/pilotBrain");
const coreBridge = require("../src/_secondary/playerCorporations/coreBridge");
const { A, grid } = require("./helpers/playerCorp/opGrid");

const { KIND } = brain;
const OP_KIND = coreBridge.OPERATOR_KIND;

const TYPES = {
  101: { kind: KIND.ARMOR_REPAIR, effectName: "armorRepair", fueled: false, capNeed: 40 },
  102: { kind: KIND.MICROWARPDRIVE, effectName: "moduleBonusMicrowarpdrive", fueled: false, capNeed: 50 },
  103: { kind: KIND.HARDENER, effectName: "modifyActiveArmorResonancePostPercent", fueled: false, capNeed: 10 },
  106: { kind: KIND.SHIELD_BOOST, effectName: "shieldBoosting", fueled: false, capNeed: 30 },
};
// What the owner of a hull asks of it: may escape, and chase with propulsion.
const CONTEXT = {
  behaviorProfile: { allowEscape: true, useChasePropulsion: true },
  movementDirective: { movementMode: "orbit", orbitDistanceMeters: 10_000 },
  target: { itemID: 5 },
  surfaceDistanceMeters: 60_000,
};

function driverFor() {
  return brain.createPilotBrain({
    enabled: () => true,
    fittedModules: (entity) => entity.fittedItems,
    describeFittedModule: (item) => TYPES[item.typeID] || null,
    loadedChargeQuantity: () => 0,
    capacitor: () => ({ ratio: 1, amount: 1000, capacity: 1000 }),
    maxLayers: () => ({ shield: 1000, armor: 2000 }),
    log: { warn: () => {}, info: () => {}, debug: () => {} },
  });
}

// A doctrine-fitted corp hull of the corp op kind, its armor nearly gone in a
// fight, with a repairer, a hardener, a shield booster and a microwarpdrive.
function corpHull(extra = {}) {
  const entity = {
    itemID: 900001, kind: "ship", nativeNpc: true, npcDoctrineID: "corp_doctrine", operatorKind: OP_KIND,
    operatorID: "98000001-1",
    mode: "STOP", effectStamp: 0,
    position: { x: 100_000, y: 0, z: 0 }, direction: { x: 0, y: 0, z: 1 },
    shieldRechargeRate: 600_000, shieldCapacity: 1000,
    conditionState: { shieldCharge: 0.1, armorDamage: 0.85, damage: 0 },
    activeModuleEffects: new Map(),
    fittedItems: [101, 103, 106, 102].map((typeID, index) => ({ itemID: 800001 + index, typeID, locationID: 900001 })),
    ...extra,
  };
  const attacker = { itemID: 5, position: { x: 0, y: 0, z: 0 } };
  const present = new Map([[entity.itemID, entity], [attacker.itemID, attacker]]);
  const calls = [];
  const record = (name) => (_session, item, effectName) => {
    calls.push([name, item.itemID || item, effectName]);
    if (item && item.itemID) entity.activeModuleEffects.set(item.itemID, { moduleID: item.itemID, deactivateAtMs: 0 });
    return { success: true };
  };
  const scene = {
    getEntityByID: (id) => present.get(id) || null,
    isShipWarpScrambled: () => false,
    hasQueuedWarpOrder: () => false,
    stopShipEntity: () => true,
    warpDynamicEntityToPoint: (ship, point) => { calls.push(["warp", ship.itemID, point]); return { success: true }; },
    activateGenericModule: record("activateGeneric"),
    activatePropulsionModule: record("activatePropulsion"),
    deactivateGenericModule: (_s, moduleID) => { calls.push(["deactivateGeneric", moduleID]); return { success: true }; },
    deactivatePropulsionModule: (_s, moduleID) => { calls.push(["deactivatePropulsion", moduleID]); return { success: true }; },
  };
  const controller = { entityID: entity.itemID, lastAggressedAtMs: 1_000, lastAggressorID: attacker.itemID, nextThinkAtMs: 99_999 };
  return { entity, scene, controller, calls };
}

function setup() {
  brain.resetForTests();
  brain.setEscapeDeliveryForTests((job) => job());
  // The kind coreBridge opts in for the corp: all its op hulls carry it.
  brain.enable(OP_KIND);
  assert.equal(brain.isEnabledFor(OP_KIND), true);
  return driverFor();
}

test("a corp mining-op miner or hauler of the corp op kind is not flown by the brain: tank, propulsion and escape stay stock", () => {
  const driver = setup();
  const hull = corpHull(); // what playerCorpOpSquads spawns: no combat mark
  assert.equal(driver.isPilotBrainHull(hull.entity), false);
  assert.equal(driver.ownsPropulsion(hull.entity), false, "stock propulsion keeps the hull");
  driver.tick(hull.scene, hull.entity, hull.controller, 1_000, CONTEXT);
  assert.deepEqual(hull.calls, [], "no module started, no warp");
  assert.equal(brain.getStats().escaping, 0);
  brain.resetForTests();
});

test("a combat hull marked by its squads still runs its tank and warps out before it dies", () => {
  const driver = setup();
  const hull = corpHull({ pilotBrainHull: true });
  assert.equal(driver.isPilotBrainHull(hull.entity), true);
  assert.equal(driver.ownsPropulsion(hull.entity), true);
  driver.tick(hull.scene, hull.entity, hull.controller, 1_000, CONTEXT);
  assert.ok(hull.calls.some((call) => call[0] === "warp"), `warps out: ${JSON.stringify(hull.calls)}`);

  // Damaged but not in danger: the tank runs.
  const tank = corpHull({ pilotBrainHull: true, conditionState: { shieldCharge: 1, armorDamage: 0.4, damage: 0 } });
  driver.tick(tank.scene, tank.entity, tank.controller, 2_000, CONTEXT);
  assert.ok(tank.calls.some((call) => call[0] === "activateGeneric" && call[2] === "armorRepair"), JSON.stringify(tank.calls));
  assert.ok(tank.calls.some((call) => call[0] === "activateGeneric" && call[2] === "modifyActiveArmorResonancePostPercent"));
  brain.resetForTests();
});

test("the combat squads mark each hull they spawn, and mark it again if the server resets it", () => {
  const world = grid();
  world.poll();
  const entity = world.entities.get(world.hullOf(A));
  assert.equal(entity.pilotBrainHull, true);
  entity.pilotBrainHull = undefined;
  world.poll();
  assert.equal(entity.pilotBrainHull, true);
  // The rat the op fights is never marked.
  assert.equal(world.entities.get(900).pilotBrainHull, undefined);
});
