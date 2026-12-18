"use strict";

require("./helpers/testEnv")();

// b32 piece 2, D2 (owner order 57): the wallet a function pays from is the corp's choice. These rows use a
// stub layout ({ keyFor }) so they fail by assert on the #619 code, where the wallet is fixed at 1000.
// Design: internal-docs/reviewers/corp/DESIGN-corp-division-wallet-sharing-b32-20261123.md section 2.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWages } = require("../src/_secondary/playerCorporations/jobs/wages");
const { createReprocessTax } = require("../src/_secondary/playerCorporations/jobs/reprocessTax");

const CORP = 98000001;
const CEO = 1;
const MEMBER = 2129000114;

// A corp wallet with a balance per account key; adjust refuses a debit the account cannot cover.
function corpWalletOf(balances) {
  const calls = [];
  return {
    calls,
    balances,
    getBalance: (corporationID, key) => balances[key] || 0,
    adjust: async (corporationID, key, delta, options, metadata) => {
      calls.push({ key, delta, commandID: metadata.commandID });
      if ((balances[key] || 0) + delta < 0) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      balances[key] = (balances[key] || 0) + delta;
      return { success: true };
    },
  };
}
const posting = () => ({ post: () => ({ success: true }) });

function wagesWith(walletLayout, balances) {
  const rows = {};
  const repo = {
    read: (table, path) => ({ success: true, data: rows[path] }),
    write: (table, path, value) => { rows[path] = value; return { success: true }; },
  };
  const corpWallet = corpWalletOf(balances);
  const wages = createWages({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, taxRate: 0 } : null),
    corpWallet, wallets: posting(), repo, ...(walletLayout ? { walletLayout } : {}),
  });
  wages.setWage({ corporationID: CORP, characterID: CEO, perJob: 1000 });
  return { wages, corpWallet };
}

test("wages: paid from the wallet the layout names (Division 3 = key 1002), not the master", async () => {
  const roles = [];
  const { wages, corpWallet } = wagesWith({ keyFor: (corp, role) => { roles.push(role); return 1002; } }, { 1000: 1e9, 1002: 5000 });
  const result = await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:1", what: "building X" });
  assert.equal(result.success, true);
  assert.equal(corpWallet.calls[0].key, 1002, "debited from the chosen wallet");
  assert.equal(corpWallet.balances[1000], 1e9, "the master wallet is untouched");
  assert.deepEqual([...new Set(roles)], ["wages"]);
});

test("wages: the chosen wallet is empty and the master rich -> refused (INSUFFICIENT_FUNDS on 1002), master not used as a fallback", async () => {
  const { wages, corpWallet } = wagesWith({ keyFor: () => 1002 }, { 1000: 1e9, 1002: 0 });
  const result = await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:2", what: "building X" });
  assert.deepEqual(result, { success: false, errorMsg: "INSUFFICIENT_FUNDS" });
  assert.deepEqual(corpWallet.calls.map((call) => call.key), [1002]);
  assert.equal(corpWallet.balances[1000], 1e9);
});

test("wages: no layout given = the master wallet, as before (existing corps unchanged)", async () => {
  const { wages, corpWallet } = wagesWith(null, { 1000: 1e9 });
  await wages.pay({ corporationID: CORP, characterID: MEMBER, key: "job:3", what: "building X" });
  assert.equal(corpWallet.calls[0].key, 1000);
});

test("reprocessing tax: funded from, and returned to, the wallet the layout names", async () => {
  const corpWallet = corpWalletOf({ 1000: 1e9, 1004: 1e6 });
  const tax = createReprocessTax({ corpWallet, wallets: posting(), walletLayout: { keyFor: (corp, role) => (role === "reprocessTax" ? 1004 : 1000) } });
  const funded = await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "rp:1", amount: 2000 });
  assert.equal(funded.success, true);
  assert.equal(corpWallet.calls[0].key, 1004);
  assert.equal(corpWallet.balances[1000], 1e9);
  const reversed = await tax.reverse({ corporationID: CORP, memberID: MEMBER, key: "rp:1", amount: 2000 });
  assert.equal(reversed.success, true);
  assert.equal(corpWallet.calls[1].key, 1004, "the return goes to the same wallet");
});

test("reprocessing tax: no layout given = the master wallet", async () => {
  const corpWallet = corpWalletOf({ 1000: 1e9 });
  const tax = createReprocessTax({ corpWallet, wallets: posting() });
  await tax.fund({ corporationID: CORP, memberID: MEMBER, key: "rp:2", amount: 10 });
  assert.equal(corpWallet.calls[0].key, 1000);
});
