"use strict";

// Port review B2b-F2. A mining drone of an LU miner puts its ore straight into
// the miner's hold. The rock pays first: when its debit is refused (the save of
// the rock says no) or throws, the hold gets nothing, or the same ore could be
// mined twice.
//
// droneRuntime.js needs a whole world to tick, so tickDroneMining is cut out of
// its text and run over fakes; the ore arithmetic (miningMath.js) is real. The
// last row puts the credit back before the debit and shows that the check bites.

require("./helpers/testEnv")();

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { computeMiningResult } = require("../src/services/mining/miningMath");

const FILE = path.join(__dirname, "../src/services/drone/droneRuntime.js");
const ORE = 1230;
const NOW = 2_000_000;

function tickText() {
  const text = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
  const start = text.indexOf("\nfunction tickDroneMining(");
  assert.ok(start >= 0, "tickDroneMining is in droneRuntime.js");
  const end = text.indexOf("\n}\n", start);
  assert.ok(end > start);
  return text.slice(start + 1, end + 2);
}

const toNumber = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

// One finished drone cycle of 10 m3 = 100 units at a rock of 1,000 units.
function runCycle({ code = tickText(), npc = true, debit }) {
  const rock = { yieldTypeID: ORE, yieldKind: "ore", unitVolume: 0.1, remainingQuantity: 1000 };
  const seen = { order: [], hold: 0, idle: 0, nextCycle: 0, loads: new Map(), rock };
  const none = () => {};
  const sandbox = {
    Math, Number, toNumber, computeMiningResult,
    toInt: (value, fallback = 0) => Math.trunc(toNumber(value, fallback)),
    MIN_ORBIT_DISTANCE_METERS: 500, STATE_APPROACHING: 1, STATE_MINING: 2,
    lazyRequire: () => ({ recordMinedVolume: none }),
    ensureSceneMiningState: none, getMineableState: () => rock,
    canDroneMineTarget: () => true, isDroneMiningCompatibleWithTarget: () => true,
    resolveDroneMiningSnapshot: () => ({ miningAmountM3: 10, maxRangeMeters: 5000, orbitDistanceMeters: 500 }),
    getEntitySurfaceDistance: () => 500, captureDroneClientState: none, copyControllerIdentity: none,
    syncDronePursuitBehavior: none, syncDroneOrbitBehavior: none, notifyDroneStateChange: none,
    emitDroneMiningCycleFx: none, stopDroneMiningCycleFx: none, clearDroneMiningCycle: none,
    beginDroneMiningCycle: () => { seen.nextCycle += 1; },
    resetDroneToIdle: () => { seen.idle += 1; },
    resolveDroneMiningDestination: () => ({ npc, flagID: 5, availableVolume: 5000,
      storageSnapshot: { characterID: npc ? 0 : 90000001, shipID: 8001 } }),
    getTypeAttributeValue: () => 0, resolveItemByTypeID: (typeID) => ({ typeID }),
    resolveDroneControllerSession: () => null, buildDronePseudoModuleItem: () => ({}),
    resolveDroneControllerOwnerCharacterID: () => 0,
    resolveDroneMiningLedgerObserverContext: () => ({ observerItemID: 0, observerItemName: "" }),
    notifyMiningDroneAsteroidDepleted: none, recordDroneMiningLedgerEvent: none,
    returnDroneToControllerForDelivery: none, droneMiningLoads: seen.loads,
    applyMiningDelta: (_scene, _rock, mined, wasted) => {
      seen.order.push("debit");
      const result = debit();
      if (result.success) rock.remainingQuantity -= mined + wasted;
      return result;
    },
    appendNpcDroneOre: (controller, typeID, quantity) => {
      assert.equal(controller.itemID, 8001);
      assert.equal(typeID, ORE);
      seen.order.push("hold");
      seen.hold += quantity;
    },
  };
  const tick = vm.runInNewContext(`${code}\ntickDroneMining;`, sandbox, { filename: FILE });
  const drone = { itemID: 9001, typeID: 1, groupID: 1, targetID: 7001,
    droneMining: { targetID: 7001, cycleStartedAtMs: NOW - 60_000, nextCycleAtMs: NOW } };
  const scene = { systemID: 30000142, getEntityByID: (id) => (id === 7001 ? { itemID: 7001 } : null) };
  try {
    tick(scene, drone, { itemID: 8001, typeID: 2, nativeNpc: npc }, NOW);
  } catch (error) {
    seen.error = error;
  }
  return seen;
}

const paid = () => ({ success: true, data: { depleted: false } });
const refused = () => ({ success: false, errorMsg: "MINING_STATE_WRITE_FAILED" });
const broken = () => { throw new Error("debit broke"); };

test("the rock pays, then the LU miner's hold gets exactly that ore", () => {
  const seen = runCycle({ debit: paid });
  assert.ifError(seen.error);
  assert.deepEqual(seen.order, ["debit", "hold"]);
  assert.equal(seen.hold, 100);
  assert.equal(seen.rock.remainingQuantity, 900);
  assert.equal(seen.nextCycle, 1, "the drone goes on");
  assert.equal(seen.loads.size, 0, "an LU miner's drone carries no load");
});

test("a refused debit gives no ore and stops the drone", () => {
  const seen = runCycle({ debit: refused });
  assert.ifError(seen.error);
  assert.deepEqual(seen.order, ["debit"]);
  assert.equal(seen.hold, 0);
  assert.equal(seen.rock.remainingQuantity, 1000);
  assert.equal(seen.idle, 1);
});

test("a debit that throws gives no ore", () => {
  const seen = runCycle({ debit: broken });
  assert.equal(seen.error?.message, "debit broke");
  assert.equal(seen.hold, 0);
});

test("a player's drone: a refused debit gives no load, a paid one a load of the same size", () => {
  assert.equal(runCycle({ npc: false, debit: refused }).loads.size, 0);
  const seen = runCycle({ npc: false, debit: paid });
  assert.ifError(seen.error);
  assert.deepEqual([...seen.loads.values()].map((load) => load.quantity), [100]);
  assert.equal(seen.hold, 0, "nothing goes past the drone into the ship");
});

test("the check bites: with the credit before the debit a refused debit leaves ore in the hold", () => {
  const code = tickText();
  const credit = /  if \(destination\.npc && transferredQuantity > 0\) \{\n    appendNpcDroneOre\([^\n]*\n  \}\n/;
  const block = code.match(credit);
  assert.ok(block, "the credit block is in the tick");
  const before = "  let missionIntent = null;\n";
  assert.equal(code.split(before).length, 2);
  const old = code.replace(block[0], "").replace(before, block[0] + before);
  const seen = runCycle({ code: old, debit: refused });
  assert.ifError(seen.error);
  assert.deepEqual(seen.order, ["hold", "debit"]);
  assert.equal(seen.hold, 100);
});
