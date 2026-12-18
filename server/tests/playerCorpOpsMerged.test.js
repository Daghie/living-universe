"use strict";

require("./helpers/testEnv")();

// The rules (hold limit, ammo, end reasons) and the window (target options,
// SetOpTarget) meet: the op data the window reads carries both, and
// retargeting a drafted fleet op to or from "hold" keeps its limit honest.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CEO_ID, CORP_ID, SYSTEM_ID, buildOps, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { setActiveOps } = require("../src/_secondary/playerCorporations/playerCorpMemberCommand");

const SITES = [{ siteID: "s1", kind: "rat_site", name: "Site", difficulty: 3 }];

function setup() {
  const harness = buildOps({ combatSites: () => SITES });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" } });
  assert.equal(created.success, true, created.errorMsg);
  return { harness, opID: created.data.op.opID };
}

function withOps(ops, body) {
  setActiveOps(ops);
  try {
    return body(buildCorpDependencies());
  } finally {
    setActiveOps(null);
  }
}

test("the op data reaching the window carries the rules fields and the target options", () => {
  const { harness, opID } = setup();
  withOps(harness.ops, (corp) => {
    const described = corp.getOps().describe({ corporationID: CORP_ID, characterID: CEO_ID });
    const op = described.data.ops.find((entry) => entry.opID === opID);
    assert.deepEqual(op.holdLimit, { minutes: 60, secondsLeft: null });
    assert.equal(op.ammoShort, 0);
    assert.deepEqual(op.targetOptions.map((entry) => entry.siteID), ["s1"]);
    assert.deepEqual(described.data.limits.holdLimitMinutes, { default: 60, min: 10, max: 480 });
  });
});

test("retargeting a draft to hold gives the default limit, away from hold clears it", () => {
  const { harness, opID } = setup();
  const target = (wanted) => harness.ops.setTarget({ ...harness.base, opID, target: wanted });
  const state = () => harness.ops.getOp(CORP_ID, opID);
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 120 }).success, true);

  assert.equal(target({ siteID: "s1" }).success, true);
  assert.equal(state().limitMinutes, undefined);
  withOps(harness.ops, (corp) => {
    const op = corp.getOps().describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((entry) => entry.opID === opID);
    assert.equal(op.holdLimit, null);
  });

  assert.equal(target({ kind: "hold" }).success, true);
  assert.equal(state().limitMinutes, undefined, "a stale 120 must not come back");
  withOps(harness.ops, (corp) => {
    const op = corp.getOps().describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((entry) => entry.opID === opID);
    assert.equal(op.holdLimit.minutes, 60, "the setting's default applies");
  });
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 90 }).success, true);
  assert.equal(target({ kind: "hold" }).success, true);
  assert.equal(state().limitMinutes, 90, "hold to hold keeps the chosen limit");
});

test("the Operations page shows the time limit, how an op ended and the ammo it lacked", () => {
  const text = require("node:fs").readFileSync(require("../src/_secondary/playerCorporations/luCommandBridge").CORP_WINDOW_FILE, "utf8");
  assert.match(text, /'method': 'SetOpHoldLimit'/);
  assert.match(text, /holdLimitMinutes/);
  assert.match(text, /'Ended: %s'/);
  assert.match(text, /Ammo short: %d load%s missing/);
  assert.match(text, /'' if short == 1 else 's'/, "one load is not 1 loads");
});

const OTHER_ID = 90000999;
const input = (payload, characterID = CEO_ID) => ({ characterID, corporationID: CORP_ID, payload });

test("calls.SetOpHoldLimit sets a hold op's limit through ops.setLimit and names the refusals", () => {
  const { harness, opID } = setup();
  const site = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { siteID: "s1" } }).data.op;
  withOps(harness.ops, ({ calls }) => {
    const set = calls.SetOpHoldLimit(input({ opID, minutes: 90 }));
    assert.equal(set.ok, true);
    assert.match(set.message, /time limit 90 min\.$/);
    assert.equal(harness.ops.getOp(CORP_ID, opID).limitMinutes, 90);
    for (const minutes of [9, 481, 0, 30.5, "x", undefined]) {
      assert.deepEqual(calls.SetOpHoldLimit(input({ opID, minutes })), { ok: false, message: "Give a limit from 10 to 480 minutes." }, String(minutes));
    }
    assert.equal(harness.ops.getOp(CORP_ID, opID).limitMinutes, 90);
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID, minutes: 30 }, OTHER_ID)), { ok: false, message: "Only the CEO runs ops." });
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID: site.opID, minutes: 30 })), { ok: false, message: "Only a fleet op that holds a system has a time limit." });
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID: "nope", minutes: 30 })), { ok: false, message: "No such op." });
    assert.deepEqual(calls.SetOpHoldLimit(input(null)), { ok: false, message: "No such op." });
  });
  setActiveOps(null);
  assert.deepEqual(buildCorpDependencies().calls.SetOpHoldLimit(input({ opID, minutes: 30 })), { ok: false, message: "Operations are not running on this server." });
});

// Op ore goes to the office closest to staging; the office is saved with the op
// before the first deposit, so a restart and a retry use the same one.
test("op ore: the closest office is saved with the op before the deposit, and a restart resumes into it", () => {
  const MAP = { neighbours: (systemID) => [systemID + 1, systemID - 1], systemExists: () => true, combatSites: () => SITES };
  const MIN = 60 * 1000;
  const first = buildOps(MAP);
  const opID = startFleetOp(first);
  first.ops.recall({ ...first.base, opID });
  first.ops.stop();
  // The op carries 100 Tritanium.
  const saved = first.repo.snapshot();
  saved.playerCorpMembers.ops[CORP_ID].ops[opID].ore = { 34: 100 };
  first.repo.restore(saved);

  const requests = [];
  const savedBeforeDeposit = [];
  const nearSystems = [];
  let nearest = { officeID: 264, stationID: 60003760, stationName: "HQ" };
  const ref = { current: null };
  function homeWith(outcomes) {
    return {
      officeFor: (corporationID, options) => {
        nearSystems.push(options.nearSystemID);
        return nearest;
      },
      dropToHangar: (request) => {
        requests.push(request);
        savedBeforeDeposit.push(ref.current.ops.getOp(CORP_ID, opID).deposit);
        const outcome = outcomes.shift();
        return outcome === "ambiguous"
          ? { success: false, ambiguous: true, errorMsg: "WRITE_UNKNOWN" }
          : { success: true, data: { officeID: request.officeID, stationID: 60003760, stationName: "HQ", flagID: 115 } };
      },
      releaseReceipt: (key, corporationID) => released.push([key, corporationID]),
    };
  }
  const released = [];
  const second = buildOps({ repo: first.repo, startMs: first.clock.nowMs, ...MAP, home: homeWith(["ambiguous"]) });
  ref.current = second;
  second.ops.start();
  for (let step = 0; step < 6 && requests.length === 0; step += 1) {
    second.clock.nowMs += 2 * MIN;
    second.ops.advanceOp(CORP_ID, opID, second.clock.nowMs);
  }
  assert.equal(requests.length, 1, "the deposit was tried");
  assert.deepEqual(nearSystems, [SYSTEM_ID], "the office is chosen near the op's staging system");
  assert.equal(requests[0].officeID, 264);
  assert.equal(savedBeforeDeposit[0].officeID, 264, "the office was already saved when the deposit ran");
  assert.equal(second.ops.getOp(CORP_ID, opID).deposit.officeID, 264, "and it is kept after the ambiguous write");
  second.ops.stop();

  // Restart: a nearer office has opened meanwhile, but the op keeps its own.
  nearest = { officeID: 999, stationID: 60000001, stationName: "Nearer" };
  const third = buildOps({ repo: first.repo, startMs: second.clock.nowMs, ...MAP, home: homeWith([]) });
  ref.current = third;
  third.ops.start();
  let closed = null;
  for (let step = 0; step < 20 && !closed; step += 1) {
    third.clock.nowMs += 10 * MIN;
    const result = third.ops.advanceOp(CORP_ID, opID, third.clock.nowMs);
    if (result && result.data && result.data.report) closed = result;
  }
  assert.ok(closed, "the op closed after the restart");
  assert.equal(requests[1].officeID, 264, "the retry goes to the pinned office");
  // One drop key for the op's ore, the same on the retry, released with its corp once delivered.
  assert.deepEqual(requests.map((request) => request.key), [`pco:${opID}:ore`, `pco:${opID}:ore`]);
  assert.equal(requests[0].division, requests[1].division);
  assert.deepEqual(released, [[`pco:${opID}:ore`, CORP_ID]]);
  assert.equal(closed.data.report.deposit.officeID, 264);
  assert.equal(closed.data.report.deposit.stationName, "HQ");
});
