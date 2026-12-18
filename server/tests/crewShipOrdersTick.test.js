require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const ops = require("../src/services/mining/miningNpcOperations");
const crewShipOrders = require("../src/services/mining/crewShipOrders");

// LU Command's per-hull orders on the mining fleet tick, over a hand-built scene:
// a hired crew of two laser hulls and a belt of two rocks. The fleet record is
// built by the engine; the scene, the hulls and the hooks are fakes that record
// what the tick asks of them.

const SYSTEM_ID = 30000140;
const NOW = 100000;
const LASER = { itemID: 5001, typeID: 483, effectID: 1, flagID: 27, moduleState: { online: true } };

function distance(a, b) {
  return Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y, a.position.z - b.position.z);
}

function rock(itemID, x, extra = {}) {
  return {
    itemID, kind: "asteroid", typeID: 1230, systemID: SYSTEM_ID, bubbleID: 1, radius: 100,
    position: { x, y: 0, z: 0 }, ...extra,
  };
}

function miner(itemID, x) {
  return {
    itemID, kind: "ship", nativeNpc: true, typeID: 32880, systemID: SYSTEM_ID, bubbleID: 1, radius: 0,
    mode: "STOP", position: { x, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
    fittedItems: [{ ...LASER, itemID: itemID * 10 }],
    activeModuleEffects: new Map(), targets: [],
  };
}

// rocks: { id: remainingQuantity }. Both rocks are ore, and both are in laser range of
// the miners at the start, so the crew's own choice is the nearer one.
function fixture(t, { rockQuantities = { 201: 5000, 202: 5000 } } = {}) {
  const calls = [];
  const ships = [miner(101, 0), miner(102, 500)];
  const rocks = [rock(201, 2000), rock(202, 9000)];
  const byID = new Map([...ships, ...rocks].map((entity) => [entity.itemID, entity]));
  const states = new Map(Object.entries(rockQuantities).map(([id, quantity]) => [Number(id), {
    entityID: Number(id), remainingQuantity: quantity, yieldKind: "ore", yieldTypeID: 1230,
  }]));
  const scene = {
    systemID: SYSTEM_ID,
    staticEntities: rocks,
    dynamicEntities: new Map(ships.map((ship) => [ship.itemID, ship])),
    // ensureSceneMiningState returns a cache the scene already holds, so the
    // belt's state is exactly the table above and nothing is read from disk.
    _miningRuntimeState: { byEntityID: states, persistedByEntityID: {} },
    calls,
    getEntityByID: (id) => byID.get(id) || null,
    getDynamicEntities: () => ships,
    getCurrentSimTimeMs: () => NOW,
    getBubbleScopedStaticEntitiesForPosition: () => rocks,
    getTargetsForEntity: (entity) => entity.targets,
    finalizeTargetLock: (entity, target) => {
      entity.targets = [target.itemID];
      calls.push(["lock", entity.itemID, target.itemID]);
      return { success: true };
    },
    gotoDynamicEntityPoint: (entity, point) => {
      calls.push(["goto", entity.itemID, point]);
      entity.mode = "GOTO";
      return true;
    },
    stopShipEntity: (entity) => {
      calls.push(["stop", entity.itemID]);
      entity.mode = "STOP";
      return true;
    },
    followShipEntity: (entity, targetID, range) => {
      calls.push(["follow", entity.itemID, targetID, range]);
      entity.mode = "FOLLOW";
      entity.targetEntityID = targetID;
      entity.followRange = range;
      return true;
    },
    orbitShipEntity: (entity, targetID, range) => {
      calls.push(["orbit", entity.itemID, targetID, range]);
      entity.mode = "ORBIT";
      entity.targetEntityID = targetID;
      return true;
    },
    // The NPC scene port turns hulls into sessions and calls these.
    activateGenericModule: (session, moduleItem, effectName, options) => {
      const entity = byID.get(session.entityID);
      calls.push(["activate", session.entityID, moduleItem.itemID, options.targetID]);
      entity.activeModuleEffects.set(moduleItem.itemID, { moduleID: moduleItem.itemID, targetID: options.targetID });
      return { success: true };
    },
    deactivateGenericModule: (session, moduleID) => {
      const entity = byID.get(session.entityID);
      calls.push(["deactivate", session.entityID, moduleID]);
      entity.activeModuleEffects.delete(moduleID);
      return { success: true };
    },
  };
  const hooks = {
    buildNpcPseudoSession: (entity) => ({ entityID: entity.itemID }),
    findMiningEffectRecordForModule: () => ({ name: "miningLaser" }),
    buildEntityMiningSnapshot: () => ({ family: "ore", maxRangeMeters: 20000 }),
    getSurfaceDistance: distance,
  };
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    operatorKind: "industrial_hireling",
    operatorID: "contract-1",
    minerEntityIDs: ships.map((ship) => ship.itemID),
    originAnchor: { position: { x: 0, y: 0, z: 5000000 } },
  });
  // The engine registers every fleet it creates and counts other fleets' claims on
  // a system's rocks, so a fleet left behind would steer the next test's choices.
  t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
  fleet.state = "mining";
  fleet.nextThinkAtMs = 0;
  let clock = NOW;
  const tick = () => {
    fleet.nextThinkAtMs = 0;
    clock += 5000;
    ops._testing.tickMiningFleet(scene, fleet, clock, hooks);
  };
  const callsFor = (shipID) => calls.filter((call) => call[1] === shipID);
  return { scene, fleet, ships, rocks, states, calls, callsFor, tick, hooks };
}

test("a crew with no orders still chooses its own rock", (t) => {
  const f = fixture(t);
  f.tick();
  // The crew spreads its hulls over the belt: the first takes the nearer rock, the
  // second the unclaimed one.
  assert.deepEqual(f.fleet.assignedAsteroidIDsByMinerID, { 101: 201, 102: 202 });
  assert.deepEqual(f.callsFor(101).map((call) => call[0]), ["lock", "stop", "activate"],
    "the miner locks the rock, holds station and fires its laser");
});

test("a mine order pins the hull to the rock the employer chose, not the nearer one", (t) => {
  const f = fixture(t);
  assert.equal(crewShipOrders.setShipOrders(f.fleet, [101], { kind: "mine", targetID: 202 }).success, true);
  f.tick();
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 202, "the pinned rock is the miner's assignment");
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[102], 201, "the other hull keeps choosing for itself, around the pin");
  const activation = f.callsFor(101).find((call) => call[0] === "activate");
  assert.deepEqual(activation && activation.slice(1), [101, 1010, 202], "the laser fires at the pinned rock");
  assert.deepEqual(f.callsFor(102).find((call) => call[0] === "activate").slice(1), [102, 1020, 201]);
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101).kind, "mine", "the order holds while the rock lasts");
  f.tick();
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 202, "and on the next think");
});

test("a mine order lapses when the rock is mined out, and the crew chooses again", (t) => {
  const f = fixture(t);
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "mine", targetID: 202 });
  f.tick();
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 202);
  f.states.get(202).remainingQuantity = 0;
  f.tick();
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101), null, "the order is dropped");
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 201, "the crew's own choice takes over the same tick");
});

test("a mine order for a rock the hull's lasers cannot work is dropped", (t) => {
  const f = fixture(t);
  f.states.get(202).yieldKind = "ice";
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "mine", targetID: 202 });
  f.tick();
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101), null);
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 201);
});

test("an LU hull pinned to another ore's rock loads that ore's crystal instead of dropping the order", (t) => {
  const f = fixture(t);
  f.fleet.source = "livingUniverse";
  const CRYSTAL_FOR_ORE = { 1230: 9001, 1231: 9002 };
  f.states.get(202).yieldTypeID = 1231;
  for (const ship of f.ships) ship.crystal = CRYSTAL_FOR_ORE[1230];
  f.hooks.buildEntityMiningSnapshot = (entity) => ({ family: "ore", maxRangeMeters: 20000, chargeTypeID: entity.crystal });
  f.hooks.isMiningSnapshotCompatibleWithState = (snapshot, state) => (
    state.yieldKind === "ore" && (!snapshot.chargeTypeID || snapshot.chargeTypeID === CRYSTAL_FOR_ORE[state.yieldTypeID])
  );
  const crystalForOre = require("../src/_secondary/miningCrystalForOre").getMiningCrystalForOre();
  t.mock.method(crystalForOre, "crystalModules", () => [{ itemID: 1 }]);
  const loads = [];
  t.mock.method(crystalForOre, "loadForOre", (entity, crystals, ore) => {
    loads.push([entity.itemID, ore]);
    if (entity.crystal === CRYSTAL_FOR_ORE[ore]) return false;
    entity.crystal = CRYSTAL_FOR_ORE[ore];
    return true;
  });
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "mine", targetID: 202 });
  f.tick();
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101)?.kind, "mine", "the order holds");
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 202);
  assert.deepEqual(loads.find((load) => load[0] === 101), [101, 1231], "the hull loads the pinned rock's crystal");
  assert.equal(f.ships[0].crystal, CRYSTAL_FOR_ORE[1231]);
});

test("a move order takes the hull off mining: lasers off, one goto, no new rock", (t) => {
  const f = fixture(t);
  f.tick();
  assert.ok(f.callsFor(101).some((call) => call[0] === "activate"), "the hull was mining");
  const point = { x: 30000, y: 0, z: -1000 };
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "move", point });
  f.calls.length = 0;
  f.tick();
  assert.deepEqual(f.callsFor(101).map((call) => call.slice(0, 2).join(":")), ["deactivate:101", "goto:101"],
    "its lasers go off, then it is sent");
  assert.deepEqual(f.callsFor(101).at(-1)[2], point);
  assert.equal(f.callsFor(101).some((call) => call[0] === "lock" || call[0] === "activate"), false,
    "the hull does no mining while the order stands");
  assert.deepEqual(f.callsFor(102).map((call) => call[0]), [], "the other hull is left mining without new commands");
  assert.equal(f.ships[1].activeModuleEffects.size, 1, "its laser is still on");
  f.calls.length = 0;
  f.tick();
  f.tick();
  assert.deepEqual(f.callsFor(101), [], "the destination is not sent again");
  assert.equal(f.ships[0].activeModuleEffects.size, 0);
});

// The scene wakes an NPC controller when its warp lands, and a crew hull's idle
// think then stops it wherever it is going: a hull sent across its grid halted 150 m
// out (live, 2026-10-20). The order puts the controller back to sleep.
test("a hull under an order has its woken controller put back to sleep, and is sent again if stopped", (t) => {
  const f = fixture(t);
  const registry = require("../src/space/npc/npcRegistry");
  for (const ship of f.ships) registry.registerController({ entityID: ship.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  t.after(() => { for (const ship of f.ships) registry.unregisterController(ship.itemID); });
  const controller = registry.getControllerByEntityID(101);
  const other = registry.getControllerByEntityID(102);
  controller.nextThinkAtMs = 0;
  controller.manualOrder = { type: "stop" };
  other.nextThinkAtMs = 0;
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "move", point: { x: 30000, y: 0, z: 0 } });
  f.tick();
  assert.equal(controller.nextThinkAtMs, Number.MAX_SAFE_INTEGER, "the ordered hull's controller sleeps");
  assert.equal(controller.manualOrder, null);
  assert.equal(other.nextThinkAtMs, Number.MAX_SAFE_INTEGER, "a mining hull without an order sleeps too");
  // Something stops the hull anyway: the next think sends it again.
  f.ships[0].mode = "STOP";
  f.calls.length = 0;
  f.tick();
  assert.deepEqual(f.callsFor(101).map((call) => call[0]), ["goto"]);
});

// Live, 2026-10-21: a player corp op's Venture and Retriever landed, had their
// controllers woken by the warp, and their idle thinks cleared the locks every
// 500 ms. The lasers restarted every tick, drained the capacitor and never finished
// a cycle, until an order happened to put the controllers back to sleep.
test("a crew with no orders puts its woken miners' controllers back to sleep", (t) => {
  const f = fixture(t);
  const registry = require("../src/space/npc/npcRegistry");
  for (const ship of f.ships) registry.registerController({ entityID: ship.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  t.after(() => { for (const ship of f.ships) registry.unregisterController(ship.itemID); });
  for (const ship of f.ships) registry.getControllerByEntityID(ship.itemID).nextThinkAtMs = 0;
  f.tick();
  for (const ship of f.ships) {
    assert.equal(registry.getControllerByEntityID(ship.itemID).nextThinkAtMs, Number.MAX_SAFE_INTEGER,
      `hull ${ship.itemID}'s controller sleeps`);
  }
  assert.equal(f.ships[0].activeModuleEffects.size, 1, "its laser is on");
  f.calls.length = 0;
  f.tick();
  assert.equal(f.callsFor(101).some((call) => call[0] === "activate"), false, "the running laser is not restarted");
});

test("resuming a hull sends it back to its own choice of rock", (t) => {
  const f = fixture(t);
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "move", point: { x: 30000, y: 0, z: 0 } });
  f.tick();
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], undefined, "no rock while it carries out the order");
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "resume" });
  f.ships[0].position = { x: 0, y: 0, z: 0 };
  f.tick();
  assert.ok([201, 202].includes(f.fleet.assignedAsteroidIDsByMinerID[101]), "it is mining a rock of the crew's choosing");
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101), null);
  assert.ok(f.callsFor(101).some((call) => call[0] === "activate"), "and its laser is on again");
});

// The jettison itself (routeMinerCargoToJetcans) needs a registered NPC controller and
// ore custody; this scene has neither, so the test covers the tick's side of an
// unload: it is one-shot and the same tick returns the hull to mining.
test("an unload order is a one-shot: the hull is handed straight back to mining", (t) => {
  const f = fixture(t);
  crewShipOrders.setShipOrders(f.fleet, [101], { kind: "unload" });
  f.tick();
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101), null, "the order is gone after one think");
  assert.equal(crewShipOrders.hasShipOrders(f.fleet), false);
  assert.equal(f.fleet.assignedAsteroidIDsByMinerID[101], 201, "the hull picked its own rock this tick");
  assert.ok(f.callsFor(101).some((call) => call[0] === "activate"), "and fired its laser");
  assert.equal(f.callsFor(101).some((call) => call[0] === "goto" || call[0] === "deactivate"), false);
});

test("retreating the fleet drops every ship order", (t) => {
  const f = fixture(t);
  crewShipOrders.setShipOrders(f.fleet, [101, 102], { kind: "stop" });
  assert.equal(crewShipOrders.hasShipOrders(f.fleet), true);
  ops._testing.retreatFleetToOrigin(f.fleet, { state: "aggressed" });
  assert.equal(crewShipOrders.hasShipOrders(f.fleet), false);
});

// An on-grid crew's hauler flies the employer's movement orders on the support
// tick, and leaves the cans to the crew until told to resume.
test("an on-grid hauler flies a move or stop order, and nothing is sent it without one", (t) => {
  const f = fixture(t);
  const hauler = { ...miner(301, 4000), fittedItems: [] };
  f.ships.push(hauler);
  f.scene.dynamicEntities.set(301, hauler);
  const byID = f.scene.getEntityByID;
  f.scene.getEntityByID = (id) => (id === 301 ? hauler : byID(id));
  f.fleet.onGridSupport = true;
  f.fleet.haulerEntityIDs = [301];
  f.tick();
  assert.deepEqual(f.callsFor(301), [], "a hauler with no order is the crew's");

  const point = { x: 15000, y: 0, z: 0 };
  assert.equal(crewShipOrders.setShipOrders(f.fleet, [301], { kind: "move", point }).success, true);
  f.tick();
  assert.deepEqual(f.callsFor(301).map((call) => call[0]), ["goto"]);
  assert.deepEqual(f.callsFor(301)[0][2], point);
  f.calls.length = 0;
  f.tick();
  assert.deepEqual(f.callsFor(301), [], "the destination is not sent again");

  crewShipOrders.setShipOrders(f.fleet, [301], { kind: "stop" });
  f.tick();
  assert.deepEqual(f.callsFor(301).map((call) => call[0]), ["stop"]);
  crewShipOrders.setShipOrders(f.fleet, [301], { kind: "resume" });
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 301), null, "resume hands it back");
});

test("the employer's order reaches the registered fleet, and only the employer's", (t) => {
  const f = fixture(t);
  // The setter prunes the fleet first, and pruning keeps only hulls the NPC
  // registry holds a controller for.
  const registry = require("../src/space/npc/npcRegistry");
  for (const ship of f.ships) registry.registerController({ entityID: ship.itemID, systemID: SYSTEM_ID, runtimeKind: "nativeAmbient" });
  t.after(() => { for (const ship of f.ships) registry.unregisterController(ship.itemID); });
  const owner = { operatorKind: "industrial_hireling", operatorID: "contract-1", nowMs: 7000 };
  const stranger = ops.setManagedCrewShipOrders(f.fleet.fleetID, [101], { kind: "stop" },
    { operatorKind: "industrial_hireling", operatorID: "someone-else" });
  assert.deepEqual(stranger, { success: false, errorMsg: "FLEET_NOT_FOUND" });
  assert.equal(ops.setManagedCrewShipOrders(999999, [101], { kind: "stop" }, owner).errorMsg, "FLEET_NOT_FOUND");
  assert.equal(crewShipOrders.hasShipOrders(f.fleet), false);

  f.fleet.nextThinkAtMs = 9e9;
  const result = ops.setManagedCrewShipOrders(f.fleet.fleetID, [101, 102], { kind: "stop" }, owner);
  assert.equal(result.success, true);
  assert.deepEqual(result.data.entityIDs, [101, 102]);
  assert.equal(crewShipOrders.getShipOrder(f.fleet, 101).issuedAtMs, 7000);
  assert.equal(f.fleet.nextThinkAtMs, 0, "the fleet thinks at once so the order shows");
  f.tick();
  assert.deepEqual(f.calls.filter((call) => call[0] === "stop").map((call) => call[1]), [101, 102]);
});

// Review 15 Nov test gap (#489 LOW 6): a crew miner held for a compressor out of range
// stops mining and flies to it; with the hold gone it mines again.
test("a miner held for an out-of-range compressor flies to it with its lasers off", (t) => {
  const f = fixture(t);
  const { normalizeOreCompressionOptions } = require("../src/services/mining/crewOreCompression");
  f.ships[1].position = { x: 60000, y: 0, z: 0 }; // 102 stands in for the crew's Orca
  f.fleet.oreCompression = normalizeOreCompressionOptions({ enabled: true, outOfRange: "hold" });
  f.fleet.compressionHoldByMinerID = { 101: { compressorID: 102, sinceMs: NOW, rangeMeters: 2000 } };
  f.tick();
  const moves = f.callsFor(101).filter((call) => ["goto", "follow", "orbit"].includes(call[0]));
  assert.ok(moves.length > 0, "the held miner is sent toward the compressor");
  assert.equal(f.callsFor(101).some((call) => call[0] === "activate"), false, "no laser while it holds");
  delete f.fleet.compressionHoldByMinerID[101];
  f.ships[0].position = { x: 0, y: 0, z: 0 };
  f.calls.length = 0;
  f.tick();
  assert.ok(f.callsFor(101).some((call) => call[0] === "activate"), "the hold over: it mines again");
});
