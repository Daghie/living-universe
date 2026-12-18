"use strict";

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const clockModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingSimClock"));
const modApi = require(path.join(__dirname, "../src/modApi"));

test("on a world that was never marked simNow is the wall clock and the clock cannot be moved", () => {
  const before = Date.now();
  const now = clockModule.simNow();
  assert.ok(now >= before && now <= Date.now());
  const clock = clockModule.getDefaultLivingSimClock();
  assert.equal(clock.getOffsetMs(), 0);
  assert.deepEqual(clockModule.advance(60_000), { success: false, errorMsg: "NOT_E2E_WORLD" });
  assert.equal(clock.advance(60_000), 0, "the in-memory step moves nothing either");
  assert.ok(Math.abs(clock.now() - Date.now()) < 50, "advance moved nothing");
  assert.equal(clock.isE2eWorld(), false);
  assert.equal(clockModule.getDefaultLivingSimClock(), clock, "one default clock");
});

test("a clock built with realNow follows it", () => {
  let t = 1000;
  const clock = clockModule.createLivingSimClock({ realNow: () => t });
  t = 5000;
  assert.equal(clock.now(), 5000);
});

test("modApi exposes what the Gridcheck lu plugin looks for", () => {
  assert.equal(typeof modApi.livingSimClock.simNow, "function");
  assert.equal(typeof modApi.livingSimClock.getDefaultLivingSimClock, "function");
  assert.equal(typeof modApi.livingPirateHunts.requestInTick, "function");
  assert.equal(typeof modApi.livingSimWarp.createSimWarp, "function");
  assert.equal(typeof modApi.livingSimClock.advance, "function");
});

test("requestInTick queues a request that waits for a tick with a living state", async () => {
  const { createPirateHunts } = require(path.join(
    __dirname, "../src/space/npc/ambientTraffic/livingPirateHunts"));
  const hunts = createPirateHunts({});
  const queued = hunts.requestInTick(() => 1);
  assert.ok(queued instanceof Promise);
  // tick() with no livingState slot returns early: the request waits, nothing throws
  hunts.tick({ runtime: {}, nowMs: 1, pass: new Map() }, true);
  const raced = await Promise.race([queued, new Promise((r) => setTimeout(() => r("pending"), 20))]);
  assert.equal(raced, "pending");
});
