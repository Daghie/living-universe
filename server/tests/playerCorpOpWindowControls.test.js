"use strict";

require("./helpers/testEnv")();

// The Operations page's controls that began as chat commands: the target of a
// drafted fleet op, a roam's length, an op role, and what the page reads to
// draw them. Each goes through the same ops function the chat command calls.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const { CORP_WINDOW_FILE, buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { setActiveOps } = require("../src/_secondary/playerCorporations/playerCorpMemberCommand");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createOps } = require("../src/_secondary/playerCorporations/playerCorpOps");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const harness = require("./helpers/playerCorp/opsHarness");

const CEO_ID = 90000001;
const OTHER_ID = 90000002;
const MEMBER_ID = 90000010;
const CORP_ID = 98000001;
const HOME = 30000001;
const KESTREL = 602;

const SITES = [
  { siteID: "s-anomaly", kind: "rat_site", name: "Hidden Hideaway", difficulty: 3 },
  { siteID: "s-signature", kind: "rat_site", name: "Forsaken Rally Point", difficulty: null },
];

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

// A line of systems 30000001 - 30000002 - ... - 30000020.
function neighbours(systemID) {
  return [systemID - 1, systemID + 1].filter((id) => id >= HOME && id <= HOME + 19);
}

function buildOps({ sites = SITES } = {}) {
  const corporation = { corporationID: CORP_ID, ceoID: CEO_ID, isNPC: false };
  const roster = [{
    characterID: MEMBER_ID,
    corporationID: CORP_ID,
    careerRole: "combat",
    pilot: { characterName: "Test Pilot" },
    homeSystemID: HOME,
    homeStationID: 60003760,
    activeHullID: "h1",
    hangar: [{ hullID: "h1", typeID: KESTREL }],
  }];
  const members = {
    listMembers: () => roster,
    getMember: (id) => roster.find((entry) => entry.characterID === id) || null,
    getMemberActor: () => null,
    isMember: (corpID, id) => corpID === CORP_ID && roster.some((entry) => entry.characterID === id),
  };
  const ladders = { isAvailable: () => false, getLadder: () => [], listCareers: () => ["combat"], listHullDoctrines: () => [] };
  return createOps({
    store: createPlayerCorpMemberStore({ repo: memoryRepo() }),
    members,
    ladders,
    getCorporationRecord: (id) => (id === CORP_ID ? corporation : null),
    DeadlineQueue,
    neighbours,
    systemName: (id) => `System ${id - HOME + 1}`,
    combatSites: (systemID) => (systemID === HOME ? sites : []),
    setTimer: () => null,
    clearTimer: () => {},
  });
}

function draft(ops, request) {
  const made = ops.create({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, stagingSystemID: HOME, ...request });
  assert.equal(made.success, true, made.errorMsg);
  return made.data.op;
}

function withOps(ops, body) {
  setActiveOps(ops);
  try {
    return body(buildCorpDependencies());
  } finally {
    setActiveOps(null);
  }
}

const input = (payload, characterID = CEO_ID) => ({ characterID, corporationID: CORP_ID, payload });

test("targetsIn lists the sites create validates a named site against", () => {
  const ops = buildOps();
  assert.deepEqual(ops.targetsIn(HOME, CORP_ID), [
    { siteID: "s-anomaly", kind: "rat_site", name: "Hidden Hideaway", difficulty: 3, strength: 10 },
    { siteID: "s-signature", kind: "rat_site", name: "Forsaken Rally Point", difficulty: null, strength: null },
  ]);
  assert.deepEqual(ops.targetsIn(HOME + 1, CORP_ID), []);
  for (const site of ops.targetsIn(HOME, CORP_ID)) {
    const made = ops.create({
      corporationID: CORP_ID, requestedByCharacterID: CEO_ID, type: "fleet", stagingSystemID: HOME, target: { siteID: site.siteID },
    });
    assert.equal(made.success, true, site.siteID);
  }
});

test("calls.SetOpTarget retargets a drafted fleet op and names the refusals", () => {
  const ops = buildOps();
  const op = draft(ops, { type: "fleet", target: { kind: "hold" } });
  withOps(ops, ({ calls }) => {
    const set = calls.SetOpTarget(input({ opID: op.opID, siteID: "s-signature" }));
    assert.deepEqual(set, { ok: true, message: `${op.name}: Forsaken Rally Point.` });
    const after = ops.getOp(CORP_ID, op.opID);
    assert.equal(after.target.siteID, "s-signature");
    assert.equal(after.staging.siteID, "s-signature");
    assert.equal(after.target.kind, "rat_site");

    assert.equal(calls.SetOpTarget(input({ opID: op.opID, kind: "rat_site" })).ok, true);
    assert.equal(ops.getOp(CORP_ID, op.opID).target.siteID, "s-anomaly");

    assert.equal(calls.SetOpTarget(input({ opID: op.opID, kind: "hold" })).ok, true);
    const held = ops.getOp(CORP_ID, op.opID);
    assert.equal(held.target.kind, "hold");
    assert.equal(held.staging.siteID, undefined);

    assert.deepEqual(calls.SetOpTarget(input({ opID: op.opID, siteID: "gone" })), { ok: false, message: "No such target in that system." });
    assert.deepEqual(calls.SetOpTarget(input({ opID: op.opID, kind: "hostile_site" })), { ok: false, message: "That system has no target of that kind." });
    assert.deepEqual(calls.SetOpTarget(input({ opID: op.opID, siteID: "s-anomaly" }, OTHER_ID)), { ok: false, message: "Only the CEO runs ops." });
    assert.deepEqual(calls.SetOpTarget(input({ opID: "nope", kind: "hold" })), { ok: false, message: "No such op." });
    assert.deepEqual(calls.SetOpTarget(input(null)), { ok: false, message: "No such op." });
  });
});

test("calls.SetOpTarget with no target named refuses and leaves the op's target alone", () => {
  const ops = buildOps();
  const op = draft(ops, { type: "fleet", target: { kind: "hold" } });
  withOps(ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpTarget(input({ opID: op.opID })), { ok: false, message: "No such target in that system." });
    assert.deepEqual(calls.SetOpTarget(input({ opID: op.opID, kind: "  " })), { ok: false, message: "No such target in that system." });
    const after = ops.getOp(CORP_ID, op.opID);
    assert.equal(after.target.kind, "hold");
    assert.equal(after.target.siteID, null);
  });
});

test("calls.SetOpTarget refuses a mining op, a roam and a called op", () => {
  const ops = buildOps();
  const mining = draft(ops, { type: "mining", waitAtHome: true });
  const roam = draft(ops, { type: "roam" });
  const fleet = draft(ops, { type: "fleet", target: { kind: "hold" } });
  withOps(ops, ({ calls }) => {
    assert.match(calls.SetOpTarget(input({ opID: mining.opID, kind: "hold" })).message, /only applies to a fleet op/);
    assert.match(calls.SetOpTarget(input({ opID: roam.opID, kind: "hold" })).message, /only applies to a fleet op/);
    assert.equal(ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID: fleet.opID }).success, true);
    assert.match(calls.SetOpTarget(input({ opID: fleet.opID, kind: "hold" })).message, /not at a stage/);
  });
});

test("calls.SetOpRoamLength replans a drafted roam to 1-15 systems", () => {
  const ops = buildOps();
  const roam = draft(ops, { type: "roam" });
  assert.equal(roam.route.systemIDs.length, 3);
  withOps(ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpRoamLength(input({ opID: roam.opID, length: 6 })), { ok: true, message: `${roam.name}: route of 6 systems.` });
    assert.deepEqual(ops.getOp(CORP_ID, roam.opID).route.systemIDs, [0, 1, 2, 3, 4, 5].map((n) => HOME + n));
    assert.equal(calls.SetOpRoamLength(input({ opID: roam.opID, length: 1 })).message, `${roam.name}: route of 1 system.`);
    assert.equal(calls.SetOpRoamLength(input({ opID: roam.opID, length: 15 })).ok, true);
    assert.equal(ops.getOp(CORP_ID, roam.opID).route.systemIDs.length, 15);
    for (const length of [0, 16, -2, "x", undefined]) {
      assert.deepEqual(calls.SetOpRoamLength(input({ opID: roam.opID, length })), { ok: false, message: "A roam is 1 to 15 systems." }, String(length));
    }
    assert.equal(ops.getOp(CORP_ID, roam.opID).route.systemIDs.length, 15);
    assert.deepEqual(calls.SetOpRoamLength(input({ opID: roam.opID, length: 4 }, OTHER_ID)), { ok: false, message: "Only the CEO runs ops." });
    const fleet = draft(ops, { type: "fleet", target: { kind: "hold" } });
    assert.match(calls.SetOpRoamLength(input({ opID: fleet.opID, length: 4 })).message, /only applies to a fleet op or a roam/);
  });
});

test("ops.setRoamLength refuses a length outside 1 to 15 or not a whole number, whatever the caller checked", () => {
  const ops = buildOps();
  const roam = draft(ops, { type: "roam" });
  const before = ops.getOp(CORP_ID, roam.opID).route.systemIDs;
  const request = { corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID: roam.opID };
  for (const roamLength of [0, 16, "x", 2.5, undefined]) {
    assert.deepEqual(ops.setRoamLength({ ...request, roamLength }), { success: false, errorMsg: "PLAYER_CORP_OP_ROUTE_INVALID" }, String(roamLength));
    assert.deepEqual(ops.getOp(CORP_ID, roam.opID).route.systemIDs, before, String(roamLength));
  }
  assert.equal(ops.setRoamLength({ ...request, roamLength: 5 }).success, true);
  assert.equal(ops.getOp(CORP_ID, roam.opID).route.systemIDs.length, 5);
});

test("calls.SetOpHoldLimit sets a hold op's limit and names the refusals", () => {
  const ops = buildOps();
  const hold = draft(ops, { type: "fleet", target: { kind: "hold" } });
  const site = draft(ops, { type: "fleet", target: { siteID: "s-anomaly" } });
  withOps(ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID: hold.opID, minutes: 90 })), { ok: true, message: `${hold.name}: time limit 90 min.` });
    assert.equal(ops.getOp(CORP_ID, hold.opID).limitMinutes, 90);
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID: site.opID, minutes: 90 })), { ok: false, message: "Only a fleet op that holds a system has a time limit." });
    for (const minutes of [5, 481]) {
      assert.deepEqual(calls.SetOpHoldLimit(input({ opID: hold.opID, minutes })), { ok: false, message: "Give a limit from 10 to 480 minutes." }, String(minutes));
    }
    assert.equal(ops.getOp(CORP_ID, hold.opID).limitMinutes, 90);
    assert.deepEqual(calls.SetOpHoldLimit(input({ opID: hold.opID, minutes: 120 }, OTHER_ID)), { ok: false, message: "Only the CEO runs ops." });
    assert.equal(ops.getOp(CORP_ID, hold.opID).limitMinutes, 90);
  });
});

test("a draft's preview counts every member who would stay home, though it lists only 20", () => {
  const roster = [];
  for (let n = 0; n < 27; n += 1) roster.push({ ...harness.member(90000100 + n, `Pilot ${n}`), movement: { kind: "relocating" } });
  const built = harness.buildOps({ roster });
  const made = built.ops.create({ ...built.base, type: "fleet", stagingSystemID: harness.SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(made.success, true, made.errorMsg);
  const preview = built.ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops[0].preview;
  assert.equal(preview.attending.length, 0);
  assert.equal(preview.refused.length, 20);
  assert.equal(preview.refusedTotal, 27);
});

test("calls.SetOpRole sets a member's fleet role through ops.setFleetRole", () => {
  const ops = buildOps();
  const fleet = draft(ops, { type: "fleet", target: { kind: "hold" } });
  withOps(ops, ({ calls }) => {
    assert.deepEqual(calls.SetOpRole(input({ opID: fleet.opID, characterID: MEMBER_ID, role: "scout" })), { ok: true, message: "Fleet role set to scout." });
    assert.equal(ops.getOp(CORP_ID, fleet.opID).roleOverrides[MEMBER_ID], "scout");
    const preview = ops.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops[0].preview;
    assert.equal(preview.attending[0].fleetRole, "scout");
    assert.deepEqual(calls.SetOpRole(input({ opID: fleet.opID, characterID: MEMBER_ID, role: "miner" })), { ok: false, message: "That fleet role has no slot on this op." });
    assert.deepEqual(calls.SetOpRole(input({ opID: fleet.opID, characterID: 1, role: "dps" })), { ok: false, message: "No such NPC member in your corporation." });
    assert.deepEqual(calls.SetOpRole(input({ opID: fleet.opID, characterID: MEMBER_ID, role: "dps" }, OTHER_ID)), { ok: false, message: "Only the CEO runs ops." });
  });
});

test("the new calls say so when operations are off", () => {
  setActiveOps(null);
  const { calls } = buildCorpDependencies();
  for (const [method, payload] of [["SetOpTarget", { opID: "x", kind: "hold" }], ["SetOpRoamLength", { opID: "x", length: 3 }], ["SetOpRole", { opID: "x", characterID: 1, role: "dps" }], ["EmergencyDraftOp", { opID: "x", roles: [] }]]) {
    assert.deepEqual(calls[method](input(payload)), { ok: false, message: "Operations are not running on this server." }, method);
  }
});

test("calls.EmergencyDraftOp forwards the op and roles to the ops emergency draft", () => {
  const seen = [];
  setActiveOps({ emergencyDraft(request) { seen.push(request); return { success: true, data: { drafted: [1, 2] } }; } });
  const { calls } = buildCorpDependencies();
  assert.deepEqual(calls.EmergencyDraftOp(input({ opID: "77-1", roles: ["hauler"] })),
    { ok: true, message: "Emergency draft: 2 pilot(s) heading to the rally." });
  assert.deepEqual(seen, [{ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID: "77-1", roles: ["hauler"] }]);
  // An ops object without the method says the feature is off, not a silent success.
  setActiveOps({});
  assert.deepEqual(calls.EmergencyDraftOp(input({ opID: "77-1", roles: [] })),
    { ok: false, message: "Corp flights are not running on this server." });
  setActiveOps(null);
});

test("getOps adds the target options to a drafted fleet op only, and keeps the ops API", () => {
  const ops = buildOps();
  draft(ops, { type: "fleet", target: { kind: "hold" } });
  draft(ops, { type: "roam" });
  draft(ops, { type: "mining", waitAtHome: true });
  withOps(ops, (corp) => {
    const wrapped = corp.getOps();
    assert.equal(typeof wrapped.create, "function");
    assert.equal(typeof wrapped.callOp, "function");
    const listed = wrapped.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops;
    const fleet = listed.find((op) => op.type === "fleet");
    assert.deepEqual(fleet.targetOptions.map((entry) => entry.siteID), ["s-anomaly", "s-signature"]);
    assert.equal(fleet.targetOptions[0].difficulty, 3);
    assert.equal(listed.find((op) => op.type === "roam").targetOptions, undefined);
    assert.equal(listed.find((op) => op.type === "mining").targetOptions, undefined);
    assert.equal(listed.find((op) => op.type === "roam").route.systems.length, 3);
    // Once called, the picker is gone from the data.
    ops.callOp({ corporationID: CORP_ID, requestedByCharacterID: CEO_ID, opID: fleet.opID });
    const called = wrapped.describe({ corporationID: CORP_ID, characterID: CEO_ID }).data.ops.find((op) => op.type === "fleet");
    assert.equal(called.targetOptions, undefined);
  });
  setActiveOps(null);
  assert.equal(buildCorpDependencies().getOps(), null);
});

test("the Operations page drives the new calls and the existing schedule call", () => {
  const text = fs.readFileSync(CORP_WINDOW_FILE, "utf8");
  for (const method of ["SetOpTarget", "SetOpRoamLength", "SetOpRole"]) {
    assert.match(text, new RegExp(`'method': '${method}'`), method);
  }
  assert.match(text, /'ScheduleOp', \{'opID': opID, 'minutes': value\}/);
  assert.match(text, /\('ScheduleOp', \{'opID': opID, 'minutes': 0\}\)/);
  // Measure this file as the client receives it. The login cap has its own
  // coverage in clientLoginDeliveryHandshake.test.js and clientPythonSource.test.js.
  // Tripwire kept at the release value (108,500); the layout-driven window measures about 86,844 here, so the
  // PR's raise to 110,000 was not needed on our tip (Opus final F1). clientPythonSource.test.js covers the login cap.
  const zlib = require("node:zlib");
  const { stripPython } = require("../src/_secondary/clientDelivery/clientPythonSource");
  const deflated = zlib.deflateSync(Buffer.from(stripPython(text), "utf8"), { level: 9 }).toString("base64").length;
  assert.ok(deflated < 108500, "the window deflates to " + deflated + " bytes as sent: past the 108,500-byte growth tripwire");
});
