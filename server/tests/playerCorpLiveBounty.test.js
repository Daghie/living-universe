"use strict";

require("./helpers/testEnv")();

// A rat a corp fleet op kills on grid: its bounty is booked on the op, and
// paid out of the op once. eve.js never pays it: the member hulls are flown
// by LU pilots, whose IDs are above the player character range, and the
// bounty runtime pays player characters only (bountyRuntime
// isPayableCharacterID, identityAllocator PLAYER_CHARACTER_ID_MAX).

const assert = require("node:assert/strict");
const test = require("node:test");

const { CEO_ID, CORP_ID, MINUTE, advanceTo, buildOps, finish, member, startFleetOp } = require("./helpers/playerCorp/opsHarness");
// identityAllocator PLAYER_CHARACTER_ID_MAX (not required here: it opens the store).
const PLAYER_CHARACTER_ID_MAX = 2_000_000_000;

const PILOT_A = 2129000001;
const PILOT_B = 2129000002;
const ROSTER = [member(PILOT_A, "Pilot A"), member(PILOT_B, "Pilot B")];

function liveHarness(extra = {}) {
  const live = { on: true };
  const adjusts = [];
  const reports = [];
  const squads = { isLive: () => live.on, onCalled() {}, onRoster() {}, standDown: () => ({ success: true, data: { byCharacter: {} } }) };
  const corpWallet = { adjust: async (corporationID, walletKey, amount) => { adjusts.push(amount); return { success: true }; } };
  const onReport = (report) => reports.push(report);
  const harness = buildOps({ roster: ROSTER, squads, corpWallet, onReport, ...extra });
  return { harness, live, adjusts, reports, squads, corpWallet, onReport };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

// A closed op leaves the open ops (getOp is null): its settlement lives on in
// the corp's saved reports, rounded to whole ISK (combatSummary).
function savedReports(harness, opID) {
  const described = harness.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  assert.equal(described.success, true, described.errorMsg);
  return described.data.reports.filter((report) => report.opID === opID);
}

test("an on-grid op kill's bounty is booked on the op and paid out once across a re-settle", async () => {
  assert.ok(PILOT_A > PLAYER_CHARACTER_ID_MAX, "the member is an LU pilot eve.js never pays a bounty to");
  const { harness, live, adjusts, reports, squads, corpWallet, onReport } = liveHarness();
  const opID = startFleetOp(harness);
  const credited = harness.ops.creditLiveCombat(CORP_ID, opID, {
    kills: [{ name: "Corpii Herald", typeID: 1, hullSize: "frigate", bounty: 85_000, killerCharacterID: PILOT_A }],
  });
  assert.equal(credited.success, true, credited.errorMsg);
  let op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.combat.bounty, 85_000);
  assert.equal(op.combat.kills, 1);
  assert.equal(op.attendees[PILOT_A].kills, 1);
  const loot = op.combat.loot;
  assert.ok(loot > 0);

  // Chunks while the squads are on grid roll nothing more.
  advanceTo(harness, opID, harness.clock.nowMs + 20 * MINUTE);
  assert.equal(harness.ops.getOp(CORP_ID, opID).combat.bounty, 85_000);

  live.on = false;
  assert.equal(harness.ops.recall({ ...harness.base, opID }).success, true);
  op = harness.ops.getOp(CORP_ID, opID);
  assert.equal(op.combat.bounty, 85_000, "the recall books nothing more");
  finish(harness, opID);
  await settled();
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  await settled();

  // Paid, then closed: the op is gone from the open ops, one report holds it.
  assert.equal(harness.ops.getOp(CORP_ID, opID), null, "the paid op is closed");
  assert.equal(reports.length, 1, "the op closes once");
  const [report] = savedReports(harness, opID);
  assert.ok(report, "the closed op's report is saved");
  assert.deepEqual(report, reports[0]);
  assert.equal(report.combat.bounty, 85_000);
  assert.equal(report.combat.kills, 1);
  assert.equal(report.payment.done, true);
  assert.equal(report.payment.total, Math.round(85_000 + loot));
  assert.equal(adjusts.length, 1, "the corp is paid once");
  assert.equal(report.payment.corpShare, Math.round(adjusts[0]));
  assert.ok(adjusts[0] > 0);

  // A restart on the same store: nothing is booked, paid or reported again.
  const again = buildOps({ roster: ROSTER, squads, corpWallet, onReport, repo: harness.repo, startMs: harness.clock.nowMs + MINUTE });
  advanceTo(again, opID, again.clock.nowMs + 10 * MINUTE);
  await settled();
  assert.equal(again.ops.getOp(CORP_ID, opID), null);
  const afterRestart = savedReports(again, opID);
  assert.equal(afterRestart.length, 1);
  assert.deepEqual(afterRestart[0], report);
  assert.equal(adjusts.length, 1, "the restart pays nothing more");
  assert.equal(reports.length, 1, "the restart reports nothing more");
});

// P8 (boot pin 'wallet/scheduler non-ok outcome handled'): the op's corp share is paid through the wallet authority's
// corporation.adjust-isk like the tax; a non-ok answer must log the fixed 'fund move of N ISK unsure:' text (whole ISK) or the
// install pin fails on the next boot.
test("P8: a corp-share payout the wallet answers non-ok on logs the fixed 'fund move of N ISK unsure' text (whole ISK), and the retry posts once under the same command ID", async () => {
  const lines = [];
  const log = { warn: (message) => lines.push(String(message)), info: (message) => lines.push(String(message)) };
  // The wallet authority commits the corp share, then its save times out (an error answer, the receipt kept): the payout is retried.
  const calls = [];
  const journal = [];
  const seen = new Set();
  const corpWallet = {
    adjust: async (corporationID, division, amount, options, metadata) => {
      calls.push(metadata.commandID);
      if (seen.has(metadata.commandID)) return { success: true, duplicate: true };
      seen.add(metadata.commandID);
      journal.push({ amount, commandID: metadata.commandID });
      throw new Error("FLUSH_ERROR");
    },
  };
  const { harness, live } = liveHarness({ log, corpWallet });
  const opID = startFleetOp(harness);
  const credited = harness.ops.creditLiveCombat(CORP_ID, opID, {
    kills: [{ name: "Corpii Herald", typeID: 1, hullSize: "frigate", bounty: 85_000, killerCharacterID: PILOT_A }],
  });
  assert.equal(credited.success, true, credited.errorMsg);
  live.on = false;
  assert.equal(harness.ops.recall({ ...harness.base, opID }).success, true);
  finish(harness, opID);
  await settled();
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  await settled();
  const PIN = /fund move of [0-9]+ ISK unsure: /;
  assert.ok(lines.some((line) => PIN.test(line) && line.includes(`pco-pay:${opID}:corp`)), `the corp-share line matches the pin regex (${JSON.stringify(lines.slice(0, 4))})`);
  // The payout is retried on its retryAtMs under the same command ID; the authority answers from its receipt: the share posted once.
  advanceTo(harness, opID, harness.clock.nowMs + 2 * MINUTE);
  await settled();
  assert.ok(calls.length >= 2, `the payout was retried (${calls.length} attempt(s))`);
  assert.ok(calls.every((id) => id === calls[0]), "every attempt used the same command ID");
  assert.equal(journal.length, 1, "the corp share posted exactly once");
});
