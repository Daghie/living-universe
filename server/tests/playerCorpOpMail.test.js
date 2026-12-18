"use strict";

require("./helpers/testEnv")();

// The CEO is mailed once when an op ends that none of the corp's players
// watched (playerCorporations/ops/opMail), and only then.

const assert = require("node:assert/strict");
const test = require("node:test");

const { buildOpMail, createOpMail } = require("../src/_secondary/playerCorporations/ops/opMail");
const { playerInSpace } = require("../src/_secondary/playerCorporations/ops/presence");
const { CEO_ID, CORP_ID, MINUTE, advanceTo, buildOps, finish, member, memoryRepo, startFleetOp } = require("./helpers/playerCorp/opsHarness");

const FLEET_REPORT = {
  opID: `${CORP_ID}-4`,
  name: "Night hold",
  type: "fleet",
  staging: { solarSystemID: 30000142, systemName: "Testsystem" },
  durationMs: 61 * MINUTE + 20000,
  attendance: [
    { characterID: 90000010, name: "Pilot Ten", shipName: "Kestrel", lost: false, left: false },
    { characterID: 90000011, name: "Pilot Eleven", shipName: "Kestrel", lost: true, left: false },
  ],
  ore: [],
  losses: [{ characterID: 90000011, name: "Pilot Eleven", shipName: "Kestrel", srpOwed: 4_500_000 }],
  srpOwed: 4_500_000,
  endWhy: "Time limit reached",
  watched: false,
  ammoShort: 3,
  attendeeSharePercent: 50,
  combat: { bounty: 12_000_000, loot: 2_000_000, kills: 17 },
  target: { kind: "hold", name: "Hold Testsystem", cleared: false },
  payment: { total: 14_000_000, corpShare: 7_000_000, memberShares: 7_000_000, done: true },
};

const MINING_REPORT = {
  opID: `${CORP_ID}-5`,
  name: "Belt run",
  type: "mining",
  staging: { solarSystemID: 30000142, systemName: "Testsystem" },
  durationMs: 45 * MINUTE,
  attendance: [{ characterID: 90000010, name: "Pilot Ten", shipName: "Venture", lost: false, left: false }],
  ore: [{ typeID: 1230, name: "Veldspar", quantity: 12000 }, { typeID: 1228, name: "Scordite", quantity: 3000 }],
  losses: [],
  srpOwed: 0,
  endWhy: "Recalled",
  watched: false,
  ammoShort: 0,
  deposit: { delivered: true },
};

function setup(options = {}) {
  const sent = [];
  const order = [];
  const repo = options.repo || memoryRepo();
  const wrapped = {
    read: (...args) => repo.read(...args),
    remove: (...args) => repo.remove(...args),
    write: (...args) => {
      order.push("record");
      return options.failWrite ? { success: false } : repo.write(...args);
    },
  };
  const mail = createOpMail({
    getCorporationRecord: (id) => (id === CORP_ID ? { corporationID: CORP_ID, ceoID: options.ceoID === undefined ? CEO_ID : options.ceoID } : null),
    sendMail: (message) => {
      order.push("send");
      sent.push(message);
      if (options.sendThrows) throw new Error("mail down");
      return { success: true };
    },
    repo: wrapped,
    log: { warn: () => {} },
  });
  return { mail, sent, order, repo };
}

test("the mail is plain facts: type, system, target, time, attendance, kills, split, losses, ammo, how it ended", () => {
  const { title, body } = buildOpMail(FLEET_REPORT);
  assert.equal(title, "Op finished: Night hold");
  assert.deepEqual(body.split("<br>"), [
    "Type: Fleet op",
    "System: Testsystem",
    "Target: Hold Testsystem",
    "Duration: 61 min",
    "Attended: 2",
    "Ended: time limit reached",
    "Kills: 17",
    "Bounty: 12,000,000 ISK",
    "Loot: 2,000,000 ISK",
    "Split: corp 7,000,000 ISK, attendees 7,000,000 ISK (50% share)",
    "Pilot Eleven lost a Kestrel, SRP owed 4,500,000 ISK",
    "SRP owed in all: 4,500,000 ISK",
    "Ammo short: 3 loads missing",
  ]);
});

test("a mining op's mail lists its ore by type, and a clean op says no losses", () => {
  const { body } = buildOpMail(MINING_REPORT);
  const lines = body.split("<br>");
  assert.ok(lines.includes("Type: Mining op"));
  assert.ok(lines.includes("Ore: 12,000 Veldspar, 3,000 Scordite"));
  assert.ok(lines.includes("Ore delivery: into the corp hangar"));
  assert.ok(lines.includes("Losses: none"));
  assert.ok(lines.includes("Ended: recalled"));
  assert.ok(!lines.some((line) => line.startsWith("Ammo short")));
});

test("names are escaped, not sent as markup", () => {
  const { body } = buildOpMail({ ...FLEET_REPORT, losses: [{ name: "<b>Pilot</b>", shipName: "Kes&trel", srpOwed: 0 }] });
  assert.ok(body.includes("&lt;b&gt;Pilot&lt;/b&gt; lost a Kes&amp;trel"));
});

test("an unwatched op mails the CEO once, from the corp, and the record is saved first", () => {
  const { mail, sent, order } = setup();
  assert.equal(mail.onReport(FLEET_REPORT), "sent");
  assert.deepEqual(order, ["record", "record", "send", "record"], "pending, sending, the send, sent");
  assert.equal(sent.length, 1);
  assert.deepEqual({ corporationID: sent[0].corporationID, ceoID: sent[0].ceoID }, { corporationID: CORP_ID, ceoID: CEO_ID });
  assert.equal(mail.onReport(FLEET_REPORT), "already mailed");
  assert.equal(sent.length, 1);
});

test("a restart cannot mail an op twice: the record lives in the table", () => {
  const first = setup();
  first.mail.onReport(FLEET_REPORT);
  const second = setup({ repo: first.repo });
  assert.equal(second.mail.onReport(FLEET_REPORT), "already mailed");
  assert.equal(second.sent.length, 0);
});

test("a crash between the saved report and the mail loses no mail: the pending record is sent at the next start", () => {
  const first = setup();
  // The op's row is removed with the pending record saved, then the process dies.
  assert.equal(first.mail.prepare(FLEET_REPORT), "pending");
  assert.equal(first.sent.length, 0);
  assert.equal(first.repo.read("playerCorpPlanning", `/opMails/${CORP_ID}/${encodeURIComponent(FLEET_REPORT.opID)}`).data.state, "pending");
  const second = setup({ repo: first.repo });
  assert.equal(second.mail.sendPending(), 1);
  assert.equal(second.sent.length, 1);
  assert.match(second.sent[0].body, /Ended: time limit reached/);
  assert.equal(second.mail.sendPending(), 0, "sent once");
  const stored = second.repo.read("playerCorpPlanning", `/opMails/${CORP_ID}/${encodeURIComponent(FLEET_REPORT.opID)}`).data;
  assert.deepEqual(Object.keys(stored).sort(), ["atMs", "state"], "the report is dropped once sent");
  assert.equal(stored.state, "sent");
});

test("a record found sending after a restart is not sent again, and a later close sends other pending mails", () => {
  const first = setup({ sendThrows: true });
  first.mail.onReport(FLEET_REPORT);
  const second = setup({ repo: first.repo });
  assert.equal(second.mail.sendPending(), 0);
  assert.equal(second.sent.length, 0, "at most once");
  const other = { ...FLEET_REPORT, opID: `${CORP_ID}-9`, name: "Other hold" };
  assert.equal(second.mail.prepare(other), "pending");
  const third = { ...FLEET_REPORT, opID: `${CORP_ID}-10`, name: "Third hold" };
  assert.equal(second.mail.onReport(third), "sent");
  assert.deepEqual(second.sent.map((message) => message.title).sort(), ["Op finished: Other hold", "Op finished: Third hold"]);
});

test("a mail that cannot be recorded is not sent; a failed send is not retried", () => {
  const unsaved = setup({ failWrite: true });
  assert.equal(unsaved.mail.onReport(FLEET_REPORT), "not recorded");
  assert.equal(unsaved.sent.length, 0);
  const broken = setup({ sendThrows: true });
  assert.equal(broken.mail.onReport(FLEET_REPORT), "failed");
  assert.equal(broken.mail.onReport(FLEET_REPORT), "already mailed", "at most once");
});

test("a watched op, an op nobody attended, and a corp with no CEO send nothing", () => {
  const { mail, sent } = setup();
  assert.equal(mail.onReport({ ...FLEET_REPORT, watched: true }), "watched");
  assert.equal(mail.onReport({ ...FLEET_REPORT, opID: `${CORP_ID}-6`, attendance: [] }), "nobody attended");
  assert.equal(sent.length, 0);
  const headless = setup({ ceoID: 0 });
  assert.equal(headless.mail.onReport(FLEET_REPORT), "no CEO");
  assert.equal(headless.sent.length, 0);
});

test("a player of the corp in space in the system is watching; docked, elsewhere, other corps and NPC members are not", () => {
  const ship = { _space: { shipID: 5 } };
  const scene = (sessions) => ({ sessions: new Map(sessions.map((entry, index) => [index, entry])) });
  const corp = [90000001, 90000002, 90000010];
  const watching = (sessions) => playerInSpace({ scene: scene(sessions), playerCharacterIDs: corp, isNpcMember: (id) => id === 90000010 });
  assert.equal(watching([{ characterID: 90000001, ...ship }]), true);
  assert.equal(watching([{ charid: 90000002, ...ship }]), true);
  assert.equal(watching([{ characterID: 90000001, _space: null }]), false, "docked");
  assert.equal(watching([{ characterID: 90000999, ...ship }]), false, "another corp's pilot");
  assert.equal(watching([{ characterID: 90000010, ...ship }]), false, "an NPC member");
  assert.equal(watching([]), false);
  assert.equal(watching([{ characterID: 90000001, _space: { shipID: 9, observerKind: "structure" } }]), false, "controlling a structure");
  assert.equal(playerInSpace({ scene: null, playerCharacterIDs: corp }), false);
});

// ---- through the ops service ----

function opsWithMail({ watched = false, roster, schedule } = {}) {
  const sent = [];
  const mail = createOpMail({
    getCorporationRecord: () => ({ corporationID: CORP_ID, ceoID: CEO_ID }),
    sendMail: (message) => { sent.push(message); return { success: true }; },
    repo: memoryRepo(),
  });
  const seen = [];
  const harness = buildOps({
    roster,
    schedule,
    watchedBy: (corporationID, systemID) => { seen.push([corporationID, systemID]); return watched; },
    onReport: (report) => mail.onReport(report),
  });
  return { harness, sent, seen };
}

test("an op that closes with nobody watching mails its CEO a summary of the report", () => {
  const { harness, sent, seen } = opsWithMail();
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.watched, false);
  assert.deepEqual(seen, [[CORP_ID, 30000142]], "asked once, when the op stopped");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, `Op finished: ${closed.data.report.name}`);
  assert.match(sent[0].body, /Ended: time limit reached/);
  assert.match(sent[0].body, /Attended: 2/);
});

test("the mail is saved as pending before the op's row is removed, so a crash before the send loses nothing", () => {
  const repo = memoryRepo();
  const mail = createOpMail({
    getCorporationRecord: () => ({ corporationID: CORP_ID, ceoID: CEO_ID }),
    sendMail: () => ({ success: true }),
    repo,
  });
  let seen = null;
  const harness = buildOps({
    watchedBy: () => false,
    onClosing: (report) => {
      mail.prepare(report);
      seen = { ...repo.read("playerCorpPlanning", `/opMails/${CORP_ID}/${encodeURIComponent(report.opID)}`).data };
    },
    onReport: () => { throw new Error("crash before the send"); },
  });
  const opID = startFleetOp(harness);
  advanceTo(harness, opID, harness.clock.nowMs + 60 * MINUTE);
  finish(harness, opID);
  assert.equal(seen.state, "pending");
  const sent = [];
  const restarted = createOpMail({
    getCorporationRecord: () => ({ corporationID: CORP_ID, ceoID: CEO_ID }),
    sendMail: (message) => { sent.push(message); return { success: true }; },
    repo,
  });
  assert.equal(restarted.sendPending(), 1);
  assert.match(sent[0].body, /Ended: time limit reached/);
});

test("an op a player watched stop sends no mail, and the report says so", () => {
  const { harness, sent } = opsWithMail({ watched: true });
  const opID = startFleetOp(harness);
  harness.ops.recall({ ...harness.base, opID });
  const closed = finish(harness, opID);
  assert.equal(closed.data.report.watched, true);
  assert.equal(closed.data.report.endWhy, "Recalled");
  assert.equal(sent.length, 0);
});

test("a hull lost on the op shows in the mail as 'lost a Kestrel' with SRP owed", () => {
  const { harness, sent } = opsWithMail();
  const opID = startFleetOp(harness);
  harness.ops.markLostLive(CORP_ID, opID, 90000011);
  harness.ops.recall({ ...harness.base, opID });
  finish(harness, opID);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Pilot Eleven lost a Kestrel, SRP owed 5,000,000 ISK/);
});

test("when everyone is lost the op ends with 'no ships left' and is mailed", () => {
  const { harness, sent } = opsWithMail({ roster: [member(90000010, "Pilot Ten")] });
  const opID = startFleetOp(harness);
  harness.ops.markLostLive(CORP_ID, opID, 90000010);
  advanceTo(harness, opID, harness.clock.nowMs + 10 * MINUTE);
  finish(harness, opID);
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Ended: no ships left on the op/);
});

test("an op nobody attended closes with no mail", () => {
  // A call whose members are all offline by schedule waits for their logon
  // (nobody attended yet); recalled before the logon, the report is empty.
  // A call with no member at all now stays draft (W109 P3), so this is the
  // path to an empty report.
  const schedule = { enabled: () => true, stateAt: () => ({ online: false, sessionEndsAtMs: null }) };
  const { harness, sent } = opsWithMail({ schedule });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" }, jumpRange: 0 });
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true, "every member is offline by schedule: the op waits for the logon");
  assert.equal(Object.keys(harness.ops.getOp(CORP_ID, opID).attendees).length, 0);
  // With nobody out, the recall closes the op at once.
  const recalled = harness.ops.recall({ ...harness.base, opID });
  assert.equal(recalled.data.report.attendance.length, 0);
  assert.equal(sent.length, 0);
});
