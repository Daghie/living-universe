"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningSiteFence } = require("../src/_secondary/miningSiteFence");

function fixture(intervalMs = 5_000) {
  const persisted = [];
  let durable = true;
  const fence = createMiningSiteFence({ intervalMs, persist: nowMs => (persisted.push(nowMs), durable) });
  const wing = (id, materialized = false) => ({ flightID: id, materialized, miningSiteTransition: { atMs: 0 } });
  return { fence, persisted, wing, set durable(value) { durable = value; } };
}

test("forty virtual site changes in one window share one write", () => {
  const f = fixture();
  const wings = Array.from({ length: 40 }, (_, i) => f.wing(`w${i}`));
  assert.equal(f.fence(1_000, wings[0]), true, "the first change fences at once");
  for (const wing of wings.slice(1)) {
    assert.deepEqual(f.fence(1_000 + Number(wing.flightID.slice(1)), wing), { deferred: true, retryAtMs: 6_000 });
  }
  assert.equal(f.persisted.length, 1);
  assert.equal(f.fence(6_000, wings[1]), true, "the next slot fences again");
  for (const wing of wings.slice(2)) assert.equal(f.fence(6_000, wing), true, "and covers every earlier change");
  assert.deepEqual(f.persisted, [1_000, 6_000]);
  assert.deepEqual(f.fence.work, { fences: 2, covered: 38, deferred: 39 });
});

test("only a fence after a change's first ask covers it, and a new transition is a new change", () => {
  const f = fixture();
  const wing = f.wing("wing");
  assert.equal(f.fence(1_000, f.wing("other")), true);
  const first = wing.miningSiteTransition;
  assert.equal(f.fence(1_001, wing).deferred, true, "asked after the 1,000 fence: not covered by it");
  wing.miningSiteTransition = { atMs: 1_500 };
  assert.equal(f.fence(6_000, f.wing("third")), true);
  assert.deepEqual(f.fence(6_001, wing), { deferred: true, retryAtMs: 11_000 },
    "the replacement transition is first asked after the 6,000 fence, so it waits for the next one");
  wing.miningSiteTransition = first;
  assert.equal(f.fence(6_002, wing), true, "the original change was asked before the 6,000 fence");
  assert.deepEqual(f.persisted, [1_000, 6_000]);
});

test("a materialized wing fences at once, and a failed write covers nothing", () => {
  const f = fixture();
  assert.equal(f.fence(1_000, f.wing("a")), true);
  assert.equal(f.fence(1_001, f.wing("seen", true)), true, "a watched wing does not wait for the slot");
  f.durable = false;
  const virtual = f.wing("v");
  assert.equal(f.fence(10_000, virtual), false);
  f.durable = true;
  assert.equal(f.fence(10_001, virtual), true, "the change is fenced on its own retry");
  assert.deepEqual(f.persisted, [1_000, 1_001, 10_000, 10_001]);
});

test("a clock that moves backwards is not held for the old slot", () => {
  const f = fixture();
  assert.equal(f.fence(50_000, f.wing("a")), true);
  assert.equal(f.fence(1_000, f.wing("b")), true);
});
