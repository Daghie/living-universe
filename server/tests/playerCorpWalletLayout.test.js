"use strict";

require("./helpers/testEnv")();

// b32 piece 2, D2: the wallet layout (jobs/walletLayout.js): which corp wallet each function pays from.
// Any function may use any wallet, one wallet for all is allowed; warnings, never refusals (order 57).
// New module: these rows fail by MODULE_NOT_FOUND on the #619 code.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createWalletLayout, warningsOf, ROLES, DEFAULT_LAYOUT, MASTER_KEY } = require("../src/_secondary/playerCorporations/jobs/walletLayout");
const { rowGroupsFor } = require(path.join(__dirname, "../src/gameStore/sqliteStore"));

const CORP = 98000001;
const CEO = 90000001;

function memRepo() {
  const data = {};
  const parts = (p) => p.split("/").filter(Boolean);
  return {
    data,
    read(table, p) {
      let node = data[table];
      for (const part of parts(p)) node = node && typeof node === "object" ? node[part] : undefined;
      return node === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: node };
    },
    write(table, p, value) {
      data[table] = data[table] || {};
      let node = data[table];
      const keys = parts(p);
      for (const part of keys.slice(0, -1)) node = node[part] = node[part] || {};
      node[keys[keys.length - 1]] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
}
const corps = { [CORP]: { corporationID: CORP, ceoID: CEO } };
const make = (repo = memRepo()) => ({ repo, layout: createWalletLayout({ getCorporationRecord: (id) => corps[id] || null, repo }) });
const set = (layout, value, characterID = CEO) => layout.setLayout({ corporationID: CORP, characterID, layout: value });

test("roles and default: four functions, all on the master wallet (today's behaviour, no migration)", () => {
  assert.deepEqual([...ROLES], ["jobFees", "wages", "reprocessTax", "opPayouts", "taxIncome"]);
  assert.equal(MASTER_KEY, 1000);
  assert.deepEqual({ ...DEFAULT_LAYOUT }, { jobFees: 1000, wages: 1000, reprocessTax: 1000, opPayouts: 1000, taxIncome: 1000 });
  const { layout } = make();
  for (const role of ROLES) assert.equal(layout.keyFor(CORP, role), 1000);
  assert.throws(() => layout.keyFor(CORP, "tax"), "an unknown role is a bug, not a default");
});

test("a function moves to a division wallet; saved, read back after a restart, others unchanged", () => {
  const { repo, layout } = make();
  const result = set(layout, { jobFees: 1003 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.layout, { jobFees: 1003, wages: 1000, reprocessTax: 1000, opPayouts: 1000, taxIncome: 1000 });
  assert.deepEqual(result.data.warnings, []);
  assert.equal(layout.keyFor(CORP, "jobFees"), 1003);
  const reloaded = createWalletLayout({ getCorporationRecord: (id) => corps[id] || null, repo });
  assert.equal(reloaded.keyFor(CORP, "jobFees"), 1003);
  assert.equal(reloaded.keyFor(CORP, "wages"), 1000);
});

test("a wallet division number 1-7 is the same as its account key (Division 4 = 1003; Division 1 = the master 1000)", () => {
  const { layout } = make();
  assert.equal(set(layout, { wages: 4, reprocessTax: 1 }).success, true);
  assert.equal(layout.keyFor(CORP, "wages"), 1003);
  assert.equal(layout.keyFor(CORP, "reprocessTax"), 1000);
});

test("one division wallet for every function is allowed, with a warning; mixes are never refused", () => {
  const { layout } = make();
  const all = set(layout, { jobFees: 1002, wages: 1002, reprocessTax: 1002, opPayouts: 1002, taxIncome: 1002 });
  assert.equal(all.success, true);
  assert.deepEqual(all.data.warnings, ["WALLET_ONE_FOR_ALL"]);
  const master = set(layout, { jobFees: 1000, wages: 1000, reprocessTax: 1000, opPayouts: 1000, taxIncome: 1000 });
  assert.equal(master.success, true);
  assert.deepEqual(master.data.warnings, [], "everything on the master wallet is today's behaviour: no warning");
});

test("refused: not the CEO, a wallet outside 1000-1006 / 1-7, an unknown role, not a corp; nothing saved", () => {
  const { layout } = make();
  assert.equal(set(layout, { wages: 1002 }, 5).errorMsg, "PLAYER_CORP_NOT_CEO");
  for (const bad of [0, 8, 999, 1007, -1, 2.5, "x"]) assert.equal(set(layout, { wages: bad }).errorMsg, "PLAYER_CORP_WALLETS_INVALID", String(bad));
  assert.equal(set(layout, { tax: 1002 }).errorMsg, "PLAYER_CORP_WALLETS_INVALID");
  assert.equal(layout.setLayout({ corporationID: 1, characterID: CEO, layout: {} }).errorMsg, "PLAYER_CORP_NOT_FOUND");
  assert.equal(layout.keyFor(CORP, "wages"), 1000);
});

test("a store that refuses the write: PLAYER_CORP_WALLETS_NOT_SAVED and the layout stays", () => {
  const repo = { ...memRepo(), write: () => ({ success: false, errorMsg: "DISK" }) };
  const { layout } = make(repo);
  assert.equal(set(layout, { wages: 1002 }).errorMsg, "PLAYER_CORP_WALLETS_NOT_SAVED");
  assert.equal(layout.keyFor(CORP, "wages"), 1000);
});

test("warnings: WALLET_IS_FUND when a function pays from the Blueprint Fund's division; the master is exempt (W5)", () => {
  const base = { ...DEFAULT_LAYOUT };
  assert.deepEqual(warningsOf(base, { fundDivision: 1 }), [], "fund = master wallet is the default and must not warn");
  assert.deepEqual(warningsOf(base, { fundDivision: 2 }), []);
  assert.deepEqual(warningsOf({ ...base, wages: 1001 }, { fundDivision: 2 }), ["WALLET_IS_FUND"], "key 1001 = division 2 = the fund");
  assert.deepEqual(warningsOf({ ...base, wages: 1001 }, { fundDivision: 3 }), []);
  assert.deepEqual(warningsOf({ ...base, wages: 1001 }), [], "no fund given: no fund warning");
});

test("persistence: /walletLayout is a sharded row group of the planner table (restart round-trip)", () => {
  const groups = rowGroupsFor("playerCorpPlanning");
  assert.ok(groups.includes("walletLayout"), "walletLayout is in sqliteStore ROW_GROUPS");
});
