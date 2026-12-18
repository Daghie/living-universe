"use strict";

require("./helpers/testEnv")();

// Item 18 C (owner 15 Dec): an op whose chosen site is gone mines nothing (never another belt) and says so.
// C1 a chunk whose plan says SITE_GONE commits no ore, writes ONE op event and ONE log line, however many chunks pass
// C2 a plan that succeeds still commits (guard: the check bites only on SITE_GONE)

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOps, CHUNK_MS, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(
  __dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const STAGING = 30000144;
const BELT = 40009001;
const VENTURE = 32880;
const request = { corporationID: CORP, requestedByCharacterID: CEO };

function harness(planResult) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  for (const id of [2129000001, 2129000002]) {
    memberRows.set(id, { characterID: id, corporationID: CORP, careerRole: "miner", state: "active", homeSystemID: 30000142,
      homeStationID: 60003760, activeHullID: `${id}-1`, hangar: [{ hullID: `${id}-1`, typeID: VENTURE, name: "Venture" }],
      pilot: { characterName: `Member ${id}` } });
  }
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
  };
  const ladders = { getLadder: () => [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }], listCareers: () => ["miner"] };
  const members = { listMembers: () => [...memberRows.values()], isMember: (c, id) => memberRows.has(Number(id)),
    getMemberActor: () => ({ pilotSkills: [] }), publishMember: () => {} };
  const commits = [];
  const warnings = [];
  const ops = createOps({
    store, members, ladders,
    simulation: { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue,
    home: { dropToHangar: () => ({ success: true, data: { officeID: 1, flagID: 1 } }), releaseReceipt: () => {} },
    idleMining: {
      plan: (req) => planResult(req),
      commit: (pending) => { commits.push(pending.key); return { success: true, data: { ore: [] } }; },
    },
    log: { warn: (line) => warnings.push(String(line)), info: () => {} },
    neighbours: (id) => (id === STAGING ? [30000143] : id === 30000143 ? [STAGING, 30000142] : [30000143]),
    belts: (id) => (id === STAGING ? [{ itemID: BELT, itemName: "Staging Belt" }] : []),
    typeVolume: () => 0.1, oreValue: () => 20,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
  });
  return { ops, rows, commits, warnings, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); } };
}

function runningMiningOp(h) {
  const op = h.ops.create({ ...request, stagingSystemID: STAGING }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT }).success, true);
  return op;
}

test("C1 a gone site: the chunks mine nothing, one op event, one log line", () => {
  const h = harness(() => ({ success: false, errorMsg: "SITE_GONE", data: {} }));
  const op = runningMiningOp(h);
  h.advance(CHUNK_MS * 4);
  assert.deepEqual(h.commits, [], "no ore from anywhere");
  const saved = h.ops.getOp(CORP, op.opID);
  assert.ok((saved.chunks || 0) >= 1, "the chunk clock still ran");
  const gone = (saved.events || []).filter((entry) => /gone or mined out/.test(entry.text));
  assert.equal(gone.length, 1, "one event, not one per chunk");
  assert.equal(h.warnings.filter((line) => /gone or mined out/.test(line)).length, 1);
});

test("C2 guard: a plan that succeeds is committed as before", () => {
  const h = harness((req) => ({ success: true, data: { systemID: req.homeSystemID, beltID: req.preferBeltID, allocations: [{ entityID: 1 }] } }));
  const op = runningMiningOp(h);
  h.advance(CHUNK_MS * 2);
  assert.ok(h.commits.length >= 1, "committed");
  assert.equal((h.ops.getOp(CORP, op.opID).events || []).filter((entry) => /gone or mined out/.test(entry.text)).length, 0);
});

// Item 19: a recall that waits for the ore to be banked says so and takes no new orders.
test("D1 a deferred recall shows 'recall pending' and refuses new orders; D2 guard: without it orders go through", () => {
  const h = harness((req) => ({ success: true, data: { systemID: req.homeSystemID, beltID: req.preferBeltID, allocations: [{ entityID: 1 }] } }));
  const op = runningMiningOp(h);
  const view = () => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.ops.find((entry) => entry.opID === op.opID);
  assert.equal(view().recallPending, null);
  assert.equal(h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "standby" }).success, true, "D2: orders work normally");
  const row = h.rows.get(CORP);
  row.ops[String(op.opID)].returnAfterCondition = { why: "Recalled", retryAtMs: 1_000_000 + 600_000 };
  h.rows.set(CORP, row);
  const pending = view().recallPending;
  assert.ok(pending && pending.secondsLeft > 0, "the window can say 'recall pending, about N s'");
  const refused = h.ops.orderSquad({ ...request, opID: op.opID, squadID: "miner", order: "mine", beltID: BELT });
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "PLAYER_CORP_OP_RECALL_PENDING");
});
