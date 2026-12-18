"use strict";

// A corp's ops service on an in-memory store with a clock the test moves, for
// the tests of op rules (hold limit, ammo, the CEO's mail).

const { createPlayerCorpMemberStore } = require("../../../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createOps } = require("../../../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../../../src/space/liveEvents/deadlineQueue");

const CEO_ID = 90000001;
const CORP_ID = 98000001;
const SYSTEM_ID = 30000142;
const STATION_ID = 60003760;
const KESTREL = 602;
const NAMES = { [KESTREL]: "Kestrel" };
const MINUTE = 60 * 1000;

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
    // A copy of what is saved, and putting it back: a crash that loses what
    // was saved since.
    snapshot() { return JSON.parse(JSON.stringify(tables)); },
    restore(saved) {
      for (const key of Object.keys(tables)) delete tables[key];
      Object.assign(tables, JSON.parse(JSON.stringify(saved)));
    },
  };
}

function member(characterID, name, careerRole = "combat", typeID = KESTREL) {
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

// options: roster, repo (shared across a "restart"), startMs, and any
// createOps dep to override or add (watchedBy, ammo, onReport, squads, ...).
function buildOps(options = {}) {
  const clock = { nowMs: options.startMs || 1_800_000_000_000 };
  const corporation = { corporationID: CORP_ID, ceoID: CEO_ID, isNPC: false };
  const roster = options.roster || [member(90000010, "Pilot Ten"), member(90000011, "Pilot Eleven")];
  const repo = options.repo || memoryRepo();
  const ladders = {
    isAvailable: () => true,
    getLadder: () => [],
    listCareers: () => ["combat"],
    listHullDoctrines: () => [{ doctrine: { doctrineID: "d1", shipTypeID: KESTREL }, careerRole: "combat" }],
  };
  // The real member service has NO getMember (members live in the store): seed the store, never stub it here.
  const memberStore = createPlayerCorpMemberStore({ repo });
  for (const entry of roster) {
    if (!memberStore.getMember(entry.characterID)) repo.write("playerCorpMembers", `/members/${entry.characterID}`, entry);
  }
  const members = {
    listMembers: () => roster,
    getMemberActor: () => null,
    isMember: (corpID, id) => corpID === CORP_ID && roster.some((entry) => entry.characterID === id),
    recordLoss: () => ({ success: true }),
  };
  const { roster: _roster, repo: _repo, startMs: _startMs, ...deps } = options;
  const ops = createOps({
    store: memberStore,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP_ID ? corporation : null),
    DeadlineQueue,
    typeName: (typeID) => NAMES[typeID] || null,
    hullClassOf: () => "frigate",
    riskMultiplier: () => 0,
    createRandom: () => () => 0.3,
    srpAmount: () => 5_000_000,
    now: () => clock.nowMs,
    setTimer: () => null,
    clearTimer: () => {},
    ...deps,
  });
  const base = { corporationID: CORP_ID, requestedByCharacterID: CEO_ID };
  return { ops, clock, repo, roster, base };
}

// Drafts and calls a fleet op (hold by default), and moves it to running.
// Returns the op's ID; the clock is at the moment it started running.
function startFleetOp(harness, request = {}) {
  const { ops, clock, base } = harness;
  const created = ops.create({ ...base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0, ...request });
  if (!created.success) throw new Error(`create: ${created.errorMsg}`);
  const opID = created.data.op.opID;
  const called = ops.callOp({ ...base, opID });
  if (!called.success) throw new Error(`call: ${called.errorMsg}`);
  clock.nowMs += 2 * MINUTE;
  ops.advanceOp(CORP_ID, opID, clock.nowMs);
  return opID;
}

function advanceTo(harness, opID, atMs) {
  harness.clock.nowMs = atMs;
  return harness.ops.advanceOp(CORP_ID, opID, atMs);
}

// Moves a returning op home and closes it; returns the closing result.
function finish(harness, opID) {
  let result = null;
  for (let step = 0; step < 4; step += 1) {
    harness.clock.nowMs += 2 * MINUTE;
    result = harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
    if (result && result.data && result.data.report) return result;
  }
  return result;
}

module.exports = { CEO_ID, CORP_ID, KESTREL, MINUTE, SYSTEM_ID, advanceTo, buildOps, finish, member, memoryRepo, startFleetOp };
