"use strict";

require("./helpers/testEnv")();

// b32 piece 2, #623 (owner order 22 Nov item 16): tell the CEO when corp jobs are NOT done because a corp wallet
// lacks ISK or a material is missing. One summary at login, one message when a block first appears, no repeats
// while it lasts; default ON, CEO only. Design: internal-docs/reviewers/corp/DESIGN-corp-division-wallet-sharing-b32-20261123.md
// section 4 (+ the 22 Nov design s8). Delivery is an EVE mail, the way the blueprint fund mails the CEO (the
// Notification feed has fixed-text types only: reported to the coordinator). New module: MODULE_NOT_FOUND on #619.

const test = require("node:test");
const assert = require("node:assert/strict");

const { blockOf } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createBlockedNotices } = require("../src/_secondary/playerCorporations/jobs/blockedNotices");

const CORP = 98000001;
const CEO = 90000001;

// eve.js's IndustryValidationError as MachoWrappedException carries it (see playerCorpIndustryWorker.test.js).
function refusal(name, args) {
  const entry = { items: [{ args: { entries: [["name", name], ["value", 1]] } }, { items: args }] };
  return Object.assign(new Error("Wrapped remote exception"), {
    machoErrorResponse: { payload: { header: ["IndustryValidationError", ["IndustryValidationError", { entries: [["errors", { items: [entry] }]] }], {}] } },
  });
}

test("blockOf: ACCOUNT_FUNDS names the wallet it was asked to pay from, the balance and the cost", () => {
  assert.deepEqual(blockOf(refusal("ACCOUNT_FUNDS", [64210, 1250000]), 1002), { kind: "isk", accountKey: 1002, balance: 64210, needed: 1250000 });
});

test("blockOf: MISSING_MATERIAL names the item, what is needed and what is there", () => {
  assert.deepEqual(blockOf(refusal("MISSING_MATERIAL", [34, 4810, 2100, 2710]), 1000), { kind: "mat", typeID: 34, required: 4810, available: 2100 });
});

test("blockOf: MISSING_MATERIAL(0,0,0,0) (a settlement custody race) is not a block; neither is any other refusal or a plain error", () => {
  assert.equal(blockOf(refusal("MISSING_MATERIAL", [0, 0, 0, 0]), 1000), null);
  assert.equal(blockOf(refusal("FACILITY_DISTANCE", [4, 0]), 1000), null);
  assert.equal(blockOf(new Error("boom"), 1000), null);
  assert.equal(blockOf(null, 1000), null);
});

const ISK = (typeID) => ({ name: "Miner I", reason: "install refused", block: { kind: "isk", accountKey: 1000, balance: 64210, needed: 1250000, ...typeID } });
const MAT = { name: "Miner I", reason: "install refused", block: { kind: "mat", typeID: 35, required: 4810, available: 2100 } };

function setup({ failures = [], enabledRow = null, ceoID = CEO } = {}) {
  const state = { failures, mails: [], sendOk: true, now: 1000 };
  const rows = {};
  if (enabledRow) rows[`/blockedNotices/${CORP}`] = enabledRow;
  const repo = {
    rows,
    read: (table, path) => (rows[path] ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false, errorMsg: "ENTRY_NOT_FOUND" }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const make = () => createBlockedNotices({
    failuresOf: () => state.failures,
    ceoOf: () => ceoID,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID } : null),
    typeName: (typeID) => ({ 34: "Tritanium", 35: "Pyerite" }[typeID] || `type ${typeID}`),
    walletName: (corp, key) => (key === 1000 ? "Master wallet" : `Division ${key - 999}`),
    send: (mail) => { if (!state.sendOk) return { success: false, errorMsg: "MAIL_DOWN" }; state.mails.push(mail); return { success: true }; },
    repo, now: () => state.now,
  });
  return { notices: make(), make, state, rows };
}

test("a block's first appearance sends one message to the CEO, naming each wallet and item; the same block sends nothing more", async () => {
  const { notices, state } = setup({ failures: [ISK(), MAT] });
  assert.equal(notices.refresh(CORP).sent, 1);
  assert.equal(state.mails.length, 1);
  assert.equal(state.mails[0].ceoID, CEO);
  assert.match(state.mails[0].body, /Master wallet has 64,210 ISK, Miner I needs 1,250,000 ISK/);
  assert.match(state.mails[0].body, /Pyerite missing: Miner I needs 4,810, 2,100 there/);
  for (let pass = 0; pass < 5; pass += 1) assert.equal(notices.refresh(CORP).sent, 0, "no repeats while the block lasts");
  assert.equal(state.mails.length, 1);
});

test("a new block while another lasts is sent alone", () => {
  const { notices, state } = setup({ failures: [ISK()] });
  notices.refresh(CORP);
  state.failures = [ISK(), MAT];
  assert.equal(notices.refresh(CORP).sent, 1);
  assert.doesNotMatch(state.mails[1].body, /Master wallet/);
  assert.match(state.mails[1].body, /Pyerite missing/);
});

test("a block gone for a refresh or two and back sends nothing (the worker list drops entries while the cause lasts); gone for over an hour, then back, sends again", () => {
  const { notices, state } = setup({ failures: [MAT] });
  notices.refresh(CORP);
  state.failures = [];
  notices.refresh(CORP);
  state.failures = [MAT];
  assert.equal(notices.refresh(CORP).sent, 0, "one missed refresh does not count as gone");
  state.failures = [];
  notices.refresh(CORP);
  notices.refresh(CORP);
  state.failures = [MAT];
  assert.equal(notices.refresh(CORP).sent, 0, "two missed refreshes minutes apart still do not");
  state.failures = [];
  state.now += 2 * 60 * 60 * 1000;
  notices.refresh(CORP);
  notices.refresh(CORP);
  state.failures = [MAT];
  assert.equal(notices.refresh(CORP).sent, 1, "gone for over an hour: a new appearance");
  assert.equal(state.mails.length, 2);
});

test("WD-2: a block that returns every 15 minutes (the worker forgets it after 10) is mailed once, not each cycle", () => {
  const { notices, state } = setup({ failures: [MAT] });
  assert.equal(notices.refresh(CORP).sent, 1);
  for (let cycle = 0; cycle < 8; cycle += 1) {
    state.failures = [];
    for (let pass = 0; pass < 5; pass += 1) { state.now += 3 * 60 * 1000; notices.refresh(CORP); }
    state.failures = [MAT];
    state.now += 3 * 60 * 1000;
    assert.equal(notices.refresh(CORP).sent, 0, `cycle ${cycle}`);
  }
  assert.equal(state.mails.length, 1);
});

test("a restart with the block still there sends nothing (the set is saved)", () => {
  const { notices, make, state } = setup({ failures: [ISK(), MAT] });
  notices.refresh(CORP);
  const again = make();
  assert.equal(again.refresh(CORP).sent, 0);
  assert.equal(state.mails.length, 1);
});

test("a key is dropped only after 2 refreshes AND an hour: one refresh without the block, even long after, keeps the key (back at the next refresh sends nothing)", () => {
  const { notices, state } = setup({ failures: [MAT] });
  assert.equal(notices.refresh(CORP).sent, 1);
  state.failures = [];
  state.now += 2 * 60 * 60 * 1000;
  notices.refresh(CORP);
  state.failures = [MAT];
  assert.equal(notices.refresh(CORP).sent, 0, "one missed refresh is not gone, however long since the block was last seen");
  assert.equal(state.mails.length, 1);
});

test("login: one summary of the current blocks; none when there are none; the same login twice sends once; a refresh then repeats nothing", () => {
  const { notices, state } = setup({ failures: [] });
  assert.equal(notices.loginSummary(CORP, "login-1").sent, 0, "nothing blocked, nothing sent");
  state.failures = [ISK(), MAT];
  assert.equal(notices.loginSummary(CORP, "login-2").sent, 1);
  assert.match(state.mails[0].body, /Master wallet/);
  assert.match(state.mails[0].body, /Pyerite/);
  assert.equal(notices.loginSummary(CORP, "login-2").sent, 0, "the same login session");
  assert.equal(notices.refresh(CORP).sent, 0, "what the summary named is not 'new' a moment later");
  assert.equal(state.mails.length, 1);
  assert.equal(notices.loginSummary(CORP, "login-3").sent, 1, "a later login summarises again");
});

test("login: only the CEO's own login summarises (the mail goes to the CEO)", () => {
  const { notices, state } = setup({ failures: [MAT] });
  assert.equal(notices.loginSummary(CORP, "login-1", 5).sent, 0, "another member's login");
  assert.equal(state.mails.length, 0);
  assert.equal(notices.loginSummary(CORP, "login-2", CEO).sent, 1);
});

test("default ON; the CEO turns it off and on; off sends nothing at login or on a new block; the choice survives a restart", () => {
  const { notices, make, state } = setup({ failures: [MAT] });
  assert.equal(notices.isEnabled(CORP), true);
  assert.equal(notices.setEnabled({ corporationID: CORP, characterID: 5, on: false }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(notices.isEnabled(CORP), true);
  assert.deepEqual(notices.setEnabled({ corporationID: CORP, characterID: CEO, on: false }), { success: true, data: { on: false } });
  assert.equal(notices.refresh(CORP).sent, 0);
  assert.equal(notices.loginSummary(CORP, "login-1").sent, 0);
  assert.equal(state.mails.length, 0);
  assert.equal(make().isEnabled(CORP), false, "saved");
  notices.setEnabled({ corporationID: CORP, characterID: CEO, on: true });
  assert.equal(notices.refresh(CORP).sent, 1, "switching on: a block that is there counts as new");
});

test("wallet words: a division wallet is named by its number; extra jobs on the same wallet are '+N more'", () => {
  const { notices, state } = setup({ failures: [ISK({ accountKey: 1002 }), ISK({ accountKey: 1002 }), ISK({ accountKey: 1002 })] });
  notices.refresh(CORP);
  assert.match(state.mails[0].body, /Division 3 has/);
  assert.match(state.mails[0].body, /\+2 more/);
});

test("a mail that could not be sent is not recorded: the next refresh sends it", () => {
  const { notices, state } = setup({ failures: [MAT] });
  state.sendOk = false;
  assert.equal(notices.refresh(CORP).sent, 0);
  state.sendOk = true;
  assert.equal(notices.refresh(CORP).sent, 1);
});

test("failures without a block (plain refusals) are never announced", () => {
  const { notices, state } = setup({ failures: [{ name: "x", reason: "no stand-in session" }] });
  assert.equal(notices.refresh(CORP).sent, 0);
  assert.equal(state.mails.length, 0);
});

test("the planner row group: /blockedNotices is a sharded group (restart round-trip)", () => {
  const { rowGroupsFor } = require("../src/gameStore/sqliteStore");
  assert.ok(rowGroupsFor("playerCorpPlanning").includes("blockedNotices"));
});
