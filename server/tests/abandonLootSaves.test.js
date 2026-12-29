"use strict";

// Owner rule 23 Dec 2026: wrecks are stock EveJS's. "Abandon All Wrecks" writes the mark on each item row and
// leaves the saving to the normal timer; LU 1.0.2 saved the whole items table once per wreck, on the game
// thread, and refused the abandon when that save failed.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

test("abandoning 20 wrecks saves no table at once, and a stalled disk does not refuse it", (t) => {
  // Before the first load of the space modules: they take these functions out of itemStore when they load.
  const itemStore = require("../src/services/inventory/itemStore");
  const rows = new Map();
  t.mock.method(itemStore, "updateInventoryItem", (itemID, update) => {
    const previousData = rows.get(itemID);
    const data = typeof update === "function" ? update(previousData) : update;
    rows.set(itemID, data);
    return { success: true, data, previousData };
  });
  require("../src/space/runtime");
  const { markInventoryEntityLootAbandoned, isInventoryLootAbandoned } = require("../src/space/runtime/inventoryLootRights");
  const gameStore = require("../src/gameStore");
  const saves = [];
  const savers = Object.keys(gameStore).filter((name) => /^flush/.test(name) && typeof gameStore[name] === "function");
  assert.ok(savers.includes("flushTableSync"), "control: the save LU 1.0.2 asked for is watched");
  for (const name of savers) {
    t.mock.method(gameStore, name, (table) => { saves.push(`${name} ${table}`); return { success: false, errorMsg: "DISK_STALLED" }; });
  }
  for (let itemID = 1; itemID <= 20; itemID += 1) {
    rows.set(itemID, { itemID, customInfo: JSON.stringify({ evejsLoot: { corporationID: 7 } }) });
    const wreck = { itemID, kind: "wreck", ownerID: 140000005 };
    assert.equal(markInventoryEntityLootAbandoned(wreck), true, `wreck ${itemID}`);
    assert.equal(wreck.lootAbandoned, true);
    assert.equal(isInventoryLootAbandoned(rows.get(itemID)), true, "the mark is on the item's own row");
    assert.equal(JSON.parse(rows.get(itemID).customInfo).evejsLoot.corporationID, 7, "the other loot rights stay");
  }
  assert.deepEqual(saves, []);
});
