"use strict";

require("./helpers/testEnv")();

// Corp selling v2, V-9: the cost ledger (lib/market/costLedger), the sale
// goals' cap (lib/market/saleGoals) and the market stance's numbers
// (lib/market/stance).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCostLedger } = require("../src/_secondary/playerCorporations/market/costLedger");
const { capGoals, createSaleGoals } = require("../src/_secondary/playerCorporations/market/saleGoals");
const { ambitionOf, runJumpsOf } = require("../src/_secondary/playerCorporations/market/stance");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");

const CORP = 98000001;
const MEMBER = 90000001;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test("a cost is recorded once by its key, tagged sale or not, and leaves the totals after 7 days", () => {
  let nowMs = 100 * DAY;
  const ledger = createCostLedger({ now: () => nowMs });
  assert.equal(ledger.record(CORP, { key: "job:900:wage", kind: "wage", isk: 900, sale: false }), true);
  assert.equal(ledger.record(CORP, { key: "job:900:wage", kind: "wage", isk: 900, sale: false }), false, "a retry under the same key");
  ledger.record(CORP, { key: "job:901:fee", kind: "fee", isk: 2500, sale: true });
  nowMs += 3 * DAY;
  ledger.record(CORP, { key: "hull:1:5", kind: "hull", isk: 10_000_000, sale: false });
  assert.equal(ledger.record(CORP, { key: "x", kind: "bribe", isk: 1 }), false, "an unknown kind");
  assert.deepEqual(ledger.totals(CORP), { sale: 2500, other: 10_000_900, total: 10_003_400, byKind: { wage: 900, fee: 2500, hull: 10_000_000 } });
  nowMs += 4 * DAY + HOUR;
  assert.deepEqual(ledger.totals(CORP), { sale: 0, other: 10_000_000, total: 10_000_000, byKind: { hull: 10_000_000 } });
});

test("a reprocessing tax funded and taken back nets to nothing in the ledger, tagged as its run (V-9)", async () => {
  const costLedger = createCostLedger({ now: () => DAY });
  const corpWallet = { adjust: async () => ({ success: true }) };
  const wallets = { post: () => ({ success: true }) };
  const tax = createReprocessTax({ corpWallet, wallets, costLedger });
  await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "reprocess-tax:1", amount: 250.5, sale: true });
  assert.deepEqual(costLedger.totals(CORP), { sale: 250.5, other: 0, total: 250.5, byKind: { reprocessTax: 250.5 } });
  await tax.reverse({ corporationID: CORP, memberID: MEMBER, key: "reprocess-tax:1", amount: 250.5, sale: true });
  assert.deepEqual(costLedger.totals(CORP), { sale: 0, other: 0, total: 0, byKind: { reprocessTax: 0 } });
});

test("sale goals are raised in order while the pipeline and the goals so far are under the target", () => {
  const goals = [{ goalID: "a", profit: 40 }, { goalID: "b", profit: 40 }, { goalID: "c", profit: 40 }];
  assert.deepEqual(capGoals({ candidates: goals, pipeline: 30, target: 100 }).map((goal) => goal.goalID), ["a", "b"]);
  assert.deepEqual(capGoals({ candidates: goals, pipeline: 100, target: 100 }), []);
  assert.deepEqual(capGoals({ candidates: goals, pipeline: 0, target: 0 }), []);
});

test("sale goals a worker has not saved for two hours are not listed", () => {
  let nowMs = 1000;
  const store = createSaleGoals({ now: () => nowMs });
  store.save(CORP, [{ goalID: "sale:802", items: { 34: 300 } }, { goalID: "sale:803", items: { 34: 100, 35: 5 } }]);
  assert.deepEqual(store.heldByType(CORP), { 34: 400, 35: 5 });
  nowMs += 2 * HOUR + 1;
  assert.deepEqual(store.list(CORP), []);
});

test("LU: unchanged sale goals are not rewritten every pass, only once the row is 10 minutes old; no goals and no row writes nothing", () => {
  let nowMs = 1000;
  const writes = [];
  const rows = {};
  const repo = {
    read: (table, path) => (rows[path] ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false }),
    write: (table, path, value) => { writes.push(path); rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
  };
  const store = createSaleGoals({ repo, now: () => nowMs });
  const goals = [{ goalID: "sale:802", items: { 34: 300 } }];
  store.save(CORP, []);
  assert.equal(writes.length, 0, "nothing to save, nothing stored");
  store.save(CORP, goals);
  nowMs += 60_000;
  store.save(CORP, goals);
  assert.equal(writes.length, 1, "the same goals a minute on");
  store.save(CORP, [{ goalID: "sale:802", items: { 34: 400 } }]);
  assert.equal(writes.length, 2, "changed goals are saved at once");
  nowMs += 10 * 60_000;
  store.save(CORP, [{ goalID: "sale:802", items: { 34: 400 } }]);
  assert.equal(writes.length, 3, "and again once the row is 10 minutes old, so it never goes stale");
  store.save(CORP, []);
  assert.equal(writes.length, 4, "an empty list clears the goals");
  assert.equal(rows[`/saleGoals/${CORP}`], null, "the row is cleared, not kept as an empty list");
  assert.deepEqual(store.list(CORP), []);
  nowMs += 60 * 60_000;
  store.save(CORP, []);
  store.save(CORP, []);
  assert.equal(writes.length, 4, "still none: a cleared row is not rewritten");
});

test("LU: goals whose profit moved with the curve but whose IDs, runs and items did not are not rewritten", () => {
  let nowMs = 1000;
  const writes = [];
  const rows = {};
  const repo = {
    read: (table, path) => (rows[path] ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) } : { success: false }),
    write: (table, path, value) => { writes.push(path); rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { writes.push(`remove ${path}`); delete rows[path]; return { success: true }; },
  };
  const store = createSaleGoals({ repo, now: () => nowMs });
  const goal = (profit, extra = {}) => [{ goalID: "sale:802", runs: 4, items: { 34: 400, 35: 20 }, profit, ...extra }];
  store.save(CORP, goal(1_234_567.89));
  for (let pass = 1; pass <= 5; pass += 1) {
    nowMs += 60_000;
    store.save(CORP, goal(1_234_567.89 - pass * 1_000.17));
  }
  assert.equal(writes.length, 1, "five passes, the margin falling each one: one write");
  nowMs += 60_000;
  store.save(CORP, goal(1_000_000, { runs: 5 }));
  assert.equal(writes.length, 2, "more runs: written");
  nowMs += 60_000;
  store.save(CORP, goal(1_000_000, { runs: 5, items: { 35: 20, 34: 400 } }));
  assert.equal(writes.length, 2, "the same items in another order are the same goal");
  store.save(CORP, []);
  assert.deepEqual(writes.slice(-1), [`remove /saleGoals/${CORP}`]);
});

test("the stance sets the ambition and how far sale runs fly; an unknown one is Steady", () => {
  assert.deepEqual(["cautious", "steady", "aggressive", "nonsense"].map((stance) => [ambitionOf(stance), runJumpsOf(stance)]),
    [[0.75, 5], [1, 10], [1.5, 15], [1, 10]]);
});
