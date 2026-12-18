"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");

// T3d safety net (R9 MUST, 21 Nov): the actor sweep is paced by elapsed time, not per checkpoint. At 10k the
// forced checkpoints run ~1/s; a per-checkpoint slice compared ~167 extra pilot rows every second.
//   * a burst of checkpoints (100 within 1 s) sweeps ~0 rows;
//   * sparse checkpoints (one per 30 s) still complete a round of every pilot within 30 min.
// Fake clock: performance.now (the sweep's pacing clock) is mocked; the checkpoints also pass a DIFFERENT nowMs each
// time (sim vs wall clocks mix in production), which must not pace the sweep. A recorder store; no world data.

const world = require("./helpers/livingWorld");
const universeState = require("../src/space/npc/ambientTraffic/livingUniverseState");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const PILOTS = 120;

function setup() {
  const store = { ...universeState, writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) };
  const runtime = createLivingUniverseRuntime({ livingStateStore: store });
  const actors = [], flights = [];
  for (let f = 0; f < PILOTS / 3; f += 1) {
    const wing = [0, 1, 2].map(n => world.actor(`sweep_actor_${f}_${n}`, { flightID: `sweep_flight_${f}` }));
    actors.push(...wing);
    flights.push(world.flight(`sweep_flight_${f}`, wing));
  }
  world.installUniverse({ runtime, actors, flights, nowMs: 1_000 });
  return runtime;
}

// One checkpoint at nowMs with one unrelated pilot dirty (persistState needs a reason to write).
let clock = 0;
function checkpoint(runtime, nowMs) {
  clock = nowMs;
  runtime._testing.markActorDirtyForTest("sweep_actor_0_0");
  // Alternate the caller's clock by hours, as forced checkpoints from sim- and wall-clock callers do.
  assert.equal(runtime.persistence.checkpoint(nowMs + (Math.round(nowMs / 10) % 2 ? 3_600_000 : 0)), true);
}

test("a burst of forced checkpoints sweeps almost no pilot rows", t => {
  t.mock.method(performance, "now", () => clock);
  const runtime = setup();
  checkpoint(runtime, 10_000);
  const before = runtime._testing.actorSweepRows();
  for (let i = 1; i <= 100; i += 1) checkpoint(runtime, 10_000 + i * 10);
  const swept = runtime._testing.actorSweepRows() - before;
  // 120 pilots x 1 s / 30 min = 0.07 rows.
  assert.ok(swept <= 1, `swept ${swept} rows in a 1 s burst of 100 checkpoints`);
});

test("sparse checkpoints still sweep every pilot within one round (30 min) plus one interval", t => {
  t.mock.method(performance, "now", () => clock);
  const runtime = setup();
  checkpoint(runtime, 10_000);
  const before = runtime._testing.actorSweepRows();
  const seen = new Set();
  for (let i = 1; i <= 61; i += 1) {
    checkpoint(runtime, 10_000 + i * 30_000);
    for (const id of runtime._testing.actorSweepLastIDs()) seen.add(id);
  }
  const swept = runtime._testing.actorSweepRows() - before;
  // The dirty pilot is never swept (already named); every other pilot once per round.
  assert.ok(seen.size >= PILOTS - 1, `${seen.size} of ${PILOTS - 1} pilots swept in 30 min`);
  assert.ok(swept <= PILOTS + 2, `swept ${swept} rows in one round`);
});

test("a stalled process (monotonic clock jumps 2 h) sweeps at most 1/60 of the pilots in one checkpoint", t => {
  t.mock.method(performance, "now", () => clock);
  const runtime = setup();
  checkpoint(runtime, 10_000);
  const before = runtime._testing.actorSweepRows();
  checkpoint(runtime, 10_000 + 2 * 3_600_000);   // a debugger stop or a paused process
  const swept = runtime._testing.actorSweepRows() - before;
  assert.ok(swept <= Math.ceil(PILOTS / 60), `swept ${swept} rows in one checkpoint after a 2 h stall (cap ${Math.ceil(PILOTS / 60)})`);
  // nowMs going backwards by hours (caller clocks mix) adds nothing either.
  const mid = runtime._testing.actorSweepRows();
  runtime._testing.markActorDirtyForTest("sweep_actor_0_0");
  assert.equal(runtime.persistence.checkpoint(10_000 - 5 * 3_600_000), true);
  assert.ok(runtime._testing.actorSweepRows() - mid <= Math.ceil(PILOTS / 60), "backwards nowMs bounded");
});
