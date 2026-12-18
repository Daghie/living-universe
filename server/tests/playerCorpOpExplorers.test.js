"use strict";

require("./helpers/testEnv")();

// The ship decides whether a member goes on an op, not its career: a member
// goes in the hull it owns if it can fly it. A probe or analyzer hull (one on
// the explorer ladder) is not a fighting ship and stays out unless the CEO
// gave its pilot a role. That refusal comes before any fit reason (a fit
// saved for it would not bring it) and is listed after the refusals the CEO
// can act on.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CEO_ID = 90000001;
const CORP_ID = 98000001;
const SYSTEM_ID = 30000142;
const STATION_ID = 60003760;
const KESTREL = 602;
const MERLIN = 603;
const HERON = 605;
const NAMES = { [KESTREL]: "Kestrel", [MERLIN]: "Merlin", [HERON]: "Heron" };

const FRIGATE_SKILL = 3330;

const EXPLORER_IN_KESTREL = 90000010;
const EXPLORER_IN_HERON = 90000011;
const COMBAT_IN_HERON = 90000012;
const MERLIN_PILOT = 90000013;
const UNSKILLED_PILOT = 90000014;
const KESTREL_PILOT = 90000015;

function memoryRepo() {
  const tables = {};
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) {
        if (!create) return { parent: null };
        node[segment] = {};
      }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent ? { success: true, data: parent[key] } : { success: false, data: null };
    },
    write(table, pathArg, value) {
      const { parent, key } = walk(table, pathArg, true);
      parent[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      if (parent) delete parent[key];
      return { success: true };
    },
    flushTableSync() { return { success: true }; },
  };
}

function member(characterID, name, careerRole, typeID) {
  return {
    characterID,
    corporationID: CORP_ID,
    careerRole,
    pilot: { characterName: name },
    homeSystemID: SYSTEM_ID,
    homeStationID: STATION_ID,
    activeHullID: `h${characterID}`,
    hangar: [{ hullID: `h${characterID}`, typeID }],
  };
}

// Saved fits for the Kestrel (combat ladder) and the Heron (explorer
// ladder), none for the Merlin. The explorers come first in the roster, so
// their refusals would lead the list if it kept roster order.
function buildOps() {
  const corporation = { corporationID: CORP_ID, ceoID: CEO_ID, isNPC: false };
  const roster = [
    member(EXPLORER_IN_KESTREL, "Kestrel Explorer", "explorer", KESTREL),
    member(EXPLORER_IN_HERON, "Heron Explorer", "explorer", HERON),
    member(COMBAT_IN_HERON, "Heron Fighter", "combat", HERON),
    member(MERLIN_PILOT, "Merlin Pilot", "combat", MERLIN),
    member(UNSKILLED_PILOT, "Unskilled Pilot", "combat", KESTREL),
    member(KESTREL_PILOT, "Kestrel Pilot", "combat", KESTREL),
  ];
  const needs = [{ typeID: FRIGATE_SKILL, level: 1 }];
  const LADDERS = {
    combat: [{ index: 0, hullTypeID: KESTREL, requirements: needs }],
    explorer: [{ index: 0, hullTypeID: HERON, requirements: needs }],
  };
  const ladders = {
    isAvailable: () => true,
    getLadder: (career) => LADDERS[career] || [],
    listCareers: () => Object.keys(LADDERS),
    listHullDoctrines: () => [
      { doctrine: { doctrineID: "d1", shipTypeID: KESTREL }, careerRole: "combat" },
      { doctrine: { doctrineID: "d2", shipTypeID: HERON }, careerRole: "explorer" },
    ],
  };
  const skills = (id) => (id === UNSKILLED_PILOT ? [] : [{ typeID: FRIGATE_SKILL, level: 3 }]);
  const members = {
    listMembers: () => roster,
    getMember: (id) => roster.find((entry) => entry.characterID === id) || null,
    getMemberActor: (id) => ({ pilotSkills: skills(id) }),
    isMember: (corpID, id) => corpID === CORP_ID && roster.some((entry) => entry.characterID === id),
  };
  const ops = createOps({
    store: createPlayerCorpMemberStore({ repo: memoryRepo() }),
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP_ID ? corporation : null),
    DeadlineQueue,
    typeName: (typeID) => NAMES[typeID] || null,
    setTimer: () => null,
    clearTimer: () => {},
  });
  const created = ops.create({
    corporationID: CORP_ID, requestedByCharacterID: CEO_ID, type: "fleet",
    stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0,
  });
  assert.equal(created.success, true, created.errorMsg);
  return { ops, opID: created.data.op.opID };
}

test("the ship decides: fighting ships go, exploration ships stay out and are listed last", () => {
  const { ops, opID } = buildOps();
  const called = ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID });
  assert.equal(called.success, true, called.errorMsg);
  const attendees = called.data.op.attendees;
  assert.deepEqual(Object.keys(attendees).map(Number).sort(), [EXPLORER_IN_KESTREL, KESTREL_PILOT]);
  // An explorer in a combat-ladder hull flies it as DPS.
  assert.equal(attendees[EXPLORER_IN_KESTREL].fleetRole, "dps");
  assert.deepEqual(called.data.refused, [
    { characterID: MERLIN_PILOT, name: "Merlin Pilot", reason: "no saved fit for its Merlin" },
    { characterID: UNSKILLED_PILOT, name: "Unskilled Pilot", reason: "cannot fly its Kestrel yet" },
    { characterID: EXPLORER_IN_HERON, name: "Heron Explorer", reason: "its Heron is an exploration ship" },
    { characterID: COMBAT_IN_HERON, name: "Heron Fighter", reason: "its Heron is an exploration ship" },
  ]);
});

test("an exploration ship the CEO gave a role joins the op in that role", () => {
  const { ops, opID } = buildOps();
  const set = ops.setFleetRole({
    corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID, characterID: EXPLORER_IN_HERON, fleetRole: "tackle",
  });
  assert.equal(set.success, true, set.errorMsg);
  const called = ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID });
  assert.equal(called.success, true, called.errorMsg);
  const attendee = called.data.op.attendees[EXPLORER_IN_HERON];
  assert.ok(attendee, "the explorer with a role attends");
  assert.equal(attendee.fleetRole, "tackle");
  assert.equal(attendee.slot, "tackle");
  // The role is the CEO's for that pilot alone.
  assert.ok(called.data.refused.some((entry) => entry.characterID === COMBAT_IN_HERON));
});
