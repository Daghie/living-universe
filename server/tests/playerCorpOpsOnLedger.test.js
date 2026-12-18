"use strict";

require("./helpers/testEnv")();

// Fleet ops on the member ledger (work queue plan, 3.8): a member on an op
// holds kind "op" there, from the call until it is home, lost, gone or the op
// closes; a member holding other corp work is not pulled in; reconcile claims
// a live op membership back after a restart.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CORP_ID, advanceTo, buildOps, finish, member, memoryRepo, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const A = 90000010;
const B = 90000011;
const refOf = (opID, characterID) => `op:${opID}:${characterID}`;

function setup(extra = {}) {
  const repo = extra.repo || memoryRepo();
  const ledger = createMemberLedger({ repo, table: "t" });
  const harness = buildOps({ repo, ledger, roster: [member(A, "Pilot A"), member(B, "Pilot B")], ...extra });
  return { ...harness, ledger };
}

function draft(harness, request = {}) {
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" }, jumpRange: 0, ...request });
  assert.equal(created.success, true, created.errorMsg);
  return created.data.op.opID;
}

test("a member holding a courier, haul, PI pickup, install or ship pickup trip is not pulled into an op", () => {
  const holds = [["courier", "courier:1"], ["haul", "haul:d-1"], ["pi", `pi:${A}:4`], ["install", "install:g1/600#0"], ["kit", `kit:${A}`]];
  for (const [kind, ref] of holds) {
    const harness = setup();
    assert.equal(harness.ledger.claim(CORP_ID, A, { kind, ref }).success, true);
    const opID = draft(harness);
    const called = harness.ops.callOp({ ...harness.base, opID });
    assert.equal(called.success, true, called.errorMsg);
    assert.equal(called.data.attending, 1, `${kind}: only the free member answers`);
    const op = harness.ops.getOp(CORP_ID, opID);
    assert.deepEqual(Object.keys(op.attendees), [String(B)], kind);
    const refused = called.data.refused.find((entry) => entry.characterID === A);
    assert.match(refused.reason, /^busy: /, kind);
    assert.equal(harness.ledger.holder(CORP_ID, A).ref, ref, `${kind}: its hold is left alone`);
    assert.equal(harness.ops.presenceOf(A), null, kind);
  }
});

test("a member on an op holds kind op, and no other system can take it", () => {
  const harness = setup();
  const opID = startFleetOp(harness);
  for (const id of [A, B]) {
    assert.deepEqual([harness.ledger.holder(CORP_ID, id).kind, harness.ledger.holder(CORP_ID, id).ref], ["op", refOf(opID, id)]);
    for (const kind of ["courier", "haul", "pi", "install", "kit"]) {
      assert.equal(harness.ledger.claim(CORP_ID, id, { kind, ref: `${kind}:x` }).success, false, `${kind} is refused`);
    }
  }
  assert.deepEqual(harness.ops.activeHolds(CORP_ID).map((entry) => [entry.memberID, entry.kind, entry.ref]).sort((x, y) => x[0] - y[0]),
    [[A, "op", refOf(opID, A)], [B, "op", refOf(opID, B)]]);
});

test("a member sent home is released when it lands; the rest stay held until the op closes", () => {
  const harness = setup();
  const opID = startFleetOp(harness);
  assert.equal(harness.ops.sendHome({ ...harness.base, opID, characterIDs: [A] }).success, true);
  assert.equal(harness.ledger.holder(CORP_ID, A).kind, "op", "still returning");
  advanceTo(harness, opID, harness.clock.nowMs + 60 * 60 * 1000);
  assert.equal(harness.ledger.isFree(CORP_ID, A), true, "home: free");
  assert.equal(harness.ledger.holder(CORP_ID, B).kind, "op");
  harness.ops.recall({ ...harness.base, opID });
  finish(harness, opID);
  assert.equal(harness.ledger.isFree(CORP_ID, B), true, "the op ended");
  assert.deepEqual(harness.ledger.list(CORP_ID), []);
});

test("a member who leaves the corp or loses its ship is released", () => {
  const harness = setup();
  const opID = startFleetOp(harness);
  harness.ops.onMemberDeparted({ characterID: A });
  assert.equal(harness.ledger.isFree(CORP_ID, A), true);
  harness.ops.markLost(CORP_ID, opID, B);
  assert.equal(harness.ledger.isFree(CORP_ID, B), true);
});

test("a member who finished an op can be pulled into the next one", () => {
  const harness = setup();
  const first = startFleetOp(harness);
  harness.ops.recall({ ...harness.base, opID: first });
  finish(harness, first);
  const second = startFleetOp(harness);
  assert.equal(harness.ledger.holder(CORP_ID, A).ref, refOf(second, A));
});

test("reconcile claims a live op membership back, and lets go of an entry no op backs", () => {
  const harness = setup();
  const opID = startFleetOp(harness);
  // A lost write: the member is on the op but the ledger holds nothing.
  harness.ledger.release(CORP_ID, A, refOf(opID, A));
  assert.equal(harness.ledger.isFree(CORP_ID, A), true);
  const out = harness.ledger.reconcile(CORP_ID);
  assert.deepEqual(out.reclaimed.map((entry) => [entry.memberID, entry.ref]), [[A, refOf(opID, A)]]);
  assert.equal(harness.ledger.holder(CORP_ID, A).kind, "op");
  // An op entry no live op reports goes after one whole pass.
  harness.ledger.claim(CORP_ID, 90000099, { kind: "op", ref: refOf("1-9", 90000099) });
  harness.ledger.reconcile(CORP_ID);
  assert.equal(harness.ledger.isFree(CORP_ID, 90000099), false, "one pass of grace");
  const second = harness.ledger.reconcile(CORP_ID);
  assert.deepEqual(second.released.map((entry) => entry.ref), [refOf("1-9", 90000099)]);
  assert.equal(harness.ledger.holder(CORP_ID, B).kind, "op", "live holds stay");
});

test("a restart reads the open op back: its members are held again, even with an empty ledger", () => {
  const repo = memoryRepo();
  const first = setup({ repo });
  const opID = startFleetOp(first);
  // The ledger's entries are gone (a restore from before the claim); the ops row survives.
  for (const id of [A, B]) first.ledger.release(CORP_ID, id, refOf(opID, id));
  assert.equal(first.ledger.isFree(CORP_ID, A), true);
  const second = setup({ repo, startMs: first.clock.nowMs });
  second.ops.start();
  assert.equal(second.ledger.holder(CORP_ID, A).ref, refOf(opID, A));
  assert.equal(second.ledger.holder(CORP_ID, B).ref, refOf(opID, B));
  // And a member holding other work after the restart is left alone, with a warning.
  second.ledger.release(CORP_ID, A, refOf(opID, A));
  second.ledger.claim(CORP_ID, A, { kind: "courier", ref: "courier:1" });
  const third = setup({ repo, startMs: first.clock.nowMs });
  third.ops.start();
  assert.equal(third.ledger.holder(CORP_ID, A).ref, "courier:1");
});

test("an op without a ledger works as before", () => {
  const harness = buildOps({ roster: [member(A, "Pilot A"), member(B, "Pilot B")] });
  const opID = startFleetOp(harness);
  assert.equal(Object.keys(harness.ops.getOp(CORP_ID, opID).attendees).length, 2);
});
