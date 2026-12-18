"use strict";

// Playtest-2 item E: Fleet Op Tackle and Scout are secondary combat ladders (second-ship subs of Combat). A fleet op
// gives its open Tackle / Scout slots to combat pilots whose ladder ship is ready, in that hull; an unready pilot gets
// a clear reason; a corp without such a ladder, and a member saved before it, work as they always did.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
const { createOps } = require(path.join(src, "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));
const occupations = require(path.join(src, "careers", "occupations"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const STAGING = 30000144;
const THRASHER = 16242;
const RIFTER = 587;
const CONDOR = 583;
const SKILL_TACKLE = 3001;
const SKILL_SCOUT = 3002;
const request = { corporationID: CORP, requestedByCharacterID: CEO };

function harness({ withLadders = true, failSave = () => false } = {}) {
  const memberRows = new Map();
  const skills = new Map();
  const setCalls = [];
  let nowMs = 1_000_000;
  const addPilot = (characterID, { tackle = null, scout = null, tackleSkill = true, scoutSkill = true, rungID = "tackle_1" } = {}) => {
    const hangar = [{ hullID: `${characterID}-d`, typeID: THRASHER, name: "Thrasher" }];
    if (tackle) hangar.push({ hullID: `${characterID}-t`, typeID: RIFTER, name: "Rifter", branchID: "tackle", rungID });
    if (scout) hangar.push({ hullID: `${characterID}-s`, typeID: CONDOR, name: "Condor", branchID: "scout", rungID: "scout_1" });
    memberRows.set(characterID, {
      characterID, corporationID: CORP, careerRole: "combat", state: "active", homeSystemID: HOME, homeStationID: 60003760,
      activeHullID: `${characterID}-d`, hangar, pilot: { characterName: `Pilot ${characterID}` },
    });
    skills.set(characterID, [
      ...(tackleSkill ? [{ typeID: SKILL_TACKLE, level: 2 }] : []),
      ...(scoutSkill ? [{ typeID: SKILL_SCOUT, level: 2 }] : []),
    ]);
  };
  const rows = new Map();
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { if (failSave(row)) return { success: false, errorMsg: "FIXTURE_REFUSED_OP_WRITE" }; rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const rung = (rungID, hullTypeID, skillTypeID, index = 0) => ({ index, step: index + 1, rungID, hullTypeID, requirements: [{ typeID: skillTypeID, level: 2 }], closed: null });
  const branches = withLadders
    ? { tackle: [rung("tackle_1", RIFTER, SKILL_TACKLE)], scout: [rung("scout_1", CONDOR, SKILL_SCOUT)] }
    : {};
  const ladders = {
    getLadder: () => [{ index: 0, hullTypeID: THRASHER, requirements: [], closed: null }],
    listCareers: () => ["combat"],
    getBranchLadder: (branchID) => branches[branchID] || [],
    isAvailable: () => true,
  };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: (characterID) => ({ pilotSkills: skills.get(characterID) || [] }),
    publishMember: () => {},
    setActiveHull: (characterID, hullID, expectedHullID) => {
      const member = memberRows.get(characterID);
      setCalls.push({ characterID, hullID, expectedHullID });
      if (expectedHullID !== undefined && member.activeHullID !== expectedHullID) return { success: true, data: { changed: false } };
      member.activeHullID = hullID;
      return { success: true, data: { changed: true } };
    },
  };
  const simulation = { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) };
  const ops = createOps({
    store, members, ladders, simulation,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    neighbours: (systemID) => (systemID === STAGING ? [30000143] : systemID === 30000143 ? [STAGING, HOME] : [30000143]),
    typeName: (typeID) => ({ [THRASHER]: "Thrasher", [RIFTER]: "Rifter", [CONDOR]: "Condor" }[typeID] || null),
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return { ops, memberRows, addPilot, setCalls, rows, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); } };
}

function draft(h, slots) {
  return h.ops.create({ ...request, type: "fleet", stagingSystemID: STAGING, attendeeSharePercent: 25, slots }).data.op;
}

test("Tackle and Scout are secondary combat ladders that parse from plan and fit names", () => {
  for (const key of ["tackle", "scout"]) {
    const sub = occupations.SUB_OCCUPATIONS[key];
    assert.equal(sub.of, "combat");
    assert.equal(sub.secondShip, true, "every combat pilot climbs it beside its own hull");
    assert.equal(sub.fleetRole, key);
    assert.equal(occupations.branchOfFleetRole(key), key);
  }
  assert.equal(occupations.parseStepName("[Auto Corp] Tackle 2 Interceptor").key, "tackle");
  assert.equal(occupations.parseStepName("[Auto Corp] Scout 1").key, "scout");
  assert.equal(occupations.branchOfFleetRole("dps"), null);
  assert.equal(occupations.branchOfFleetRole("logi"), null);
});

test("the op gives open Tackle and Scout slots to pilots whose ladder ship is ready, in that hull", () => {
  const h = harness();
  h.addPilot(1, { tackle: true });
  h.addPilot(2, { scout: true });
  h.addPilot(3, {});
  h.addPilot(4, { tackle: true, tackleSkill: false }); // has the hull, not the skills yet
  const op = draft(h, { dps: 5, logi: 0, tackle: 1, scout: 1 });
  const preview = h.ops.eligibility(CORP, op.opID);
  const byID = Object.fromEntries(preview.attending.map((entry) => [entry.characterID, entry]));
  assert.equal(byID[1].fleetRole, "tackle");
  assert.equal(byID[1].slot, "tackle");
  assert.equal(byID[2].fleetRole, "scout");
  assert.equal(byID[3].fleetRole, "dps");
  assert.equal(byID[4].fleetRole, "dps", "not qualified: stays in its own hull");
  assert.deepEqual(h.setCalls, [], "the preview stages nothing");
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  const called = h.ops.getOp(CORP, op.opID);
  assert.equal(called.attendees[1].hullID, "1-t");
  assert.equal(called.attendees[1].shipTypeID, RIFTER);
  assert.equal(called.attendees[1].stagedFromHullID, "1-d");
  assert.equal(called.attendees[2].hullID, "2-s");
  assert.equal(called.attendees[3].hullID, "3-d");
  assert.equal(called.attendees[3].stagedFromHullID, undefined);
  assert.equal(h.memberRows.get(1).activeHullID, "1-t", "the ladder ship is the member's active hull on the op");
  assert.equal(h.memberRows.get(3).activeHullID, "3-d");
});

test("a pilot not ready for the role is refused with the reason when the CEO names it", () => {
  const h = harness();
  h.addPilot(1, { tackle: true, tackleSkill: false });
  h.addPilot(2, {});
  const op = draft(h, { dps: 5, logi: 0, tackle: 2, scout: 1 });
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 1, fleetRole: "tackle" }).success, true);
  assert.equal(h.ops.setFleetRole({ ...request, opID: op.opID, characterID: 2, fleetRole: "tackle" }).success, true);
  const preview = h.ops.eligibility(CORP, op.opID);
  const reasons = Object.fromEntries(preview.refused.map((entry) => [entry.characterID, entry.reason]));
  assert.match(reasons[1], /cannot fly its Rifter \(Tackle\) yet/);
  assert.match(reasons[2], /no Tackle ship yet/);
  assert.deepEqual(preview.attending, []);
});

test("a CEO-named Tackle role flies the ready ladder ship; a corp with no ladder keeps the old way", () => {
  const ready = harness();
  ready.addPilot(1, { tackle: true });
  const op = draft(ready, { dps: 5, logi: 0, tackle: 2, scout: 1 });
  ready.ops.setFleetRole({ ...request, opID: op.opID, characterID: 1, fleetRole: "tackle" });
  assert.equal(ready.ops.callOp({ ...request, opID: op.opID }).success, true);
  assert.equal(ready.ops.getOp(CORP, op.opID).attendees[1].hullID, "1-t");

  const legacy = harness({ withLadders: false });
  legacy.addPilot(1, {});
  const old = draft(legacy, { dps: 5, logi: 0, tackle: 2, scout: 1 });
  legacy.ops.setFleetRole({ ...request, opID: old.opID, characterID: 1, fleetRole: "tackle" });
  assert.equal(legacy.ops.callOp({ ...request, opID: old.opID }).success, true);
  const attendee = legacy.ops.getOp(CORP, old.opID).attendees[1];
  assert.equal(attendee.fleetRole, "tackle");
  assert.equal(attendee.hullID, "1-d", "no Tackle ladder defined: the active hull flies the role as before");
  assert.deepEqual(legacy.setCalls, []);
});

test("members saved before the ladders (no branch hulls, no staged field) attend as before", () => {
  const h = harness();
  h.addPilot(1, {});
  h.addPilot(2, {});
  const op = draft(h, { dps: 5, logi: 0, tackle: 2, scout: 1 });
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  const attendees = h.ops.getOp(CORP, op.opID).attendees;
  assert.deepEqual(Object.values(attendees).map((entry) => entry.fleetRole), ["dps", "dps"]);
  assert.deepEqual(h.setCalls, []);
});

test("sending the pilot home puts its own ship back as the active hull", () => {
  const h = harness();
  h.addPilot(1, { tackle: true });
  const op = draft(h, { dps: 5, logi: 0, tackle: 1, scout: 1 });
  h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(h.memberRows.get(1).activeHullID, "1-t");
  const sent = h.ops.sendHome({ ...request, opID: op.opID, characterIDs: [1] });
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(h.memberRows.get(1).activeHullID, "1-d");
  assert.deepEqual(h.setCalls.at(-1), { characterID: 1, hullID: "1-d", expectedHullID: "1-t" });
});

test("when the op cannot be saved at the call, the staged ship goes back to the pilot's own", () => {
  let fail = false;
  const h = harness({ failSave: () => fail });
  h.addPilot(1, { tackle: true });
  const op = draft(h, { dps: 5, logi: 0, tackle: 1, scout: 1 });
  fail = true;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.notEqual(called.success, true, "the call is refused when the op row cannot be written");
  assert.equal(h.memberRows.get(1).activeHullID, "1-d", "own hull is active again");
  assert.deepEqual(h.setCalls, [
    { characterID: 1, hullID: "1-t", expectedHullID: undefined },
    { characterID: 1, hullID: "1-d", expectedHullID: "1-t" },
  ]);
});

test("an emergency-drafted op that finishes puts the staged pilot's own ship back", () => {
  const h = harness();
  h.addPilot(1, { tackle: true });
  const op = draft(h, { dps: 5, logi: 0, tackle: 1, scout: 1 });
  assert.equal(h.ops.callOp({ ...request, opID: op.opID }).success, true);
  assert.equal(h.memberRows.get(1).activeHullID, "1-t");
  // The CEO's emergency draft marks the op and the pilots it drafted; the op then ends through finishOp.
  const row = h.rows.get(CORP);
  row.ops[op.opID].emergencyDraft = { roles: ["tackle"], drafted: [1], atMs: 1_000_000, parked: {} };
  h.rows.set(CORP, row);
  const stopped = h.ops.closeOp({ ...request, opID: op.opID });
  assert.equal(stopped.success, true, JSON.stringify(stopped));
  for (let n = 0; n < 40 && h.rows.get(CORP).ops[op.opID]; n += 1) h.advance(120_000);
  assert.equal(h.rows.get(CORP).ops[op.opID], undefined, "the op closed");
  assert.equal(h.memberRows.get(1).activeHullID, "1-d", "the pilot flies its own ship again");
});
