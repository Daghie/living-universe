"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const orders = require("../src/space/npc/pirateHuntOrders");
const memory = require("../src/space/npc/npcThreatMemory");

function fixture(t, { scout = true, stage = "travel" } = {}) {
  const flight = { flightID: "scout", pirateRole: scout ? "scout" : null,
    missionJourney: { stage }, actorIDs: ["pilot"] };
  const entity = { itemID: 1, livingUniversePirate: true, livingUniverseFlightID: flight.flightID };
  const target = { itemID: 2 }, other = { itemID: 3 }, controller = {};
  orders.enable(true);
  orders.reset({ flights: { scout: flight } }, null);
  t.after(() => { orders.reset(null, null); orders.enable(true); });
  return { flight, entity, target, other, controller,
    allows: (target = { itemID: 2 }, now = 10_000) => orders.allows(entity, target, now, controller) };
}

test("a travelling scout keeps staging movement but declines unprovoked targets", t => {
  const f = fixture(t);
  assert.equal(orders.get(f.entity, 10_000).mode, "staging");
  assert.equal(f.allows(f.target), false);
});

test("a holding scout keeps stalking movement and declines unprovoked targets", t => {
  const f = fixture(t, { stage: "holding" });
  assert.equal(orders.get(f.entity, 10_000).mode, "stalking");
  assert.equal(f.allows(f.target), false);
});

for (const mode of ["staging", "stalking", "returning", "regrouping"]) {
  test(`a scout in ${mode} declines first fire without changing its movement mode`, t => {
    const f = fixture(t, { stage: "holding" });
    orders.set(f.flight, { mode, targetID: f.target.itemID });
    assert.equal(orders.get(f.entity, 10_000).mode, mode);
    assert.equal(f.allows(f.target), false);
    assert.equal(f.allows(f.other), false);
  });
}

test("a scout with hunts disabled keeps a null movement order and declines first fire", t => {
  const f = fixture(t);
  orders.enable(false);
  assert.equal(orders.get(f.entity, 10_000), null);
  assert.equal(f.allows(f.target), false);
});

test("committed scouts obey the named target, fitted tackle and response release", t => {
  const f = fixture(t, { stage: "holding" });
  const order = { mode: "committed", targetID: f.target.itemID,
    tackleIDs: [f.entity.itemID], attackReleased: false };
  orders.set(f.flight, order);
  assert.equal(orders.get(f.entity, 10_000).role, "tackle");
  assert.equal(f.allows(f.target), true);
  assert.equal(f.allows(f.other), false);
  order.tackleIDs = [99];
  assert.equal(orders.get(f.entity, 10_000).mode, "staging");
  assert.equal(f.allows(f.target), false, "an unreleased response keeps holding");
  order.attackReleased = true;
  assert.equal(orders.get(f.entity, 10_000).role, "response");
  assert.equal(f.allows(f.target), true);
  assert.equal(f.allows(f.other), false);
});

test("a shot scout admits its attacker through threat memory and stops after that memory expires", t => {
  const f = fixture(t);
  memory.note(f.controller, f.target.itemID, 10_000, { damageDone: 1 });
  assert.equal(f.allows(f.target), true);
  assert.equal(f.allows(f.other), false);
  assert.equal(f.allows(f.target, 70_001), false);
});

test("non-scout raiders keep staging, returning and regrouping first-fire admission", t => {
  const f = fixture(t, { scout: false, stage: "holding" });
  for (const mode of ["staging", "returning", "regrouping"]) {
    orders.set(f.flight, { mode });
    assert.equal(orders.get(f.entity, 10_000).mode, mode);
    assert.equal(f.allows(f.target), true);
  }
  orders.set(f.flight, null);
  f.flight.missionJourney.stage = "travel";
  assert.equal(f.allows(f.target), true);
  f.flight.pirateRole = "scout";
  assert.equal(f.allows(f.target), false, "role changes are visible without a stale admission cache");
});
