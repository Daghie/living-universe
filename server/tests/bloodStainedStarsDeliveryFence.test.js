"use strict";

// Port 261115.2 (persistence review 4a): the Blood Stained Stars site tick calls
// deliveryReceived on every tick while the owner ship is in the delivery room. Stock's
// durable custody check (missionRescueCargo getDurableDeliveryQuantity) fences the whole
// items table. The live rows are counted first, so a partial delivery runs no fence; the
// one fence runs on the delivery tick.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const gameStore = require("../src/gameStore");
const itemStore = require("../src/services/inventory/itemStore");
const { deliveryReceived } = require("../src/services/dungeon/bloodStainedStarsRuntime");

const CONTAINER_ITEM = 990001, TYPE = 34;
const policy = { containerKey: "rescue", containerTypeID: 17366, containerObjectID: 4242, typeID: TYPE, quantity: 5 };
const container = { itemID: CONTAINER_ITEM, dungeonMaterializedContainer: true, dungeonSiteContentRole: "mission_delivery",
  dungeonSiteContentKey: "rescue", typeID: 17366, ownerID: 500021, dunObjectID: 4242 };
const row = (itemID, quantity) => ({ itemID, ownerID: 500021, locationID: CONTAINER_ITEM, flagID: 0, typeID: TYPE, quantity });
let rows = [];

function watch(t) {
  const counts = { items: 0, reads: 0 };
  t.mock.method(itemStore, "listContainerItems", () => rows.map((entry) => ({ ...entry })));
  t.mock.method(gameStore, "flushTableSync", (table) => {
    if (table === "items") counts.items += 1;
    return { success: true };
  });
  t.mock.method(gameStore, "waitForTableFlush", () => Promise.resolve());
  t.mock.method(gameStore, "readPersisted", (table, path) => {
    counts.reads += 1;
    const id = Number(path.slice(1));
    return { success: true, data: rows.find((entry) => entry.itemID === id) || null };
  });
  return counts;
}

test("a partial delivery runs no items fence and no custody read, tick after tick", t => {
  rows = [row(1, 2), row(2, 2)];
  const counts = watch(t);
  for (let tick = 0; tick < 20; tick += 1) {
    assert.equal(deliveryReceived({ instanceID: 1 }, policy, [container]), false);
  }
  assert.equal(counts.items, 0, "no flushTableSync(items) while fewer than policy.quantity units are in");
  assert.equal(counts.reads, 0, "no custody read either: the live rows fall short");
});

test("the delivery tick fences once and reports the delivery", t => {
  rows = [row(1, 2), row(2, 3)];
  const counts = watch(t);
  assert.equal(deliveryReceived({ instanceID: 1 }, policy, [container]), true);
  assert.equal(counts.items, 1, "one fence, on the delivery tick");
  assert.equal(counts.reads, 2, "one custody read per row");
});
