"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createCopyInstallation } = require("../src/_secondary/exoticMaterials/copyInstallation");

test("ordinary copying waits at the emergency boundary, then pays only spendable cash once", async () => {
  const account = { factionID: 500001, cashISK: 100, escrowISK: 0 };
  treasury.ensureLedger(account, 1);
  treasury.rebalance(account, [], 1);
  assert.equal(treasury.spendable(account, 9), 9500);
  assert.equal(account.ledger.treasury.emergencyCents, 500);
  const job = { jobID: "emergency-boundary-copy", corporationID: 42, stationID: 10,
    blueprintTypeID: 100, copyRuns: 10 };
  let fences = 0, quotes = 0;
  const copying = createCopyInstallation({ treasury, quote: () => { quotes++; return { totalCost: 97 }; },
    accountFor: () => account, checkpoint: async () => { fences++; return true; } });

  const before = structuredClone(account);
  assert.equal(await copying.reserve(job, 2), false,
    "ordinary copying must wait when its quote exceeds cash outside the separate emergency budget");
  assert.deepEqual(account, before, "waiting moves neither money nor the emergency claim");
  assert.equal(job.installationReceipt, undefined);
  assert.match(job.lastError, /needs 97, wallet 100, spendable 95, emergency 5/);
  assert.equal(fences, 0, "an unpaid copy cannot fence payment or start copying");
  assert.equal(treasury.balance(account).balanced, true);

  treasury.noteSource(account, "transfer", 200, 3);
  account.cashISK += 2;
  assert.equal(await copying.reserve(job, 4), true, "the exact spendable balance covers the frozen quote");
  assert.equal(account.cashISK, 5);
  assert.equal(account.ledger.treasury.emergencyCents, 500);
  assert.equal(treasury.spendable(account, 9), 0);
  assert.equal(account.ledger.sinks.tax, 9700);
  assert.equal(account.industryCopyInstallationISK, 97);
  assert.equal(job.installationReceipt.amountISK, 97);
  assert.equal(fences, 1);
  assert.equal(quotes, 1, "funding reuses the original station quote");
  assert.equal(treasury.balance(account).balanced, true);

  const paid = structuredClone(account), receipt = structuredClone(job.installationReceipt);
  assert.equal(await copying.reserve(job, 5), true, "a paid retry needs no additional spendable cash");
  assert.deepEqual(account, paid);
  assert.deepEqual(job.installationReceipt, receipt);
  assert.equal(fences, 2);
  assert.equal(quotes, 1);

  const nextJob = { ...job, jobID: "reserved-money-only-copy", installationQuote: { totalCost: 0.01 },
    installationReceipt: undefined };
  assert.equal(await copying.reserve(nextJob, 6), false, "reserved money cannot pay even a one-cent copy");
  assert.match(nextJob.lastError, /needs 0.01, wallet 5, spendable 0, emergency 5/);
  assert.deepEqual(account, paid);
  assert.equal(fences, 2);
  assert.equal(treasury.balance(account).balanced, true);
});
