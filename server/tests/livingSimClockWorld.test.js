"use strict";

// The Living Universe clock against a real store: the offset and the e2e marker
// survive a reboot of the world, and a world without the marker cannot be moved.
// (Ported from upstream 45793f32; the population-plan case joins with the sweep.)
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const DAY_MS = 24 * 60 * 60 * 1000;

test("the clock's offset and e2e marker are world state that a later boot reads back", { skip }, () => {
  const { createTableRepository } = require("../src/gameStore/tableRepository");
  const { createLivingSimClock, ROW_TABLE, ROW_KEY } = require("../src/space/npc/ambientTraffic/livingSimClock");
  const store = createTableRepository("in-space");
  const seeded = store.write(ROW_TABLE, `/${ROW_KEY}`, { e2eWorld: true, offsetMs: 0, savedWorld: "probe" });
  assert.equal(seeded.success, true, `seeding the marker: ${seeded.errorMsg}`);

  const first = createLivingSimClock({ store });
  assert.equal(first.isE2eWorld(), true);
  first.advance(3 * DAY_MS);
  first.persist();

  const reboot = createLivingSimClock({ store });
  assert.equal(reboot.getOffsetMs(), 3 * DAY_MS);
  assert.ok(Math.abs(reboot.now() - (Date.now() + 3 * DAY_MS)) < 5_000);
  assert.equal(reboot.getMarker().savedWorld, "probe");

  store.remove(ROW_TABLE, `/${ROW_KEY}`);
  const unmarked = createLivingSimClock({ store });
  assert.equal(unmarked.isE2eWorld(), false, "a world without the row is not an e2e world");
  assert.equal(unmarked.getOffsetMs(), 0);
});

test("a world without the marker is never moved and never gets a clock row", { skip }, () => {
  const { createTableRepository } = require("../src/gameStore/tableRepository");
  const { createLivingSimClock, ROW_TABLE, ROW_KEY } = require("../src/space/npc/ambientTraffic/livingSimClock");
  const store = createTableRepository("in-space");
  store.remove(ROW_TABLE, `/${ROW_KEY}`);
  const clock = createLivingSimClock({ store });
  assert.deepEqual(clock.advanceWorld(DAY_MS), { success: false, errorMsg: "NOT_E2E_WORLD" });
  assert.equal(clock.advance(DAY_MS), 0);
  clock.persist();
  assert.equal(clock.getOffsetMs(), 0);
  assert.equal(store.read(ROW_TABLE, `/${ROW_KEY}`).success, false, "no row was created");
});

test("a population planned without a time is planned on the Living Universe clock", { skip }, () => {
  const clock = require("../src/space/npc/ambientTraffic/livingSimClock").getDefaultLivingSimClock();
  const { plan } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  clock.reset(10 * DAY_MS);
  try {
    const before = Date.now();
    const state = plan.buildPopulationPlan(200);
    const created = Number(state.createdAtMs);
    assert.ok(created >= before + 10 * DAY_MS - 1_000, `planned at ${new Date(created).toISOString()}`);
    const flights = Object.values(state.flights || {});
    assert.ok(flights.length > 0, "the plan has flights");
    const lateEnough = flights.filter((flight) => Number(flight.nextTransitionAtMs) >= before + 10 * DAY_MS - 1_000);
    assert.equal(lateEnough.length, flights.length, "every first departure is scheduled on the clock");
  } finally {
    clock.reset(0);
  }
});
