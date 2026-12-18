"use strict";

// b29 L11 (R5 nit 1): saved ambient traffic routes that the split engine refuses (stamped by a newer
// build, or torn) keep the demo traffic OFF for the run, with one ERROR line, instead of running fresh
// convoys on empty in-memory routes whose every save is refused. Nothing on disk changes.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const database = require(path.join(repoRoot, "server/src/gameStore"));
const trafficState = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/ambientTrafficState"));
const runtime = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/ambientTrafficRuntime"));

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const MANIFEST = "/ambientTrafficStorageV2";
const ambientRows = () => {
  const root = database.read("npcRuntimeState", "/").data || {};
  return JSON.stringify(Object.keys(root).filter(key => key.startsWith("ambientTraffic")).sort().map(key => [key, root[key]]));
};

test("routes saved by a newer build keep ambient traffic off and are never written over", () => {
  assert.equal(trafficState.upsertRoute({ routeID: "route_a", phase: "docked", entityIDs: [] }).success, true);
  assert.equal(trafficState.refusal(), null, "a healthy save is not refused");
  const manifest = database.read("npcRuntimeState", MANIFEST).data;
  assert.equal(database.write("npcRuntimeState", MANIFEST,
    { ...manifest, storageSchemaVersion: manifest.storageSchemaVersion + 1 }, { force: true }).success, true);
  const before = ambientRows();

  assert.match(String(trafficState.refusal()), /newer build/);
  const write = trafficState.upsertRoute({ routeID: "route_b", phase: "docked", entityIDs: [] });
  assert.equal(write.success, false);
  assert.equal(write.torn, true);

  runtime.runPass(null, 1_000);
  runtime.runPass(null, 2_000);
  assert.match(String(runtime._testing.routeRefusal()), /newer build/, "the runtime knows it is off and why");
  assert.equal(ambientRows(), before, "not one ambient traffic row changed");
});
