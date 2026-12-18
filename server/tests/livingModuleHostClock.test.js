"use strict";

// The module host hands every module the Living Universe clock's time (upstream
// 45793f32): real time plus the warp offset, O(1) per pass.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createLivingSimClock } = require("../src/space/npc/ambientTraffic/livingSimClock");
const { createLivingModuleHost } = require("../src/space/npc/ambientTraffic/livingModuleHost");

function memoryStore(rows = {}) {
  return {
    read(table, pth) {
      const key = pth.replace(/^\//, "");
      if (!(key in rows)) return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
      return { success: true, errorMsg: null, data: rows[key] };
    },
    write(table, pth, value) {
      rows[pth.replace(/^\//, "")] = value;
      return { success: true };
    },
  };
}

test("the default host hands every module the clock's time; a host without one hands on the caller's", () => {
  const seen = [];
  const descriptor = (host) => host.register({
    id: "probe",
    gateKey: "probeEnabled",
    tick: ({ nowMs }) => seen.push(nowMs),
  });
  const config = { probeEnabled: true };
  const log = { warn() {}, info() {} };

  const plain = createLivingModuleHost({ config, log });
  descriptor(plain);
  plain.tickAll(null, 1_000);
  assert.deepEqual(seen, [1_000]);

  const clock = createLivingSimClock({
    realNow: () => 0,
    store: memoryStore({ livingSimClock: { e2eWorld: true, offsetMs: 0 } }),
  });
  clock.advance(60_000);
  const warped = createLivingModuleHost({ config, log, clock });
  descriptor(warped);
  warped.tickAll(null, 1_000);
  assert.deepEqual(seen, [1_000, 61_000]);
  assert.equal(warped.toSimTime(2_000), 62_000);
});

test("a host with a clock on an unmarked world hands on the caller's time unchanged", () => {
  const seen = [];
  const log = { warn() {}, info() {} };
  const clock = createLivingSimClock({
    realNow: () => 0,
    store: { read: () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }), write() { throw new Error("no write"); } },
  });
  const host = createLivingModuleHost({ config: { probeEnabled: true }, log, clock });
  host.register({ id: "probe", gateKey: "probeEnabled", tick: ({ nowMs }) => seen.push(nowMs) });
  host.tickAll(null, 1_000);
  assert.deepEqual(seen, [1_000]);
  assert.equal(host.getClock(), clock);
});

test("the default host is built with the default clock", () => {
  const { getDefaultLivingSimClock } = require("../src/space/npc/ambientTraffic/livingSimClock");
  const { getDefaultLivingModuleHost } = require("../src/space/npc/ambientTraffic/livingModuleHost");
  assert.equal(getDefaultLivingModuleHost().getClock(), getDefaultLivingSimClock());
});
