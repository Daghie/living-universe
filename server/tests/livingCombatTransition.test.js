"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const transition = require("../src/space/npc/livingCombatTransition");

function fixture() {
  const original = { autoActivateWeapons: false, movementMode: "orbit" };
  const controller = { entityID: 81, runtimeKind: "nativeAmbient", operatorKind: "livingUniverse",
    behaviorOverrides: original };
  const entity = { activeModuleEffects: new Map(), lockedTargets: new Map() };
  transition.promote({ controller, entity, setBehaviorOverrides: (_id, value) => {
    controller.behaviorOverrides = value; return { success: true };
  } });
  return { controller, entity, original };
}

test("promotion preserves LU lifecycle ownership and quiet release restores its exact posture", () => {
  const f = fixture();
  assert.equal(f.controller.runtimeKind, "nativeCombat");
  assert.equal(f.controller.operatorKind, "livingUniverse");
  assert.equal(transition.release({ ...f, nowMs: 100000 }), true);
  assert.equal(f.controller.runtimeKind, "nativeAmbient");
  assert.equal(f.controller.operatorKind, "livingUniverse");
  assert.equal(f.controller.behaviorOverrides, f.original);
});

test("a recent hit delays release but its expiry permits LU's unobserved handoff", () => {
  const f = fixture();
  f.controller.lastAggressedAtMs = 100000;
  assert.equal(transition.release({ ...f, nowMs: 159999 }), false);
  assert.equal(transition.release({ ...f, nowMs: 160000 }), true);
});

test("an active fight holds a promoted hull until effects and locks settle", () => {
  const f = fixture();
  f.entity.activeModuleEffects.set(1, {});
  f.entity.lockedTargets.set(2, {});
  assert.equal(transition.release({ ...f, nowMs: 100000 }), false);
  f.entity.activeModuleEffects.clear();
  assert.equal(transition.release({ ...f, nowMs: 100001 }), false);
  f.entity.lockedTargets.clear();
  assert.equal(transition.release({ ...f, nowMs: 100002 }), true);
});

// CROSS-CLOCK (combat, 31 Oct 2026): lastAggressedAtMs is stamped on the SCENE clock by the engine hit hooks, so release()
// reads the grace on the scene clock when it is given a scene (nowMs, the world time, only when there is none).
test("release reads the aggression grace on the scene clock, not the world clock", () => {
  const SCENE_NOW = 1_800_000_000_000, H40 = 40 * 3_600_000;
  const scene = { getCurrentSimTimeMs: () => SCENE_NOW };
  for (const worldNow of [SCENE_NOW + H40, SCENE_NOW - H40]) {
    const recent = fixture();
    recent.controller.lastAggressedAtMs = SCENE_NOW - 10_000;
    assert.equal(transition.release({ ...recent, scene, nowMs: worldNow }), false, "shot 10 s ago on the scene clock: held");
    assert.equal(recent.controller.runtimeKind, "nativeCombat");
    const stale = fixture();
    stale.controller.lastAggressedAtMs = SCENE_NOW - 61_000;
    assert.equal(transition.release({ ...stale, scene, nowMs: worldNow }), true, "past the grace on the scene clock: released");
  }
});

test("release without a scene clock keeps using the caller's time (offset 0 unchanged)", () => {
  const f = fixture();
  f.controller.lastAggressedAtMs = 100000;
  assert.equal(transition.release({ ...f, scene: {}, nowMs: 159999 }), false);
  assert.equal(transition.release({ ...f, scene: { getCurrentSimTimeMs: () => 160000 }, nowMs: 5 }), true);
});
