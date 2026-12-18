"use strict";

require("./helpers/testEnv")();

// The LU Corp window's "Hulls warp out when about to die" switch: the bridge
// handler (playerCorporations/luCommandBridge.js SetOpEscape) calls the same ops function as
// `/corpmember op escape`, and the window draws it from the op data.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const { CORP_WINDOW_FILE, buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { setActiveOps } = require("../src/_secondary/playerCorporations/playerCorpMemberCommand");
const { CEO_ID, CORP_ID, buildOps } = require("./helpers/playerCorp/opsHarness");

const ON = () => ({ available: true, reason: null });

function draft(harness) {
  const made = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" } });
  assert.equal(made.success, true, made.errorMsg);
  return made.data.op;
}

function withOps(ops, body) {
  setActiveOps(ops);
  try {
    return body(buildCorpDependencies());
  } finally {
    setActiveOps(null);
  }
}

const input = (payload, characterID = CEO_ID) => ({ characterID, corporationID: CORP_ID, payload });

test("calls.SetOpEscape switches an op's escape through ops.setEscape", () => {
  const harness = buildOps({ escapeStatus: ON });
  const op = draft(harness);
  withOps(harness.ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpEscape(input({ opID: op.opID, on: false })), { ok: true, message: `${op.name}: hulls fight to the end.` });
    assert.equal(harness.ops.getOp(CORP_ID, op.opID).escape, false);
    assert.deepEqual(calls.SetOpEscape(input({ opID: op.opID, on: true })), { ok: true, message: `${op.name}: hulls warp out when about to die.` });
    assert.equal(harness.ops.getOp(CORP_ID, op.opID).escape, true);
  });
});

test("calls.SetOpEscape refuses a member who is not the CEO, an unknown op, a bad value", () => {
  const harness = buildOps({ escapeStatus: ON });
  const op = draft(harness);
  withOps(harness.ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpEscape(input({ opID: op.opID, on: false }, 90000010)), { ok: false, message: "Only the CEO runs ops." });
    assert.deepEqual(calls.SetOpEscape(input({ opID: `${CORP_ID}-99`, on: false })), { ok: false, message: "No such op." });
    assert.deepEqual(calls.SetOpEscape(input({ opID: op.opID, on: "off" })), { ok: false, message: "Say on or off." });
    // Another corp's op is not found from this corp.
    assert.deepEqual(calls.SetOpEscape({ characterID: CEO_ID, corporationID: 98000002, payload: { opID: op.opID, on: false } }),
      { ok: false, message: "Join or found a player corporation first." });
  });
  assert.notEqual(harness.ops.getOp(CORP_ID, op.opID).escape, false);
});

test("calls.SetOpEscape says why when the server cannot escape", () => {
  const harness = buildOps({ escapeStatus: () => ({ available: false, reason: "core_too_old" }) });
  const op = draft(harness);
  withOps(harness.ops, ({ calls }) => {
    const refused = calls.SetOpEscape(input({ opID: op.opID, on: false }));
    assert.equal(refused.ok, false);
    assert.match(refused.message, /no pilot brain/);
  });
  withOps(null, ({ calls }) => {
    assert.deepEqual(calls.SetOpEscape(input({ opID: op.opID, on: false })), { ok: false, message: "Operations are not running on this server." });
  });
});

test("the window carries what it needs: the op's switch and why it is unavailable", () => {
  const harness = buildOps({ escapeStatus: () => ({ available: false, reason: "setting_off" }) });
  const op = draft(harness);
  const described = harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((entry) => entry.opID === op.opID);
  assert.deepEqual(described.escape, { on: true, available: false, reason: "setting_off" });
});

test("the Operations page sends SetOpEscape, names each unavailable reason, and shows warp-outs in the report", () => {
  const source = fs.readFileSync(CORP_WINDOW_FILE, "utf8");
  assert.match(source, /'method': 'SetOpEscape', 'payload': \{'opID': opID, 'on': bool\(value\)\}/);
  for (const reason of ["setting_off", "core_too_old", "pilot_brain_off"]) assert.ok(source.includes(`'${reason}'`), reason);
  assert.match(source, /'Hulls warp out', 'when about to die'/);
  assert.match(source, /Warped out: %s%s/);
  assert.match(source, /warped out %dx%s/);
});
