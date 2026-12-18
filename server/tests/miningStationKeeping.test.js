require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { syncMiningApproachOrder } = require("../src/services/mining/miningNpcOperations")._testing;

test("miners approach to 5 km, face their escape point, and stop without repeated commands", () => {
  const calls = [];
  const scene = {
    followShipEntity(ship, target, range) { calls.push(["follow", range]); ship.mode = "FOLLOW"; ship.targetEntityID = target; ship.followRange = range; return true; },
    stopShipEntity(ship) { calls.push(["stop"]); ship.mode = "STOP"; return true; },
    orbitShipEntity() { assert.fail("a mining ship must not orbit"); },
  };
  const ship = { itemID: 1, mode: "STOP", position: { x: 12000, y: 0, z: 0 }, radius: 0 };
  const rock = { itemID: 2, position: { x: 0, y: 0, z: 0 }, radius: 0 };
  const escape = { position: { x: 5000, y: 1000000, z: 0 } };
  syncMiningApproachOrder(scene, ship, rock, 5000, escape);
  syncMiningApproachOrder(scene, ship, rock, 5000, escape);
  ship.position.x = 5000;
  syncMiningApproachOrder(scene, ship, rock, 5000, escape);
  syncMiningApproachOrder(scene, ship, rock, 5000, escape);
  assert.deepEqual(calls, [["follow", 5000], ["stop"]]);
  assert.deepEqual(ship.direction, { x: 0, y: 1, z: 0 });
});

test("a roaming pirate arriving during mining or rat defense sends the miners to their escape anchor", () => {
  const ops = require("../src/services/mining/miningNpcOperations");
  const npc = require("../src/space/npc");
  const registry = require("../src/space/npc/npcRegistry");
  const miner = { itemID: 8001, kind: "ship", nativeNpc: true, mode: "STOP", position: { x: 0, y: 0, z: 0 }, activeModuleEffects: new Map() };
  const pirate = { itemID: 8002, kind: "ship", nativeNpc: true, livingUniversePirate: true, mode: "STOP", position: { x: 1000, y: 0, z: 0 } };
  const scene = { systemID: 30000140, getEntityByID: id => [miner, pirate].find(e => e.itemID === id),
    getDynamicEntities: () => [miner, pirate], getCurrentSimTimeMs: () => 1000 };
  registry.registerController({ entityID: miner.itemID, systemID: scene.systemID, runtimeKind: "nativeAmbient" });
  const previous = npc.runtime;
  const warps = [];
  npc.runtime = { warpToPoint(id, position) { warps.push({ id, position }); return { success: true }; } };
  const origin = { position: { x: 10000000, y: 20000000, z: 0 } };
  try {
    for (const state of ["mining", "defending"]) {
      const fleet = ops._testing.createMiningFleetRecord({ scene, systemID: scene.systemID, source: "livingUniverse",
        operatorKind: "living_universe", operatorID: "test", minerEntityIDs: [miner.itemID], originAnchor: origin });
      fleet.state = state;
      ops._testing.tickMiningFleet(scene, fleet, 1000, {});
      assert.equal(fleet.state, "aggressed");
      assert.deepEqual(warps.at(-1), { id: miner.itemID, position: origin.position });
    }
    assert.equal(warps.length, 2);
  } finally {
    registry.unregisterController(miner.itemID);
    npc.runtime = previous;
  }
});
