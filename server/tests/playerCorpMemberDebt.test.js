"use strict";

require("./helpers/testEnv")();

// Member debt (corp economy step 3a, 2026-11-21; docs/plans/corp-economy.md
// E6-E12): members buy their kits from the wallet first, the rest on loan; every
// corp payment repays the debt; the corp side collects what the wallets owe it
// (lib/lu/playerCorpWallet, lib/lu/playerCorpPurchases).

const test = require("node:test");
const assert = require("node:assert/strict");

const { DEBT_CAP, MAX_PENDING, createMemberWallets } = require("../src/_secondary/playerCorporations/playerCorpWallet");
const { createMemberPurchases, debtView, kitLines, lossOf } = require("../src/_secondary/playerCorporations/playerCorpPurchases");

const CORP = 98000001;
const OTHER_CORP = 98000002;
const MEMBER = 2129000110;
const OTHER_MEMBER = 2129000111;
const DAY = 24 * 60 * 60 * 1000;
const M = 1_000_000;

function fakeStore(members = []) {
  const wallets = new Map();
  const rows = new Map(members.map((row) => [row.characterID, row]));
  let writes = 0;
  let failNext = 0;
  return {
    wallets,
    rows,
    get writes() {
      return writes;
    },
    failWrites(count) {
      failNext = count;
    },
    getWallet: (id) => (wallets.has(id) ? JSON.parse(JSON.stringify(wallets.get(id))) : null),
    saveWallet: (row) => {
      if (failNext > 0) {
        failNext -= 1;
        return { success: false, errorMsg: "WRITE_FAILED" };
      }
      writes += 1;
      wallets.set(row.characterID, JSON.parse(JSON.stringify(row)));
      return { success: true };
    },
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    listMembers: ({ corporationID } = {}) => [...rows.values()].filter((row) => !corporationID || row.corporationID === corporationID)
      .map((row) => JSON.parse(JSON.stringify(row))),
  };
}

const active = (characterID, corporationID = CORP) => ({ characterID, corporationID, state: "active" });

function corpWalletFake() {
  const corp = { balance: 0, adjusts: [], seen: new Map(), fail: 0, throwNext: 0 };
  corp.wallet = {
    adjust: async (corporationID, division, delta, options, metadata) => {
      corp.adjusts.push({ corporationID, division, delta, options, metadata });
      if (corp.throwNext > 0) {
        corp.throwNext -= 1;
        throw new Error("wallet down");
      }
      if (corp.fail > 0) {
        corp.fail -= 1;
        return { success: false, errorMsg: corp.failWith || "WALLET_BUSY", ...(corp.failExtra || {}) };
      }
      if (corp.seen.has(metadata.commandID)) return { success: true, duplicate: true, data: { delta: corp.seen.get(metadata.commandID) } };
      corp.seen.set(metadata.commandID, delta);
      corp.balance += delta;
      return { success: true, data: { delta } };
    },
  };
  return corp;
}

function setup({ members = [active(MEMBER), active(OTHER_MEMBER)], nowMs = 100 * DAY } = {}) {
  const store = fakeStore(members);
  const clock = { nowMs };
  const now = () => clock.nowMs;
  const deferred = [];
  const wallets = createMemberWallets({ store, now, defer: (fn) => deferred.push(fn) });
  const corp = corpWalletFake();
  const timers = [];
  const purchases = createMemberPurchases({
    store, wallets, corpWallet: corp.wallet, now,
    prices: { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * M, 0), unpriced: 0 }) },
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  wallets.setCollector((characterID) => purchases.collect(characterID));
  const fund = (characterID, amount) => store.saveWallet({ ...(store.getWallet(characterID) || {}), characterID, balance: amount, journal: [] });
  const runDeferred = async () => {
    while (deferred.length) await deferred.shift()();
  };
  return { store, wallets, corp, purchases, fund, deferred, runDeferred, timers, clock };
}

const buy = (wallets, request) => wallets.buy({ characterID: MEMBER, corporationID: CORP, what: "Vexor kit", kind: "upgrade", ...request });

test("a purchase takes what the wallet can spend, the rest is a loan; balance, debt and pending in one write", () => {
  const { store, wallets, fund } = setup();
  fund(MEMBER, 4 * M);
  const before = store.writes;
  const bought = buy(wallets, { key: "buy:kit:1", price: 12_300_000, spendable: 4 * M });
  assert.equal(bought.success, true);
  assert.equal(store.writes - before, 1, "one row write");
  assert.deepEqual({ paid: bought.data.entry.paid, loan: bought.data.entry.loan, writtenOff: bought.data.entry.writtenOff }, { paid: 4 * M, loan: 8_300_000, writtenOff: 0 });
  const row = store.getWallet(MEMBER);
  assert.equal(row.balance, 0);
  assert.equal(row.debt.owed, 8_300_000);
  assert.deepEqual(row.debt.pending.map((entry) => [entry.key, entry.amount, entry.kind]), [["buy:kit:1:buy", 4 * M, "buy"]]);
  assert.equal(row.journal.at(-1).amount, -4 * M);
});

test("spendable 0 puts the whole price on loan; the wallet never goes below 0", () => {
  const { store, wallets, fund } = setup();
  fund(MEMBER, 2 * M);
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  assert.equal(store.getWallet(MEMBER).balance, 2 * M, "the balance is untouched");
  assert.equal(store.getWallet(MEMBER).debt.owed, 5 * M);
  // Asked to spend more than it holds: it pays what it holds.
  buy(wallets, { key: "k2", price: 5 * M, spendable: 99 * M });
  assert.equal(store.getWallet(MEMBER).balance, 0);
  assert.equal(store.getWallet(MEMBER).debt.owed, 8 * M);
});

test("the debt cap: a loan past 1 bil ISK is written off, neither cost nor income", () => {
  const { store, wallets } = setup();
  buy(wallets, { key: "k1", price: DEBT_CAP - 100 * M, spendable: 0 });
  const over = buy(wallets, { key: "k2", price: 300 * M, spendable: 0 });
  assert.equal(over.data.entry.loan, 100 * M);
  assert.equal(over.data.entry.writtenOff, 200 * M);
  const debt = store.getWallet(MEMBER).debt;
  assert.equal(debt.owed, DEBT_CAP);
  assert.equal(debt.writtenOff, 200 * M);
  assert.equal(debt.pending.length, 0, "nothing paid, nothing owed to the corp wallet");
});

test("a purchase key is charged once, also after a refused write", () => {
  const { store, wallets, fund } = setup();
  fund(MEMBER, 10 * M);
  store.failWrites(1);
  assert.equal(buy(wallets, { key: "k1", price: 3 * M, spendable: 10 * M }).success, false);
  assert.equal(store.getWallet(MEMBER).balance, 10 * M, "a refused write moved nothing");
  assert.equal(buy(wallets, { key: "k1", price: 3 * M, spendable: 10 * M }).data.duplicate, false);
  const again = buy(wallets, { key: "k1", price: 3 * M, spendable: 10 * M });
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.entry.paid, 3 * M);
  assert.equal(store.getWallet(MEMBER).balance, 7 * M);
  // A purchase of 0 (unpriced) is remembered as well.
  assert.equal(buy(wallets, { key: "k0", price: 0, spendable: 10 * M, unpriced: 2 }).data.entry.unpriced, 2);
  assert.equal(buy(wallets, { key: "k0", price: 0, spendable: 10 * M }).data.duplicate, true);
});

test("a corp payment repays all of the debt it can from the credit, never from the balance held", () => {
  const { store, wallets, fund } = setup();
  fund(MEMBER, 1 * M);
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  const wage = wallets.post({ characterID: MEMBER, key: "job:1:wage", amount: 2 * M, reason: "Wage", repay: true, corporationID: CORP });
  assert.equal(wage.data.repaid, 2 * M);
  assert.equal(wage.data.entry.repaid, 2 * M);
  assert.equal(wage.data.entry.debtAfter, 3 * M);
  assert.equal(store.getWallet(MEMBER).balance, 1 * M, "the balance held stays");
  const bigger = wallets.post({ characterID: MEMBER, key: "job:2:wage", amount: 5 * M, repay: true, corporationID: CORP });
  assert.equal(bigger.data.repaid, 3 * M);
  assert.equal(store.getWallet(MEMBER).balance, 3 * M, "the rest of the credit is the member's");
  assert.equal(store.getWallet(MEMBER).debt.owed, 0);
  // A retry answers with the first credit's repaid.
  const retry = wallets.post({ characterID: MEMBER, key: "job:1:wage", amount: 2 * M, repay: true, corporationID: CORP });
  assert.equal(retry.data.duplicate, true);
  assert.equal(retry.data.repaid, 2 * M);
  assert.deepEqual(store.getWallet(MEMBER).debt.pending.map((entry) => [entry.key, entry.amount]),
    [["job:1:wage:repay", 2 * M], ["job:2:wage:repay", 3 * M]]);
});

test("a credit without repay is as before: the debt and its pending stay", () => {
  const { store, wallets } = setup();
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  const bounty = wallets.post({ characterID: MEMBER, key: "bounty:1", amount: 2 * M, reason: "Bounty" });
  assert.deepEqual(Object.keys(bounty.data).sort(), ["balance", "duplicate", "entry"]);
  assert.deepEqual(Object.keys(bounty.data.entry).sort(), ["amount", "atMs", "balanceAfter", "key", "reason"]);
  const row = store.getWallet(MEMBER);
  assert.equal(row.balance, 2 * M);
  assert.equal(row.debt.owed, 5 * M, "the debt is kept on a plain credit's write");
  // A debit still never goes below 0.
  assert.equal(wallets.post({ characterID: MEMBER, key: "d1", amount: -3 * M }).errorMsg, "PLAYER_CORP_WALLET_INSUFFICIENT");
});

test("another corp's debt is not repaid, and a purchase for another corp starts a fresh debt", () => {
  const { store, wallets } = setup();
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  const foreign = wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: OTHER_CORP });
  assert.equal(foreign.data.repaid, 0);
  assert.equal(store.getWallet(MEMBER).balance, 2 * M);
  wallets.buy({ characterID: MEMBER, corporationID: OTHER_CORP, key: "k2", price: 1 * M, spendable: 0 });
  const debt = store.getWallet(MEMBER).debt;
  assert.equal(debt.corporationID, OTHER_CORP);
  assert.equal(debt.owed, 1 * M);
  assert.equal(debtView(wallets.debtOf(MEMBER), CORP).owed, 0, "the old corp sees no debt");
  assert.equal(buy(wallets, { key: "k1", price: 5 * M, spendable: 0 }).data.duplicate, true, "keys are never forgotten");
});

test("repaid in 7 days counts only repayments to the debt's current corp", () => {
  const { wallets } = setup();
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  assert.equal(wallets.debtOf(MEMBER).repaid7d, 2 * M);
  // The member changes corp and buys there: a fresh debt with that corp.
  wallets.buy({ characterID: MEMBER, corporationID: OTHER_CORP, key: "k2", price: 4 * M, spendable: 0 });
  assert.equal(wallets.debtOf(MEMBER).repaid7d, 0, "the old corp's repayments are not this debt's");
  wallets.post({ characterID: MEMBER, key: "w2", amount: 1 * M, repay: true, corporationID: OTHER_CORP });
  wallets.post({ characterID: MEMBER, key: "w3", amount: 1 * M, repay: true, corporationID: CORP });
  assert.equal(wallets.debtOf(MEMBER).repaid7d, 1 * M);
  assert.equal(debtView(wallets.debtOf(MEMBER), OTHER_CORP).repaid7d, 1 * M);
  assert.equal(debtView(wallets.debtOf(MEMBER), CORP).repaid7d, 0);
});

test("collect: one batch into the master wallet, once", async () => {
  const { store, wallets, corp, fund, runDeferred, deferred } = setup();
  fund(MEMBER, 4 * M);
  buy(wallets, { key: "k1", price: 12 * M, spendable: 4 * M });
  wallets.post({ characterID: MEMBER, key: "job:1:wage", amount: 1 * M, repay: true, corporationID: CORP });
  assert.equal(deferred.length, 2, "each write that owes the corp asks for a collect");
  await runDeferred();
  assert.equal(corp.adjusts.length, 1, "the second collect finds nothing left");
  const credit = corp.adjusts[0];
  assert.deepEqual([credit.corporationID, credit.division, credit.delta], [CORP, 1000, 5 * M]);
  assert.equal(credit.metadata.commandID, `memberpay:${MEMBER}:k1:buy:2`);
  assert.equal(credit.metadata.source, "player-corp-member-pay");
  assert.equal(corp.balance, 5 * M);
  const debt = store.getWallet(MEMBER).debt;
  assert.deepEqual([debt.pending.length, debt.collecting], [0, null]);
});

test("collect after a crash replays the pinned batch key, so the corp counts it once", async () => {
  const { store, wallets, corp, purchases } = setup();
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  // The corp wallet takes the credit, then the process dies before the batch is cleared.
  const pinned = wallets.pinBatch(MEMBER).data.batch;
  await corp.wallet.adjust(CORP, 1000, pinned.amount, {}, { commandID: pinned.batchKey });
  // A repayment after the pin is not part of the pinned batch.
  wallets.post({ characterID: MEMBER, key: "w2", amount: 1 * M, repay: true, corporationID: CORP });
  await purchases.collect(MEMBER);
  assert.equal(corp.balance, 3 * M, "2 M once, then 1 M");
  assert.equal(corp.adjusts.filter((entry) => entry.metadata.commandID === pinned.batchKey).length, 2, "replayed under the same key");
  assert.equal(store.getWallet(MEMBER).debt.collecting, null);
});

// 2026-11-21: the command ID alone dedupes (the live server's wallet authority
// runs in process mode); an idempotency key would leave a lasting receipt.
test("collect credits under the batch key as the command ID alone: a replay after a failed clear counts once", async () => {
  const { store, wallets, corp, purchases, timers } = setup();
  const receipts = new Map();
  let failSettle = true;
  corp.wallet.adjust = async (corporationID, division, delta, options, metadata) => {
    corp.adjusts.push({ corporationID, division, delta, options, metadata });
    const key = metadata && metadata.commandID;
    if (key && receipts.has(key)) return { success: true, duplicate: true, data: { delta: receipts.get(key) } };
    if (key) receipts.set(key, delta);
    corp.balance += delta;
    // The credit lands, then the write clearing the batch fails.
    if (failSettle) store.failWrites(1);
    failSettle = false;
    return { success: true, data: { delta } };
  };
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  assert.equal((await purchases.collect(MEMBER)).errorMsg, "PLAYER_CORP_MEMBER_PAY_NOT_SETTLED");
  assert.equal(timers.length, 1, "a retry is set");
  assert.ok(store.getWallet(MEMBER).debt.collecting, "the batch stays pinned");
  await purchases.collect(MEMBER);
  assert.equal(corp.adjusts.length, 2, "the batch still pinned was credited again");
  assert.equal(corp.adjusts[0].metadata.commandID, `memberpay:${MEMBER}:w1:repay:1`);
  assert.equal("idempotencyKey" in corp.adjusts[0].options, false, "no lasting receipt on the corp wallet row");
  assert.deepEqual(corp.adjusts[0].options, corp.adjusts[1].options, "the same fingerprint");
  assert.equal(corp.balance, 2 * M, "credited once");
  assert.equal(store.getWallet(MEMBER).debt.collecting, null);
});

test("collect: a throwing or refusing corp wallet keeps the batch for a retry; a missing corp drops it", async () => {
  const { store, wallets, corp, purchases, timers } = setup();
  wallets.post({ characterID: MEMBER, key: "w0", amount: 1, reason: "seed" });
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  corp.throwNext = 1;
  assert.equal((await purchases.collect(MEMBER)).success, false);
  const key = store.getWallet(MEMBER).debt.parked[0].batchKey;
  assert.equal(store.getWallet(MEMBER).debt.collecting, null, "parked under its key");
  assert.equal(timers.length, 1, "a retry is set");
  corp.fail = 1;
  assert.equal((await purchases.collect(MEMBER)).success, false);
  assert.deepEqual(store.getWallet(MEMBER).debt.parked.map((batch) => batch.batchKey), [key], "the same batch stays kept");
  assert.equal(corp.adjusts.at(-1).metadata.commandID, key, "replayed under its key");
  await timers[0].fn();
  assert.equal(corp.balance, 2 * M);
  // A corp that is gone: the batch is dropped, nothing recorded.
  wallets.post({ characterID: MEMBER, key: "w2", amount: 1 * M, repay: true, corporationID: CORP });
  corp.fail = 1;
  corp.failWith = "CORPORATION_NOT_FOUND";
  assert.equal((await purchases.collect(MEMBER)).success, true);
  assert.equal(store.getWallet(MEMBER).debt.collecting, null);
  assert.equal(corp.balance, 2 * M, "nothing credited to a corp that is gone");
});

test("owed ISK is never lost: pending past its limit folds, and a failed pin is reported and tried again", async () => {
  const { store, wallets, corp, purchases, timers } = setup();
  const warnings = [];
  const logged = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {}, log: { warn: (line) => warnings.push(line) } });
  buy(logged, { key: "k0", price: 2000 * M, spendable: 0 });
  // More repayments than MAX_PENDING while nothing is collected.
  for (let index = 0; index < MAX_PENDING + 5; index += 1) {
    logged.post({ characterID: MEMBER, key: `w${index}`, amount: 1000, repay: true, corporationID: CORP });
  }
  const pending = store.getWallet(MEMBER).debt.pending;
  assert.equal(pending.length, MAX_PENDING);
  assert.equal(pending.reduce((sum, entry) => sum + entry.amount, 0), (MAX_PENDING + 5) * 1000, "every repayment is still owed to the corp");
  assert.equal(pending[0].folded, 6);
  assert.ok(warnings.length > 0 && /not yet collected/.test(warnings[0]));
  // The pin's write fails: nothing moves, the failure is reported, a retry is set.
  store.failWrites(1);
  const failed = await purchases.collect(MEMBER);
  assert.equal(failed.success, false);
  assert.equal(corp.adjusts.length, 0);
  assert.equal(timers.length, 1);
  await purchases.collect(MEMBER);
  assert.equal(corp.balance, (MAX_PENDING + 5) * 1000);
  assert.equal(wallets.debtOf(MEMBER).pending.length, 0);
});

test("past the pending limit the oldest two of one corp fold anywhere in the list; with none of one corp all are kept", () => {
  const { store } = setup();
  const warnings = [];
  const logged = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {}, log: { warn: (line) => warnings.push(line) } });
  // The oldest entry's corp has no other entry; the rest alternate between two
  // corps, so the fold is the oldest pair further on.
  const pending = [{ key: "lone", amount: 7, kind: "repay", corporationID: 98000099, atMs: 1 }];
  for (let index = 1; index < MAX_PENDING; index += 1) {
    pending.push({ key: `p${index}`, amount: 1, kind: "repay", corporationID: index % 2 ? CORP : OTHER_CORP, atMs: index });
  }
  store.saveWallet({ characterID: MEMBER, balance: 0, journal: [], debt: { corporationID: CORP, owed: 10 * M, pending } });
  logged.post({ characterID: MEMBER, key: "w", amount: 3, repay: true, corporationID: CORP });
  const after = store.getWallet(MEMBER).debt.pending;
  assert.equal(after.length, MAX_PENDING);
  assert.deepEqual([after[0].key, after[0].amount], ["lone", 7], "the corp with one entry keeps it as it is");
  assert.deepEqual([after[1].key, after[1].amount, after[1].folded], ["p1", 2, 2], "p1 took in p3, the next of its corp");
  assert.equal(after.some((entry) => entry.key === "p3"), false);
  assert.equal(after.reduce((sum, entry) => sum + entry.amount, 0), 7 + (MAX_PENDING - 1) + 3, "nothing owed is lost");
  assert.match(warnings.at(-1), /oldest two of one corp folded/);
  // Every entry of a different corp: none fold, the list grows, nothing is dropped.
  const distinct = Array.from({ length: MAX_PENDING }, (_, index) => ({ key: `d${index}`, amount: 1, kind: "repay", corporationID: 97000000 + index, atMs: index }));
  store.saveWallet({ characterID: MEMBER, balance: 0, journal: [], debt: { corporationID: CORP, owed: 10 * M, pending: distinct } });
  logged.post({ characterID: MEMBER, key: "w2", amount: 2, repay: true, corporationID: CORP });
  const kept = store.getWallet(MEMBER).debt.pending;
  assert.equal(kept.length, MAX_PENDING + 1);
  assert.equal(kept.reduce((sum, entry) => sum + entry.amount, 0), MAX_PENDING + 2);
  assert.match(warnings.at(-1), /no two of one corp to fold, all kept/);
});

// LU: the wallet authority replays a command ID's first answer, refusals too, so a refused batch keeps its
// key but is credited again under attemptCommandID(batchKey, attempt).
test("one corp's refused credit never blocks another corp's: its batch is parked under its key and tried again under a new command ID", async () => {
  const { store, wallets, corp, purchases, timers } = setup();
  // A debt to the old corp, then the member changes corp and repays the new one too.
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 1 * M, repay: true, corporationID: CORP });
  wallets.buy({ characterID: MEMBER, corporationID: OTHER_CORP, key: "k2", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w2", amount: 2 * M, repay: true, corporationID: OTHER_CORP });
  const adjust = corp.wallet.adjust;
  corp.wallet.adjust = async (corporationID, ...rest) => {
    if (corporationID !== CORP) return adjust(corporationID, ...rest);
    corp.adjusts.push({ corporationID, metadata: rest[3] });
    return { success: false, errorMsg: "WALLET_BUSY" };
  };
  const first = await purchases.collect(MEMBER);
  assert.equal(first.success, false, "the refused corp is reported");
  assert.equal(corp.balance, 2 * M, "the other corp is collected");
  const parked = store.getWallet(MEMBER).debt.parked;
  assert.deepEqual(parked.map((batch) => [batch.corporationID, batch.amount]), [[CORP, 1 * M]]);
  assert.equal(timers.length, 1, "a retry is set");
  assert.equal(corp.adjusts.find((entry) => entry.corporationID === CORP).metadata.commandID, parked[0].batchKey, "the first try is the batch key");
  assert.equal(parked[0].attempt, 1);
  // Refused again on the next collect: still parked under the same key, tried under its next ID.
  await purchases.collect(MEMBER);
  assert.deepEqual(store.getWallet(MEMBER).debt.parked.map((batch) => [batch.batchKey, batch.attempt]), [[parked[0].batchKey, 2]]);
  assert.equal(corp.adjusts.at(-1).metadata.commandID, `${parked[0].batchKey}:1`);
  // The corp wallet takes it later, under the third try's ID.
  corp.wallet.adjust = adjust;
  await timers[0].fn();
  assert.equal(corp.balance, 3 * M);
  assert.equal(corp.adjusts.at(-1).metadata.commandID, `${parked[0].batchKey}:2`);
  const debt = store.getWallet(MEMBER).debt;
  assert.deepEqual([debt.parked.length, debt.pending.length, debt.collecting], [0, 0, null]);
});

test("the boot sweep collects every member that owes the corp", async () => {
  const { wallets, corp, purchases } = setup();
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  wallets.post({ characterID: OTHER_MEMBER, key: "x", amount: 1 * M });
  await purchases.sweep();
  assert.equal(corp.balance, 2 * M);
  assert.equal(corp.adjusts.length, 1, "a member that owes nothing is not collected");
});

test("buyKit charges active members of the charging corp only; anyone else is free", () => {
  const { store, wallets, purchases, fund } = setup({ members: [active(MEMBER), { ...active(OTHER_MEMBER), state: "departed" }] });
  fund(MEMBER, 1 * M);
  const order = { kind: "starter", rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", placedAtMs: 5000 };
  const taken = { typeID: 603, contents: [[3001, 2]] };
  const charged = purchases.buyKit({ characterID: MEMBER, corporationID: CORP }, order, taken);
  assert.equal(charged.data.key, `buy:kit:${MEMBER}:5000:starter:combat_1`);
  assert.deepEqual([charged.data.price, charged.data.paid, charged.data.loan], [3 * M, 1 * M, 2 * M]);
  assert.equal(purchases.buyKit({ characterID: MEMBER, corporationID: OTHER_CORP }, order, taken), null, "not its corp");
  assert.equal(purchases.buyKit({ characterID: OTHER_MEMBER, corporationID: CORP }, order, taken), null, "not active");
  // A real player or a My Crew pilot has no member row.
  assert.equal(purchases.buyKit({ characterID: 90000001, corporationID: CORP }, order, taken), null);
  assert.equal(purchases.buyKit({ characterID: 2125000001, corporationID: CORP }, order, taken), null);
  assert.equal(store.getWallet(90000001), null);
  // Retry after a crash between the charge and the hangar row: the same key, no second charge.
  const retry = purchases.buyKit({ characterID: MEMBER, corporationID: CORP }, order, taken);
  assert.equal(retry.data.duplicate, true);
  assert.equal(wallets.debtOf(MEMBER).owed, 2 * M);
  // A refit pays only for what it added.
  const refit = purchases.buyKit({ characterID: MEMBER, corporationID: CORP }, { ...order, kind: "refit", placedAtMs: 6000 },
    { typeID: 603, refit: true, before: [[3001, 2], [210, 80]], contents: [[3001, 1], [3002, 2], [210, 100]] });
  assert.equal(refit.data.price, 22 * M, "2 new modules and 20 more charges");
});

test("buyKit without prices is free, and spendable follows the member ledger", () => {
  const store = fakeStore([active(MEMBER)]);
  const wallets = createMemberWallets({ store });
  const free = createMemberPurchases({ store, wallets });
  assert.equal(free.buyKit({ characterID: MEMBER, corporationID: CORP }, { kind: "starter" }, {}), null);
  assert.equal(free.estimate({ characterID: MEMBER, corporationID: CORP }, { hullTypeID: 603 }), 0);
  store.saveWallet({ characterID: MEMBER, balance: 7 * M, journal: [] });
  let held = null;
  const ledger = { holder: () => held };
  const purchases = createMemberPurchases({ store, wallets, ledger });
  const member = { characterID: MEMBER, corporationID: CORP };
  assert.equal(purchases.spendableOf(member), 7 * M, "holds nothing");
  for (const kind of ["kit", "op"]) {
    held = { kind };
    assert.equal(purchases.spendableOf(member), 7 * M, kind);
  }
  for (const kind of ["salerun", "reprocess", "install", "courier"]) {
    held = { kind };
    assert.equal(purchases.spendableOf(member), 0, kind);
  }
  held = null;
  assert.equal(purchases.roomOf(member), DEBT_CAP + 7 * M);
  // The cap's room reads the balance, whatever the member holds: on a trip it
  // may spend nothing, and the room stays (an order is not dropped and placed again).
  held = { kind: "salerun" };
  assert.equal(purchases.spendableOf(member), 0);
  assert.equal(purchases.roomOf(member), DEBT_CAP + 7 * M);
});

test("estimate prices a rung's whole kit; a refit only what its kit adds", () => {
  const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [typeID, quantity]) => sum + quantity * typeID, 0), unpriced: 0 }) };
  const store = fakeStore([active(MEMBER)]);
  const purchases = createMemberPurchases({ store, wallets: createMemberWallets({ store }), prices });
  const rung = { hullTypeID: 600, modules: [{ typeID: 10, quantity: 2 }], charges: [{ typeID: 1, moduleTypeIDs: [10], quantityPerModule: 5 }], drones: [{ typeID: 20, quantity: 1 }] };
  assert.deepEqual([...kitLines(rung)], [[600, 1], [10, 2], [20, 1], [1, 10]]);
  const member = { characterID: MEMBER, corporationID: CORP };
  assert.equal(purchases.estimate(member, rung), 600 + 20 + 20 + 10);
  const from = { hullTypeID: 600, modules: [{ typeID: 10, quantity: 1 }] };
  assert.equal(purchases.estimate(member, rung, from), 10 + 20 + 10);
  // A refit never counts the hull, with or without the step it is fitted for now.
  assert.equal(purchases.estimate(member, rung, null, true), 20 + 20 + 10);
  assert.equal(purchases.estimate(member, rung, from, true), 10 + 20 + 10);
});

test("a lost hull: the corp's cost only when the corp gave it; SRP when the member brought or bought it", () => {
  assert.deepEqual(lossOf({ source: "issued" }), { corpCost: true, srp: false });
  assert.deepEqual(lossOf({ source: "corp" }), { corpCost: true, srp: false });
  assert.deepEqual(lossOf({ source: "issued", purchase: { key: "k", price: 5 } }), { corpCost: false, srp: true });
  assert.deepEqual(lossOf({ source: "brought" }), { corpCost: false, srp: true });
});

test("the corp total counts its own active members only", () => {
  const { store, wallets, purchases } = setup({ members: [active(MEMBER), active(OTHER_MEMBER), { ...active(2129000112), state: "departed" }] });
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 1 * M, repay: true, corporationID: CORP });
  wallets.buy({ characterID: 2129000112, corporationID: CORP, key: "k3", price: 9 * M, spendable: 0 });
  wallets.buy({ characterID: OTHER_MEMBER, corporationID: CORP, key: "k2", price: DEBT_CAP + 1 * M, spendable: 0 });
  // Member payments: the 1 M repayment; nothing was paid from a wallet.
  assert.deepEqual(purchases.corpTotal(CORP), { owed: 4 * M + DEBT_CAP, members: 2, repaid7d: 1 * M, writtenOff: 1 * M, memberPay7d: 1 * M });
  assert.deepEqual(purchases.corpTotal(OTHER_CORP), { owed: 0, members: 0, repaid7d: 0, writtenOff: 0, memberPay7d: 0 });
  assert.equal(store.getWallet(2129000112).debt.owed, 9 * M, "a kicked member's debt stays on its row, out of the total");
});

// LU: the wallet authority keeps a command ID's first answer for ever, a refusal too. A batch the corp
// wallet refused is credited again under its next attempt ID, once the wallet takes credits again.
test("LU: a refused member-pay batch is not stuck on the replayed refusal; it is credited once under its next ID", async () => {
  const { store, wallets, timers } = setup();
  const answers = new Map();
  const state = { refusing: true, balance: 0, calls: [] };
  const corpWallet = {
    adjust: async (corporationID, division, delta, options, metadata) => {
      state.calls.push(metadata.commandID);
      if (answers.has(metadata.commandID)) return { ...answers.get(metadata.commandID), duplicate: true };
      const answer = state.refusing ? { success: false, errorMsg: "WALLET_FROZEN" } : { success: true, data: { delta } };
      if (answer.success) state.balance += delta;
      answers.set(metadata.commandID, answer);
      return answer;
    },
  };
  const purchases = createMemberPurchases({
    store, wallets, corpWallet, now: () => 100 * DAY,
    prices: { priceLines: () => ({ isk: 0, unpriced: 0 }) },
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  assert.equal((await purchases.collect(MEMBER)).success, false);
  const { batchKey } = store.getWallet(MEMBER).debt.parked[0];
  state.refusing = false;
  assert.equal((await purchases.collect(MEMBER)).success, true);
  assert.deepEqual(state.calls, [batchKey, `${batchKey}:1`], "the refused ID is never asked again");
  assert.equal(state.balance, 2 * M, "credited once");
  const debt = store.getWallet(MEMBER).debt;
  assert.deepEqual([debt.parked.length, debt.pending.length, debt.collecting], [0, 0, null]);
});

// ---- LU review fixes (N9) ----

test("LU: a hull bought for 0 ISK is the corp's loss, not an SRP claim; a paid line that left the list still counts", () => {
  assert.deepEqual(lossOf({ source: "issued", purchase: { key: "k", price: 0, atMs: 1 } }), { corpCost: true, srp: false });
  assert.deepEqual(lossOf({ source: "issued", purchase: { key: "k" } }), { corpCost: false, srp: true }, "a { key } line that left the list");
  assert.deepEqual(lossOf({ source: "issued", purchase: { key: "k", price: 0.01 } }), { corpCost: false, srp: true });
});

test("LU: an upgrade whose loan would pass the cap is refused, never partly written off; a shipless member's kit still is", () => {
  const store = fakeStore([active(MEMBER)]);
  const wallets = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {} });
  let held = { kind: "saleRun" };
  const purchases = createMemberPurchases({
    store, wallets, now: () => 100 * DAY, ledger: { holder: () => held },
    prices: { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * M, 0), unpriced: 0 }) },
  });
  store.saveWallet({ characterID: MEMBER, balance: 60 * M, journal: [], debt: { corporationID: CORP, owed: DEBT_CAP - 1 * M } });
  const order = (kind) => ({ kind, rungID: "combat_2", hullTypeID: 621, hullName: "Caracal", placedAtMs: 7000 });
  const taken = { typeID: 621, contents: [[3001, 47]] }; // 48 M
  // On a sale run its wallet is not spendable: 1 M of room on loan, 47 M would be written off.
  const refused = purchases.buyKit(active(MEMBER), order("upgrade"), taken);
  assert.deepEqual([refused.success, refused.errorMsg], [false, "PLAYER_CORP_DEBT_CAP"]);
  assert.deepEqual([store.getWallet(MEMBER).balance, wallets.debtOf(MEMBER).owed, wallets.debtOf(MEMBER).writtenOff], [60 * M, DEBT_CAP - 1 * M, 0], "nothing changed");
  // The hold clears: the wallet pays, nothing is written off.
  held = null;
  const paid = purchases.buyKit(active(MEMBER), order("upgrade"), taken);
  assert.deepEqual([paid.success, paid.data.paid, paid.data.loan, paid.data.writtenOff], [true, 48 * M, 0, 0]);
  // A member with no ship still gets its kit, the part over the cap written off (E11).
  store.saveWallet({ characterID: MEMBER, balance: 0, journal: [], debt: { corporationID: CORP, owed: DEBT_CAP - 1 * M } });
  const shipless = purchases.buyKit(active(MEMBER), order("replacement"), taken);
  assert.deepEqual([shipless.success, shipless.data.loan, shipless.data.writtenOff], [true, 1 * M, 47 * M]);
});

test("LU: the supply sweep collects only the members whose supplies took ISK, never reading the world's members", async () => {
  const members = [active(MEMBER)];
  for (let index = 0; index < 2000; index += 1) members.push(active(9_100_000 + index, 98000100 + (index % 50)));
  const store = fakeStore(members);
  const counts = { listMembers: 0, getWallet: 0 };
  const counted = {
    ...store,
    listMembers: (...args) => { counts.listMembers += 1; return store.listMembers(...args); },
    getWallet: (id) => { counts.getWallet += 1; return store.getWallet(id); },
  };
  const wallets = createMemberWallets({ store: counted, now: () => 100 * DAY, defer: () => {} });
  const corp = corpWalletFake();
  const purchases = createMemberPurchases({
    store: counted, wallets, corpWallet: corp.wallet, now: () => 100 * DAY,
    prices: { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * 1000, 0), unpriced: 0 }) },
  });
  store.saveWallet({ characterID: MEMBER, balance: 1 * M, journal: [] });
  for (let event = 0; event < 3; event += 1) {
    purchases.buySupplies({ characterID: MEMBER, corporationID: CORP, key: `buy:ammo:${CORP}:w${event}`, lines: [{ typeID: 210, quantity: 100 }] });
  }
  assert.equal(corp.adjusts.length, 0, "supply buys start no collect of their own");
  counts.listMembers = 0;
  counts.getWallet = 0;
  await purchases.sweepSupplies();
  assert.equal(corp.adjusts.length, 1, "one batch, one corp credit");
  assert.equal(corp.balance, 300_000);
  assert.equal(counts.listMembers, 0, "no member list read");
  assert.ok(counts.getWallet <= 10, `only the one member's wallet row is read (${counts.getWallet} reads)`);
  counts.getWallet = 0;
  await purchases.sweepSupplies();
  assert.deepEqual([corp.adjusts.length, counts.getWallet], [1, 0], "nothing due: nothing read");
});

test("LU: the wiring's supply timer runs the supply sweep", async () => {
  const { startSupplySweep } = require("../src/_secondary/playerCorporations/wiring");
  const timers = [];
  let swept = 0;
  const timer = startSupplySweep({ sweepSupplies: async () => { swept += 1; } }, {
    setIntervalFn: (fn, ms) => { timers.push({ fn, ms }); return { unref: () => {} }; },
  });
  assert.ok(timer);
  assert.deepEqual(timers.map((entry) => entry.ms), [30 * 60 * 1000]);
  timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(swept, 1);
  assert.equal(startSupplySweep(null), null, "no purchases, no timer");
});

test("LU: a supply collect that fails is swept again; a fresh instance's boot sweep collects supply-only pending", async () => {
  const { store, wallets, corp } = setup();
  const prices = { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * 1000, 0), unpriced: 0 }) };
  const purchases = createMemberPurchases({ store, wallets, corpWallet: corp.wallet, now: () => 100 * DAY, prices, setTimer: () => null });
  store.saveWallet({ characterID: MEMBER, balance: 1 * M, journal: [] });
  purchases.buySupplies({ characterID: MEMBER, corporationID: CORP, key: `buy:ammo:${CORP}:w1`, lines: [{ typeID: 210, quantity: 100 }] });
  // The corp wallet refuses this sweep's credit: the member stays due for the next sweep.
  corp.fail = 1;
  await purchases.sweepSupplies();
  assert.equal(corp.balance, 0);
  await purchases.sweepSupplies();
  assert.equal(corp.balance, 100_000, "collected by the next sweep");
  // Supply-only pending after a restart: the new instance's set is empty, its boot sweep reads every member.
  purchases.buySupplies({ characterID: MEMBER, corporationID: CORP, key: `buy:ammo:${CORP}:w2`, lines: [{ typeID: 210, quantity: 50 }] });
  assert.equal(wallets.debtOf(MEMBER).pending.length, 1, "supply-only pending, no collect started");
  const restarted = createMemberPurchases({ store, wallets, corpWallet: corp.wallet, now: () => 100 * DAY, prices, setTimer: () => null });
  await restarted.sweepSupplies();
  assert.equal(corp.balance, 100_000, "the new instance's supply set is empty");
  await restarted.sweep();
  assert.equal(corp.balance, 150_000, "the boot sweep collects it");
  assert.equal(wallets.debtOf(MEMBER).pending.length, 0);
});

test("LU: the supply fence is the members table's handoff fence, never a synchronous flush", () => {
  const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
  const calls = [];
  const repo = {
    read: () => ({ success: true, data: null }), write: () => ({ success: true }),
    flushTableSync: () => { calls.push("flushTableSync"); return { success: true }; },
    handoffFence: (table) => { calls.push(`handoffFence:${table}`); return { success: true, pending: true }; },
  };
  assert.deepEqual(createPlayerCorpMemberStore({ repo }).handoffWallets(), { success: true, pending: true });
  assert.deepEqual(calls, ["handoffFence:playerCorpMembers"]);
  // A repo without the fence (tests, old stores) counts as durable.
  assert.deepEqual(createPlayerCorpMemberStore({ repo: { read: repo.read, write: repo.write } }).handoffWallets(), { success: true, durable: true });
  const wiring = require("node:fs").readFileSync(require.resolve("../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.ok(wiring.includes("walletsDurable: typeof store.handoffWallets === \"function\" ? () => store.handoffWallets() : null"), "the wiring passes the handoff fence");
});

// ---- LU port onto dev (2026-12-07) ----

test("LU: member payments over 7 days are summed from the wallet rows: kits and supplies paid from the wallet, and repayments", () => {
  const { wallets, purchases, fund, clock } = setup();
  fund(MEMBER, 3 * M);
  buy(wallets, { key: "k1", price: 5 * M, spendable: 3 * M }); // 3 M from the wallet, 2 M on loan
  wallets.buy({ characterID: MEMBER, corporationID: CORP, key: "s1", price: 1 * M, spendable: 0, what: "supplies", kind: "supplies" });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 1 * M, repay: true, corporationID: CORP }); // repays 1 M
  fund(OTHER_MEMBER, 500_000);
  wallets.buy({ characterID: OTHER_MEMBER, corporationID: CORP, key: "s2", price: 2 * M, spendable: 500_000, what: "supplies", kind: "supplies" });
  assert.equal(purchases.corpTotal(CORP).memberPay7d, 3 * M + 1 * M + 500_000);
  assert.equal(purchases.corpTotal(OTHER_CORP).memberPay7d, 0, "another corp sees none of it");
  clock.nowMs += 8 * DAY;
  assert.equal(purchases.corpTotal(CORP).memberPay7d, 0, "older than 7 days");
});

test("LU: the wallet row keeps its join bonus receipt and pending op shares across a buy, a repayment and a collect", async () => {
  const { store, wallets, purchases } = setup();
  const bonus = wallets.post({ characterID: MEMBER, key: "join:1:bonus", amount: 2 * M, reason: "Join bonus", retainJoinBonus: true });
  assert.equal(bonus.success, true);
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  const share = wallets.post({ characterID: MEMBER, key: "pco:op1:share", amount: 3 * M, reason: "Share", retainOpShare: true, repay: true, corporationID: CORP });
  assert.equal(share.data.repaid, 3 * M, "an op profit share repays the debt like other corp pay");
  assert.equal(share.data.entry.amount, 3 * M, "the share's journal entry keeps the whole share");
  let row = store.getWallet(MEMBER);
  assert.equal(row.joinBonusReceipt.key, "join:1:bonus");
  assert.equal(row.pendingOpShares["pco:op1:share"].repaid, 3 * M);
  assert.equal(row.debt.owed, 2 * M);
  buy(wallets, { key: "k2", price: 1 * M, spendable: 0 });
  await purchases.collect(MEMBER);
  row = store.getWallet(MEMBER);
  assert.equal(row.joinBonusReceipt.key, "join:1:bonus", "kept by buy, pin and settle");
  assert.ok(row.pendingOpShares["pco:op1:share"], "kept until the Ops owner retires it");
  // A replayed share answers duplicate from the pending share, with its repaid; nothing moves twice.
  const again = wallets.post({ characterID: MEMBER, key: "pco:op1:share", amount: 3 * M, retainOpShare: true, repay: true, corporationID: CORP });
  assert.deepEqual([again.data.duplicate, again.data.repaid], [true, 3 * M]);
  assert.equal(wallets.retireOpShare(MEMBER, "pco:op1:share").success, true);
  row = store.getWallet(MEMBER);
  assert.equal(row.pendingOpShares, undefined);
  assert.equal(row.debt.owed, 3 * M, "retiring the share keeps the debt");
  assert.equal(row.joinBonusReceipt.key, "join:1:bonus");
});

test("LU: a PI pilot keeps its last 7 days of PI costs and its open setup fees in the wallet; the rest of a kit goes on the loan", () => {
  const store = fakeStore([active(MEMBER)]);
  const clock = { nowMs: 100 * DAY };
  const wallets = createMemberWallets({ store, now: () => clock.nowMs, defer: () => {} });
  let open = 0;
  const purchases = createMemberPurchases({
    store, wallets, now: () => clock.nowMs, piOpenFees: (corporationID, characterID) => (corporationID === CORP && characterID === MEMBER ? open : 0),
    prices: { priceLines: (corpID, lines) => ({ isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * M, 0), unpriced: 0 }) },
  });
  wallets.post({ characterID: MEMBER, key: "seed", amount: 20 * M });
  // PI costs come through the stand-in wallet under raw:pi-... keys.
  wallets.post({ characterID: MEMBER, key: "raw:pi-setup:1", amount: -2 * M });
  wallets.post({ characterID: MEMBER, key: "raw:pi-tax:1", amount: -1 * M });
  clock.nowMs += 8 * DAY;
  wallets.post({ characterID: MEMBER, key: "raw:pi-tax:2", amount: -500_000 }); // 16.5 M left
  open = 4 * M;
  const member = active(MEMBER);
  // In the last 7 days: 0.5 M of PI costs, plus 4 M of open fees, stay.
  assert.equal(purchases.spendableOf(member), 16.5 * M - 0.5 * M - 4 * M);
  const order = { kind: "upgrade", rungID: "pi_2", hullTypeID: 1944, hullName: "Bestower", placedAtMs: 9000 };
  const charged = purchases.buyKit(member, order, { typeID: 1944, contents: [[3001, 19]] }); // 20 M
  assert.deepEqual([charged.data.paid, charged.data.loan], [12 * M, 8 * M]);
  assert.equal(wallets.getBalance(MEMBER), 4.5 * M, "the PI money stays");
  // A member without PI spends its whole wallet.
  open = 0;
  clock.nowMs += 8 * DAY;
  assert.equal(purchases.spendableOf(member), 4.5 * M);
});

test("LU: a member-pay credit that may have moved logs the fixed 'fund move of N ISK unsure' text; a definite refusal logs none", async () => {
  const store = fakeStore([active(MEMBER)]);
  const wallets = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {} });
  const corp = corpWalletFake();
  const warns = [];
  const purchases = createMemberPurchases({ store, wallets, corpWallet: corp.wallet, now: () => 100 * DAY, setTimer: () => null,
    log: { warn: (line) => warns.push(line) } });
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  corp.throwNext = 1;
  await purchases.collect(MEMBER);
  assert.match(warns.at(-1), /fund move of 2000000 ISK unsure: wallet down \(member payments, retried under memberpay:/);
  corp.fail = 1;
  corp.failWith = "CORPORATION_WALLET_OPERATION_FLUSH_FAILED";
  corp.failExtra = { uncertain: true };
  await purchases.collect(MEMBER);
  assert.match(warns.at(-1), /fund move of 2000000 ISK unsure: CORPORATION_WALLET_OPERATION_FLUSH_FAILED/);
  corp.failExtra = null;
  const before = warns.length;
  corp.fail = 1;
  corp.failWith = "INSUFFICIENT_FUNDS";
  await purchases.collect(MEMBER);
  assert.equal(warns.slice(before).some((line) => /unsure/.test(line)), false, "a definite refusal moved nothing");
});

// ---- money review fixes (2026-12-07) ----

// The corp wallet can change the balance and then answer uncertain (its flush
// failed), or answer for a receipt stored under the ID with another payload.
// Either may have landed: the batch is tried again under the same command ID,
// so the authority's replay counts it once; only a definite refusal re-keys.
for (const answer of [
  { errorMsg: "CORPORATION_WALLET_OPERATION_FLUSH_FAILED", uncertain: true, landed: true },
  { errorMsg: "IDEMPOTENCY_KEY_REUSED", landed: false },
  { errorMsg: "WALLET_STATE_CONFLICT", fingerprintMismatch: true, landed: false },
]) {
  test(`LU: a member-pay credit answered ${answer.errorMsg} keeps its command ID and is counted once`, async () => {
    const { store, wallets, timers } = setup();
    const receipts = new Map();
    const state = { first: true, balance: 0, calls: [] };
    const corpWallet = {
      adjust: async (corporationID, division, delta, options, metadata) => {
        state.calls.push(metadata.commandID);
        if (receipts.has(metadata.commandID)) return { success: true, replayed: true, data: { delta } };
        if (state.first) {
          state.first = false;
          if (answer.landed) {
            state.balance += delta;
            receipts.set(metadata.commandID, true);
          }
          const { landed: _landed, ...wire } = answer;
          return { success: false, ...wire };
        }
        state.balance += delta;
        receipts.set(metadata.commandID, true);
        return { success: true, data: { delta } };
      },
    };
    const purchases = createMemberPurchases({ store, wallets, corpWallet, now: () => 100 * DAY,
      prices: { priceLines: () => ({ isk: 0, unpriced: 0 }) }, setTimer: (fn, ms) => timers.push({ fn, ms }) });
    buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
    wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
    assert.equal((await purchases.collect(MEMBER)).success, false);
    assert.equal(toAttempt(store.getWallet(MEMBER).debt.parked[0]), 0, "not re-keyed");
    assert.equal((await purchases.collect(MEMBER)).success, true);
    assert.equal(state.calls[0], state.calls[1], "asked again under the same command ID");
    assert.equal(state.balance, 2 * M, "the corp is credited once");
    const debt = store.getWallet(MEMBER).debt;
    assert.deepEqual([debt.parked.length, debt.pending.length, debt.collecting], [0, 0, null]);
  });
}
const toAttempt = (batch) => Number(batch && batch.attempt) || 0;

test("LU: the pinned batch is durable before the corp credit; while the fence is pending nothing is credited", async () => {
  const store = fakeStore([active(MEMBER)]);
  const wallets = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {} });
  const corp = corpWalletFake();
  const timers = [];
  const fence = { answer: { success: true, pending: true }, calls: 0 };
  const purchases = createMemberPurchases({ store, wallets, corpWallet: corp.wallet, now: () => 100 * DAY,
    setTimer: (fn, ms) => timers.push({ fn, ms }), walletsDurable: () => { fence.calls += 1; return fence.answer; } });
  buy(wallets, { key: "k1", price: 5 * M, spendable: 0 });
  wallets.post({ characterID: MEMBER, key: "w1", amount: 2 * M, repay: true, corporationID: CORP });
  const first = await purchases.collect(MEMBER);
  assert.equal(first.success, false);
  assert.equal(first.errorMsg, "PLAYER_CORP_MEMBER_PAY_NOT_DURABLE");
  assert.equal(corp.adjusts.length, 0, "no credit before the pin is durable");
  const pinned = store.getWallet(MEMBER).debt.collecting;
  assert.ok(pinned && pinned.amount === 2 * M, "the batch stays pinned");
  assert.ok(timers.length > 0, "tried again later");
  fence.answer = { success: true, durable: true };
  assert.equal((await purchases.collect(MEMBER)).success, true);
  assert.deepEqual(corp.adjusts.map((call) => call.metadata.commandID), [pinned.batchKey], "credited once, under the pinned key");
  assert.equal(corp.balance, 2 * M);
});

test("LU: a supply charge retried after its key left the list is settled uncharged, never charged twice", () => {
  const { wallets, store } = setup();
  const supply = (key, sinceMs) => wallets.buy({ characterID: MEMBER, corporationID: CORP, key, price: 1 * M, spendable: 0, what: "supplies", kind: "supplies", sinceMs });
  assert.equal(supply("s:old", 1_000).data.duplicate, false);
  // 200 later draws push the old key out of the list.
  for (let at = 0; at < 200; at += 1) supply(`s:${at}`, 2_000 + at);
  const debt = store.getWallet(MEMBER).debt;
  assert.equal(debt.supplyKeys.includes("s:old"), false);
  assert.equal(debt.supplyKeysForgotMs, 1_000);
  const owed = debt.owed;
  const retried = supply("s:old", 1_000);
  assert.equal(retried.success, true);
  assert.equal(retried.data.forgotten, true);
  assert.equal(store.getWallet(MEMBER).debt.owed, owed, "not charged again");
  // A draw after every forgotten key is charged as before.
  assert.equal(supply("s:new", 5_000).data.duplicate, false);
  assert.equal(store.getWallet(MEMBER).debt.owed, owed + 1 * M);
});

test("LU: the GetCorp poll prices a step's kit once per corp, not once per member; a minute later it prices again", () => {
  const store = fakeStore(Array.from({ length: 50 }, (_, at) => active(MEMBER + at)));
  const clock = { nowMs: 100 * DAY };
  const wallets = createMemberWallets({ store, now: () => clock.nowMs, defer: () => {} });
  let priced = 0;
  const prices = { priceLines: (corpID, lines) => { priced += 1; return { isk: [...lines].reduce((sum, [, quantity]) => sum + quantity * M, 0), unpriced: 0 }; } };
  const purchases = createMemberPurchases({ store, wallets, prices, now: () => clock.nowMs });
  const rung = { hullTypeID: 603, fit: { name: "Merlin" }, modules: [{ typeID: 3001, quantity: 2 }], charges: [] };
  const answers = Array.from({ length: 50 }, (_, at) => purchases.estimate(active(MEMBER + at), rung));
  assert.deepEqual(new Set(answers), new Set([3 * M]));
  assert.equal(priced, 1, "one pricing for 50 members on the same step");
  assert.equal(purchases.estimate(active(MEMBER, OTHER_CORP), rung), 3 * M);
  assert.equal(priced, 2, "another corp prices its own");
  clock.nowMs += 60 * 1000;
  purchases.estimate(active(MEMBER), rung);
  assert.equal(priced, 3, "a minute later it is priced again");
});

test("LU: the order cap reads the wallet and the PI fees only when the loan room alone is short", () => {
  const store = fakeStore([active(MEMBER)]);
  const wallets = createMemberWallets({ store, now: () => 100 * DAY, defer: () => {} });
  let feeReads = 0;
  const purchases = createMemberPurchases({ store, wallets, now: () => 100 * DAY, piOpenFees: () => { feeReads += 1; return 4 * M; } });
  store.saveWallet({ characterID: MEMBER, balance: 10 * M, journal: [], debt: { corporationID: CORP, owed: DEBT_CAP - 2 * M } });
  assert.ok(purchases.roomOf(active(MEMBER), 1 * M) >= 1 * M);
  assert.equal(feeReads, 0);
  assert.equal(purchases.roomOf(active(MEMBER), 5 * M), 8 * M, "2 M of loan room and 10 M less the 4 M of PI fees");
  assert.equal(feeReads, 1);
});
