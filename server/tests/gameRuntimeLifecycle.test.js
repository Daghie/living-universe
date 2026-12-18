"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGameRuntimeLifecycle } = require("../src/network/tcp/gameRuntimeLifecycle");

test("shutdown stops the world once and continues stopping schedulers after failure", async () => {
  const stopped = [];
  const lifecycle = createGameRuntimeLifecycle({
    spaceRuntime: { stopTicking() { stopped.push("space"); throw new Error("stop failed"); } },
    tidiAutoscaler: { stop() { stopped.push("tidi"); } },
    wormholeRuntime: { stopLifecycleScheduler() { stopped.push("wormhole"); } },
    dungeonRuntime: { stopTicker() { stopped.push("dungeon"); } },
    dungeonUniverseSiteService: { stopRuntimeSync() { stopped.push("sync"); } },
  });
  const first = lifecycle.shutdown();
  assert.equal(first, lifecycle.shutdown());
  await assert.rejects(first, AggregateError);
  assert.deepEqual(stopped, ["space", "tidi", "wormhole", "dungeon", "sync"]);
});
