"use strict";
require("./helpers/testEnv")();

// Playtest-2 F, release side (14 Dec 2026): a cancelled op stayed "Returning"
// forever. The old emergency draft left "op:<opID>:<char>" / op_emergency on
// the member row; finishAcceptedOpHold refused it (OP_RELEASE_DIFFERENT_HOLD),
// silently, every 60 s. Real simulation + real member store + real repository;
// only the "member is home" proof (acceptedReleaseOf) is a fixed answer.
//   1. a live legacy emergency hold of the SAME op releases and ends,
//   2. the shape a restart leaves (hold ended/removed by the boot sync) too,
//   3. a member the op never cut (cancelled before admission, career went on)
//      gets its release receipt and the op may close - no held time, no pay,
//   4. a hold of ANOTHER op is still refused (never ended by this op).
// RED on an earlier dev build: rows 1-3 end OP_RELEASE_DIFFERENT_HOLD / FRONTIER_UNPROVEN.

const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");
const tree = path.resolve(__dirname, "../..");
const { createTableRepository } = require(path.join(tree, "server/src/gameStore/tableRepository"));
const { createPlayerCorpMemberStore } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpMemberStore"));
const { createSimulation } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpSimulation"));
const { createRandom } = require(path.join(tree, "server/src/_secondary/playerCorporations/playerCorpRecruitment"));
const { DeadlineQueue } = require(path.join(tree, "server/src/space/liveEvents/deadlineQueue"));

const fixtures = [];
test.after(() => { for (const f of fixtures) f.stop && f.stop(); });
let seq = 0;

function world() {
  seq += 1;
  const corp = 98007000 + seq, characterID = 9_300_000 + seq, opID = `${corp}-1`;
  let nowMs = 1_800_000_000_000;
  const repo = createTableRepository("service:playerCorporations", { strict: true });
  const store = createPlayerCorpMemberStore({ repo });
  const member = { characterID, corporationID: corp, careerRole: "miner", state: "active", actorNumber: seq, homeSystemID: 30000142, homeStationID: 60003760,
    activeHullID: `h-${seq}`, hangar: [{ hullID: `h-${seq}`, typeID: 32880, name: "Venture" }], pilot: { characterName: `Fixture ${seq}` } };
  assert.equal(store.saveMember(member).success, true);
  const members = { listMembers: id => store.listMembers({ corporationID: id }), getMember: id => store.getMember(id),
    isMember: (id, who) => store.getMember(who)?.corporationID === id, getMemberActor: () => ({ pilotSkills: [] }), publishMember() {} };
  const joinedAtMs = nowMs, homeAtMs = nowMs + 5 * 60_000;
  const home = (corporationID = corp) => ({ success: true, state: "home", origin: "owned-op", admissionCutAtMs: null, isCurrent: () => true,
    data: { schema: 1, corporationID, characterID, opID, joinedAtMs, hullID: member.activeHullID, homeAtMs, careerResumeAtMs: null, releasedAtMs: homeAtMs } });
  const simulation = createSimulation({ acceptedReleaseOf: () => home(), store, members,
    ladders: { isAvailable: () => true, getLadder: () => [], listCareers: () => ["miner"], listHullDoctrines: () => [] },
    idleMining: {}, oreMarket: {}, wallets: {}, corpWallet: {}, treasury: {},
    getCorporationRecord: id => id === corp ? { corporationID: corp, ceoID: 90000001 } : null, DeadlineQueue, createRandom,
    now: () => nowMs, setTimer: () => null, clearTimer() {} });
  assert.equal(simulation.track(characterID, nowMs).success, true);
  fixtures.push(simulation);
  const flush = () => { assert.equal(repo.flushTableSync("playerCorpMembers").success, true); };
  // finishAcceptedOpHold may need more than one pass (cut recovery, fence).
  function finish() {
    let last;
    for (let i = 0; i < 4; i += 1) {
      nowMs = homeAtMs + 1000 + i;
      flush();
      last = simulation.finishAcceptedOpHold(characterID, opID, homeAtMs);
      if (last.success) return last;
    }
    return last;
  }
  return { simulation, store, characterID, opID, joinedAtMs, homeAtMs, finish, flush, set: ms => { nowMs = ms; } };
}

test("a live legacy emergency hold of the same op releases and ends", () => {
  const w = world();
  assert.equal(w.simulation.beginHold(w.characterID, `op:${w.opID}:${w.characterID}`, w.joinedAtMs, "op_emergency").success, true);
  const done = w.finish();
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(w.simulation.holdOf(w.characterID), null, "the member is free");
});

test("the shape a restart leaves (legacy hold ended by the boot sync) releases too", () => {
  const w = world();
  assert.equal(w.simulation.beginHold(w.characterID, `op:${w.opID}:${w.characterID}`, w.joinedAtMs, "op_emergency").success, true);
  assert.equal(w.simulation.endHold(w.characterID, `op:${w.opID}:${w.characterID}`, w.joinedAtMs + 60_000).success, true);
  const done = w.finish();
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(w.simulation.holdOf(w.characterID), null);
});

test("a member the op never cut (cancelled before admission, career went on) still gets its release receipt", () => {
  const w = world();
  const row = w.store.getSimulation(w.characterID);
  assert.equal(w.store.saveSimulation({ ...row, settledThroughMs: w.joinedAtMs + 10 * 60_000 }).success, true);
  const before = JSON.parse(JSON.stringify(w.store.getSimulation(w.characterID)));
  const done = w.finish();
  assert.equal(done.success, true, done.errorMsg);
  assert.equal(w.simulation.holdOf(w.characterID), null);
  assert.equal(w.store.getSimulation(w.characterID).lastOpRelease.opID, w.opID, "a release receipt is written");
  // Never held: the receipt is the ONLY change - no hold written, no held time, no pay.
  const { lastOpRelease, updatedAtMs: _u, ...after } = w.store.getSimulation(w.characterID);
  const { updatedAtMs: _b, ...was } = before;
  assert.deepEqual(after, was, "no hold, no held time, no settle change");
});

test("a hold of ANOTHER op is never ended by this op's release", () => {
  const w = world();
  assert.equal(w.simulation.beginHold(w.characterID, `op:${w.opID}9:${w.characterID}`, w.joinedAtMs, "op_emergency").success, true);
  const done = w.finish();
  assert.equal(done.success, false);
  assert.equal(done.errorMsg, "OP_RELEASE_DIFFERENT_HOLD");
  assert.ok(w.simulation.holdOf(w.characterID), "the other op's hold stays");
});
