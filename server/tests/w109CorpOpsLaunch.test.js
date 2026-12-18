"use strict";

require("./helpers/testEnv")();

// go1q 23 / W109: a Mining Op the owner drafts in Tokeiito's window never gets
// past Rallying. Root cause: a "wait at home" op keeps every pulled member
// docked, and the window had no belt control, so nothing could make the op run;
// the call's refusal reasons were stored but never described; no timer showed.
// These rows are RED on the base (6b2ffaa6c) and green with the fix:
// R1 describe of a called op returns why members stayed home
// R2 a call nobody can answer stays draft and names the reasons
// R3 a running mining op describes the countdown to the next ore
// R4 the window's launch path: a wait-at-home op offers its staging belts and
//    the existing squad order (OrderSquad + beltID) sends it to Running
// R5 the window shows the new state, reasons and timers, with hint lines, and
//    stays under the deflated growth tripwire
// R6 (kept green, not red on base) a call whose only absent members are
//    offline by schedule still rallies and waits for their logon.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));
const { stripPython } = require(path.join(__dirname, "..", "src", "_secondary", "clientDelivery", "clientPythonSource"));

const CORP = 98000001;
const CEO = 140000001;
const HOME = 30000142;
const STAGING = 30000144;
const BELT = 40009001;
const HOME_BELT = 40008001;
const VENTURE = 32880;
const MERLIN = 603;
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
  addMember(2129000004, "miner", VENTURE, { movement: { kind: "podded" } });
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
  const home = {
    dropToHangar: () => ({ success: true, data: { officeID: 284, flagID: 115 } }),
    releaseReceipt: () => {},
  };
  const commits = [];
  const idleMining = {
    plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID,
      allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
    commit: (pending) => { commits.push(pending.key); return { success: true, data: { ore: [] } }; },
  };
  const ops = createOps({
    store,
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    simulation,
    home,
    idleMining,
    schedule: options.schedule || null,
    neighbours: (systemID) => (systemID === STAGING ? [30000143] : systemID === 30000143 ? [STAGING, HOME] : [30000143]),
    belts: (systemID) => (systemID === STAGING ? [{ itemID: BELT, itemName: "Staging Belt" }]
      : systemID === HOME ? [{ itemID: HOME_BELT, itemName: "Home Belt" }] : []),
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
  };
}

const request = { corporationID: CORP, requestedByCharacterID: CEO };

function describedOp(harnessRef, opID) {
  return harnessRef.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops
    .find((entry) => entry.opID === opID);
}

test("R1 a called op describes why each member stayed home", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, slots: { miner: 1, escort: 1 } }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, true);
  assert.equal(called.data.attending, 2);
  const described = describedOp(h, op.opID);
  assert.ok(Array.isArray(described.refusedAtCall), "describe carries the call's refusals for the window");
  assert.equal(described.refusedAtCall.length, 2);
  const reasons = described.refusedAtCall.map((entry) => entry.reason);
  assert.ok(reasons.includes("in its pod"), reasons.join(" | "));
  assert.ok(reasons.some((reason) => /slots full/.test(reason)), reasons.join(" | "));
  assert.equal(described.refusedCallTotal, 2);
});

test("R2 a call nobody can answer stays draft and names the reasons", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING, jumpRange: 1 }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, false, "an empty rally is not a call");
  assert.equal(called.errorMsg, "PLAYER_CORP_OP_NOBODY_ELIGIBLE");
  assert.match(called.data.message, /Not called: nobody could come \(/);
  assert.match(called.data.message, /more than 1 jumps/);
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(after.status, "draft", "the op stays draft");
  assert.equal(after.scheduledForMs, null, "a scheduled one is not retried in a loop");
  assert.equal(typeof after.attendees, "object");
  assert.equal(Object.keys(after.attendees || {}).length, 0, "nobody was pulled");
  assert.ok((after.events || []).some((entry) => /nobody could come/.test(entry.text)),
    "the op's log keeps the reason");
  // The window's draft preview still lists everyone with a reason.
  const described = describedOp(h, op.opID);
  assert.ok((described.preview.refused || []).length >= 4);
});

test("R3 a mining op ordered to a belt describes the countdown to the next ore", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  const travel = UNDOCK_MS + 2 * JUMP_MS + WARP_MS;
  h.advance(travel);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  // Rallied, but no order yet: no ore countdown (go1q 61, owner 5 Dec).
  assert.equal(describedOp(h, op.opID).waitingForOrder, true);
  assert.equal(describedOp(h, op.opID).nextChunkSeconds, null);
  const go = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(go.success, true);
  assert.equal(describedOp(h, op.opID).nextChunkSeconds, 600, "the first chunk is 10 minutes out");
  h.advance(60 * 1000);
  assert.equal(describedOp(h, op.opID).nextChunkSeconds, 540, "the countdown moves");
});

test("R4 a wait-at-home op offers its belts, and the existing squad order launches it", () => {
  const h = harness();
  const op = h.ops.create({ ...request, stagingSystemID: HOME, waitAtHome: true }).data.op;
  assert.equal(op.staging.beltID, null);
  h.ops.callOp({ ...request, opID: op.opID });
  let described = describedOp(h, op.opID);
  assert.equal(described.status, "rallying");
  assert.deepEqual(described.staging.belts, [{ id: HOME_BELT, name: "Home Belt" }],
    "the window's Send the squad picker has the staging system's belts");
  // What the picker sends: the same OrderSquad the map uses, with beltID.
  const sent = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: HOME_BELT });
  assert.equal(sent.success, true);
  described = describedOp(h, op.opID);
  assert.equal(described.staging.beltID, HOME_BELT);
  assert.equal(described.staging.belts, undefined, "the picker is gone once the squad is sent");
  assert.ok(described.attendees.every((entry) => entry.state === "travelling"));
  assert.ok(described.attendees.some((entry) => entry.arrivesInSeconds > 0));
  h.advance(UNDOCK_MS + WARP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running", "picking a belt completes the launch");
});

test("R5 the window shows the waiting state, the reasons and the timers, with hints, under the tripwire", () => {
  const text = fs.readFileSync(CORP_WINDOW_FILE, "utf8");
  for (const phrase of ["Waiting for your order", "Send the squad below", "Send the squad",
    "where the miners fly and mine", "That is the order the squad waits for", "Sessions end",
    "stayed home when the op was called", "What each one lacked", "next ship in", "next ore in"]) {
    assert.ok(text.includes(phrase), `the window says ${JSON.stringify(phrase)}`);
  }
  assert.match(text, /'OrderSquad', \{'opID': opID, 'squadID': 'miner', 'order': 'mine', 'beltID': value\}/,
    "the picker sends the existing squad order with a belt");
  const deflated = zlib.deflateSync(Buffer.from(stripPython(text), "utf8"), { level: 9 }).toString("base64").length;
  // Tripwire kept at the release value (108,000); the layout-driven window measures about 86,844 here, so the
  // PR's raise to 110,000 was not needed on our tip (Opus final F1).
  assert.ok(deflated < 108000,
    `the window deflates to ${deflated} bytes as sent: past the growth tripwire for this file`);
});

test("R6 a call whose only absent members are offline by schedule still waits for their logon", () => {
  const schedule = { enabled: () => true, stateAt: () => ({ online: false, sessionEndsAtMs: null }) };
  const h = harness({ schedule });
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  const called = h.ops.callOp({ ...request, opID: op.opID });
  assert.equal(called.success, true, "waiting for a logon is not a hollow call");
  const after = h.ops.getOp(CORP, op.opID);
  assert.equal(after.status, "rallying");
  assert.equal((after.awaitLogon || []).length, 3, "the three scheduled-off members are awaited");
  assert.equal((after.refusedAtCall || []).filter((entry) => entry.reason === "offline").length, 1,
    "and the window can say they are offline");
});
