"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const observe = require("../src/space/npc/ambientTraffic/livingEscortObserve");

test("D3 livingEscortObserve: one line per change per hull and kind; reset lets the same facts log again", t => {
  const logger = require("../src/utils/logger");
  const lines = [];
  t.mock.method(logger, "info", line => { lines.push(String(line)); });
  const hull = { itemID: 7, livingUniverseFlightID: "wing a" }, other = { itemID: 8, livingUniverseFlightID: "wing a" };
  for (let i = 0; i < 10; i++) observe.note(hull, "order", { type: "attack", target: 5, success: 1 });
  assert.equal(lines.length, 1, "ten identical facts: one line");
  assert.equal(lines[0], "[LivingEscortStay] ship=7 flight=wing_a kind=order type=attack target=5 success=1");
  observe.note(hull, "order", { type: "follow", target: 9, success: 1 });
  assert.equal(lines.length, 2, "a changed fact: a new line");
  observe.note(other, "order", { type: "follow", target: 9, success: 1 });
  assert.equal(lines.length, 3, "another hull has its own state");
  observe.note(hull, "stay-end", { reason: "deadline" });
  assert.equal(lines.length, 4, "another kind is separate");
  observe.note(hull, "stay-end", { reason: "deadline" });
  assert.equal(lines.length, 4);
  observe.reset(hull, "stay-end");
  observe.note(hull, "stay-end", { reason: "deadline" });
  assert.equal(lines.length, 5, "after reset the same facts log again (a new stay)");
  assert.equal(observe.note(null, "order", {}), false);
});
