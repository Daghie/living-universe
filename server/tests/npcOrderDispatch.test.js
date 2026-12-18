"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createNpcOrderDispatch } = require(path.join(__dirname, "../src/space/npc/npcOrderDispatch"));

// A stand-in for the order port: it hands out a fresh orderID per call and records
// what it was asked to do, which is the whole of what the dispatch depends on.
function fakeNpc(entityIDs = [1, 2, 3]) {
  const controllers = new Map(entityIDs.map((id) => [id, { manualOrder: null }]));
  const calls = [];
  let sequence = 0;
  return {
    controllers, calls,
    getControllerByEntityID: (id) => controllers.get(id) || null,
    issueManualOrder(id, order) {
      calls.push({ id, order });
      const controller = controllers.get(id);
      if (!controller) return { success: false, errorMsg: "NPC_NOT_FOUND" };
      if (order.type === "resume") { controller.manualOrder = null; return { success: true }; }
      const orderID = `order-${++sequence}`;
      controller.manualOrder = { ...order, orderID };
      return { success: true, orderID };
    },
  };
}

const dispatchOn = (npc) => createNpcOrderDispatch({ npc: () => npc });

test("spreads a wing across the targets and focuses when told to", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  assert.equal(dispatch.engage({ ownerID: "op", entityIDs: [1, 2, 3], targetIDs: [70, 80] }), 3);
  assert.deepEqual(npc.calls.map((c) => c.order.targetID), [70, 80, 70]);

  const focused = fakeNpc();
  const escort = dispatchOn(focused);
  escort.engage({ ownerID: "escort", entityIDs: [1, 2, 3], targetIDs: [70, 80], spread: false });
  assert.deepEqual(focused.calls.map((c) => c.order.targetID), [70, 70, 70]);
});

test("an order already on target is left alone, and a switch re-issues", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  dispatch.engage({ ownerID: "op", entityIDs: [1], targetIDs: [70] });
  assert.equal(npc.calls.length, 1);
  dispatch.engage({ ownerID: "op", entityIDs: [1], targetIDs: [70] });
  assert.equal(npc.calls.length, 1, "re-issuing an identical order would reset the think clock");
  dispatch.engage({ ownerID: "op", entityIDs: [1], targetIDs: [90] });
  assert.deepEqual(npc.calls.at(-1).order, { type: "attack", targetID: 90 });
});

test("stand-down resumes only the orders this owner still holds", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  dispatch.engage({ ownerID: "defence", entityIDs: [1, 2], targetIDs: [70] });
  dispatch.engage({ ownerID: "escort", entityIDs: [3], targetIDs: [80] });
  npc.calls.length = 0;
  dispatch.clear({ ownerID: "defence" });
  assert.deepEqual(npc.calls, [
    { id: 1, order: { type: "resume" } },
    { id: 2, order: { type: "resume" } },
  ], "the escort's hull is another owner's order and is not stood down");
  assert.equal(dispatch.size(), 1);
});

test("an order overwritten by somebody else is released, never resumed", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  dispatch.engage({ ownerID: "defence", entityIDs: [1], targetIDs: [70] });
  // A rebuilt controller, or a chat command, hands out a new orderID.
  npc.controllers.get(1).manualOrder = { type: "attack", targetID: 99, orderID: "someone-else" };
  npc.calls.length = 0;
  dispatch.clear({ ownerID: "defence" });
  assert.deepEqual(npc.calls, [], "resuming here would cancel an order we did not place");
  assert.equal(dispatch.size(), 0, "but the entry goes, so we cannot resume it later either");
});

test("clear scoped to one flight leaves the same owner's other hulls engaged", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  dispatch.engage({ ownerID: "op", entityIDs: [1, 2, 3], targetIDs: [70] });
  npc.calls.length = 0;
  dispatch.clear({ ownerID: "op", entityIDs: [2] });
  assert.deepEqual(npc.calls, [{ id: 2, order: { type: "resume" } }]);
  assert.equal(dispatch.size(), 2);
});

test("pruning drops hulls whose controller is gone, so the cache cannot grow forever", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  dispatch.engage({ ownerID: "op", entityIDs: [1, 2, 3], targetIDs: [70] });
  npc.controllers.delete(2);
  dispatch.prune();
  assert.equal(dispatch.size(), 2);
});

test("a refused order is not remembered as ours", () => {
  const npc = fakeNpc([1]);
  const dispatch = dispatchOn(npc);
  assert.equal(dispatch.engage({ ownerID: "op", entityIDs: [1, 404], targetIDs: [70] }), 1);
  assert.equal(dispatch.size(), 1);
});

test("no targets is not an engagement", () => {
  const npc = fakeNpc();
  const dispatch = dispatchOn(npc);
  assert.equal(dispatch.engage({ ownerID: "op", entityIDs: [1], targetIDs: [] }), 0);
  assert.equal(npc.calls.length, 0);
});
