"use strict";

require("./helpers/testEnv")();

// Owner orders 24 Nov 16:01-16:03 (Tokeiito's LU Corp window): (1) the corp Trader may take from the corp hangar by
// default, (2) the Blueprint Fund can be set to the master wallet in his Settings, (3) a fund that is the master wallet
// says so once and moves nothing, (4) a division picked for one function is shared, never swapped with another.
// Red on 58a2d90df: (1) the session took only the sale line's own flag, (2) the picker started at division 2, (3) no
// info line, (4) the picker swapped the two functions' divisions.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = path.join(__dirname, "..", "src", "_secondary");
const { createTrader } = require(path.join(src, "playerCorporations", "market", "trader"));
const { createBlueprintFund } = require(path.join(src, "playerCorporations", "jobs", "blueprintFund"));
// P4: the Settings page's editors moved to the client; 92-SIZE put the page components in the
// Corp page chunk (lu_ui_pages.py) and the kit in lu_ui.py. The page's text is read from all
// three files together, as they resolve in the one client module.
const CORP_WINDOW = fs.readFileSync(path.join(src, "luCommand", "client", "lu_ui.py"), "utf8") + "\n" +
  fs.readFileSync(path.join(src, "luCommand", "client", "lu_ui_pages.py"), "utf8") + "\n" +
  fs.readFileSync(path.join(src, "luCommand", "client", "corpWindow.py"), "utf8");

const CORP = 98000001;
const HQ = 60000001;
const TRADER_ROLE = 1n << 40n;

function traderAsking(asked, sellFlagsOf) {
  return createTrader({
    realMarket: {},
    standIn: {
      rolesFor: (request) => { asked.push(request.hangarFlags); return 1n; },
      sessionFor: () => ({ success: true, data: { session: {} } }),
    },
    marketProxy: () => ({ Handle_PlaceMultiSellOrder: async () => true }),
    taxRateFor: () => 0,
    pickTrader: () => null,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ } : null),
    traderRole: TRADER_ROLE,
    ...(sellFlagsOf ? { sellFlagsOf } : {}),
  });
}

test("(1) the Trader's per-sale session takes on the corp's sell divisions, whatever flag the sale line carries - and on no other division", async () => {
  // The Trade division is 119 (division 5), Industry 115 (division 1).
  for (const flagID of [115, 119, 0, undefined]) {
    const asked = [];
    const sold = await traderAsking(asked, () => [119, 115]).sell({ corporationID: CORP, traderID: 5, itemID: 77, typeID: 34, quantity: 10, price: 5, flagID });
    assert.equal(sold.success, true);
    const flags = new Set(asked[0]);
    assert.ok(flags.has(119) && flags.has(115), `flag ${flagID}: take on the sell divisions`);
    for (const other of [116, 117, 118, 120, 121]) assert.equal(flags.has(other), false, `flag ${flagID}: no take on ${other}`);
    if (flagID) assert.equal(asked[0][0], flagID, "the sale line's own flag stays first");
  }
});

test("(1) with the sell divisions unresolved (none configured, empty, or a failing lookup) it FAILS CLOSED: only the sale line's flag, one warning per corp, never every division", async () => {
  for (const sellFlagsOf of [undefined, () => [], () => { throw new Error("no layout"); }]) {
    const asked = [];
    const warns = [];
    const trader = createTrader({
      realMarket: {},
      standIn: { rolesFor: (request) => { asked.push(request.hangarFlags); return 1n; }, sessionFor: () => ({ success: true, data: { session: {} } }) },
      marketProxy: () => ({ Handle_PlaceMultiSellOrder: async () => true }),
      taxRateFor: () => 0, pickTrader: () => null,
      getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, stationID: HQ } : null),
      traderRole: TRADER_ROLE,
      log: { warn: (line) => warns.push(line), info: () => {} },
      ...(sellFlagsOf ? { sellFlagsOf } : {}),
    });
    await trader.sell({ corporationID: CORP, traderID: 5, itemID: 77, typeID: 34, quantity: 10, price: 5, flagID: 117 });
    await trader.sell({ corporationID: CORP, traderID: 5, itemID: 78, typeID: 34, quantity: 10, price: 5, flagID: 117 });
    assert.deepEqual(asked[0], [117], "only the line's own flag");
    assert.equal(warns.length, 1, "one warning per corp");
    assert.match(warns[0], /corp=98000001 sell divisions unknown: a sale takes only from the division its line names/);
  }
});

function fundWith(division) {
  const rows = {};
  const infos = [];
  const repo = {
    read: (table, p) => ({ success: true, data: rows[p] ? JSON.parse(JSON.stringify(rows[p])) : {} }),
    write: (table, p, value) => { rows[p] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, p) => { delete rows[p]; return { success: true }; },
  };
  const transfers = [];
  const fund = createBlueprintFund({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1 } : null),
    corpWallet: { getBalance: () => 1e9, transfer: async (...args) => { transfers.push(args); return { success: true }; } },
    floorOf: () => 0,
    blueprintsToBuy: () => ({ items: [], total: 0 }),
    repo,
    now: () => 1000,
    defaultReserve: 0, fillShare: 1, fillIntervalMs: 0,
    log: { info: (line) => infos.push(line), warn: () => {} },
  });
  assert.equal(fund.setDivision({ corporationID: CORP, characterID: 1, division }).success, true);
  return { fund, infos, transfers };
}

test("(3) a fund that is the master wallet (division 1) says so once per corp, and moves nothing", async () => {
  const { fund, infos, transfers } = fundWith(1);
  await fund.tick(CORP);
  await fund.tick(CORP);
  await fund.tick(CORP);
  assert.equal(infos.length, 1, "one info line");
  assert.match(infos[0], /corp=98000001 fund is the master wallet \(division 1\): nothing is set aside or moved/);
  assert.deepEqual(transfers, []);
});

test("(3) a fund on a real division logs no master line", async () => {
  const { fund, infos } = fundWith(2);
  await fund.tick(CORP);
  assert.deepEqual(infos, []);
});

test("(2) Tokeiito's Settings picker for the Blueprint Fund offers Division 1, labelled as the master wallet", () => {
  assert.match(CORP_WINDOW, /options = \[\('Division %d%s' % \(number, ' \(master wallet\)' if number == 1 else ''\), number\)\s+for number in range\(1, 8\)\]\s+window\.Picker\(parent, options, \(plans\.get\('blueprintFund'\) or \{\}\)\.get\('division'\)/);
  assert.doesNotMatch(CORP_WINDOW, /range\(2, 8\)/, "the picker no longer starts at division 2");
  assert.match(CORP_WINDOW, /call\('SetBlueprintFundDivision', \{'division': value\}\)/, "through the same RPC");
});

test("(4) a division picked for one function is shared, not swapped: the layout sent changes that function only; Trade offers every division", () => {
  assert.match(CORP_WINDOW, /def pick\(value\):\s+call\('SetDivisionLayout', \{'layout': dict\(layout, \*\*\{role: value\}\)\}\)/);
  assert.doesNotMatch(CORP_WINDOW, /wanted\[other\] = layout\[role\]/, "no swap");
  assert.doesNotMatch(CORP_WINDOW, /if role != 'trade' or number not in \[layout\[other\]/, "no division is hidden for Trade");
  assert.doesNotMatch(CORP_WINDOW, /Picking a division another role has swaps/, "the hint no longer says swaps");
  assert.match(CORP_WINDOW, /Functions may share a division, even all one\. Default: divisions 1 to 5 in order\./);
});

test("(4) the picker's layout: two functions on one division both keep it, one-for-all included (the Python expression, run)", () => {
  const { spawnSync } = require("node:child_process");
  const code = [
    "layout = {'industry': 1, 'blueprints': 2, 'assets': 3, 'consumables': 4, 'trade': 5}",
    "def sent(role, value): return dict(layout, **{role: value})",
    "a = sent('industry', 2)",
    "assert a['industry'] == 2 and a['blueprints'] == 2 and a['assets'] == 3, a",
    "b = layout",
    "for role in ('industry', 'blueprints', 'assets', 'consumables', 'trade'):",
    "    b = dict(b, **{role: 1})",
    "assert set(b.values()) == {1}, b",
    "assert layout['industry'] == 1, 'the shown layout is not changed'",
  ].join("\n");
  const run = spawnSync("python3", ["-I", "-c", code], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
});

test("(5) Tokeiito's Settings has a picker per wallet function (Master or Division 1-7, one RPC) and the blocked-job mail switch", () => {
  assert.match(CORP_WINDOW, /CORP_WALLET_ROLES = \(\('jobFees', 'Job fees'.*\n.*'wages', 'Wages'.*\n.*'reprocessTax'.*\n.*'opPayouts'.*\n.*'taxIncome'/);
  assert.match(CORP_WINDOW, /elif key\.startswith\('wallet:'\):[\s\S]*?\('Master wallet' if number == 1 else 'Division %d' % number, 999 \+ number\)\s+for number in range\(1, 8\)/);
  assert.match(CORP_WINDOW, /call\('SetWalletLayout', \{'layout': dict\(wallets, \*\*\{role: value\}\)\}\)/, "changes that function only");
  assert.match(CORP_WINDOW, /elif key == 'notices':\s+env\['switch'\]\(parent, bool\(\(plans\.get\('blockedNotices'\) or \{\}\)\.get\('on'\)\),\s+lambda value: call\('SetBlockedNotices', \{'on': value\}\)/);
});

test("(5) the wallet and mail rows show only when the server sends them, and every one of our settings carries a hint with its default (the Python check settings_we_added runs in playerCorpCorpWindowHelpers)", () => {
  assert.match(CORP_WINDOW, /'hint': '%s Default: master wallet\.' % hint/);
  assert.match(CORP_WINDOW, /Mails the CEO when corp jobs are blocked, and once at login\. Default: on\./);
  assert.match(CORP_WINDOW, /The CEO sets 0 to 10; default 3\./);
  assert.match(CORP_WINDOW, /The CEO sets 1 to 4; default 4\./);
});
