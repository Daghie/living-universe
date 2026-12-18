"use strict";

require("./helpers/testEnv")();

// b32 piece 2, #622 (owner order 22 Nov item 14 + order 57): the master wallet as the Blueprint Fund. Division 1
// = the master wallet: nothing is set aside, no transfer is made, no pending or held row at 1. Switching from a
// division gives the fund's own ISK back first. Design section 3; R19 W2/W3. RED first: on the #619 code division 1
// is refused (PLAYER_CORP_FUND_DIVISION_INVALID).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBlueprintFund } = require("../src/_secondary/playerCorporations/jobs/blueprintFund");

const CORP = 98000001;
const CEO = 1;
const LIST = { items: [{ blueprintTypeID: 1500, name: "Plate Blueprint", price: 300, goals: ["Hulls"] }], total: 300 };

function setup({ master = 1000, fund = 0, list = LIST } = {}) {
  const wallets = { 1000: master, 1001: fund, 1002: 0 };
  const state = { list, transfers: [], mails: [], now: 1000 };
  const rows = {};
  const repo = {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : {} }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
  const make = () => createBlueprintFund({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    corpWallet: {
      getBalance: (corp, key) => wallets[key] || 0,
      transfer: async (corp, from, to, amount, description) => {
        state.transfers.push([from, to, amount]);
        wallets[from] -= amount;
        wallets[to] += amount;
        return { success: true };
      },
    },
    floorOf: () => 0,
    blueprintsToBuy: () => state.list,
    sendMail: (mail) => { state.mails.push(mail); return { success: true }; },
    repo,
    now: () => state.now,
    defaultReserve: 0, fillShare: 1, fillIntervalMs: 0,
  });
  return { fund: make(), make, wallets, state, repo, rows };
}
const set = (fund, division, characterID = CEO) => fund.setDivision({ corporationID: CORP, characterID, division });
const fundRows = (rows) => Object.keys(rows).filter((path) => path.startsWith(`/blueprintFund/${CORP}/`));

test("division 1 (the master wallet) is accepted for the CEO only; 0 and 8 stay refused", () => {
  const { fund } = setup();
  assert.deepEqual(set(fund, 1), { success: true, data: { division: 1 } });
  assert.equal(fund.divisionOf(CORP), 1);
  assert.equal(set(fund, 1, 5).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(set(fund, 0).errorMsg, "PLAYER_CORP_FUND_DIVISION_INVALID");
  assert.equal(set(fund, 8).errorMsg, "PLAYER_CORP_FUND_DIVISION_INVALID");
  assert.equal(fund.divisionOf(CORP), 1, "a refused change leaves it");
});

test("at division 1 a tick moves nothing, however rich the master and big the list; no pending, held or fill row", async () => {
  const { fund, wallets, state, rows } = setup({ master: 1e9 });
  set(fund, 1);
  assert.equal(await fund.tick(CORP), null);
  assert.equal(await fund.tick(CORP), null);
  assert.deepEqual(state.transfers, [], "no transfer, and never master -> master");
  assert.equal(wallets[1000], 1e9);
  assert.deepEqual(fundRows(rows).filter((path) => !path.endsWith("/settings")), [], "no /pending, /held or /fill at 1");
});

test("describe at division 1: the master wallet is the fund; nothing is held", () => {
  const { fund } = setup({ master: 1234 });
  set(fund, 1);
  assert.deepEqual(fund.describe(CORP), { division: 1, balance: 1234, target: 300, next: { name: "Plate Blueprint", price: 300 } });
});

test("no 'enough' mail at division 1: nothing is set aside, so the master's balance proves nothing", async () => {
  const { fund, state } = setup({ master: 1e9 });
  set(fund, 1);
  await fund.tick(CORP);
  assert.deepEqual(state.mails, []);
});

test("switching d -> 1: the next tick gives the fund's own ISK back from division d, once, then nothing", async () => {
  const { fund, wallets, state, rows } = setup({ master: 1000 });
  assert.deepEqual(await fund.tick(CORP), { moved: 300, toFund: true });
  wallets[1001] += 2000; // the CEO's own ISK in the division stays
  set(fund, 1);
  assert.deepEqual(await fund.tick(CORP), { moved: 300, toFund: false });
  assert.deepEqual(state.transfers.slice(-1), [[1001, 1000, 300]], "from the division, to the master");
  assert.equal(wallets[1001], 2000, "the CEO's ISK is never moved");
  assert.equal(await fund.tick(CORP), null);
  assert.equal(rows[`/blueprintFund/${CORP}/held`].amount, 0);
  assert.equal(rows[`/blueprintFund/${CORP}/held`].division, 1 + 1, "held stays on the division it was put in, never on 1");
});

test("switching 1 -> d works as today: the next tick fills the division from the master", async () => {
  const { fund, wallets } = setup({ master: 1000 });
  set(fund, 1);
  await fund.tick(CORP);
  set(fund, 2);
  assert.deepEqual(await fund.tick(CORP), { moved: 300, toFund: true });
  assert.deepEqual([wallets[1000], wallets[1001]], [700, 300]);
});

test("a restart in the middle of d -> 1: a give-back that was made settles once from division d, no false settle against the master", async () => {
  const { fund, make, wallets, state, rows } = setup({ master: 1000 });
  await fund.tick(CORP); // 300 into 1001
  set(fund, 1);
  // The give-back's transfer went through but held was not saved: pending + held still say division 2.
  rows[`/blueprintFund/${CORP}/pending`] = { amount: 300, toFund: false, fundBefore: 300, heldBefore: 300, atMs: 1 };
  wallets[1001] = 0;
  wallets[1000] = 1300;
  const again = make();
  assert.equal(await again.tick(CORP), null, "settled, nothing left to give back");
  assert.equal(rows[`/blueprintFund/${CORP}/pending`], undefined);
  assert.equal(rows[`/blueprintFund/${CORP}/held`].amount, 0);
  assert.equal(rows[`/blueprintFund/${CORP}/held`].division, 2);
  assert.deepEqual(state.transfers.length, 1, "only the first fill: no second move");
});

test("a restart in the middle of d -> 1: a give-back that was NOT made is made now", async () => {
  const { fund, make, wallets, state, rows } = setup({ master: 1000 });
  await fund.tick(CORP);
  set(fund, 1);
  rows[`/blueprintFund/${CORP}/pending`] = { amount: 300, toFund: false, fundBefore: 300, heldBefore: 300, atMs: 1 };
  const again = make();
  assert.deepEqual(await again.tick(CORP), { moved: 300, toFund: false });
  assert.deepEqual([wallets[1000], wallets[1001]], [1000, 0]);
  assert.equal(state.transfers.slice(-1)[0][0], 1001);
});

test("a stale pending row with no held division is cleared at division 1, never settled against the master wallet", async () => {
  const { fund, wallets, rows } = setup({ master: 1000 });
  set(fund, 1);
  // Would read as 'made' against the master wallet (900 -> 1000 = +100) and write held { division: 1 }.
  rows[`/blueprintFund/${CORP}/pending`] = { amount: 100, toFund: true, fundBefore: 900, heldBefore: 0, atMs: 1 };
  assert.equal(await fund.tick(CORP), null);
  assert.equal(rows[`/blueprintFund/${CORP}/pending`], undefined, "cleared");
  assert.equal(rows[`/blueprintFund/${CORP}/held`], undefined, "no held row at 1");
  assert.equal(wallets[1000], 1000);
});

test("the switch is refused while a move is pending (existing rule), also to division 1", () => {
  const { fund, rows } = setup();
  rows[`/blueprintFund/${CORP}/pending`] = { amount: 5, toFund: true, fundBefore: 0, heldBefore: 0, atMs: 1 };
  assert.equal(set(fund, 1).errorMsg, "PLAYER_CORP_FUND_BUSY");
});

test("existing corps with a fund division load unchanged: a stored 2-7 is still that division", () => {
  const { fund, rows } = setup();
  rows[`/blueprintFund/${CORP}/settings`] = { division: 5 };
  assert.equal(fund.divisionOf(CORP), 5);
  rows[`/blueprintFund/${CORP}/settings`] = { division: 9 };
  assert.equal(fund.divisionOf(CORP), 2, "a bad stored value reads as the default");
});
