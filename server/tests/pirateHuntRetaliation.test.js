"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const orders = require("../src/space/npc/pirateHuntOrders");
const behavior = require("../src/space/npc/npcBehaviorLoop").__testing;

test("a stalking pirate may return fire without committing its hunt", () => {
  const now = 100000;
  const entity = { itemID: 100, livingUniversePirate: true, livingUniverseFlightID: "scout" };
  const attacker = { itemID: 200 };
  const controller = { lastAggressorID: 200, lastAggressedAtMs: now };
  orders.reset({ flights: {} }, null);
  orders.enable(true);
  orders.set({ flightID: "scout" }, { mode: "stalking" });
  assert.equal(orders.allows(entity, attacker, now, controller), true);
  assert.equal(orders.allows(entity, { itemID: 201 }, now, controller), false);
  controller.lastAggressorOwnerID = 900;
  assert.equal(orders.allows(entity, { itemID: 202, session: { characterID: 900 } }, now, controller), true);
  assert.equal(orders.allows(entity, attacker, now + 60001, controller), false);
  assert.equal(orders.get(entity, now).mode, "stalking");
  assert.equal(behavior.handlePirateHuntOrder({}, entity, controller, now), false,
    "hunt movement must not clear the retaliating ship's locks and weapons");
  orders.reset(null, null);
});
