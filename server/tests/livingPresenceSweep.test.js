"use strict";
// B1: a player entering a system asks for one prioritized placement sweep of it. The stock attach
// notifies SPACE_SCENE_OBSERVED; Living Universe subscribes when its default runtime is built.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const extensions = require("../src/extensions");
const livingUniverseRuntime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");

test("SPACE_SCENE_OBSERVED marks the system for a sweep, once, without doing the work in the attach", () => {
  const runtime = livingUniverseRuntime.getDefaultLivingUniverseRuntime();
  const listeners = extensions.host.listenerCount(extensions.POINTS.SPACE_SCENE_OBSERVED);
  assert.ok(listeners >= 1, "the runtime listens");
  livingUniverseRuntime.getDefaultLivingUniverseRuntime();
  assert.equal(extensions.host.listenerCount(extensions.POINTS.SPACE_SCENE_OBSERVED), listeners, "it listens once");
  const now = Date.now();
  assert.equal(runtime.presence.policy.isSweeping(30001045, now), false);
  extensions.host.notify(extensions.POINTS.SPACE_SCENE_OBSERVED, { systemID: 30001045 }, { characterID: 1 });
  assert.equal(runtime.presence.policy.isSweeping(30001045, Date.now()), true);
  assert.equal(runtime.presence.policy.isSweeping(30001046, Date.now()), false, "only that system");
  assert.equal(runtime.presence.policy.isSweeping(30001045, Date.now() + 60_000), false, "for a few seconds only");
});
