"use strict";
require("./helpers/isolatedGameStore");
const test = require("node:test"), assert = require("node:assert/strict");

// Port review F5: a node graph pays an item (atom 269) or ISK (atom 363). LU saves the character row
// and the item row apart, and the receipt key of a reward holds the graph's random id. So the row with
// that id is saved BEFORE the reward (nodeGraphRuntime.js -> dungeonSaveFence.beforeGraphReward): a
// process killed at any point after that asks again with the SAME key, and the receipt pays once.
//
// The graph runtime and the fence are real. The character table is a memory copy and a disk copy; a
// kill throws the memory copy away. The payer keeps receipts by key, on disk at once: the worst case.

const CHARACTER = 90_000_001;
const REWARDS = { 269: { type_id: 34, quantity: 1 }, 363: { isk_amount: 1000 } };
const clone = value => JSON.parse(JSON.stringify(value));

function setUp(t, atomID) {
  const { createNodeGraphRuntime } = require("../src/services/nodegraph/nodeGraphRuntime");
  const characters = require("../src/services/character/characterState");
  const store = require("../src/gameStore");
  const rows = { [CHARACTER]: { stationID: 60_003_760, corporationID: 1_000_125 } };
  const world = { memory: clone(rows), disk: clone(rows), asked: [], receipts: new Set(), paid: 0,
    timeouts: 0, refuse: false, saves: 0, kill: null };
  t.mock.method(characters, "getCharacterRecord", id => world.memory[id] || null);
  t.mock.method(characters, "updateCharacterRecord", (id, change) => {
    world.memory[id] = clone(change(world.memory[id]));
    return { success: true };
  });
  t.mock.method(store, "flushTableSync", (table, options) => {
    if (table !== "characters") return { success: true };
    assert.equal(options?.caller, "nodegraph.reward");
    assert.ok(options.syncWaitMs > 0 && options.syncWaitMs <= 1000, "one try holds the game for a second at most");
    world.saves += 1;
    if (world.refuse) return { success: false, errorMsg: "DISK_FULL" };
    if (world.timeouts > 0) { world.timeouts -= 1; return { success: false, timedOut: true, errorMsg: "WAIT" }; }
    world.disk = clone(world.memory);
    return { success: true };
  });
  const pay = key => {
    world.asked.push(key);
    if (world.kill === "before") throw new Error("killed before the reward");
    if (!world.receipts.has(key)) { world.receipts.add(key); world.paid += 1; }
    if (world.kill === "after") throw new Error("killed after the reward");
  };
  t.mock.method(require("../src/services/inventory/itemCustody"), "transfer", request => {
    pay(request.idempotencyKey);
    return { success: true, data: { items: [{ itemID: 1 }] } };
  });
  t.mock.method(require("../src/services/account/nodeGraphReward"), "grantTaxedIskOnce", async (_id, _amount, key) => {
    pay(key);
    return { success: true };
  });
  const graph = { rootNodeIDs: ["1"], nodesByID: { 1: { nodeID: "1", nodeTypeID: 4, atomID, nodeParameters: {},
    atomParameters: REWARDS[atomID] || { checkpoint_id: 7 }, connections: {} } } };
  // A new process: a new graph runtime, and only what the disk holds.
  world.start = () => {
    world.memory = clone(world.disk);
    world.kill = null;
    return createNodeGraphRuntime({ getGraphDefinition: () => graph, getClientGraphDefinition: () => null });
  };
  const session = { characterID: CHARACTER };
  world.play = runtime => runtime.startServerGraph(session, 1);
  return world;
}

async function killAndComeBack(world, kill) {
  const first = world.start();
  world.kill = kill;
  await assert.rejects(world.play(first), new RegExp(`killed ${kill} the reward`));
  await world.play(world.start());
}

for (const [atomID, name] of [[269, "item"], [363, "ISK"]]) {
  for (const kill of ["before", "after"]) {
    test(`${name}: killed ${kill} the reward, the graph asks again with the same key and pays once`, async t => {
      const world = setUp(t, atomID);
      await killAndComeBack(world, kill);
      assert.equal(world.asked.length, 2, "the reward is asked again after the restart");
      assert.equal(world.asked[0], world.asked[1]);
      assert.equal(world.paid, 1);
    });
  }

  test(`${name}: the check bites: without the save before the reward it is paid twice`, async t => {
    const world = setUp(t, atomID);
    t.mock.method(require("../src/_secondary/dungeonSaveFence"), "beforeGraphReward", async () => {});
    await killAndComeBack(world, "after");
    assert.equal(world.saves, 0);
    assert.notEqual(world.asked[0], world.asked[1], "the restarted graph has a new id");
    assert.equal(world.paid, 2);
  });

  test(`${name}: a save that runs out of time twice is tried again, then the reward is paid once`, async t => {
    const world = setUp(t, atomID);
    world.timeouts = 2;
    await world.play(world.start());
    assert.equal(world.saves, 3);
    assert.equal(world.paid, 1);
  });

  test(`${name}: no save, no reward; it is paid once when the pilot comes back`, async t => {
    const world = setUp(t, atomID);
    const runtime = world.start();
    world.refuse = true;
    await assert.rejects(world.play(runtime), /NODEGRAPH_CHECKPOINT_FLUSH_FAILED/);
    assert.deepEqual(world.asked, []);
    world.refuse = false;
    await world.play(runtime);
    assert.equal(world.paid, 1);
  });
}

test("a save that never comes in time ends after 40 tries, with a pause between them", async () => {
  const { beforeGraphReward } = require("../src/_secondary/dungeonSaveFence");
  let tries = 0, pauses = 0;
  const late = { flushTableSync: () => { tries += 1; return { success: false, timedOut: true, errorMsg: "WAIT" }; } };
  await assert.rejects(beforeGraphReward(269, late, async ms => { assert.equal(ms, 250); pauses += 1; }),
    /NODEGRAPH_CHECKPOINT_FLUSH_FAILED/);
  assert.equal(tries, 40);
  assert.equal(pauses, 39);
});

test("a graph step that pays nothing (checkpoint, atom 204) waits for no save", async t => {
  const world = setUp(t, 204);
  await world.play(world.start());
  assert.equal(world.saves, 0);
  assert.deepEqual(world.asked, []);
  assert.equal(world.memory[CHARACTER].serverNodeGraphCheckpoints[1], 7);
});
