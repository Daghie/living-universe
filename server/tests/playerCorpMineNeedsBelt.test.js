"use strict";

require("./helpers/testEnv")();

// Rally batch 1 / owner playtest 15 Dec item 8 (DIAG-op13-live2): the squad Mine button sends NO belt.
// M1 Mine without a belt on an op that waits at home and has no belt chosen refuses with a plain reason (RED on 7545cd5ef: accepted, no one moves).
// M2 the refusal text says to pick a belt first.


const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { createOpSquads } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const { OP_ERRORS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpsCommand"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const STAGING = 30000144;
const BELT = 40009001;
const OTHER_BELT = 40009002;
const VENTURE = 32880;
const MERLIN = 603;
const BADGER = 648;
const CORP_WINDOW_FILE = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py");

function harness(options = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  const addMember = (characterID, careerRole, typeID, extra = {}) => memberRows.set(characterID, {
    characterID,
    corporationID: CORP,
    careerRole,
    state: "active",
    homeSystemID: HOME,
    homeStationID: 60003760,
    activeHullID: `${characterID}-1`,
    hangar: [{ hullID: `${characterID}-1`, typeID, name: typeID === VENTURE ? "Venture" : "Merlin" }],
    pilot: { characterName: `Member ${characterID}` },
    ...extra,
  });
  addMember(2129000001, "miner", VENTURE);
  addMember(2129000002, "miner", VENTURE);
  addMember(2129000003, "combat", MERLIN);
  const schedule = options.schedule || null;
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladder = {
    miner: [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }],
    combat: [{ index: 0, hullTypeID: MERLIN, modules: [], charges: [] }],
  };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
  };
  const simulation = {
    begun: [], ended: [],
    beginOp(id, opID, atMs) { this.begun.push({ id, opID, atMs }); return { success: true }; },
    endOp(id, opID, atMs) { this.ended.push({ id, opID, atMs }); return { success: true }; },
  };
  const commits = [];
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 284, flagID: 115 } }), releaseReceipt: () => {} },
    idleMining: {
      plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID,
        allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
      commit: (pending) => { commits.push(pending.key); return { success: true, data: { ore: [] } }; },
    },
    schedule,
    neighbours: (systemID) => (systemID === STAGING ? [30000143] : systemID === 30000143 ? [STAGING, HOME] : [30000143]),
    belts: (systemID) => (systemID === STAGING
      ? [{ itemID: BELT, itemName: "Staging Belt" }, { itemID: OTHER_BELT, itemName: "Second Belt" }]
      : systemID === HOME ? [{ itemID: 40008001, itemName: "Home Belt" }] : []),
    typeVolume: () => 0.1,
    oreValue: () => 20,
    now: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return {
    ops, simulation, commits,
    advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); },
    now: () => nowMs,
    // The saved row the build before this change wrote (base defaultSquads):
    // the miner squad has a mine order with a belt and no atMs. An order the
    // CEO gives is stamped atMs by orderSquad, so this one was never given.
    makeLegacy: (opID) => {
      const row = rows.get(CORP);
      row.ops[String(opID)].squads.miner.order = { kind: "mine", beltID: BELT, targetID: null };
      rows.set(CORP, row);
    },
  };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };
const TRAVEL = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;

test("M1 Mine without a belt on a waitAtHome op (no belt chosen) is refused with the reason, and nobody is told to move", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, waitAtHome: true }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  const before = JSON.stringify(Object.values(h.ops.getOp(CORP, op.opID).attendees).map((entry) => entry.state));
  const sent = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine" });
  assert.equal(sent.success, false);
  assert.equal(sent.errorMsg, "PLAYER_CORP_OP_BELT_REQUIRED");
  assert.match(String(OP_ERRORS.PLAYER_CORP_OP_BELT_REQUIRED || ""), /pick a belt first/i, "the window shows this text");
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(JSON.stringify(Object.values(after.attendees).map((entry) => entry.state)), before, "no pilot state changed");
});

test("M3 Mine without a belt on an op that HAS a staging belt uses it and sends the pilots", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  const sent = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine" });
  assert.equal(sent.success, true, sent.errorMsg);
  assert.equal(h.ops.getOp(CORP, op.opID).squads.miner.order.beltID, BELT);
});

test("M2 Mine WITH a belt still works (the order the Belt picker sends)", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(TRAVEL);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
});
