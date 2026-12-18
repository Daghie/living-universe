"use strict";

// A hired crew stays as long as its hire contract says, and a crew torn down for
// any reason leaves its ore -- haulers' holds included -- in its employer's jetcans.
//
// The stock fleet lifetime (two hours, then warp home and despawn) used to apply to
// hired crews too, and destroyFleetEntities wrote every hold off before removing the
// hulls with their contents, so a working crew lost everything it carried every two
// hours. These cases pin the exemption, the jettison before teardown, and that stock
// fleets still expire and still write their transient cargo off.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

// A jetcan is a "Cargo Container" item and the ore in it a Veldspar stack, so the
// item types have to be linked in. The fast lane's own reference data; no world.
const reference = require("./helpers/referenceData").linkReferenceData();
const noReference = reference.available
  ? false
  : (reference.reason || "item reference data is not linked in this tree");

const ops = require("../src/services/mining/miningNpcOperations");
const npcService = require("../src/space/npc");
const spaceRuntime = require("../src/space/runtime");
const {
  findItemById,
  listContainerItems,
  removeInventoryItem,
} = require("../src/services/inventory/itemStore");

const { oreCustody } = ops._testing;

const SYSTEM_ID = 30_000_142;
const VELDSPAR = 1_230;
const NOW = 5_000_000;
// Synthetic employer: a character and corporation nobody could mistake for real.
const EMPLOYER_CHARACTER_ID = 90_000_001;
const EMPLOYER_CORPORATION_ID = 98_000_001;

let nextEntityID = 991_000_000;

function hull(units, extra = {}) {
  nextEntityID += 1;
  return {
    itemID: nextEntityID,
    kind: "ship",
    nativeNpc: true,
    typeID: 32_880,
    systemID: SYSTEM_ID,
    mode: "STOP",
    position: { x: nextEntityID % 1000, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    direction: { x: 1, y: 0, z: 0 },
    // itemID 0 keeps debitOre away from the native cargo store: the hold is the
    // entity's array and custody's holding, which is all this needs.
    nativeCargoItems: units > 0
      ? [{ itemID: 0, moduleID: 0, typeID: VELDSPAR, quantity: units, volume: 0.1 }]
      : [],
    ...extra,
  };
}

// A scene with the hulls in it, the space runtime's can spawn pointed at it, and the
// NPC service answering for these hulls only. Every can the engine creates is
// recorded and removed again afterwards.
function fixture(t, { ships }) {
  const byID = new Map(ships.map((ship) => [ship.itemID, ship]));
  const cans = [];
  const scene = {
    systemID: SYSTEM_ID,
    dynamicEntities: new Map(byID),
    getEntityByID: (id) => byID.get(Number(id)) || null,
    getDynamicEntities: () => [...byID.values()],
    getCurrentSimTimeMs: () => NOW,
    broadcastAddBalls() {},
    broadcastSpecialFx() {},
  };
  t.mock.method(spaceRuntime, "spawnDynamicInventoryEntity", (systemID, containerID) => {
    const item = findItemById(containerID);
    const entity = {
      itemID: containerID,
      kind: "container",
      systemID,
      position: item && item.spaceState ? item.spaceState.position : { x: 0, y: 0, z: 0 },
    };
    byID.set(containerID, entity);
    cans.push(containerID);
    return { success: true, data: { entity } };
  });
  t.mock.method(spaceRuntime, "removeDynamicEntity", (_systemID, id) => {
    byID.delete(Number(id));
    return { success: true };
  });
  t.mock.method(npcService, "getControllerByEntityID", (id) => (
    ships.some((ship) => ship.itemID === Number(id)) ? { entityID: Number(id) } : null
  ));
  const destroyed = [];
  t.mock.method(npcService, "destroyNpcControllerByEntityID", (id) => {
    destroyed.push(Number(id));
    byID.delete(Number(id));
    return { success: true };
  });
  t.after(() => {
    for (const containerID of cans) {
      removeInventoryItem(containerID, { removeContents: true });
    }
    ops._testing.clearState();
  });
  return { scene, cans, destroyed };
}

function seedHold(entity) {
  for (const entry of entity.nativeCargoItems) {
    oreCustody.recordMinedOre(entity, entry.typeID, entry.quantity);
  }
}

function canUnits(containerID) {
  return listContainerItems(null, containerID, null)
    .filter((item) => Number(item.typeID) === VELDSPAR)
    .reduce((sum, item) => sum + Number(item.quantity || item.stacksize || 0), 0);
}

function hiredCrewRecord(scene, ships, extra = {}) {
  return ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "industrial_mining_crew",
    operatorKind: "industrial_hireling",
    operatorID: "contract-teardown-1",
    minerEntityIDs: ships.miners.map((ship) => ship.itemID),
    haulerEntityIDs: ships.haulers.map((ship) => ship.itemID),
    onGridSupport: true,
    cargoOwnerID: EMPLOYER_CHARACTER_ID,
    cargoCorporationID: EMPLOYER_CORPORATION_ID,
    cargoTransient: false,
    jetcanNamePrefix: "Test Crew",
    originAnchor: { position: { x: 0, y: 0, z: 5_000_000 } },
    createdAtMs: NOW - ops._testing.MINING_FLEET_LIFETIME_MS * 2,
    ...extra,
  });
}

test("a hired crew past the stock lifetime keeps working, even with a saved expiresAtMs", (t) => {
  const miner = hull(0);
  const { scene } = fixture(t, { ships: [miner] });
  const fleet = hiredCrewRecord(scene, { miners: [miner], haulers: [] });
  fleet.state = "mining";
  // A crew saved before the exemption carries the stock expiry; it is long past.
  fleet.expiresAtMs = 1;

  assert.equal(ops._testing.advanceMiningFleetDeparture(scene, fleet, NOW, {}), false);
  assert.equal(fleet.state, "mining", "the crew is not sent home");
  assert.equal(ops._testing.miningFleetStateByID.get(fleet.fleetID), fleet, "and the fleet is still tracked");
});

test("a GM or startup fleet past its lifetime still departs", (t) => {
  const miner = hull(0);
  const { scene } = fixture(t, { ships: [miner] });
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "gm",
    minerEntityIDs: [miner.itemID],
    originAnchor: { position: { x: 0, y: 0, z: 5_000_000 } },
  });
  fleet.state = "mining";
  fleet.expiresAtMs = 1;

  assert.equal(ops._testing.advanceMiningFleetDeparture(scene, fleet, NOW, {}), true);
  assert.ok(
    fleet.state === "departing" || !ops._testing.miningFleetStateByID.has(fleet.fleetID),
    "the stock fleet either warps home or, with nothing able to warp, is removed at once",
  );
});

test("tearing down a hired crew leaves miner and hauler ore in the employer's jetcans", { skip: noReference }, (t) => {
  oreCustody.resetLedger();
  const miner = hull(400);
  const hauler = hull(250);
  const warping = hull(30, { mode: "WARP" });
  const { scene, cans, destroyed } = fixture(t, { ships: [miner, hauler, warping] });
  for (const ship of [miner, hauler, warping]) seedHold(ship);
  const fleet = hiredCrewRecord(scene, { miners: [miner, warping], haulers: [hauler] });

  const result = ops.destroyManagedMiningFleet(fleet.fleetID, {
    operatorKind: "industrial_hireling",
    operatorID: "contract-teardown-1",
    scene,
    reason: "test_teardown",
  });

  assert.equal(result.success, true);
  assert.deepEqual(destroyed.sort(), [miner.itemID, hauler.itemID, warping.itemID].sort(), "every hull is removed");
  assert.equal(cans.length, 2, "one can for the miner, one for the hauler, none for the hull in warp");
  assert.equal(cans.reduce((sum, id) => sum + canUnits(id), 0), 650, "every unit on grid is in a can");
  for (const containerID of cans) {
    const can = findItemById(containerID);
    assert.ok(can, "the can outlives the fleet: its cargo is not transient");
    assert.equal(Number(can.ownerID), EMPLOYER_CHARACTER_ID, "the employer owns the can");
    const loot = JSON.parse(can.customInfo || "{}").evejsLoot || {};
    assert.equal(Number(loot.lootRightCorpID), EMPLOYER_CORPORATION_ID, "and its corporation may loot it");
  }
  const ledger = oreCustody.getLedgerSnapshot();
  assert.equal(ledger.writtenOffUnits, 30, "only the hull in warp, with no grid to drop a can on, wrote its hold off");
  assert.equal(ledger.outstandingUnits, 650, "the jettisoned ore is still in custody, in the cans");
});

test("a stand-down that settled its miners first drops no second can for them", { skip: noReference }, (t) => {
  oreCustody.resetLedger();
  const miner = hull(120);
  const hauler = hull(80);
  const { scene, cans } = fixture(t, { ships: [miner, hauler] });
  seedHold(miner);
  seedHold(hauler);
  const fleet = hiredCrewRecord(scene, { miners: [miner], haulers: [hauler] });
  const owner = { operatorKind: "industrial_hireling", operatorID: "contract-teardown-1" };

  const settled = ops.settleManagedMiningFleetCargo(scene, fleet.fleetID, { ...owner, nowMs: NOW });
  assert.equal(settled.success, true);
  assert.equal(cans.length, 1, "stand-down settles the miner's hold");
  ops.destroyManagedMiningFleet(fleet.fleetID, { ...owner, scene, reason: "stand_down" });

  assert.equal(cans.length, 2, "teardown adds the hauler's can only");
  assert.equal(canUnits(cans[0]), 120);
  assert.equal(canUnits(cans[1]), 80);
  assert.equal(oreCustody.getLedgerSnapshot().writtenOffUnits, 0);
});

test("a stock fleet's transient cargo is still written off on teardown", (t) => {
  oreCustody.resetLedger();
  const miner = hull(300);
  const hauler = hull(100);
  const { scene, cans } = fixture(t, { ships: [miner, hauler] });
  seedHold(miner);
  seedHold(hauler);
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    source: "gm",
    operatorKind: "test_stock_operator",
    operatorID: "stock-1",
    minerEntityIDs: [miner.itemID],
    haulerEntityIDs: [hauler.itemID],
    onGridSupport: true,
    originAnchor: { position: { x: 0, y: 0, z: 5_000_000 } },
  });
  assert.equal(fleet.cargoTransient, true);

  ops.destroyManagedMiningFleet(fleet.fleetID, {
    operatorKind: "test_stock_operator",
    operatorID: "stock-1",
    scene,
    reason: "test_teardown",
  });

  assert.equal(cans.length, 0, "no can is dropped for a stock fleet");
  assert.equal(oreCustody.getLedgerSnapshot().writtenOffUnits, 400);
});
