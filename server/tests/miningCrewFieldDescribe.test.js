"use strict";
require("./helpers/testEnv")();

// The mining engine's read for a hired crew's booster positioning
// (miningNpcOperations.describeManagedCrewField), over a hand-built scene: a crew of
// one miner and one Orca on a belt of three rocks, one of them mined out.

const test = require("node:test");
const assert = require("node:assert/strict");
const ops = require("../src/services/mining/miningNpcOperations");
const npcService = require("../src/space/npc");

const SYSTEM_ID = 30000140;
const OWNER = { operatorKind: "industrial_hireling", operatorID: "contract-1" };
const ORCA_TYPE_ID = 28606;

function rock(itemID, x) {
  return {
    itemID, kind: "asteroid", typeID: 1230, systemID: SYSTEM_ID, bubbleID: 1, radius: 100,
    position: { x, y: 0, z: 0 },
  };
}

function hull(itemID, typeID, x, extra = {}) {
  return {
    itemID, kind: "ship", nativeNpc: true, typeID, systemID: SYSTEM_ID, bubbleID: 1,
    mode: "STOP", position: { x, y: 0, z: 0 }, ...extra,
  };
}

function fixture(t) {
  const rocks = [rock(201, 2000), rock(202, 9000), rock(203, 15000)];
  const miner = hull(101, 32880, 0, { targetEntityID: 202 });
  const orca = hull(102, ORCA_TYPE_ID, 500);
  const byID = new Map([...rocks, miner, orca].map((entity) => [entity.itemID, entity]));
  const states = new Map([
    [201, { entityID: 201, remainingQuantity: 1000, unitVolume: 0.1, yieldKind: "ore", yieldTypeID: 1230 }],
    [202, { entityID: 202, remainingQuantity: 400, unitVolume: 0.1, yieldKind: "ore", yieldTypeID: 1230 }],
    [203, { entityID: 203, remainingQuantity: 0, unitVolume: 0.1, yieldKind: "ore", yieldTypeID: 1230 }],
  ]);
  const scene = {
    systemID: SYSTEM_ID,
    staticEntities: rocks,
    dynamicEntities: new Map([[miner.itemID, miner], [orca.itemID, orca]]),
    _miningRuntimeState: { byEntityID: states, persistedByEntityID: {} },
    getEntityByID: (id) => byID.get(id) || null,
    getDynamicEntities: () => [miner, orca],
    getBubbleScopedStaticEntitiesForPosition: () => rocks,
  };
  const fleet = ops._testing.createMiningFleetRecord({
    scene,
    systemID: SYSTEM_ID,
    ...OWNER,
    minerEntityIDs: [miner.itemID, orca.itemID],
    miningWorkerEntityIDs: [miner.itemID],
    miningSupportEntityIDs: [orca.itemID],
    originAnchor: { position: { x: 0, y: 0, z: 0 } },
  });
  t.after(() => ops._testing.miningFleetStateByID.delete(fleet.fleetID));
  // The engine keeps only hulls an NPC controller drives; these hulls have one.
  t.mock.method(npcService, "getControllerByEntityID", (id) => (byID.has(id) ? { entityID: id } : null));
  return { scene, fleet, miner, orca };
}

test("a crew's field: rocks with ore left in m3, its booster by hull name, its miners and their rocks", (t) => {
  const { scene, fleet } = fixture(t);
  const field = ops.describeManagedCrewField(fleet.fleetID, { ...OWNER, scene });
  assert.ok(field, "the crew is on grid");
  assert.equal(field.fleetID, fleet.fleetID);
  assert.deepEqual(field.rocks.map((entry) => [entry.id, Math.round(entry.oreM3)]), [[201, 100], [202, 40]]);
  assert.deepEqual(field.boosters.map((entry) => entry.id), [102]);
  assert.equal(field.boosters[0].warping, false);
  // The hull name comes from reference data; a tree without it reads no name.
  assert.ok(["Orca", ""].includes(field.boosters[0].typeName));
  assert.deepEqual(field.miners, [{ id: 101, position: { x: 0, y: 0, z: 0 }, targetID: 202 }]);
  assert.deepEqual(field.orders, {});
});

test("the hulls' current orders come with the field, and reading changes nothing", (t) => {
  const { scene, fleet } = fixture(t);
  const ordered = ops.setManagedCrewShipOrders(fleet.fleetID, [102], { kind: "move", point: { x: 1, y: 2, z: 3 } }, OWNER);
  assert.equal(ordered.success, true, ordered.errorMsg);
  const before = JSON.stringify(fleet.shipOrdersByEntityID);
  const field = ops.describeManagedCrewField(fleet.fleetID, { ...OWNER, scene });
  assert.deepEqual(field.orders, { 102: { kind: "move", point: { x: 1, y: 2, z: 3 } } });
  assert.equal(JSON.stringify(fleet.shipOrdersByEntityID), before);
});

test("another owner, or no scene, reads nothing", (t) => {
  const { scene, fleet } = fixture(t);
  assert.equal(ops.describeManagedCrewField(fleet.fleetID, { operatorKind: "industrial_hireling", operatorID: "other", scene }), null);
  assert.equal(ops.describeManagedCrewField(fleet.fleetID + 1, { ...OWNER, scene }), null);
});
