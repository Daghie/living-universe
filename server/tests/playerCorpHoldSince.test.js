"use strict";

require("./helpers/testEnv")();

// A hold op's clock runs from when the op became a running hold op, and ops
// saved before the hold limit and the end record existed are not caught by it.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CEO_ID, CORP_ID, MINUTE, SYSTEM_ID, advanceTo, buildOps, finish, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { executeOpsCommand } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");
const { createOpMail } = require("../src/_secondary/playerCorporations/ops/opMail");

// strength 1: well within the test squad (issue 516's strength check).
const SITE = { siteID: "s1", kind: "rat_site", name: "Site", difficulty: 3, strength: 1 };
const MAP = { neighbours: (systemID) => [systemID + 1, systemID - 1], systemExists: () => true, combatSites: () => [SITE] };

function opData(harness, opID) {
  return harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((entry) => entry.opID === opID);
}

// Steps in 5 minute moves so travel and chunks settle as they would live.
function stepTo(harness, opID, atMs) {
  while (harness.clock.nowMs < atMs) advanceTo(harness, opID, Math.min(atMs, harness.clock.nowMs + 5 * MINUTE));
}

// What a restart finds when the saved op lacks some fields.
function restartWithout(harness, fields, startMs, extra = {}) {
  const saved = harness.repo.snapshot();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    for (const field of fields) delete node[field];
    Object.values(node).forEach(walk);
  };
  walk(saved);
  harness.repo.restore(saved);
  return buildOps({ repo: harness.repo, startMs, ...MAP, ...extra });
}

test("moving a running site op makes it a hold op with the default limit, counted from the move", () => {
  const harness = buildOps(MAP);
  const opID = startFleetOp(harness, { target: { kind: "rat_site" } });
  const startMs = harness.clock.nowMs;
  assert.equal(harness.ops.getOp(CORP_ID, opID).limitMinutes, undefined);
  stepTo(harness, opID, startMs + 50 * MINUTE);
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  const movedMs = harness.clock.nowMs;
  assert.equal(moved.data.op.limitMinutes, undefined, "the default follows the setting");
  assert.equal(moved.data.op.holdSinceMs, movedMs);
  // Counted from the running start it would end at 60 minutes: ten minutes on.
  stepTo(harness, opID, startMs + 80 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  assert.equal(opData(harness, opID).holdLimit.secondsLeft, 30 * 60);
  stepTo(harness, opID, movedMs + 60 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
  assert.equal(finish(harness, opID).data.report.endWhy, "Time limit reached");
});

test("a hold op moved again keeps its clock and its limit", () => {
  const harness = buildOps(MAP);
  const opID = startFleetOp(harness);
  harness.ops.setLimit({ ...harness.base, opID, minutes: 90 });
  const startMs = harness.clock.nowMs;
  stepTo(harness, opID, startMs + 30 * MINUTE);
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(moved.data.op.limitMinutes, 90);
  assert.equal(moved.data.op.holdSinceMs, startMs);
  stepTo(harness, opID, startMs + 89 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  stepTo(harness, opID, startMs + 90 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
});

test("a draft retargeted to hold starts its clock when it runs", () => {
  const harness = buildOps(MAP);
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "rat_site" }, jumpRange: 0 });
  const opID = created.data.op.opID;
  assert.equal(harness.ops.setTarget({ ...harness.base, opID, target: { kind: "hold" } }).success, true);
  harness.ops.callOp({ ...harness.base, opID });
  harness.clock.nowMs += 2 * MINUTE;
  harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "running");
  assert.equal(op.holdSinceMs, op.runningAtMs);
  assert.equal(op.limitMinutes, undefined, "the default follows the setting");
  assert.equal(opData(harness, opID).holdLimit.minutes, 60);
});

test("a hold op saved before the limit existed gets a full limit from when it is first seen", () => {
  const first = buildOps(MAP);
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  first.ops.stop();
  // Two hours into a run under the old rules: no limit, no clock.
  const seenMs = startMs + 120 * MINUTE;
  const second = restartWithout(first, ["limitMinutes", "holdSinceMs"], seenMs);
  second.ops.start();
  assert.equal(opData(second, opID).status, "running", "not recalled at once");
  assert.equal(second.ops.getOp(CORP_ID, opID).limitMinutes, undefined, "the default follows the setting");
  assert.equal(second.ops.getOp(CORP_ID, opID).holdSinceMs, seenMs);
  assert.equal(opData(second, opID).holdLimit.secondsLeft, 3600);
  stepTo(second, opID, seenMs + 59 * MINUTE);
  assert.equal(opData(second, opID).status, "running");
  stepTo(second, opID, seenMs + 60 * MINUTE);
  assert.equal(opData(second, opID).status, "returning");
});

test("op limit on a hold saved before the limit existed counts from now, not from its old start", () => {
  const first = buildOps(MAP);
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  first.ops.stop();
  // Two hours into a run under the old rules; the CEO sets a limit before
  // the op's first look after the restart.
  const seenMs = startMs + 120 * MINUTE;
  const second = restartWithout(first, ["limitMinutes", "holdSinceMs"], seenMs);
  const set = second.ops.setLimit({ ...second.base, opID, minutes: 30 });
  assert.equal(set.success, true, set.errorMsg);
  assert.equal(set.data.op.holdSinceMs, seenMs);
  second.ops.start();
  assert.equal(opData(second, opID).status, "running", "not recalled at once");
  stepTo(second, opID, seenMs + 29 * MINUTE);
  assert.equal(opData(second, opID).status, "running");
  stepTo(second, opID, seenMs + 30 * MINUTE);
  assert.equal(opData(second, opID).status, "returning");
});

test("an op already returning with no record of who watched is treated as watched: no mail, no null reason", () => {
  const first = buildOps(MAP);
  const opID = startFleetOp(first);
  first.ops.recall({ ...first.base, opID });
  const sent = [];
  const mail = createOpMail({
    getCorporationRecord: () => ({ corporationID: CORP_ID, ceoID: CEO_ID }),
    sendMail: (message) => { sent.push(message); return { success: true }; },
  });
  first.ops.stop();
  const mailed = restartWithout(first, ["watchedAtEnd", "endedWhy"], first.clock.nowMs, { watchedBy: () => false, onReport: (report) => mail.onReport(report) });
  mailed.ops.start();
  const closed = finish(mailed, opID);
  assert.equal(closed.data.report.watched, true);
  assert.equal(closed.data.report.endWhy, null);
  assert.equal(sent.length, 0);
  const text = executeOpsCommand(["report", "1"], { ops: mailed.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.doesNotMatch(text, /null|undefined/);
});
