"use strict";

// R31 money blocker (G1-B10 log 840-846): the wallet authority process can COMMIT a corp wallet command and then answer an
// error (receipt flush timed out after 5 s). An ambiguous answer is NOT "not made": the callers keep their pending state and the
// balance decides on a later pass; nothing is undone or repeated. Rows RED on 0f3814250.
//   BF1 fill: error thrown, batch commits later -> exactly one move, held == fund balance, no early re-fill
//   BF2 fill: error thrown, nothing ever commits -> pending kept inside the grace (no second transfer), cleared after it, fill time kept
//   BF3 give-back: error answered (no throw), commits later -> held lowered once, ledger == balance
//   BF4 a definite refusal still clears pending and puts the fill time back (guard)
//   RT1 reprocessTax.reverse: an uncertain/no-answer corp credit is not undone (the member's ISK is not given back); retried under the key it lands once
//   RT2 a definite refusal still undoes the member debit (guard)
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBlueprintFund } = require("../src/_secondary/playerCorporations/jobs/blueprintFund");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");

const CORP = 98000001, CEO = 1, M = 1_000_000, HOUR = 3_600_000;
const list = { items: [{ blueprintTypeID: 1500, name: "Plate Blueprint", price: 100 * M, goals: [] }], total: 100 * M };

function setup({ master = 500 * M, fund = 0 } = {}) {
  const wallets = { 1000: master, 1001: fund };
  const state = { now: 10 * HOUR, list, transfers: [], mode: "ok", landed: [] };
  const rows = {};
  const repo = {
    rows,
    read: (table, path) => ({ success: true, data: rows[path] ? JSON.parse(JSON.stringify(rows[path])) : {} }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
  const apply = (from, to, amount) => { wallets[from] -= amount; wallets[to] += amount; state.landed.push(amount); };
  const fundApi = createBlueprintFund({
    getCorporationRecord: id => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    corpWallet: {
      getBalance: (corp, key) => wallets[key] || 0,
      transfer: async (corp, from, to, amount) => {
        state.transfers.push([from, to, amount]);
        // "later": the batch commits (the wallet process) but the caller is told an error
        if (state.mode === "throw-commits") { apply(from, to, amount); throw new Error("FLUSH_ERROR"); }
        if (state.mode === "throw-lost") throw new Error("FLUSH_ERROR");
        if (state.mode === "answer-commits") { apply(from, to, amount); return { success: false, errorMsg: "FLUSH_ERROR", busy: true, timedOut: true }; }
        if (state.mode === "refuse") return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
        apply(from, to, amount); return { success: true };
      },
    },
    floorOf: () => 0, blueprintsToBuy: () => state.list, repo, now: () => state.now,
    defaultReserve: 0, fillShare: 1, fillIntervalMs: HOUR,
  });
  return { fund: fundApi, wallets, state, repo };
}
const heldOf = repo => (repo.rows[`/blueprintFund/${CORP}/held`] || {}).amount || 0;

test("BF1: a fill answered with a thrown error that the wallet process still committed moves exactly once, held == fund balance", async () => {
  const { fund, wallets, state, repo } = setup();
  state.mode = "throw-commits";
  assert.equal(await fund.tick(CORP), null);
  assert.equal(wallets[1001], 100 * M, "the batch committed");
  assert.ok(repo.rows[`/blueprintFund/${CORP}/pending`], "pending is kept, not cleared as 'not made'");
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`].atMs, state.now, "the fill time is kept, not put back");
  state.mode = "ok"; state.now += 60_000;       // next pass
  await fund.tick(CORP);
  assert.equal(heldOf(repo), 100 * M, "held counts the move that landed");
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  state.now += 2 * HOUR; await fund.tick(CORP);
  assert.equal(state.transfers.length, 1, "no second transfer: nothing was repeated");
  assert.equal(wallets[1001], heldOf(repo), "ledger == balance");
});

test("BF2: an unsure fill that never lands keeps pending inside the grace (no second transfer) and the fill time after it", async () => {
  const { fund, wallets, state, repo } = setup();
  state.mode = "throw-lost";
  assert.equal(await fund.tick(CORP), null);
  state.mode = "ok"; state.now += 30_000;
  assert.equal(await fund.tick(CORP), null, "inside the grace the pass waits");
  assert.equal(state.transfers.length, 1, "no second transfer while the first may still land");
  assert.ok(repo.rows[`/blueprintFund/${CORP}/pending`]);
  state.now += 200_000;                           // past the grace, inside the hour
  await fund.tick(CORP);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined, "judged not made after the grace");
  assert.equal(state.transfers.length, 1, "the hourly pacing still holds");
  assert.equal(wallets[1001], 0);
  assert.equal(heldOf(repo), 0);
});

test("BF3: an unsure give-back answered as busy/timed out (no throw) that committed lowers held once", async () => {
  const { fund, wallets, state, repo } = setup();
  await fund.tick(CORP);                           // fills 100 M, held 100 M
  assert.equal(heldOf(repo), 100 * M);
  state.list = { items: [], total: 0 };
  state.mode = "answer-commits";
  assert.equal(await fund.tick(CORP), null);
  assert.equal(wallets[1001], 0);
  state.mode = "ok"; state.now += 60_000;
  await fund.tick(CORP);
  assert.equal(heldOf(repo), 0, "held lowered by the move that landed");
  assert.equal(state.transfers.length, 2, "no repeated give-back");
  assert.equal(wallets[1000], 500 * M, "ledger == balance");
});

test("BF4 (guard): a definite refusal clears pending and puts the fill time back", async () => {
  const { fund, state, repo } = setup();
  state.mode = "refuse";
  assert.equal(await fund.tick(CORP), null);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/pending`], undefined);
  assert.equal(repo.rows[`/blueprintFund/${CORP}/fill`], undefined);
  state.mode = "ok";
  assert.deepEqual(await fund.tick(CORP), { moved: 100 * M, toFund: true }, "retried at once");
});

function taxSetup() {
  const corp = { balance: 0, credits: new Map(), mode: "ok" };
  const member = { balance: 1000, posts: new Map() };
  const wallets = { post: ({ key, amount }) => {
    if (member.posts.has(key)) return { success: true, duplicate: true };
    if (member.balance + amount < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
    member.balance += amount; member.posts.set(key, amount); return { success: true };
  } };
  const corpWallet = { adjust: async (corpID, key, delta, options, metadata) => {
    if (corp.credits.has(metadata.commandID)) return { success: true, duplicate: true };
    if (corp.mode === "uncertain") { corp.balance += delta; corp.credits.set(metadata.commandID, delta); return { success: false, uncertain: true, errorMsg: "FLUSH_ERROR" }; }
    if (corp.mode === "refuse") return { success: false, errorMsg: "WALLET_LIMIT" };
    corp.balance += delta; corp.credits.set(metadata.commandID, delta); return { success: true };
  } };
  return { corp, member, tax: createReprocessTax({ corpWallet, wallets, walletLayout: null }) };
}

test("RT1: reverse() with an uncertain corp credit does not undo the member debit; the retry lands the credit once", async () => {
  const { corp, member, tax } = taxSetup();
  corp.mode = "uncertain";
  const first = await tax.reverse({ corporationID: CORP, memberID: 9, key: "job-1", amount: 100 });
  assert.equal(first.success, false);
  assert.equal(first.retry, true);
  assert.equal(member.balance, 900, "the member is NOT given the ISK back (the corp also got it)");
  assert.equal(member.posts.has("job-1:reverse-undo"), false);
  corp.mode = "ok";
  const second = await tax.reverse({ corporationID: CORP, memberID: 9, key: "job-1", amount: 100 });
  assert.equal(second.success, true);
  assert.equal(corp.balance, 100, "the corp credit exists once");
  assert.equal(member.balance, 900);
});

test("RT2 (guard): a definite refusal still gives the member's ISK back", async () => {
  const { corp, member, tax } = taxSetup();
  corp.mode = "refuse";
  const result = await tax.reverse({ corporationID: CORP, memberID: 9, key: "job-2", amount: 100 });
  assert.equal(result.success, false);
  assert.equal(member.balance, 1000, "undone");
  assert.equal(corp.balance, 0);
});
