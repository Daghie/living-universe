"use strict";

require("./helpers/testEnv")();

// LU Corp UI v2 reads Tokeiito's corp back end (playerCorporations) through the dependency object his
// own window reads (luCommandBridge.buildCorpDependencies). This is the contract: the real member
// service and the real ops factory, through the bridge, into our adapter and service. When a PR
// renames or reshapes what we read (describeCorporation, ops.describe and its preview, create,
// callOp, recall, closeOp, the refusal words), this fails in that PR, not in a player's window.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const BaseService = require(path.join(src, "services", "baseService"));
const { buildCorpDependencies } = require(path.join(src, "_secondary", "playerCorporations", "luCommandBridge"));
const memberCommand = require(path.join(src, "_secondary", "playerCorporations", "playerCorpMemberCommand"));
const { createPlayerCorpMemberService } = require(path.join(src, "_secondary", "playerCorporations", "playerCorpMemberService"));
const { DeadlineQueue } = require(path.join(src, "space", "liveEvents", "deadlineQueue"));
const { createLuCorpUiAdapter, _testing } = require(path.join(src, "_secondary", "luCorpUi", "adapter"));
const { createLuCorpUiService, OFF_MESSAGE } = require(path.join(src, "_secondary", "luCorpUi", "service"));
const { createInterimIdentity } = require("./helpers/playerCorp/interimIdentity");
const harness = require("./helpers/playerCorp/opsHarness");

const { CEO_ID, CORP_ID, SYSTEM_ID } = harness;
const T0 = 1_800_000_000_000;
const MEMBER_IDS = [90000010, 90000011];

function memberService() {
  const rows = new Map();
  const identity = createInterimIdentity();
  const store = {
    listMembers: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: identity.pilotDirectory,
    chatRuntime: { ...identity.chatRuntime, upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {} },
    getCorporationRecord: (id) => (id === CORP_ID
      ? { corporationID: id, ceoID: CEO_ID, stationID: 60003760, corporationName: "Contract Corp", tickerName: "CC" } : null),
    getStationByID: (id) => ({ stationID: id, solarSystemID: SYSTEM_ID, stationName: "Home" }),
    sourceID: "test",
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 1234, post: () => ({ success: true }) },
    defer: () => {},
    DeadlineQueue,
    now: () => T0,
  });
  for (const id of MEMBER_IDS) {
    rows.set(id, {
      characterID: id, corporationID: CORP_ID, careerRole: "combat", state: "active", actorNumber: id,
      pilot: { characterID: id, characterName: `Pilot ${id}` }, homeStationID: 60003760, homeSystemID: SYSTEM_ID, hangar: [],
    });
  }
  return service;
}

function world(t, opsOptions = {}) {
  const ops = harness.buildOps(opsOptions);
  memberCommand.setActiveService(memberService());
  memberCommand.setActiveOps(ops.ops);
  t.after(() => {
    memberCommand.setActiveService(null);
    memberCommand.setActiveOps(null);
  });
  const corp = buildCorpDependencies();
  return { ...ops, corp, adapter: createLuCorpUiAdapter({ corp, now: () => T0 }) };
}

const who = { characterID: CEO_ID, corporationID: CORP_ID };

test("the bridge still hands over what the adapter reads", () => {
  const corp = buildCorpDependencies();
  for (const key of ["getService", "getOps"]) assert.equal(typeof corp[key], "function", key);
  assert.equal(typeof corp.opErrors, "object");
  assert.equal(typeof corp.opErrors.PLAYER_CORP_CEO_REQUIRED, "string");
  const { ops } = harness.buildOps();
  for (const method of ["describe", "create", "callOp", "recall", "closeOp"]) assert.equal(typeof ops[method], "function", method);
  assert.equal(typeof memberService().getHome, "function");
});

test("describe: the corp, its members and a drafted op with who would come, from the real back end", (t) => {
  const { adapter } = world(t);
  const made = adapter.createOp({ ...who, request: { type: "fleet", name: "Contract op", target: "hold" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  assert.equal(made.ok, true, made.message);
  const { corp } = adapter.describe(who);
  assert.equal(corp.name, "Contract Corp");
  assert.equal(corp.ticker, "CC");
  assert.equal(corp.isCEO, true);
  assert.equal(corp.home.solarSystemID, SYSTEM_ID);
  assert.deepEqual(corp.members.map((member) => member.characterID).sort(), MEMBER_IDS);
  for (const member of corp.members) {
    assert.equal(member.name, `Pilot ${member.characterID}`);
    assert.equal(member.careerRole, "combat");
    assert.equal(member.walletBalance, 1234);
    assert.equal(member.ship, null);
    assert.equal(member.homeSystemID, SYSTEM_ID);
    assert.deepEqual(member.doing, { key: "shipless", words: "Idle, no ship", tone: "warn" });
  }
  assert.equal(corp.ops.ops.length, 1);
  const op = corp.ops.ops[0];
  assert.equal(op.opID, made.opID);
  assert.equal(op.name, "Contract op");
  assert.equal(op.type, "fleet");
  assert.equal(op.status, "draft");
  assert.equal(op.staging.solarSystemID, SYSTEM_ID);
  assert.ok(op.slots.length > 0 && op.slots.every((slot) => typeof slot.size === "number" && typeof slot.used === "number"));
  // The harness roster (two Kestrel pilots at home) would answer.
  assert.deepEqual(op.preview.attending.map((entry) => entry.characterID).sort(), MEMBER_IDS);
  assert.ok(Array.isArray(op.preview.refused));
  assert.equal(typeof corp.ops.limits.maxOpen, "number");
});

test("call, recall and close go through the same ops functions; the call's refusals are kept for the window", (t) => {
  const { adapter } = world(t);
  const made = adapter.createOp({ ...who, request: { type: "fleet", target: "hold" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  const called = adapter.callOp({ ...who, opID: made.opID });
  assert.equal(called.ok, true, called.message);
  assert.equal(called.attending, 2);
  assert.ok(Array.isArray(called.refused));
  assert.equal(adapter.describe(who).corp.lastCall.opID, made.opID);
  assert.equal(adapter.describe(who).corp.lastCall.attending, 2);
  const recalled = adapter.recallOp({ ...who, opID: made.opID });
  assert.equal(recalled.ok, true, recalled.message);
  const second = adapter.createOp({ ...who, request: { type: "fleet", target: "hold" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  const closed = adapter.closeOp({ ...who, opID: second.opID });
  assert.equal(closed.ok, true, closed.message);
  assert.match(closed.message, /cancelled/);
});

test("refusals are the back end's own words: not the CEO, unknown op, unknown type", (t) => {
  const { adapter, corp } = world(t);
  const notCeo = adapter.createOp({ characterID: 90000099, corporationID: CORP_ID, request: { type: "fleet", target: "hold" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  assert.deepEqual(notCeo, { ok: false, message: corp.opErrors.PLAYER_CORP_CEO_REQUIRED });
  assert.deepEqual(adapter.callOp({ ...who, opID: "nope" }), { ok: false, message: corp.opErrors.PLAYER_CORP_OP_NOT_FOUND });
  assert.equal(adapter.createOp({ ...who, request: { type: "pvp" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID }).ok, false);
  // The window only disables its buttons for others; the back end refuses call, recall and close too.
  const op = adapter.createOp({ ...who, request: { type: "fleet", target: "hold" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  const other = { characterID: 90000099, corporationID: CORP_ID, opID: op.opID };
  for (const action of ["callOp", "recallOp", "closeOp"]) {
    assert.deepEqual(adapter[action](other), { ok: false, message: corp.opErrors.PLAYER_CORP_CEO_REQUIRED }, action);
  }
});

test("without the corp runtime the window says so instead of failing", (t) => {
  memberCommand.setActiveService(null);
  memberCommand.setActiveOps(null);
  const adapter = createLuCorpUiAdapter({ corp: buildCorpDependencies() });
  assert.deepEqual(adapter.describe(who), { corp: null, message: "Player corporations are not running on this server." });
  assert.throws(() => adapter.callOp({ ...who, opID: "x" }), /not running/);
  t.diagnostic("ok");
});

// ---- the RPC service over the same world ----

function rpc(svc, method, payload, session = { characterID: CEO_ID, corporationID: CORP_ID, solarsystemid2: SYSTEM_ID }) {
  return JSON.parse(svc[`Handle_${method}`](payload === undefined ? [] : [JSON.stringify(payload)], session));
}

function service(t, mode = "ours") {
  const { adapter } = world(t);
  const acknowledged = [];
  const delivery = { acknowledge: (id, request) => { acknowledged.push([id, request]); return { success: true, token: request.token, version: request.version, stage: "" }; } };
  return { svc: createLuCorpUiService({ BaseService, delivery, adapter, getMode: () => mode }), acknowledged };
}

test("the service: GetCorp carries the mode; ops actions round-trip as JSON text", (t) => {
  const { svc } = service(t, "ours");
  const first = rpc(svc, "GetCorp");
  assert.equal(first.success, true);
  assert.equal(first.mode, "ours");
  assert.equal(first.corp.name, "Contract Corp");
  const made = rpc(svc, "CreateOp", { type: "mining" });
  assert.equal(made.success, true);
  assert.equal(made.ok, true, made.message);
  const called = rpc(svc, "CallOp", { opID: made.opID });
  assert.equal(called.success, true);
  assert.equal(typeof called.ok, "boolean");
  assert.equal(rpc(svc, "CloseOp", { opID: made.opID }).success, true);
});

test("the service refuses unexpected fields, oversized requests and a session with no character", (t) => {
  const { svc } = service(t);
  assert.deepEqual(rpc(svc, "CallOp", { opID: "x", extra: 1 }), { success: false, message: "Unexpected field: extra" });
  assert.equal(rpc(svc, "CreateOp", { name: "x".repeat(5000) }).success, false);
  assert.deepEqual(rpc(svc, "GetCorp", undefined, {}), { success: false, message: "Select a character first." });
  assert.equal(rpc(svc, "GetCorp", { any: 1 }).success, false);
});

test("ClientReady acknowledges through the delivery under our module id", (t) => {
  const { svc, acknowledged } = service(t);
  const answer = rpc(svc, "ClientReady", { token: "t", version: "0.1.0", stage: "ready" });
  assert.equal(answer.success, true);
  assert.deepEqual(acknowledged, [["luCorpUi", { token: "t", version: "0.1.0", stage: "ready" }]]);
  assert.equal(rpc(svc, "ClientReady", { token: "t", bogus: 1 }).success, false);
});

test("mode tokeiito: the service answers only the bootstrap; GetCorp and every action are refused", (t) => {
  const { svc } = service(t, "tokeiito");
  for (const [method, payload] of [["GetCorp"], ["CreateOp", { type: "fleet" }], ["CallOp", { opID: "x" }], ["RecallOp", { opID: "x" }], ["CloseOp", { opID: "x" }]]) {
    assert.deepEqual(rpc(svc, method, payload), { success: false, message: OFF_MESSAGE }, method);
  }
  assert.equal(rpc(svc, "ClientReady", { token: "t", version: "0.1.0", stage: "ready" }).success, true);
});

test("staging as Tokeiito's CreateOp: a mining op with no belt waits at home and says the next step; others stage where the CEO is", (t) => {
  const { adapter } = world(t);
  const mining = adapter.createOp({ ...who, request: { type: "mining" }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID + 1 });
  assert.equal(mining.ok, true, mining.message);
  assert.match(mining.message, /right-click a belt/);
  const fleet = adapter.createOp({ ...who, request: { type: "fleet", target: "hold" }, homeSystemID: SYSTEM_ID + 1, sessionSystemID: SYSTEM_ID });
  assert.equal(fleet.ok, true, fleet.message);
  const ops = adapter.describe(who).corp.ops.ops;
  assert.equal(ops.find((op) => op.opID === mining.opID).staging.solarSystemID, SYSTEM_ID, "mining: the home");
  assert.equal(ops.find((op) => op.opID === fleet.opID).staging.solarSystemID, SYSTEM_ID, "fleet: the CEO's system");
});

test("a mining op card keeps the wait-for-order fields the ops describe gives it", () => {
  const waiting = _testing.shapeOp({ opID: "1-1", type: "mining", status: "running", waitingForOrder: true, waitingTimeoutSeconds: 7000 });
  assert.equal(waiting.waitingForOrder, true, "the card can say the squad waits for the order");
  assert.equal(waiting.waitingTimeoutSeconds, 7000, "and show the session clock");
  const ordered = _testing.shapeOp({ opID: "1-2", type: "mining", status: "running" });
  assert.equal(ordered.waitingForOrder, false);
  assert.equal(ordered.waitingTimeoutSeconds, null);
});

test("option C-lite: QuickOp drafts an op with slots for the picked members, staged where asked; not called", (t) => {
  const { adapter } = world(t);
  const quick = adapter.quickOp({ ...who, request: { type: "fleet", characterIDs: [MEMBER_IDS[0]], stagingSystemID: SYSTEM_ID },
    homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID + 1 });
  assert.equal(quick.ok, true, quick.message);
  const op = adapter.describe(who).corp.ops.ops.find((entry) => entry.opID === quick.opID);
  assert.equal(op.status, "draft", "the CEO calls it after checking who would come");
  assert.equal(op.staging.solarSystemID, SYSTEM_ID, "staged at the picked system, not the CEO's");
  const sizes = Object.fromEntries(op.slots.map((slot) => [slot.slot, slot.size]));
  assert.equal(sizes.dps, 1, "one combat member: one dps slot");
  assert.equal(Object.values(sizes).reduce((sum, size) => sum + size, 0), 1);
  assert.deepEqual(adapter.quickOp({ ...who, request: { type: "fleet", characterIDs: [] }, homeSystemID: SYSTEM_ID }),
    { ok: false, message: "Pick members first." });
  assert.equal(adapter.quickOp({ ...who, request: { type: "fleet", characterIDs: [123] }, homeSystemID: SYSTEM_ID }).ok, false);
  const mining = adapter.quickOp({ ...who, request: { type: "mining", characterIDs: [MEMBER_IDS[0]], stagingSystemID: SYSTEM_ID + 3 },
    homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  assert.equal(mining.ok, true, mining.message);
  const miningOp = adapter.describe(who).corp.ops.ops.find((entry) => entry.opID === mining.opID);
  assert.equal(miningOp.staging.solarSystemID, SYSTEM_ID, "a mining op waits docked at home whatever system was picked");
  assert.equal(Object.fromEntries(miningOp.slots.map((slot) => [slot.slot, slot.size])).escort, 1, "a combat member escorts a mining op");
});

test("slotsFor: each career's fleet role into the slot that takes it (the back end's tables)", () => {
  const { slotsFor } = require(path.join(src, "_secondary", "luCorpUi", "adapter"))._testing;
  assert.deepEqual(slotsFor("mining", ["miner", "miner", "industrialist", "combat"]), { miner: 2, hauler: 1, escort: 1 });
  assert.deepEqual(slotsFor("fleet", ["combat", "logistics", "explorer", "miner"]), { dps: 1, logi: 1, tackle: 0, scout: 1 });
});

test("QuickOp by a member who is not CEO is refused in the back end's words and drafts nothing", (t) => {
  const { adapter, corp } = world(t);
  const before = adapter.describe(who).corp.ops.ops.length;
  const refused = adapter.quickOp({ characterID: 90000099, corporationID: CORP_ID,
    request: { type: "fleet", characterIDs: [MEMBER_IDS[0]], stagingSystemID: SYSTEM_ID }, homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID });
  assert.deepEqual(refused, { ok: false, message: corp.opErrors.PLAYER_CORP_CEO_REQUIRED });
  assert.equal(adapter.describe(who).corp.ops.ops.length, before);
});

test("QuickOp roam: a roam drafted from the picked system with slots for the picked members; the reply counts slots made", (t) => {
  const neighbours = (systemID) => [systemID - 1, systemID + 1];
  const { adapter } = world(t, { neighbours });
  const quick = adapter.quickOp({ ...who, request: { type: "roam", characterIDs: MEMBER_IDS, stagingSystemID: SYSTEM_ID },
    homeSystemID: SYSTEM_ID, sessionSystemID: SYSTEM_ID + 1 });
  assert.equal(quick.ok, true, quick.message);
  assert.match(quick.message, /2 slot\(s\) for the picked members;/);
  const op = adapter.describe(who).corp.ops.ops.find((entry) => entry.opID === quick.opID);
  assert.equal(op.type, "roam");
  assert.equal(op.staging.solarSystemID, SYSTEM_ID, "the roam starts at the picked system");
  assert.equal(Object.fromEntries(op.slots.map((slot) => [slot.slot, slot.size])).dps, 2);
});
