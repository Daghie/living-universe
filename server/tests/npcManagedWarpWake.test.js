"use strict";

// An NPC that warps from where it sits (forceImmediateStart: false) aligns and
// then flies the warp curve. Its controller must not wake before it lands: on
// EveJS 261028's Destiny tick the duration comes from the order's request, not
// from a warpState the entity no longer carries.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { _testing } = require("../src/space/npc/npcRuntime");
const { setupWarpConstants } = require("../src/space/destiny/simulation/evolve");

function context({ queued }) {
  const entity = { itemID: 990100001, alignTime: 8 };
  const request = { warpFactor: 3000, totalDistance: 20 * 149_597_870_700 };
  const scene = {
    _tickIntervalMs: 1000,
    getCurrentSimTimeMs: () => 50_000,
    warpDynamicEntityToPoint: () => ({ success: true, queued, data: request }),
  };
  return { ctx: { scene, entity, entityID: entity.itemID }, request };
}

for (const queued of [false, true]) {
  test(`an on-grid NPC warp wakes after its landing, not after its align (queued=${queued})`, () => {
    const { ctx, request } = context({ queued });
    const result = _testing.startManagedNpcWarp(ctx, { x: 1, y: 0, z: 0 }, {
      forceImmediateStart: false,
    });

    assert.equal(result.success, true);
    const curve = setupWarpConstants(request.warpFactor, request.totalDistance);
    const warpMs = (curve.accelTime + curve.cruiseTime + curve.decelTime) * 1000;
    assert.ok(warpMs > 10_000, "a 20 AU warp takes well over ten seconds");
    const landing = 50_000 + (queued ? 1000 : 0) + 8_000 + warpMs;
    assert.equal(result.data.ingressCompleteAtMs, landing + 2 * 1000);
  });
}

test("a redundant on-grid warp order with no request still wakes after the align", () => {
  const { ctx } = context({ queued: false });
  ctx.scene.warpDynamicEntityToPoint = () => ({ success: true, redundant: true, data: null });
  const result = _testing.startManagedNpcWarp(ctx, { x: 1, y: 0, z: 0 }, {
    forceImmediateStart: false,
  });
  assert.equal(result.data.ingressCompleteAtMs, 50_000 + 8_000 + 2 * 1000);
});
