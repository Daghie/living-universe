"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createDeposits } = require("../src/_secondary/moonBeltDeposits");

// REPLACES "graceful checkpoints ... restart adds only online time" / "wall-clock downtime adds nothing"
// (owner, 13 Oct 2026: moon belts renew on real time; time the server was off counts).
test("the moon clock is real time: checkpoints store it, and a restart's downtime counts", () => {
  let now = 1_800_000_000_100, saved = { onlineMs: 1000 }, writes = 0, handoffs = 0;
  const dependencies = { read: key => { assert.equal(key, "/moonBeltClock"); return saved; },
    nowMs: () => now, write(key, row) { assert.equal(key, "/moonBeltClock"); saved = structuredClone(row); writes++; return { success: true }; },
    handoff() { handoffs++; return { success: true }; } };
  const owner = createDeposits(dependencies);
  owner.checkpointClock(); now += 32_000;
  owner.checkpointClock(); assert.equal(writes, 1, "the clock has no per-tick store work");
  owner.checkpointClock(true); assert.equal(saved.onlineMs, 1_800_000_032_100);
  assert.equal(handoffs, 2);
  now += 7 * 3_600_000;                                        // the server is off for seven hours
  const restarted = createDeposits(dependencies);
  assert.equal(restarted.onlineMs(), 1_800_000_032_100 + 7 * 3_600_000, "downtime counts");
  now += 1000;
  assert.equal(restarted.onlineMs(), 1_800_000_032_100 + 7 * 3_600_000 + 1000);
});

test("a refused clock handoff stays eligible for a checkpoint retry", () => {
  let saved = null, accepted = false, writes = 0;
  const owner = createDeposits({ read: () => saved, nowMs: () => 1234,
    write(_key, row) { saved = row; writes++; return { success: true }; },
    handoff: () => ({ success: accepted }) });
  assert.throws(() => owner.checkpointClock(), /HANDOFF_FAILED/);
  accepted = true; owner.checkpointClock();
  assert.equal(writes, 2); assert.equal(saved.onlineMs, 1234);
  owner.checkpointClock(); assert.equal(writes, 2);
});
