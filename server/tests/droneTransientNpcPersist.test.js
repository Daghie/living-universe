"use strict";
// Port 261108.1, CPL G4 row D1: stock now writes a drone back with updateInventoryItemSuccessOnly.
// An LU transient NPC drone has no inventory row, so its persist must succeed without writing one
// (and without failing the drone's tick). Control: a player drone with no row still reports failure.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const droneRuntime = require("../src/services/drone/droneRuntime");
const itemStore = require("../src/services/inventory/itemStore");

const { persistDroneEntityState } = droneRuntime._testing;

function drone(extra = {}) {
  return { itemID: 990_000_101, kind: "drone", typeID: 2488, systemID: 30000142, controllerID: 990_000_100,
    position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, ...extra };
}

test("D1: a transient NPC drone persists as success and writes no inventory row", () => {
  const entity = drone({ transientNpcDrone: true });
  assert.equal(persistDroneEntityState(entity).success, true);
  assert.equal(itemStore.findItemById(entity.itemID) || null, null, "no row created");
});

test("D1 control: a drone without the transient flag and without a row reports failure", () => {
  assert.equal(persistDroneEntityState(drone({ itemID: 990_000_102 })).success, false);
});
