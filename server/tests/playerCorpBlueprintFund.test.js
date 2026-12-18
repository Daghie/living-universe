"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createBlueprintFund } = require("../src/_secondary/playerCorporations/jobs/blueprintFund");

const CORP = 98000001;
const CEO = 1;

function setup({ master = 1000, fund = 0, floor = 400, list = null, realLimits = false } = {}) {
  const wallets = { 1000: master, 1001: fund, 1002: 0 };
  const state = { list: list || { items: [{ blueprintTypeID: 1500, name: "Plate Blueprint", price: 300, goals: ["Hulls"] }, { blueprintTypeID: 1600, name: "Hull Blueprint", price: 200, goals: [] }], total: 500 }, floor, mails: [], transfers: [], refuse: null, now: 1700000000000 };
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
        state.transfers.push([from, to, amount, description]);
        if (state.refuse) return { success: false, errorMsg: state.refuse };
        wallets[from] -= amount;
        wallets[to] += amount;
        return { success: true };
      },
    },
    floorOf: () => state.floor,
    blueprintsToBuy: () => state.list,
    sendMail: (mail) => { state.mails.push(mail); return { success: true }; },
    repo,
    now: () => state.now,
    // The small-number tests run without the interim reserve and pacing.
    ...(realLimits ? {} : { defaultReserve: 0, fillShare: 1, fillIntervalMs: 0 }),
  });
  return { fund: make(), make, wallets, state, repo };
}

test("fills from ISK above the floor only, up to the target, then stops", async () => {
  const { fund, wallets, state } = setup({ master: 700, floor: 400 });
  assert.deepEqual(await fund.tick(CORP), { moved: 300, toFund: true });
  assert.deepEqual([wallets[1000], wallets[1001]], [400, 300]);
  assert.equal(state.transfers[0][0], 1000);
  assert.equal(state.transfers[0][1], 1001);
  assert.equal(await fund.tick(CORP), null, "at the floor: nothing more");
  wallets[1000] = 2000;
  assert.deepEqual(await fund.tick(CORP), { moved: 200, toFund: true });
  assert.equal(await fund.tick(CORP), null, "at the target");
  assert.deepEqual(fund.describe(CORP), { division: 2, balance: 500, target: 500, next: { name: "Plate Blueprint", price: 300 } });
});

test("gives back what the list no longer needs", async () => {
  const { fund, wallets, state } = setup({ master: 1000, fund: 0, floor: 0 });
  assert.deepEqual(await fund.tick(CORP), { moved: 500, toFund: true });
  state.list = { items: [{ blueprintTypeID: 1600, name: "Hull Blueprint", price: 200 }], total: 200 };
  assert.deepEqual(await fund.tick(CORP), { moved: 300, toFund: false });
  assert.deepEqual([wallets[1000], wallets[1001]], [800, 200]);
});

test("never moves a player's own ISK out of the fund division", async () => {
  const { fund, wallets, state } = setup({ master: 1000, fund: 1000000000, floor: 0 });
  state.list = { items: [], total: 0 };
  assert.equal(await fund.tick(CORP), null, "ISK the fund never put there stays");
  assert.deepEqual([wallets[1000], wallets[1001]], [1000, 1000000000]);
  assert.equal(state.transfers.length, 0);
});

test("gives back only what the fund put in, not ISK a player added later", async () => {
  const { fund, wallets, state, repo } = setup({ master: 1000, fund: 0, floor: 0 });
  assert.deepEqual(await fund.tick(CORP), { moved: 500, toFund: true });
  wallets[1001] += 2000; // the CEO keeps their own ISK in the division
  state.list = { items: [], total: 0 };
  assert.deepEqual(await fund.tick(CORP), { moved: 500, toFund: false });
  assert.deepEqual([wallets[1000], wallets[1001]], [1000, 2000]);
  assert.equal(await fund.tick(CORP), null, "the player's 2000 stays");
  assert.equal(repo.rows[`/blueprintFund/${CORP}/held`].amount, 0);
});

test("fund ISK a CEO spent is no longer held, so a later deposit stays", async () => {
  const { fund, wallets, state, repo } = setup({ master: 1000, fund: 0, floor: 0 });
  await fund.tick(CORP); // 500 in
  wallets[1001] -= 300; // a blueprint bought from the division
  state.list = { items: [], total: 0 };
  assert.deepEqual(await fund.tick(CORP), { moved: 200, toFund: false });
  assert.equal(repo.rows[`/blueprintFund/${CORP}/held`].amount, 0);
  wallets[1001] += 300; // the CEO puts their own ISK back
  assert.equal(await fund.tick(CORP), null);
  assert.equal(wallets[1001], 300);
});

test("a kill after the give-back but before held is saved settles held once on restart", async () => {
  const { make, wallets, state, repo } = setup({ master: 1000, fund: 0, floor: 0 });
  await make().tick(CORP); // 500 in, held 500
  state.list = { items: [], total: 0 };
  // The give-back of 500 was made; the process died before held and pending were updated.
  wallets[1001] = 0;
  wallets[1000] = 1000;
  repo.rows[`/blueprintFund/${CORP}/pending`] = { amount: 500, toFund: false, fundBefore: 500, heldBefore: 500 };
  const transfersBefore = state.transfers.length;
  assert.equal(await make().tick(CORP), null);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/held`].amount, 0);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  wallets[1001] = 700; // the CEO's own ISK arrives later
  assert.equal(await make().tick(CORP), null, "not swept");
  assert.equal(state.transfers.length, transfersBefore);
});

test("a restart after a move clears the saved move", async () => {
  const { make, repo } = setup({ master: 400, fund: 300, floor: 400 });
  repo.rows[`/blueprintFund/${CORP}/pending`] = { amount: 300, toFund: true, fundBefore: 0 };
  const fund = make();
  await fund.tick(CORP);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/held`].amount, 300, "the made move counts as held");
});

test("gives nothing back while a blueprint is unpriced, and never moves under 1 ISK", async () => {
  const { fund, wallets, state } = setup({ master: 1000, fund: 500 });
  state.list = { items: [{ blueprintTypeID: 1600, name: "Hull Blueprint", price: 200 }, { blueprintTypeID: 1700, name: "Gun Blueprint", price: null }], total: 200, unpriced: 1 };
  assert.equal(await fund.tick(CORP), null);
  assert.deepEqual([wallets[1000], wallets[1001]], [1000, 500]);
  wallets[1001] = 200.7;
  state.list = { items: [{ blueprintTypeID: 1600, name: "Hull Blueprint", price: 200 }], total: 200 };
  assert.equal(await fund.tick(CORP), null);
  assert.equal(state.transfers.length, 0);
});

const HOUR = 60 * 60 * 1000;
const M = 1000000;
const bigList = { items: [{ blueprintTypeID: 1500, name: "Big Blueprint", price: 1000 * M, goals: [] }], total: 1000 * M };

function memoryRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : {} }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
}

test("interim reserve: one tick moves 10% of what is above 50 M, then waits an hour", async () => {
  const { fund, wallets, state } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  assert.deepEqual(await fund.tick(CORP), { moved: 15 * M, toFund: true });
  assert.deepEqual([wallets[1000], wallets[1001]], [185 * M, 15 * M]);
  state.now += 30 * 60 * 1000;
  assert.equal(await fund.tick(CORP), null, "within the hour");
  state.now += 30 * 60 * 1000;
  assert.deepEqual(await fund.tick(CORP), { moved: 13.5 * M, toFund: true }, "an hour later");
});

test("interim reserve: nothing moves at or under the reserve; a floor above 0 replaces 50 M", async () => {
  const a = setup({ master: 50 * M, floor: 0, list: bigList, realLimits: true });
  assert.equal(await a.fund.tick(CORP), null);
  const b = setup({ master: 200 * M, floor: 300 * M, list: bigList, realLimits: true });
  assert.equal(await b.fund.tick(CORP), null);
  assert.equal(b.state.transfers.length, 0);
  const c = setup({ master: 200 * M, floor: 100 * M, list: bigList, realLimits: true });
  assert.deepEqual(await c.fund.tick(CORP), { moved: 10 * M, toFund: true });
});

test("interim reserve: the last-fill time survives a reload", async () => {
  const { make, state, repo } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  await make().tick(CORP);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`].atMs, state.now);
  state.now += 10 * 60 * 1000;
  assert.equal(await make().tick(CORP), null, "a fresh instance still waits");
  state.now += HOUR;
  assert.ok(await make().tick(CORP));
});

test("interim reserve: a restart that finds a made fill keeps its time", async () => {
  const { make, state, repo, wallets } = setup({ master: 185 * M, fund: 15 * M, floor: 0, list: bigList, realLimits: true });
  const filledAt = state.now;
  repo.rows[`/blueprintFund/${CORP}/pending`] = { amount: 15 * M, toFund: true, fundBefore: 0, atMs: filledAt };
  repo.rows[`/blueprintFund/${CORP}/fill`] = { atMs: filledAt }; // saved before the transfer
  state.now += 5 * 60 * 1000;
  assert.equal(await make().tick(CORP), null, "still inside the hour");
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`].atMs, filledAt);
  assert.equal(wallets[1001], 15 * M);
});

test("interim reserve: two corps keep separate timers and balances", async () => {
  const OTHER = 98000002;
  const masters = { [CORP]: 200 * M, [OTHER]: 100 * M };
  const transfers = [];
  const fund = createBlueprintFund({
    getCorporationRecord: (id) => ({ corporationID: id, ceoID: CEO }),
    corpWallet: {
      getBalance: (corp, key) => (key === 1000 ? masters[corp] : 0),
      transfer: async (corp, from, to, amount) => { transfers.push([corp, amount]); return { success: true }; },
    },
    floorOf: () => 0,
    blueprintsToBuy: () => bigList,
    repo: memoryRepo(),
    now: () => 1700000000000,
  });
  assert.deepEqual(await fund.tick(CORP), { moved: 15 * M, toFund: true });
  assert.deepEqual(await fund.tick(OTHER), { moved: 5 * M, toFund: true }, "its own balance and timer");
  assert.equal(await fund.tick(CORP), null);
  assert.equal(await fund.tick(OTHER), null);
  assert.deepEqual(transfers, [[CORP, 15 * M], [OTHER, 5 * M]]);
});

test("interim reserve: two players in one corp share the corp's timer; a player who changes corp meets the new corp's own", async () => {
  // The fund is per corp, and the corp is read at the moment of the pass, never remembered per player.
  const CORP_B = 98000002;
  const membership = { 101: CORP, 102: CORP };
  const masters = { [CORP]: 200 * M, [CORP_B]: 100 * M };
  const transfers = [];
  const fund = createBlueprintFund({
    getCorporationRecord: (id) => ({ corporationID: id, ceoID: CEO }),
    corpWallet: {
      getBalance: (corp, key) => (key === 1000 ? masters[corp] : 0),
      transfer: async (corp, from, to, amount) => { transfers.push([corp, amount]); return { success: true }; },
    },
    floorOf: () => 0,
    blueprintsToBuy: () => bigList,
    repo: memoryRepo(),
    now: () => 1700000000000,
  });
  const passFor = (player) => fund.tick(membership[player]);
  assert.deepEqual(await passFor(101), { moved: 15 * M, toFund: true });
  assert.equal(await passFor(102), null, "the other player's pass sees the same timer");
  membership[102] = CORP_B; // player 102 changes corp
  assert.deepEqual(await passFor(102), { moved: 5 * M, toFund: true }, "the new corp has its own timer and balance");
  assert.equal(await passFor(101), null, "player 101's corp is unchanged");
  assert.deepEqual(transfers, [[CORP, 15 * M], [CORP_B, 5 * M]]);
});

test("interim reserve: a refused transfer leaves the timer as it was and the next pass retries", async () => {
  const { fund, state, repo } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  state.refuse = "NO";
  assert.equal(await fund.tick(CORP), null);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`], undefined, "no timer left behind");
  state.refuse = null;
  assert.deepEqual(await fund.tick(CORP), { moved: 15 * M, toFund: true }, "retried at once");
  // And a refusal after an earlier fill puts that fill's time back.
  const filledAt = state.now;
  state.now += HOUR;
  state.refuse = "NO";
  assert.equal(await fund.tick(CORP), null);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`].atMs, filledAt);
});

test("interim reserve: a fill saves its time before the transfer, and an unsaved time stops the fill", async () => {
  const { fund, state, repo } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  let atTransfer = null;
  const write = repo.write;
  repo.write = (table, path, value) => (path.endsWith("/fill") && value ? { success: false } : write(table, path, value));
  assert.equal(await fund.tick(CORP), null, "the time did not save: nothing moves");
  assert.equal(state.transfers.length, 0);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  repo.write = (table, path, value) => { if (path.endsWith("/fill")) atTransfer = state.transfers.length; return write(table, path, value); };
  await fund.tick(CORP);
  assert.equal(atTransfer, 0, "saved before the transfer");
});

test("interim reserve: a pending fill that was not made keeps its time, so the fund waits out the hour", async () => {
  const { make, state, repo, wallets } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  repo.rows[`/blueprintFund/${CORP}/pending`] = { amount: 15 * M, toFund: true, fundBefore: 0, atMs: state.now, fillBefore: null };
  repo.rows[`/blueprintFund/${CORP}/fill`] = { atMs: state.now };
  state.now += 60 * 1000;
  assert.equal(await make().tick(CORP), null, "a crash costs at most one hour of pacing");
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  state.now += HOUR;
  assert.deepEqual(await make().tick(CORP), { moved: 15 * M, toFund: true });
  assert.equal(wallets[1001], 15 * M);
});

test("interim reserve: a give-back leaves the timer alone", async () => {
  const { fund, state, repo } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  await fund.tick(CORP);
  const filledAt = state.now;
  state.now += 10 * 60 * 1000;
  state.list = { items: [], total: 0 };
  assert.deepEqual(await fund.tick(CORP), { moved: 15 * M, toFund: false });
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`].atMs, filledAt);
});

test("interim reserve: a clock behind the last fill does not stall the fund", async () => {
  const { fund, state } = setup({ master: 200 * M, floor: 0, list: bigList, realLimits: true });
  await fund.tick(CORP);
  state.now -= 5 * HOUR;
  assert.ok(await fund.tick(CORP));
});
