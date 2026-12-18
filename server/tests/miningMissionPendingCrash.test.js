"use strict";
// Synthetic mission-only restart records, accessed through the production API.
// The real worker kills the child inside or after its SQLite transaction.
require("./helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const test = require("node:test"), assert = require("node:assert/strict"), path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { stoppedByHardKill } = require("./helpers/hardKill");
const fixture = path.join(__dirname, "fixtures/miningMissionPendingCrash.cjs");
function child(operation, mode, kill = "") {
  return spawnSync(process.execPath, ["--max-old-space-size=256", fixture, operation, mode], {
    env: { ...process.env, EVEJS_TEST_DIRECT_KILL: kill, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
  });
}
for (const operation of ["hold", "hold-release", "return"]) for (const point of ["in-txn", "after-commit"]) {
  test(`R2 ${operation}: kill -9 ${point}, restart is before/after and same receipt replays once`, () => {
    const seed = child(operation, "seed");
    assert.equal(seed.error, undefined); assert.equal(seed.status, 0, seed.stdout + seed.stderr);
    const crash = child(operation, "crash", `${point}:miningMissionState`);
    assert.equal(crash.error, undefined);
    assert.ok(stoppedByHardKill(crash, "INTERRUPT mission pending fence"),
      `crash child was not SIGKILLed at ${point} (status ${crash.status}, signal ${crash.signal}):\n` +
      crash.stdout + crash.stderr);
    const replay = child(operation, "replay");
    assert.equal(replay.error, undefined); assert.equal(replay.status, 0, replay.stdout + replay.stderr);
    const resultLine = replay.stdout.split("\n").find(line => line.startsWith("RESULT "));
    assert.ok(resultLine, "replay child exited 0 without a RESULT line:\n" + replay.stdout + replay.stderr);
    const row = JSON.parse(resultLine.slice(7));
    const afterCommit = point === "after-commit";
    if (operation.startsWith("hold")) {
      assert.equal(Boolean(row.before.capsuleerHold), afterCommit, "whole hold before/after, never half");
      assert.equal(Boolean(row.before.pendingFlightRelease), afterCommit);
      assert.equal(row.after.capsuleerHold.lossID, "stable-loss");
      if (operation === "hold") assert.equal(row.after.pendingFlightRelease.capsuleerReturnLossID, "stable-loss");
      else {
        assert.equal(row.after.pendingFlightRelease, undefined);
        assert.equal(row.after.flightID, null);
      }
    } else {
      assert.equal(Boolean(row.before.capsuleerReturnReceipt), afterCommit);
      assert.equal(Boolean(row.before.pendingFlightRelease), !afterCommit);
      assert.equal(row.after.capsuleerReturnReceipt.lossID, "stable-loss");
      assert.equal(row.after.pendingFlightRelease, undefined);
      assert.equal(row.after.flightID, null);
    }
    assert.equal(row.writes, (afterCommit ? 0 : 1) + (operation === "hold-release" ? 1 : 0),
      "one write per changed stage; unchanged replay never restages a receipt");
    assert.equal(row.releases, operation === "hold-release" ? 1 : 0, "release happens exactly once for its hold");
  });
}
