"use strict";
// A newly generated, attested mission-only fixture. No copied world or market.
require("../helpers/testEnv")({ persistenceDirect: true, durableFenceQueue: true });
const assert = require("node:assert/strict");
const store = require("../../src/gameStore");
const { createMiningMissionStore } = require("../../src/_secondary/miningMissions/miningMissionStore");
const { createMiningMissionAuthority } = require("../../src/_secondary/miningMissions/miningMissionAuthority");
const operation = process.argv[2], mode = process.argv[3], id = "MM-crash";
const missions = createMiningMissionStore();
const hold = { lossID: "stable-loss", holdUntilMs: 3_600_000, nowMs: 1000, unassign: true, deferRelease: true };
const returned = { lossID: "stable-loss", stationID: 60000001, nowMs: 2000 };
if (mode === "seed") {
  const row = { missionID: id, phase: operation === "return" ? "planning" : "assigned",
    resourceFamily: "ore", typeID: 1230, flightID: "miner-1", requestedUnits: 100,
    createdAtMs: 1, phaseEnteredAtMs: 1 };
  if (operation === "return") Object.assign(row, {
    capsuleerHold: { lossID: hold.lossID, holdUntilMs: hold.holdUntilMs },
    pendingFlightRelease: { flightID: "miner-1", missionID: id, requestedAtMs: 1000, capsuleerReturnLossID: hold.lossID },
    nextAssignmentAtMs: hold.holdUntilMs,
  });
  assert.equal(missions.saveMission(row).success, true);
  assert.equal(store.flushTableSync(missions.MISSION_TABLE).success, true);
  console.log("SEED durable");
  process.exit(0);
}
const before = missions.getMission(id);
let writes = 0, releases = 0;
const save = missions.saveMission;
missions.saveMission = row => { writes++; return save(row); };
const authority = createMiningMissionAuthority({ store: missions, now: () => 1000,
  minerFleet: { releaseMiner() { releases++; return { success: true }; } } });
const run = () => operation.startsWith("hold") ? authority.holdMission(id,
  { ...hold, deferRelease: operation !== "hold-release" })
  : authority.completeCapsuleerReturn(id, returned);
// The persistence worker and the store's flush timers are unref'd, so an awaited waitForTableFlush alone does not keep
// this process alive: under load the event loop emptied during the pending wait and Node exited 0 with no output (crash
// mode: before the worker reached the kill point; replay: before RESULT). This ref'd timer holds the process until the
// script itself exits or is killed; it changes nothing about what is written or when.
setInterval(() => {}, 1_000);
(async () => {
  if (mode === "crash") console.log("INTERRUPT mission pending fence");
  let result = run();
  // Load-hardening (#457): the mission fence is bounded; on a slow worker run() answers pending (the designed retry
  // signal) before the worker has reached the kill point, and the batch is still queued in the worker. Crash mode
  // used to give up at once ("crash point did not kill") although the kill was still coming. Crash mode now waits out
  // pending exactly like the replay path; if the worker never kills, the child still fails below.
  for (let i = 0; !result.success && i < 8; i++) {
    assert.equal(result.pending, true);
    await store.waitForTableFlush(missions.MISSION_TABLE);
    result = run();
  }
  if (mode === "crash") throw Error("crash point did not kill the mission fence");
  assert.equal(result.success, true);
  for (let i = 0; i < 3; i++) assert.equal(run().success, true);
  await store.waitForTableFlush(missions.MISSION_TABLE);
  console.log("RESULT " + JSON.stringify({ before, after: missions.getMission(id), writes, releases }));
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
