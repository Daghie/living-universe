"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// PR 797: the startup cleanup of stale native controllers is bookkeeping, not a death: it labels its destroy
// destructionReason "startup-cleanup", so the log does not read it as reason=combat and the unlabeled-destroy trace stays quiet.

const log = require(path.join(__dirname, "..", "src", "utils", "logger"));
const spaceRuntime = require(path.join(__dirname, "..", "src", "space", "runtime"));
const store = require(path.join(__dirname, "..", "src", "space", "npc", "nativeNpcStore"));
const service = require(path.join(__dirname, "..", "src", "space", "npc", "nativeNpcService"));

test("cleanupStaleNativeStartupControllers destroys with reason=startup-cleanup and raises no unlabeled-destroy trace", (t) => {
  const lines = [];
  t.mock.method(log, "info", (line) => { lines.push(String(line)); });
  t.mock.method(log, "debug", () => {});
  t.mock.method(spaceRuntime, "ensureScene", () => null);
  t.mock.method(store, "listNativeControllersForSystem", () => [
    { entityID: 990001, systemID: 30000142, startupRuleID: "rule-a", transient: true },
    { entityID: 990002, systemID: 30000142, startupRuleID: "" },   // not a startup controller: left alone
  ]);
  t.mock.method(store, "getNativeEntity", () => null);
  t.mock.method(store, "removeNativeEntityCascade", () => ({ success: true }));
  const removed = service.cleanupStaleNativeStartupControllers({ systemID: 30000142 });
  assert.deepEqual(removed, [{ entityID: 990001, startupRuleID: "rule-a", transient: true }]);
  const destroyed = lines.filter((line) => line.includes("[NpcDestruction]") && line.includes("state=destroyed"));
  assert.equal(destroyed.length, 1);
  assert.match(destroyed[0], /reason=startup-cleanup/);
  assert.equal(lines.some((line) => line.includes("[NpcDestruction] unlabeled")), false, "a labelled destroy is not traced");
});
