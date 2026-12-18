"use strict";

require("./helpers/testEnv")();

// LU Corp UI v2's client module (luCorpUi/client/corpUi.py) as server.js sends it: what each mode
// sends, ASCII, and its pure helpers under Python 3 (the client is Python 2.7; the helpers use
// nothing that differs). That the window draws is for the client check in a running client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const src = path.join(__dirname, "..", "src");
const server = require(path.join(src, "_secondary", "luCorpUi", "server"));
const { readMode, storedMode, MODES, DEFAULT_MODE } = require(path.join(src, "_secondary", "luCorpUi", "mode"));

test("the mode: two values, tokeiito by default and for anything unknown", () => {
  assert.deepEqual(MODES, ["tokeiito", "ours"]);
  assert.equal(DEFAULT_MODE, "tokeiito");
  assert.equal(readMode({}), "tokeiito");
  assert.equal(readMode(null), "tokeiito");
  assert.equal(readMode({ luCorpUiMode: "OURS" }), "tokeiito");
  assert.equal(readMode({ luCorpUiMode: "both" }), "tokeiito", "the retired value both reads as the default");
  assert.equal(readMode({ luCorpUiMode: "ours" }), "tokeiito", "v2 is parked (24 Nov): a stored ours is ignored");
  assert.equal(storedMode({ luCorpUiMode: "ours" }), "ours", "what the config holds is still readable (the boot info line)");
});

test("mode tokeiito sends a module that installs nothing; ours sends the window with the mode on top", () => {
  assert.equal(server.readClientSource("tokeiito"), server.IDLE_SOURCE);
  for (const mode of ["ours"]) {
    const source = server.readClientSource(mode);
    assert.ok(source.startsWith(`LU_CORP_UI_MODE = "${mode}"\n`), mode);
    assert.ok(source.includes("def install(sm, session, is_ready):"));
    // One button (order 61): ours takes the existing LU Corp button id; it has no button of its own.
    assert.ok(source.includes("LU_CORP_UI_NEOCOM_ID = 'LuCorp'"));
    assert.equal(source.includes("'LuCorpUi'"), false);
  }
});

test("the client files are ASCII (they travel inside an ASCII login expression)", () => {
  assert.ok(/^[\x00-\x7f]*$/.test(fs.readFileSync(server.CLIENT_SOURCE, "utf8")));
  assert.ok(/^[\x00-\x7f]*$/.test(server.IDLE_SOURCE));
});

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();

const HELPERS_RUN = `
import sys, json
scope = {}
exec(compile(sys.stdin.read(), 'corpUi', 'exec'), scope)
groups = scope['ui_reason_groups']([
    {'name': 'A', 'reason': 'no ship'}, {'name': 'B', 'reason': 'no ship'},
    {'name': 'C', 'reason': 'on another op'}, {'characterID': 0, 'name': '3 offline', 'reason': 'offline', 'count': 3}])
needs = scope['ui_needs']({'home': {'stationName': 'Jita IV', 'hasOffice': False},
                           'members': [{'name': 'A', 'ship': None, 'warnings': ['no fit'], 'online': 'offline'}]})
counts = scope['ui_doing_counts']([{'doing': {'key': 'op'}}, {'doing': {'key': 'op'}}, {}])
line = scope['ui_op_line']({'type': 'fleet', 'serial': 2, 'status': 'draft', 'staging': {'systemName': 'Jita'},
                            'slots': [{'used': 1, 'size': 3}, {'used': 0, 'size': 2}]})
places = scope['ui_member_places']({'ops': {'ops': [{'opID': 'o1', 'staging': {'solarSystemID': 30000142}}]}, 'members': [
    {'characterID': 1, 'homeSystemID': 30000001, 'doing': {'key': 'op', 'opID': 'o1'}},
    {'characterID': 2, 'homeSystemID': 30000001, 'movement': {'toSystemID': 30000005}},
    {'characterID': 3, 'homeSystemID': 30000001}, {'characterID': 4, 'homeSystemID': 30000001}]})
print(json.dumps({'places': [[system, [m['characterID'] for m in group]] for system, group in places], 'groups': groups, 'needs': [tone for tone, words in needs], 'counts': counts, 'line': line,
                  'mode': scope['LU_CORP_UI_MODE'], 'empty': scope['ui_needs']({'home': {'hasOffice': True}, 'members': [
                      {'ship': {'name': 'Venture'}, 'warnings': [], 'online': 'online'}]})}))
`;

test("the helpers: refusals grouped by reason, the corp's blockers, the op line", { skip: python ? false : "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-I", "-c", HELPERS_RUN], { input: server.readClientSource("ours"), encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(out.groups, [["offline", 3, []], ["no ship", 2, ["A", "B"]], ["on another op", 1, ["C"]]]);
  assert.deepEqual(out.needs, ["warn", "warn", "warn", "accent"]);
  assert.deepEqual(out.counts, { op: 2, idle: 1 });
  assert.equal(out.line, "fleet #2 - draft, Jita, 1/5");
  assert.equal(out.mode, "ours");
  assert.deepEqual(out.empty, []);
  // Option B: members by where they are (their op's staging, where they travel, else home), most first.
  assert.deepEqual(out.places, [[30000001, [3, 4]], [30000005, [2]], [30000142, [1]]]);
});

// The Settings page helpers (hangar divisions, wallets, fund, blocked-job mail): pure functions, no client modules.
const SETTINGS_RUN = `
import sys, json
scope = {}
exec(compile(sys.stdin.read(), 'corpUi', 'exec'), scope)
step = scope['ui_division_step']
print(json.dumps({
    'steps': [step(3, 1, 1, 7), step(7, 1, 1, 7), step(1, -1, 1, 7), step(0, -1, 0, 7), step(0, 1, 0, 7), step(1000, 1, 1000, 1006), step(1006, 1, 1000, 1006)],
    'wallets': [scope['ui_wallet_name'](1000), scope['ui_wallet_name'](1002), scope['ui_wallet_name'](1006)],
    'fund': [scope['ui_fund_name'](1), scope['ui_fund_name'](4)],
    'warningCodes': sorted(scope['UI_WARNING_WORDS'].keys()),
    'unknown': scope['ui_warning_words']('SOMETHING_NEW'),
    'pages': [key for key, caption in scope['LU_CORP_UI_PAGES']],
}))
`;

test("the Settings helpers: steps stay in range, wallets and the fund are named, every server warning code has words", { skip: python ? false : "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-I", "-c", SETTINGS_RUN], { input: server.readClientSource("ours"), encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const out = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(out.steps, [4, 7, 1, 0, 1, 1001, 1006]);
  assert.deepEqual(out.wallets, ["Master wallet", "Division 3", "Division 7"]);
  assert.deepEqual(out.fund, ["Master wallet (nothing set aside)", "Division 4"]);
  assert.ok(out.pages.includes("settings"));
  assert.match(out.unknown, /check the Settings/i, "an unknown warning code still shows something");
  // Every code the server can send has words: the codes are collected from the real warning functions.
  const divisions = require(path.join(src, "_secondary", "playerCorporations", "jobs", "divisions"));
  const wallets = require(path.join(src, "_secondary", "playerCorporations", "jobs", "walletLayout"));
  const codes = new Set([
    ...divisions.warningsOf({ industry: 1, blueprints: 1, assets: 1, consumables: 1, trade: 1 }),
    ...divisions.warningsOf({ industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 3 }),
    ...wallets.warningsOf({ jobFees: 1002, wages: 1002, reprocessTax: 1002, opPayouts: 1002, taxIncome: 1002 }, { fundDivision: 3 }),
  ]);
  assert.deepEqual([...codes].sort(), ["ALL_ONE_DIVISION", "INDUSTRY_SHARED_STOCK", "TRADE_SHARED", "WALLET_IS_FUND", "WALLET_ONE_FOR_ALL"]);
  assert.deepEqual(out.warningCodes, [...codes].sort(), "the client has words for exactly the codes the server sends");
});
