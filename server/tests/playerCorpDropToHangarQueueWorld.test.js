"use strict";

// The production persistence lane (direct worker lane, queued durable fences on):
// a hangar drop's record is handed to the save journal with handoffFence and
// nothing waits on the game thread. While the worker still holds the batch the
// fence answers pending: the drop stands, its division is queued, and Stack All
// runs once the record is durable (restackQueued; in the server its own timer),
// with the drop's record following the merge so a retry answers the survivor.
// playerCorpDropToHangarWorld.test.js covers the lane default (queue off: the
// fence is synchronous there and the stacking immediate).

require("./helpers/testEnv")({ durableFenceQueue: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const src = path.join(__dirname, "..", "src");

const CORP = 98000001;
const PLAYER = 90000001;
const STATION = 60003760;
const OFFICE = 77000911;
const DIV1 = 115;
const PLAYER_HANGAR = 4;
const TRITANIUM = 34;

test("queued fences: a pending handoff never blocks the drop; the division stacks once the record is durable", { skip }, async (t) => {
  const engine = require(path.join(src, "modApi"));
  const itemStore = require(path.join(src, "services/inventory/itemStore"));
  const invBrokerItemCustody = require(path.join(src, "services/inventory/invBrokerItemCustody"));
  const { createCorpHome } = require(path.join(src, "_secondary/playerCorporations/playerCorpHome"));
  const { createTableRepo } = require(path.join(src, "_secondary/playerCorporations/adapters/tableRepo"));
  const { HANGAR_DROPS_TABLE } = require(path.join(src, "_secondary/playerCorporations/wiring"));
  assert.equal(engine.gameStore.isDurableFenceQueueEnabled(), true, "this file runs with queued fences, as production does");
  const warnings = [];
  const timers = [];
  const repo = createTableRepo(engine.gameStore, { table: HANGAR_DROPS_TABLE });
  const home = createCorpHome({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: STATION } : null),
    getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 30000142, stationName: "Home" } : null),
    getCorporationOffices: (id) => (id === CORP ? [{ officeID: OFFICE, stationID: STATION }] : []),
    itemStore,
    fanOfficeChanges: () => {},
    repo,
    table: HANGAR_DROPS_TABLE,
    claimedItemIDs: () => new Set(),
    mergeStacks: (command) => invBrokerItemCustody.mergeStacks(command),
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    log: { warn: (text) => warnings.push(text), info: () => {} },
  });
  const grant = (typeID, quantity, receiptKey) => {
    const granted = itemStore.grantItemsToOwnerLocationIdempotent(PLAYER, STATION, PLAYER_HANGAR, [{ itemType: typeID, quantity }], { receiptKey });
    assert.equal(granted.success, true, granted.errorMsg);
    return Number(granted.data.changes.find((change) => change && change.item).item.itemID);
  };
  const rows = () => (itemStore.listContainerItems(CORP, OFFICE, DIV1) || [])
    .map((row) => [Number(row.itemID), Number(row.typeID), Number(row.quantity)]).sort((a, b) => a[0] - b[0]);

  const first = grant(TRITANIUM, 100, "queue-world:seed");
  assert.equal(itemStore.transferItemToOwnerLocation(first, CORP, OFFICE, DIV1, null).success, true);
  const carried = grant(TRITANIUM, 60, "queue-world:carried");

  const moved = home.dropToHangar({
    corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "queue-world:move",
    items: [{ itemID: carried, quantity: 60, receiptKey: "playerCorp:queue-world:move" }],
  });
  assert.equal(moved.success, true, moved.errorMsg);
  const deferred = rows().length === 2;
  t.diagnostic(`handoff at the drop: ${deferred ? "pending (stacking queued)" : "durable (stacked at once)"}`);
  if (deferred) {
    assert.deepEqual(moved.data.itemIDs, [carried], "the drop answers the row its goods are in now");
    assert.equal(timers.length, 1, "a timer, not a wait");
    // Let the worker acknowledge the batch, then run what the timer would.
    for (let tries = 0; tries < 20 && rows().length > 1; tries += 1) {
      await engine.gameStore.waitForTableFlush(HANGAR_DROPS_TABLE);
      home.restackQueued();
    }
  }
  assert.deepEqual(rows(), [[first, TRITANIUM, 160]], "one stack in the lowest itemID");
  const record = repo.read(HANGAR_DROPS_TABLE, `/hangarDrops/${CORP}:queue-world%3Amove`);
  assert.equal(record.success, true);
  assert.deepEqual(record.data.itemIDs, [first], "the record follows the merge");
  const again = home.dropToHangar({
    corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "queue-world:move",
    items: [{ itemID: carried, quantity: 60, receiptKey: "playerCorp:queue-world:move" }],
  });
  assert.equal(again.data.duplicate, true);
  assert.deepEqual(again.data.itemIDs, [first], "a retry answers the surviving stack");
  assert.deepEqual(warnings, []);
});
