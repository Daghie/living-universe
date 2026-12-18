"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createScenarioDriver } = require("../src/space/npc/npcScenarioDriver");

// A scene with the clock semantics the real one has, and nothing else. The
// contract under test is entirely about which clock sim time follows:
// `getCurrentSimTimeMs` reports the stored sim time PLUS the real time elapsed
// since the last tick, and that is what stamps every cooldown and lock deadline
// read outside a tick.
function fakeScene({ lastWallclockTickAt, simTimeMs, realNowMs }) {
  const scene = {
    lastWallclockTickAt,
    simTimeMs,
    ticks: [],
    getCurrentWallclockMs: () => realNowMs(),
    peekSimTimeForWallclock(wallclockNow = scene.getCurrentWallclockMs()) {
      return scene.simTimeMs + Math.max(0, wallclockNow - scene.lastWallclockTickAt);
    },
    getCurrentSimTimeMs: () => scene.peekSimTimeForWallclock(),
    advanceClock(wallclockNow = scene.getCurrentWallclockMs()) {
      scene.simTimeMs = scene.peekSimTimeForWallclock(wallclockNow);
      scene.lastWallclockTickAt = wallclockNow;
    },
    tick(wallclockNow) {
      scene.advanceClock(wallclockNow);
      // What a controller does when it stamps a deadline mid-tick.
      scene.ticks.push({ sim: scene.simTimeMs, stamped: scene.getCurrentSimTimeMs() });
    },
    getEntityByID: () => null,
  };
  return scene;
}

function driverOn(scene) {
  const entity = { itemID: 42, pendingTargetLocks: new Map(), lockedTargets: new Set(),
    activeModuleEffects: new Map(), conditionState: {} };
  const ticked = [];
  const npcService = {
    getControllerByEntityID: () => null,
    tickControllersByEntityID: (_scene, _ids, now) => ticked.push(now),
    destroyNpcControllerByEntityID() {},
  };
  return { driver: createScenarioDriver({ scene, spawnedEntries: [{ entity }], npcService }), ticked };
}

test("a step count means the same sim time however long the scene sat unticked", () => {
  const advances = [];
  for (const staleMs of [0, 30_000, 600_000]) {
    let realNowMs = 1_000_000;
    const scene = fakeScene({ lastWallclockTickAt: realNowMs - staleMs,
      simTimeMs: 500_000, realNowMs: () => realNowMs });
    const { driver } = driverOn(scene);
    const before = scene.simTimeMs;
    driver.step(200);
    advances.push(scene.simTimeMs - before);
  }
  // The debt each scene owed differs; what a step buys does not.
  assert.deepEqual(advances, [20_000, 20_000, 20_000]);
});

test("the scene owes no sim time once the driver has settled it", () => {
  let realNowMs = 1_000_000;
  const scene = fakeScene({ lastWallclockTickAt: realNowMs - 30_000,
    simTimeMs: 500_000, realNowMs: () => realNowMs });
  driverOn(scene);
  // Settled at construction, before a single step: the 30 seconds the scene sat
  // unticked are paid into sim time rather than left hanging over every stamp.
  assert.equal(scene.getCurrentSimTimeMs(), scene.simTimeMs);
  assert.equal(scene.simTimeMs, 530_000);
});

test("a deadline stamped mid-tick comes due on the clock the loop advances", () => {
  let realNowMs = 1_000_000;
  const scene = fakeScene({ lastWallclockTickAt: realNowMs,
    simTimeMs: 500_000, realNowMs: () => realNowMs });
  const { driver, ticked } = driverOn(scene);
  // Real time runs away mid-loop, as it does when 290 test files share a CPU.
  scene.tick = ((inner) => (wallclockNow) => {
    realNowMs += 5_000;
    inner(wallclockNow);
  })(scene.tick.bind(scene));
  driver.step(10);
  // Every stamp a controller took equals the sim time the loop was at, so a
  // deadline set from one is reachable by the other.
  for (const { sim, stamped } of scene.ticks) assert.equal(stamped, sim);
  assert.deepEqual(ticked, scene.ticks.map((row) => row.sim));
  assert.equal(scene.simTimeMs, 501_000);
});

test("the scene's own clock is handed back, including when a tick throws", () => {
  let realNowMs = 1_000_000;
  const scene = fakeScene({ lastWallclockTickAt: realNowMs,
    simTimeMs: 500_000, realNowMs: () => realNowMs });
  const real = scene.getCurrentWallclockMs;
  const { driver } = driverOn(scene);
  driver.step(2);
  assert.equal(scene.getCurrentWallclockMs, real, "restored after an ordinary step");

  scene.tick = () => { throw new Error("tick exploded"); };
  assert.throws(() => driver.step(1), /tick exploded/);
  assert.equal(scene.getCurrentWallclockMs, real, "restored after a failed step");
  // A live scenario shares its scene with the production scheduler, so real
  // time has to be real again the moment the loop is over.
  realNowMs += 7_000;
  assert.equal(scene.getCurrentWallclockMs(), realNowMs);
});

test("a disposed scenario refuses to step and a bad budget is refused before any tick", () => {
  let realNowMs = 1_000_000;
  const scene = fakeScene({ lastWallclockTickAt: realNowMs,
    simTimeMs: 500_000, realNowMs: () => realNowMs });
  const { driver } = driverOn(scene);
  assert.throws(() => driver.step(-1), RangeError);
  assert.throws(() => driver.step(5, 0), RangeError);
  assert.equal(scene.ticks.length, 0);
  driver.dispose();
  assert.throws(() => driver.step(), /disposed/);
});
