"use strict";

require("./helpers/testEnv")();

// The default hold-op time limit is the setting playerCorpHoldLimitMinutes
// (default 60, 0 = no limit), loaded at server start. It is read on every
// check, never stored on the op, so after a restart it covers ops created
// before a change and ops saved before the limit existed.
// The per-op `/corpmember op limit` still wins.

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");

const { CEO_ID, CORP_ID, MINUTE, SYSTEM_ID, advanceTo, buildOps, finish, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { executeOpsCommand } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");
const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");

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

test("the setting is in the config schema: whole minutes 0-480, default 60, 1-9 refused", () => {
  const schema = require(path.join(__dirname, "..", "src", "config", "schema"));
  const entry = schema.find((candidate) => candidate.key === "playerCorpHoldLimitMinutes");
  assert.ok(entry, "playerCorpHoldLimitMinutes is a setting");
  assert.equal(entry.domain, "xeve");
  assert.equal(entry.section, "playerCorporations");
  assert.equal(entry.defaultValue, 60);
  assert.equal(entry.minValue, 0);
  assert.equal(entry.maxValue, 480);
  assert.equal(entry.integer, true);
  assert.equal(entry.envType, "number");
  for (const ok of [0, 10, 60, 480]) assert.equal(entry.validateValue(ok), ok);
  assert.throws(() => entry.validateValue(5), /0 \(no limit\) or from 10 through 480/);
});

test("LU Corp settings carry it: 60 when unset, the configured value otherwise", () => {
  assert.equal(settingsFromConfig({}).holdLimitMinutes, 60);
  assert.equal(settingsFromConfig({ playerCorpHoldLimitMinutes: 30 }).holdLimitMinutes, 30);
  assert.equal(settingsFromConfig({ playerCorpHoldLimitMinutes: 0 }).holdLimitMinutes, 0);
});

test("default 60: a hold op is recalled at 60 minutes, as before the setting", () => {
  const harness = buildOps({ holdLimitDefaultMinutes: () => 60 });
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  assert.equal(harness.ops.getOp(CORP_ID, opID).holdSinceMs, startMs);
  assert.deepEqual(opData(harness, opID).holdLimit, { minutes: 60, secondsLeft: 3600 });
  stepTo(harness, opID, startMs + 59 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  stepTo(harness, opID, startMs + 60 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
  assert.equal(finish(harness, opID).data.report.endWhy, "Time limit reached");
});

test("setting 30: a new hold op is recalled at 30 minutes and shows 30 everywhere", () => {
  const harness = buildOps({ holdLimitDefaultMinutes: () => 30 });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" } });
  assert.equal(created.data.op.limitMinutes, undefined, "the default is not written onto the op");
  assert.deepEqual(opData(harness, created.data.op.opID).holdLimit, { minutes: 30, secondsLeft: null });
  assert.equal(harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.limits.holdLimitMinutes.default, 30);
  const listed = executeOpsCommand([], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID });
  assert.match(listed.message, /time limit 30 min/);
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  stepTo(harness, opID, startMs + 29 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  stepTo(harness, opID, startMs + 30 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
  assert.equal(finish(harness, opID).data.report.endWhy, "Time limit reached");
});

test("setting 0: a hold op never ends on time by itself; `op limit` still sets one, counted from then", () => {
  const harness = buildOps({ ...MAP, holdLimitDefaultMinutes: () => 0 });
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  assert.equal(opData(harness, opID).holdLimit, null);
  assert.equal(harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.limits.holdLimitMinutes.default, 0);
  const listed = executeOpsCommand([], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.match(listed, /\(no time limit\)/, "the op text says no limit, not 60 min or nothing");
  assert.doesNotMatch(listed, /time limit \d+ min/);
  stepTo(harness, opID, startMs + 3 * 60 * MINUTE);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.status, "running", "three hours on, still holding");
  assert.equal(op.holdSinceMs, undefined, "no clock while no limit applies");
  // No deadline: a move three hours in is not refused as an op past its limit.
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  const setAtMs = harness.clock.nowMs;
  const said = executeOpsCommand(["limit", opID, "20"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID });
  assert.equal(said.success, true, said.message);
  assert.equal(harness.ops.getOp(CORP_ID, opID).holdSinceMs, setAtMs, "the op's own limit counts from when it is set");
  stepTo(harness, opID, setAtMs + 19 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  stepTo(harness, opID, setAtMs + 20 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
});

test("a per-op limit wins over the setting", () => {
  const harness = buildOps({ holdLimitDefaultMinutes: () => 30 });
  const opID = startFleetOp(harness);
  const startMs = harness.clock.nowMs;
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 90 }).success, true);
  stepTo(harness, opID, startMs + 89 * MINUTE);
  assert.equal(opData(harness, opID).status, "running");
  stepTo(harness, opID, startMs + 90 * MINUTE);
  assert.equal(opData(harness, opID).status, "returning");
});

test("an old saved hold without a limit gets the setting's full limit from when it is first seen", () => {
  const first = buildOps(MAP);
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  first.ops.stop();
  const seenMs = startMs + 120 * MINUTE;
  const second = restartWithout(first, ["limitMinutes", "holdSinceMs"], seenMs, { holdLimitDefaultMinutes: () => 30 });
  second.ops.start();
  assert.equal(opData(second, opID).status, "running", "not recalled at once");
  assert.equal(second.ops.getOp(CORP_ID, opID).holdSinceMs, seenMs);
  stepTo(second, opID, seenMs + 29 * MINUTE);
  assert.equal(opData(second, opID).status, "running");
  stepTo(second, opID, seenMs + 30 * MINUTE);
  assert.equal(opData(second, opID).status, "returning");
});

test("turning the setting from 0 to 60 does not recall a long-running hold at once; 60 to 0 frees it", () => {
  let setting = 0;
  const first = buildOps({ ...MAP, holdLimitDefaultMinutes: () => setting });
  const opID = startFleetOp(first);
  const startMs = first.clock.nowMs;
  stepTo(first, opID, startMs + 120 * MINUTE);
  first.ops.stop();
  setting = 60;
  const second = buildOps({ repo: first.repo, startMs: first.clock.nowMs, ...MAP, holdLimitDefaultMinutes: () => setting });
  second.ops.start();
  const seenMs = second.clock.nowMs;
  assert.equal(opData(second, opID).status, "running", "not recalled for the two hours behind it");
  stepTo(second, opID, seenMs + 30 * MINUTE);
  second.ops.stop();
  setting = 0;
  const third = buildOps({ repo: second.repo, startMs: second.clock.nowMs, ...MAP, holdLimitDefaultMinutes: () => setting });
  third.ops.start();
  stepTo(third, opID, third.clock.nowMs + 2 * 60 * MINUTE);
  assert.equal(opData(third, opID).status, "running", "the default is not frozen onto the op");
  assert.equal(third.ops.getOp(CORP_ID, opID).holdSinceMs, undefined, "its old clock is dropped while no limit applies");
});

test("setting 0: a site op moved or retargeted to hold gets no limit", () => {
  const harness = buildOps({ ...MAP, holdLimitDefaultMinutes: () => 0 });
  const opID = startFleetOp(harness, { target: { kind: "rat_site" } });
  const moved = harness.ops.moveOp({ ...harness.base, opID, solarSystemID: SYSTEM_ID + 1 });
  assert.equal(moved.success, true, moved.errorMsg);
  assert.equal(moved.data.op.limitMinutes, undefined);
  assert.equal(moved.data.op.holdSinceMs, undefined);
  assert.equal(opData(harness, opID).holdLimit, null);
  const draft = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "rat_site" }, jumpRange: 0 });
  assert.equal(harness.ops.setTarget({ ...harness.base, opID: draft.data.op.opID, target: { kind: "hold" } }).success, true);
  assert.equal(harness.ops.getOp(CORP_ID, draft.data.op.opID).limitMinutes, undefined);
  assert.equal(opData(harness, draft.data.op.opID).holdLimit, null);
});

test("setting 0: the LU Corp window says 'No time limit' for a hold op without one; a site op's text has no limit", () => {
  const text = require("node:fs").readFileSync(require("../src/_secondary/playerCorporations/luCommandBridge").CORP_WINDOW_FILE, "utf8");
  assert.match(text, /def corp_op_unlimited_hold\(op\):/);
  assert.match(text, /elif corp_op_unlimited_hold\(op\):\n\s+text\(parent, dim\('No time limit'\)/);
  assert.match(text, /No time limit \(set one with \/corpmember op limit\)/);
  const harness = buildOps({ ...MAP, holdLimitDefaultMinutes: () => 0 });
  startFleetOp(harness, { target: { kind: "rat_site" } });
  const listed = executeOpsCommand([], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.doesNotMatch(listed, /time limit/, "only a hold op talks about a time limit");
});
