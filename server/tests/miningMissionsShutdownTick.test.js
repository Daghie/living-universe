"use strict";

// b27 small fix: a clean stop logged '[MiningMissions] tick failed: gameStore shutdown is in progress' once
// (b26 rehearsal). Once the store's shutdown has begun the mining-missions tick skips, as other ticks do.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("../src/config");
const engine = require("../src/modApi");
const log = require("../src/utils/logger");
const missions = require("../src/_secondary/miningMissions/server");

test("the tick skips once gameStore shutdown is in progress: no store access, no error line", (t) => {
  t.mock.property(config, "miningMissionsEnabled", true);
  t.mock.method(engine.gameStore, "mayMutateTable", () => true);
  t.mock.method(engine.gameStore, "isShutdownInProgress", () => true);
  // Any store use during the skipped tick fails the way it did at the real stop.
  t.mock.method(engine.gameStore, "read", () => { throw new Error("gameStore shutdown is in progress"); });
  const errors = t.mock.method(log, "err", () => {});
  missions._testing.runTick();
  assert.equal(errors.mock.callCount(), 0, "no '[MiningMissions] tick failed' at a clean stop");
  assert.equal(engine.gameStore.read.mock.callCount(), 0, "the tick did not touch the store");
});
