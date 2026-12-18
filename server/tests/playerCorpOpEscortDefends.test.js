"use strict";

// Item 24 (owner 16 Dec): a corp op's escort hulls defend the owner and every op hull against
// pirates shooting them. The op is ONE "mining" fleet with the escort as role "combat"; before
// this only hired escort wings (fleetKind "escort") had any defend logic. Rows drive the real
// tickMiningFleet over a hand-built scene; the engagement rules are the hired wing's own.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const npcRegistry = require(path.join(repoRoot, "server/src/space/npc/npcRegistry"));
const ops = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));
const npcService = require(path.join(repoRoot, "server/src/space/npc"));

const SYSTEM_ID = 30000146;
const NOW = 100000;
const CEO_ID = 42;
const OWNER_SHIP = 9001;
const MINERS = [101, 102];
const COMBAT = [103, 104];
const ROCK = 201;

function distance(a, b) {
  return Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
}

function firingAt(entity, ...targetIDs) {
  entity.activeModuleEffects = new Map(
    targetIDs.map((targetID, index) => [index + 1, { moduleID: index + 1, targetID, weaponFamily: "hybridTurret" }]),
  );
  return entity;
}

function hull(itemID, x) {
  return {
    itemID, kind: "ship", nativeNpc: true, typeID: 32880, systemID: SYSTEM_ID, bubbleID: 1, radius: 0,
    mode: "STOP", position: { x, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
    fittedItems: [], activeModuleEffects: new Map(), targets: [],
  };
}

function pirate(itemID, extra = {}) {
  return { ...hull(itemID, 3000), livingUniversePirate: true, bounty: 15_000, ...extra };
}

// opts.owner: put the CEO's own ship on grid (default true).
function fixture(t, { owner = true, extra = [], combat = COMBAT, fleetKind = "mining", operatorKind = "player_corp_op" } = {}) {
  const rock = {
    itemID: ROCK, kind: "asteroid", typeID: 1230, systemID: SYSTEM_ID, bubbleID: 1, radius: 100,
    position: { x: 2000, y: 0, z: 0 },
  };
  const ownerShip = {
    itemID: OWNER_SHIP, kind: "ship", ownerID: CEO_ID, characterID: CEO_ID, systemID: SYSTEM_ID, bubbleID: 1,
    position: { x: 500, y: 0, z: 0 }, radius: 0, mode: "STOP", activeModuleEffects: new Map(),
  };
  const ships = [...MINERS.map((id, i) => hull(id, i * 100)), ...combat.map((id, i) => hull(id, 300 + i * 100))];
  const all = [...ships, ...(owner ? [ownerShip] : []), ...extra];
  const byID = new Map([...all, rock].map((entity) => [entity.itemID, entity]));
  const scene = {
    systemID: SYSTEM_ID,
    staticEntities: [rock],
    dynamicEntities: new Map(all.map((entity) => [entity.itemID, entity])),
    _miningRuntimeState: {
      byEntityID: new Map([[ROCK, { entityID: ROCK, remainingQuantity: 5000, yieldKind: "ore", yieldTypeID: 1230 }]]),
      persistedByEntityID: {},
    },
    getEntityByID: (id) => byID.get(Number(id) || 0) || null,
    getDynamicEntities: () => all,
    getCurrentSimTimeMs: () => NOW,
    getBubbleScopedStaticEntitiesForPosition: () => [rock],
    getTargetsForEntity: (entity) => entity.targets || [],
    getTargetersForEntity: () => [],
    stopShipEntity: () => true,
  };
  const hooks = {
    buildNpcPseudoSession: (entity) => ({ entityID: entity.itemID }),
    findMiningEffectRecordForModule: () => null,
    buildEntityMiningSnapshot: () => null,
    getSurfaceDistance: distance,
  };
  for (const entity of [...ships, ...extra.filter((e) => e.nativeNpc)]) {
    npcRegistry.unregisterController(entity.itemID);
    npcRegistry.registerController({
      entityID: entity.itemID,
      systemID: SYSTEM_ID,
      runtimeKind: "nativeCombat",
      operatorKind: entity.livingUniversePirate ? "livingUniverse" : operatorKind,
    });
  }
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    operatorKind,
    operatorID: "98000001-15",
    fleetKind,
    minerEntityIDs: ships.map((ship) => ship.itemID),
    miningWorkerEntityIDs: [...MINERS],
    combatEntityIDs: [...combat],
    targetShipID: fleetKind === "escort" ? OWNER_SHIP : ROCK,
    createdByCharacterID: CEO_ID,
    originAnchor: { position: { x: 0, y: 0, z: 5000000 } },
  });
  // The retreat warps through the real runtime, which needs a whole scene; record the calls instead.
  const warps = [];
  const realWarp = npcService.runtime.warpToPoint;
  npcService.runtime.warpToPoint = (entityID) => {
    warps.push(Number(entityID));
    return { success: true };
  };
  t.after(() => {
    npcService.runtime.warpToPoint = realWarp;
    ops._testing.miningFleetStateByID.delete(fleet.fleetID);
    for (const entity of ships) npcRegistry.unregisterController(entity.itemID);
  });
  fleet.state = fleetKind === "escort" ? "escorting" : "mining";
  fleet.nextThinkAtMs = 0;
  let clock = NOW;
  const think = () => {
    clock += 5000;
    fleet.nextThinkAtMs = 0;
    ops._testing.tickMiningFleet(scene, fleet, clock, hooks);
  };
  const orders = (ids = combat) => ids.map((id) => npcRegistry.getControllerByEntityID(id).manualOrder);
  return { scene, fleet, think, orders, ownerShip, warps, byID, hooks, getClock: () => clock };
}

function assertAttack(orders, targetID) {
  for (const order of orders) {
    assert.ok(order, "the hull has an order");
    assert.equal(order.type, "attack");
    assert.equal(order.targetID, targetID);
    assert.equal(order.allowWeapons, true);
  }
}

test("R1 a rat shooting the owner's ship on grid draws the op's combat hulls within two thinks", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  f.think();
  assertAttack(f.orders(), rat.itemID);
});

test("R2 a rat shooting an op miner draws the combat hulls", (t) => {
  const rat = firingAt(pirate(8100), MINERS[0]);
  const f = fixture(t, { extra: [rat] });
  f.think();
  f.think();
  assertAttack(f.orders(), rat.itemID);
});

test("R2b owner off grid with a rat shooting an op miner: duty needs the owner, the hulls follow the crew", (t) => {
  const rat = firingAt(pirate(8100), MINERS[0]);
  const f = fixture(t, { owner: false, extra: [rat] });
  f.think();
  f.think();
  for (const order of f.orders()) assert.ok(!order, "no duty order without the owner on grid");
  assert.equal(f.fleet.opEscortDutyTargetID || 0, 0);
});

test("R3 police attacking the owner draw no attack order", (t) => {
  const police = firingAt(
    { ...hull(8200, 3000), npcRole: "police", bounty: 0 },
    OWNER_SHIP,
  );
  const f = fixture(t, { extra: [police] });
  f.think();
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});

test("R4 a rat that attacks nobody draws no order (any-rat rule is off)", (t) => {
  const rat = pirate(8100);
  const f = fixture(t, { extra: [rat] });
  f.think();
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});

test("R5 a capsuleer or neutral player ship shooting the owner is not engaged", (t) => {
  const player = firingAt(
    { itemID: 8300, kind: "ship", ownerID: 77, characterID: 77, systemID: SYSTEM_ID, bubbleID: 1, position: { x: 900, y: 0, z: 0 } },
    OWNER_SHIP,
  );
  const f = fixture(t, { extra: [player] });
  f.think();
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});

test("R5b a pirate-looking ship that is not an NPC is never a target", (t) => {
  const impostor = firingAt(
    { itemID: 8310, kind: "ship", livingUniversePirate: true, ownerID: 77, systemID: SYSTEM_ID, bubbleID: 1, position: { x: 900, y: 0, z: 0 } },
    OWNER_SHIP,
  );
  const f = fixture(t, { extra: [impostor] });
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});

test("R6 a hired escort wing still defends the employer as before", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat], fleetKind: "escort", operatorKind: "industrial_hireling" });
  f.think();
  assertAttack(f.orders(), rat.itemID);
});

test("R7 an op without combat hulls issues no order and mining hulls stay held", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat], combat: [] });
  f.think();
  f.think();
  assert.deepEqual(f.fleet.combatEntityIDs, []);
  for (const order of f.orders(MINERS)) assert.equal(order, null);
});

test("R8 the order lapses when the aggressor is gone: no attack order left, miners untouched", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  assertAttack(f.orders(), rat.itemID);
  rat.activeModuleEffects = new Map();
  // the hulls are at their post already, so nothing is left to fly
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
  assert.equal(f.fleet.opEscortDutyTargetID, 0);
  for (const order of f.orders(MINERS)) assert.equal(order, null);
});

test("R9 the crew's own hold on its hulls does not wipe the duty order on the next think", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  for (let i = 0; i < 4; i += 1) f.think();
  assertAttack(f.orders(), rat.itemID);
});

function aggressMiner(f, aggressorID) {
  const controller = npcRegistry.getControllerByEntityID(MINERS[0]);
  controller.lastAggressedAtMs = f.getClock() + 1000;
  controller.lastAggressorID = aggressorID;
}

test("R10 a crew retreat clears only the duty order: a hull's own fight-back survives", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  assert.equal(f.fleet.opEscortDutyTargetID, 8100);
  rat.activeModuleEffects = new Map();
  f.fleet.state = "aggressed";
  f.fleet.resumeAtMs = Number.MAX_SAFE_INTEGER;
  const fightBack = { type: "attack", targetID: 8500, allowWeapons: true, keepLock: true, movementMode: "alignout" };
  npcRegistry.getControllerByEntityID(COMBAT[0]).manualOrder = { ...fightBack };
  f.think();
  const kept = npcRegistry.getControllerByEntityID(COMBAT[0]).manualOrder;
  assert.ok(kept && kept.targetID === 8500, "the tackled hull keeps shooting its tackler");
  const dutyHull = npcRegistry.getControllerByEntityID(COMBAT[1]).manualOrder;
  assert.ok(!dutyHull || dutyHull.targetID !== 8100, "the duty order on the finished fight is gone");
});

test("R11 the crew retreating while the owner is still shot: combat hulls stay and fight, the crew warps", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  assertAttack(f.orders(), 8100);
  aggressMiner(f, 8100);
  f.think();
  assert.ok(["aggressed", "panic"].includes(f.fleet.state), `crew retreated (state ${f.fleet.state})`);
  assert.ok(MINERS.every((id) => f.warps.includes(id)), "the miners warped out");
  assert.ok(COMBAT.every((id) => !f.warps.includes(id)), "the combat hulls did not");
  assertAttack(f.orders(), 8100);
  f.think();
  assertAttack(f.orders(), 8100);
});

test("R11b once nobody is shot any more the combat hulls follow the crew out", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  aggressMiner(f, 8100);
  f.think();
  assert.ok(COMBAT.every((id) => !f.warps.includes(id)));
  rat.activeModuleEffects = new Map();
  // and the controller's "shot recently" memory of that rat has lapsed
  npcRegistry.getControllerByEntityID(MINERS[0]).lastAggressedAtMs = 0;
  f.think();
  assert.ok(COMBAT.every((id) => f.warps.includes(id)), "the combat hulls left with no protected party under attack");
  for (const order of f.orders()) assert.ok(!order || order.targetID !== 8100);
});

test("R11c the owner leaving grid ends the duty and the combat hulls follow the crew", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  aggressMiner(f, 8100);
  f.think();
  f.ownerShip.mode = "WARP";
  f.think();
  assert.ok(COMBAT.every((id) => f.warps.includes(id)));
});

test("R12 a rat shooting the owner's drone counts as an attack on the owner", (t) => {
  const drone = { itemID: 9101, kind: "drone", controllerID: OWNER_SHIP, ownerID: CEO_ID, systemID: SYSTEM_ID, bubbleID: 1, position: { x: 600, y: 0, z: 0 } };
  const rat = firingAt(pirate(8100), 9101);
  const f = fixture(t, { extra: [drone, rat] });
  f.think();
  f.think();
  assertAttack(f.orders(), 8100);
});

test("R12b a rat shooting someone else's drone is not the owner's business", (t) => {
  const drone = { itemID: 9102, kind: "drone", controllerID: 7777, ownerID: 77, systemID: SYSTEM_ID, bubbleID: 1, position: { x: 600, y: 0, z: 0 } };
  const rat = firingAt(pirate(8100), 9102);
  const f = fixture(t, { extra: [drone, rat] });
  f.think();
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});

test("R13 after the duty the escort returns to its post and then stands down", (t) => {
  const rat = firingAt(pirate(8100), OWNER_SHIP);
  const f = fixture(t, { extra: [rat] });
  f.think();
  assertAttack(f.orders(), 8100);
  // the hulls chased far out
  for (const id of COMBAT) f.byID.get(id).position = { x: 80000, y: 0, z: 0 };
  rat.activeModuleEffects = new Map();
  f.think();
  for (const order of f.orders()) {
    assert.ok(order, "the hull flies back");
    assert.equal(order.type, "follow");
    assert.equal(order.targetID, OWNER_SHIP);
    assert.equal(order.allowWeapons, false);
  }
  f.think();
  for (const order of f.orders()) assert.ok(order && order.type === "follow", "the crew hold does not wipe the way home");
  for (const id of COMBAT) f.byID.get(id).position = { x: 700, y: 0, z: 0 };
  f.think();
  for (const order of f.orders()) assert.equal(order, null);
});
