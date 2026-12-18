"use strict";

require("./helpers/testEnv")();

// A hold op ends on a clock: 60 minutes of running time by default, set per
// op by the CEO (10-480), recalled like a CEO recall, restart-safe.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CEO_ID, CORP_ID, MINUTE, advanceTo, buildOps, finish, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { executeOpsCommand } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");
const combatRules = require("../src/_secondary/playerCorporations/playerCorpCombatOps");

function opData(harness, opID) {
  const described = harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  return described.data.ops.find((entry) => entry.opID === opID);
}

test("a hold op has a 60 minute limit by default, shown in its data and the command output", () => {
  const harness = buildOps();
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" } });
  assert.equal(created.data.op.limitMinutes, undefined, "the default follows the playerCorpHoldLimitMinutes setting");
  const opID = created.data.op.opID;
  assert.deepEqual(opData(harness, opID).holdLimit, { minutes: 60, secondsLeft: null });
  const described = harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  assert.deepEqual(described.data.limits.holdLimitMinutes, { default: 60, min: 10, max: 480 });
  const listed = executeOpsCommand([], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID });
  assert.match(listed.message, /time limit 60 min/);
});

test("a site op has no limit", () => {
  const harness = buildOps({ combatSites: () => [{ siteID: "s1", kind: "rat_site", name: "Site", difficulty: 3 }] });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "rat_site" } });
  assert.equal(created.success, true, created.errorMsg);
  assert.equal(created.data.op.limitMinutes, undefined);
  assert.equal(opData(harness, created.data.op.opID).holdLimit, null);
  const refused = harness.ops.setLimit({ ...harness.base, opID: created.data.op.opID, minutes: 30 });
  assert.equal(refused.errorMsg, "PLAYER_CORP_OP_NOT_HOLD");
});

test("op limit sets the minutes, 10 to 480, for the CEO only", () => {
  const harness = buildOps();
  const { opID } = { opID: harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" } }).data.op.opID };
  for (const bad of [9, 481, 0, -5, 30.5, "x", undefined]) {
    assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: bad }).errorMsg, "PLAYER_CORP_OP_LIMIT_INVALID", String(bad));
  }
  assert.equal(harness.ops.setLimit({ corporationID: CORP_ID, requestedByCharacterID: 90000999, opID, minutes: 30 }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 10 }).data.op.limitMinutes, 10);
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 480 }).data.op.limitMinutes, 480);
  const said = executeOpsCommand(["limit", opID, "90"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID });
  assert.equal(said.success, true, said.message);
  assert.match(said.message, /90 min/);
  assert.equal(opData(harness, opID).holdLimit.minutes, 90);
  assert.equal(executeOpsCommand(["limit", opID, "5"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).success, false);
  assert.equal(executeOpsCommand(["limit", opID], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).success, false);
});

test("a running hold op is recalled at its limit and closes with 'Time limit reached'", () => {
  const harness = buildOps();
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  assert.equal(opData(harness, opID).status, "running");
  assert.equal(opData(harness, opID).holdLimit.secondsLeft, 3600);
  advanceTo(harness, opID, startMs + 59 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  assert.equal(opData(harness, opID).holdLimit.secondsLeft, 60);
  advanceTo(harness, opID, startMs + 60 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.endWhy, "Time limit reached");
  assert.equal(closed.data.report.chunks, 6, "six 10 minute chunks in the hour, none after the deadline");
  const text = executeOpsCommand(["report", "1"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.match(text, /ended: Time limit reached/);
});

test("the limit counts running time, not the time spent rallying", () => {
  const harness = buildOps();
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" }, jumpRange: 0 });
  const opID = created.data.op.opID;
  harness.ops.setLimit({ ...harness.base, opID, minutes: 20 });
  harness.ops.callOp({ ...harness.base, opID });
  // Half an hour passes before anyone has arrived or the first check runs.
  const calledMs = harness.clock.nowMs;
  advanceTo(harness, opID, calledMs + 90 * 1000);
  const runningMs = opData(harness, opID).calledAtMs + 90 * 1000;
  advanceTo(harness, opID, runningMs + 19 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  advanceTo(harness, opID, runningMs + 20 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
});

// The chunk the limit falls in is fought too (the last minutes of a hold
// earn), cut at the limit and paid for those minutes only; no chunk starts at
// or after the limit.
test("the chunk the limit falls in is fought, and none after it", () => {
  const harness = buildOps();
  const opID = startFleetOp(harness);
  harness.ops.setLimit({ ...harness.base, opID, minutes: 25 });
  const startMs = harness.clock.nowMs;
  advanceTo(harness, opID, startMs + 3 * 60 * MINUTE);
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.chunks, 3, "two whole chunks plus the one the 25th minute falls in");
  assert.equal(closed.data.report.endWhy, "Time limit reached");
});

test("a limit inside a chunk: that chunk is fought once the limit passes, and the ending op is not moved", () => {
  const harness = buildOps({ neighbours: (systemID) => [systemID + 1, systemID - 1], systemExists: () => true });
  const opID = startFleetOp(harness);
  harness.ops.setLimit({ ...harness.base, opID, minutes: 15 });
  const startMs = harness.clock.nowMs;
  advanceTo(harness, opID, startMs + 14 * MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).chunks, 1, "one whole chunk so far");
  // Past the limit the op is ending: a move is refused, not saved and recalled later.
  harness.clock.nowMs = startMs + 16 * MINUTE - 1;
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: 30000143 });
  assert.equal(moved.errorMsg, "PLAYER_CORP_OP_WRONG_STATUS");
  assert.equal(harness.ops.getOp(CORP_ID, opID).staging.solarSystemID, 30000142);
  advanceTo(harness, opID, startMs + 16 * MINUTE);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "returning");
  assert.equal(op.chunks, 2, "the chunk the 15th minute falls in is fought too");
  const deadlineMs = op.holdSinceMs + 15 * MINUTE;
  assert.equal(op.chunkedThroughMs, deadlineMs, "that chunk is cut at the deadline, not fought to its end");
  const engagements = (op.combat && op.combat.engagements) || [];
  assert.ok(engagements.length > 0);
  assert.equal(engagements[engagements.length - 1].atMs, deadlineMs, "nothing is stamped past the deadline");
});

// Was "fought and paid like the rest" (whole chunk); the newer rule pays the
// cut chunk pro rata: a 25 minute limit fights 10 + 10 + 5 minutes.
test("the chunk the limit cuts is fought for its minutes only (pro rata)", () => {
  const original = combatRules.rollFleetChunk;
  const hours = [];
  combatRules.rollFleetChunk = (request) => {
    hours.push(request.hours);
    return original(request);
  };
  try {
    const harness = buildOps();
    const opID = startFleetOp(harness);
    harness.ops.setLimit({ ...harness.base, opID, minutes: 25 });
    const startMs = harness.clock.nowMs;
    advanceTo(harness, opID, startMs + 3 * 60 * MINUTE);
  } finally {
    combatRules.rollFleetChunk = original;
  }
  assert.deepEqual(hours.map((h) => Math.round(h * 60)), [10, 10, 5]);
});

test("with no time limit (setting 0) every chunk is a whole chunk", () => {
  const original = combatRules.rollFleetChunk;
  const hours = [];
  combatRules.rollFleetChunk = (request) => {
    hours.push(request.hours);
    return original(request);
  };
  let op;
  try {
    const harness = buildOps({ holdLimitDefaultMinutes: () => 0 });
    const opID = startFleetOp(harness);
    const startMs = harness.clock.nowMs;
    advanceTo(harness, opID, startMs + 95 * MINUTE);
    op = harness.ops.getOp(CORP_ID, opID);
  } finally {
    combatRules.rollFleetChunk = original;
  }
  assert.equal(op.status, "running");
  assert.equal(op.chunks, 9);
  assert.equal(op.chunkedThroughMs, op.runningAtMs + 90 * MINUTE);
  assert.ok(hours.length === 9 && hours.every((h) => Math.round(h * 60) === 10));
});

test("changing the limit on a running op moves its deadline", () => {
  const harness = buildOps();
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  advanceTo(harness, opID, startMs + 30 * MINUTE);
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 120 }).success, true);
  assert.equal(opData(harness, opID).holdLimit.secondsLeft, 90 * 60);
  advanceTo(harness, opID, startMs + 61 * MINUTE);
  assert.equal(opData(harness, opID).status, "running", "the old deadline no longer ends it");
  harness.ops.setLimit({ ...harness.base, opID, minutes: 40 });
  advanceTo(harness, opID, startMs + 61 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning", "a limit already passed ends it at the next look");
});

test("the deadline survives a restart: it comes from saved times", () => {
  const first = buildOps();
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  first.ops.stop();
  // The server comes back two hours later; the op row is all that is left.
  const second = buildOps({ repo: first.repo, startMs: startMs + 120 * MINUTE });
  const started = second.ops.start();
  assert.equal(started.data.open, 1);
  assert.equal(opData(second, opID).status, "returning");
  const closed = finish(second, opID);
  assert.equal(closed.data.report.endWhy, "Time limit reached");
  assert.ok(closed.data.report.chunks <= 6, "downtime past the deadline is not fought");
});

test("a CEO recall still reads 'recalled'", () => {
  const harness = buildOps();
  const opID = startFleetOp(harness);
  harness.ops.recall({ ...harness.base, opID });
  assert.equal(finish(harness, opID).data.report.endWhy, "Recalled");

});
