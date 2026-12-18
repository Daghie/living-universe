"use strict";

require("./helpers/testEnv")();

// The op's side of hull escape (playerCorporations/playerCorpOps.js): the per-op switch,
// the warp-outs counted per attendee, a damaged hull sent home with what it
// earned, and the after-action report; and the /corpmember op command.

const test = require("node:test");
const assert = require("node:assert/strict");

const { CEO_ID, CORP_ID, buildOps, finish, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { executeOpsCommand } = require("../src/_secondary/playerCorporations/playerCorpOpsCommand");

const ON = () => ({ available: true, reason: null });

function draft(harness, type = "fleet") {
  const created = harness.ops.create({ ...harness.base, type, stagingSystemID: 30000142, ...(type === "fleet" ? { target: { kind: "hold" } } : { waitAtHome: true }) });
  assert.equal(created.success, true, created.errorMsg);
  return created.data.op.opID;
}

function described(harness, opID) {
  return harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((op) => op.opID === opID);
}

test("escape is on by default and the op data says whether the server offers it", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = draft(harness);
  assert.deepEqual(described(harness, opID).escape, { on: true, available: true, reason: null });
  const old = buildOps({ escapeStatus: () => ({ available: false, reason: "core_too_old" }) });
  const oldID = draft(old);
  assert.deepEqual(described(old, oldID).escape, { on: true, available: false, reason: "core_too_old" });
  const mining = buildOps({ escapeStatus: ON });
  assert.equal(described(mining, draft(mining, "mining")).escape, undefined, "only fleet ops and roams");
});

test("only the CEO switches it, on a combat op that exists, while the server offers it", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = draft(harness);
  const off = harness.ops.setEscape({ ...harness.base, opID, on: false });
  assert.equal(off.success, true);
  assert.equal(described(harness, opID).escape.on, false);
  assert.match(described(harness, opID).events.at(-1).text, /Hulls warp out when about to die: off/);
  assert.equal(harness.ops.setEscape({ corporationID: CORP_ID, requestedByCharacterID: 90000010, opID, on: true }).errorMsg, "PLAYER_CORP_CEO_REQUIRED");
  assert.equal(harness.ops.setEscape({ ...harness.base, opID: `${CORP_ID}-99`, on: true }).errorMsg, "PLAYER_CORP_OP_NOT_FOUND");
  assert.equal(harness.ops.setEscape({ ...harness.base, opID, on: "yes" }).errorMsg, "PLAYER_CORP_OP_ESCAPE_INVALID");
  const mining = buildOps({ escapeStatus: ON });
  assert.equal(mining.ops.setEscape({ ...mining.base, opID: draft(mining, "mining"), on: false }).errorMsg, "PLAYER_CORP_OP_TYPE_INVALID");
  const old = buildOps({ escapeStatus: () => ({ available: false, reason: "setting_off" }) });
  const refused = old.ops.setEscape({ ...old.base, opID: draft(old), on: false });
  assert.equal(refused.errorMsg, "PLAYER_CORP_OP_ESCAPE_UNAVAILABLE");
});

test("a running op's switch reaches its squads at once", () => {
  const rosters = [];
  const harness = buildOps({ escapeStatus: ON, squads: { onRoster: (op) => rosters.push(op.escape), onCalled: () => {} } });
  const opID = startFleetOp(harness);
  harness.ops.setEscape({ ...harness.base, opID, on: false });
  assert.equal(rosters.at(-1), false);
});

test("a warp-out is counted for the attendee and logged with its shield", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = startFleetOp(harness);
  const op = described(harness, opID);
  const who = op.attendees[0];
  assert.equal(harness.ops.noteEscape(CORP_ID, opID, who.characterID, { hp: { shield: 0.18, armor: 1, structure: 1 } }).success, true);
  harness.ops.noteEscape(CORP_ID, opID, who.characterID, { hp: { shield: 0.05 } });
  const after = described(harness, opID);
  assert.equal(after.attendees.find((entry) => entry.characterID === who.characterID).escapes, 2);
  const texts = after.events.map((entry) => entry.text);
  assert.ok(texts.includes(`${who.name} warped out at 18% shield`));
  assert.ok(texts.includes(`${who.name} warped out at 5% shield`));
});

test("a hull that left damaged goes home with its share, and the report counts warp-outs", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = startFleetOp(harness);
  const [first, second] = described(harness, opID).attendees;
  harness.ops.noteEscape(CORP_ID, opID, first.characterID, { hp: { shield: 0.1 } });
  harness.ops.noteEscape(CORP_ID, opID, second.characterID, { hp: { shield: 0.1 } });
  const sent = harness.ops.sendHomeFromGrid(CORP_ID, opID, [first.characterID], { damaged: true });
  assert.equal(sent.success, true, sent.errorMsg);
  const after = described(harness, opID);
  const home = after.attendees.find((entry) => entry.characterID === first.characterID);
  assert.equal(home.state, "returning");
  assert.equal(home.leftDamaged, true);
  assert.ok(after.events.some((entry) => entry.text === `${first.name} left the fight damaged`));
  harness.ops.recall({ ...harness.base, opID });
  const closed = finish(harness, opID);
  const report = closed.data.report;
  assert.deepEqual(report.escapes, { warpedOut: 2, leftDamaged: 1 });
  const row = report.attendance.find((entry) => entry.characterID === first.characterID);
  assert.equal(row.escapes, 1);
  assert.equal(row.leftDamaged, true);
  assert.equal(row.left, false, "still attended, so it shares");
  const text = executeOpsCommand(["report", "1"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.match(text, /2 warp-outs, 1 left damaged/);
  assert.match(text, new RegExp(`${first.name} 1 \\(left damaged\\)`));
});

test("an old report without escape fields still prints", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = startFleetOp(harness);
  harness.ops.recall({ ...harness.base, opID });
  finish(harness, opID);
  const text = executeOpsCommand(["report"], { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID }).message;
  assert.doesNotMatch(text, /warp-out/);
});

test("sendHomeFromGrid needs a running op", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = draft(harness);
  assert.equal(harness.ops.sendHomeFromGrid(CORP_ID, opID, [90000010], { damaged: true }).errorMsg, "PLAYER_CORP_OP_WRONG_STATUS");
  assert.equal(harness.ops.sendHomeFromGrid(CORP_ID, `${CORP_ID}-77`, [90000010]).errorMsg, "PLAYER_CORP_OP_NOT_FOUND");
});

test("/corpmember op escape switches it, and the op line shows it", () => {
  const harness = buildOps({ escapeStatus: ON });
  const opID = draft(harness);
  const context = { ops: harness.ops, corporationID: CORP_ID, characterID: CEO_ID };
  assert.match(executeOpsCommand([], context).message, /escape on/);
  const off = executeOpsCommand(["escape", "1", "off"], context);
  assert.equal(off.success, true);
  assert.match(off.message, /fight to the end/);
  assert.match(executeOpsCommand([], context).message, /escape off/);
  assert.equal(executeOpsCommand(["escape", "1", "maybe"], context).success, false);
  const member = executeOpsCommand(["escape", "1", "on"], { ...context, characterID: 90000010 });
  assert.equal(member.success, false);
  assert.match(member.message, /Only the CEO/);
  assert.match(executeOpsCommand(["help"], context).message, /op escape <op> on\|off/);
  const old = buildOps({ escapeStatus: () => ({ available: false, reason: "core_too_old" }) });
  draft(old);
  const oldContext = { ops: old.ops, corporationID: CORP_ID, characterID: CEO_ID };
  assert.match(executeOpsCommand([], oldContext).message, /escape unavailable/);
  assert.match(executeOpsCommand(["escape", "1", "off"], oldContext).message, /cannot warp out on this server/);
  assert.ok(opID);
});
