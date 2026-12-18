"use strict";

// b31 R18 X2 A5: the three `.catch(() => null)` scheduler enqueues (kill right, war negotiation, sovereignty campaign)
// now say a refused command once per minute per owner. Row 1 = the helper (one WARN, then quiet, then again after the
// interval); row 2 = the three call sites use it and none keeps a silent catch.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("a refused scheduler enqueue warns once per owner per minute", t => {
  let helper;
  assert.doesNotThrow(() => { helper = require("../src/services/_shared/schedulerQueueWarn"); }, "helper exists");
  const logger = require("../src/utils/logger");
  const T0 = 1_000_000; // a real clock value: the helper treats "never warned" as time 0
  const lines = [];
  t.mock.method(logger, "warn", line => { lines.push(String(line)); });
  const error = Object.assign(Error("x"), { code: "SCHEDULED_JOB_COMMIT_AMBIGUOUS" });
  assert.equal(helper.warnSchedulerQueueFailure("KillRight", error, T0), true);
  assert.equal(helper.warnSchedulerQueueFailure("KillRight", error, T0 + 2000), false, "quiet inside the interval");
  assert.equal(helper.warnSchedulerQueueFailure("WarNegotiation", error, T0 + 2000), true, "another owner has its own clock");
  assert.equal(helper.warnSchedulerQueueFailure("KillRight", error, T0 + helper.WARN_INTERVAL_MS), true, "again after the interval");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /\[KillRight\] scheduler command refused \(SCHEDULED_JOB_COMMIT_AMBIGUOUS\)/);
});

test("the three silent catches use the helper", () => {
  const read = rel => fs.readFileSync(path.join(__dirname, "../src/services", rel), "utf8");
  for (const [rel, owner] of [["bounty/killRightState.js", "KillRight"],
    ["corporation/warNegotiationRuntimeState.js", "WarNegotiation"], ["sovereignty/sovCampaignState.js", "SovCampaign"]]) {
    const source = read(rel);
    assert.ok(source.includes(`warnSchedulerQueueFailure("${owner}", error)`), `${rel} warns`);
  }
  assert.ok(!/schedulePendingKillRightPurchase\(prepared\.data\)\.catch\(\(\) => null\)/.test(read("bounty/killRightState.js")));
  assert.ok(!/scheduleSettlement\(warNegotiationID\)\.catch\(\(\) => null\)/.test(read("corporation/warNegotiationRuntimeState.js")));
});
