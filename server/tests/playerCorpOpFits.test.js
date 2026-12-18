"use strict";

require("./helpers/testEnv")();

// A member whose hull no saved fit of the corp flies cannot go on an op's
// grid: the squads have no hull profile for it. The op refuses it at the call
// with the reason, and a combat op that still has one staged (a fit renamed
// after the call) says so and warns, instead of dropping it silently.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { createCombatSquads } = require("../src/_secondary/playerCorporations/playerCorpCombatSquads");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CEO_ID = 90000001;
const CORP_ID = 98000001;
const SYSTEM_ID = 30000142;
const STATION_ID = 60003760;
const KESTREL = 602;
const MERLIN = 603;
const NAMES = { [KESTREL]: "Kestrel", [MERLIN]: "Merlin" };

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

function member(characterID, name, typeID) {
  return {
    characterID,
    corporationID: CORP_ID,
    careerRole: "combat",
    pilot: { characterName: name },
    homeSystemID: SYSTEM_ID,
    homeStationID: STATION_ID,
    activeHullID: `h${characterID}`,
    hangar: [{ hullID: `h${characterID}`, typeID }],
  };
}

// The corp's only usable fit is a Kestrel step; its Merlin fit kept an old
// name, so no step flies a Merlin.
function buildOps({ available = true } = {}) {
  const corporation = { corporationID: CORP_ID, ceoID: CEO_ID, isNPC: false };
  const roster = [member(90000010, "Kestrel Pilot", KESTREL), member(90000011, "Merlin Pilot", MERLIN)];
  const ladders = {
    isAvailable: () => available,
    getLadder: () => [],
    listCareers: () => ["combat"],
    listHullDoctrines: () => (available ? [{ doctrine: { doctrineID: "d1", shipTypeID: KESTREL }, careerRole: "combat" }] : []),
  };
  const members = {
    listMembers: () => roster,
    getMember: (id) => roster.find((entry) => entry.characterID === id) || null,
    getMemberActor: () => null,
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

test("an op refuses a member whose hull has no saved fit, and says why", () => {
  const { ops, opID } = buildOps();
  const called = ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID });
  assert.equal(called.success, true, called.errorMsg);
  assert.deepEqual(Object.keys(called.data.op.attendees).map(Number), [90000010]);
  assert.deepEqual(called.data.refused, [{ characterID: 90000011, name: "Merlin Pilot", reason: "no saved fit for its Merlin" }]);
  assert.deepEqual(called.data.op.refusedAtCall, called.data.refused);
});

test("the op's setup preview shows the same refusal before the call", () => {
  const { ops } = buildOps();
  const described = ops.describe({ corporationID: CORP_ID, characterID: CEO_ID });
  const refused = described.data.ops[0].preview.refused;
  assert.ok(refused.some((entry) => entry.characterID === 90000011 && entry.reason === "no saved fit for its Merlin"));
  assert.ok(!refused.some((entry) => entry.characterID === 90000010));
});

test("with the ladders unavailable nobody is refused for a fit", () => {
  const { ops, opID } = buildOps({ available: false });
  const called = ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID });
  assert.equal(called.success, true, called.errorMsg);
  assert.equal(Object.keys(called.data.op.attendees).length, 2);
});

test("a combat op with a staged member it has no profile for warns once and shows it", () => {
  const warnings = [];
  const scene = { sessions: new Map([[1, {}]]), getEntityByID: () => null };
  const squads = createCombatSquads({
    getScene: () => scene,
    npc: {},
    fc: {},
    profileFor: () => null,
    log: { warn: (line) => warnings.push(line), info: () => {} },
  });
  const op = {
    opID: `${CORP_ID}-1`,
    corporationID: CORP_ID,
    type: "fleet",
    status: "running",
    staging: { solarSystemID: SYSTEM_ID },
    target: { kind: "hold" },
    attendees: {
      90000011: { characterID: 90000011, name: "Merlin Pilot", shipTypeID: MERLIN, shipName: "Merlin", state: "staged" },
    },
  };
  squads.pollOne(op, 1000);
  squads.pollOne(op, 2000);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Merlin Pilot \(Merlin\) stays off grid: the corp has no saved fit for that ship/);
  const described = squads.describe(op);
  assert.equal(described.live, false);
  assert.equal(described.error, "No saved fit for: Merlin Pilot (Merlin). They stay off grid.");
  // Once the op is gone the note goes with it.
  squads.sweep(new Set());
  assert.deepEqual(squads.describe(op), { live: false });
});
