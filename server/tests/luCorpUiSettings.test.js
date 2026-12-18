"use strict";

require("./helpers/testEnv")();

// b32: LU Corp v2's Settings page (hangar divisions, wallets, blueprint fund, blocked-job mail) and the login
// summary caller. Server side: adapter + service, and the real bridge into a stub planning (the way
// playerCorpLuCommandBridge.test.js drives it). RED first: adapter.setWallets etc. do not exist before this commit.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const BaseService = require(path.join(src, "services", "baseService"));
const { buildCorpDependencies } = require(path.join(src, "_secondary", "playerCorporations", "luCommandBridge"));
const { setActivePlanning } = require(path.join(src, "_secondary", "playerCorporations", "planner", "planningRuntime"));
const { createLuCorpUiAdapter } = require(path.join(src, "_secondary", "luCorpUi", "adapter"));
const { createLuCorpUiService } = require(path.join(src, "_secondary", "luCorpUi", "service"));

const CEO = 90000001;
const CORP = 98000001;

const PLANS = {
  divisions: { industry: 1, blueprints: 1, assets: 2, consumables: 2, trade: 5 },
  divisionWarnings: [],
  walletLayout: { layout: { jobFees: 1000, wages: 1002, reprocessTax: 1000, opPayouts: 1000, taxIncome: 1000 }, warnings: [] },
  blueprintFund: { division: 1, balance: 0, target: 0, next: null },
  blockedNotices: { on: true },
};

function fakeCorp({ plans = PLANS, calls = {} } = {}) {
  return {
    getService: () => ({
      describeCorporation: ({ corporationID }) => ({
        success: true,
        data: { corporationID, name: "Settings Corp", ticker: "SET", isCEO: true, taxRate: 0.1, home: null, members: [], plans },
      }),
    }),
    getOps: () => null,
    opErrors: {},
    calls,
  };
}

test("describe carries the Settings read: divisions with warnings, wallets with warnings, fund division, blocked-job mail switch", () => {
  const adapter = createLuCorpUiAdapter({ corp: fakeCorp() });
  const { corp } = adapter.describe({ characterID: CEO, corporationID: CORP });
  assert.deepEqual(corp.settings, {
    divisions: { industry: 1, blueprints: 1, assets: 2, consumables: 2, trade: 5 },
    divisionWarnings: [],
    wallets: { jobFees: 1000, wages: 1002, reprocessTax: 1000, opPayouts: 1000, taxIncome: 1000 },
    walletWarnings: [],
    fundDivision: 1,
    blockedNotices: true,
  });
});

test("describe without plans (the planner is not running): settings null, never a throw", () => {
  const adapter = createLuCorpUiAdapter({ corp: fakeCorp({ plans: null }) });
  assert.equal(adapter.describe({ characterID: CEO, corporationID: CORP }).corp.settings, null);
});

test("describe: the warnings the server found are passed on as codes", () => {
  const plans = { ...PLANS, divisionWarnings: ["INDUSTRY_SHARED_STOCK", "TRADE_SHARED"], walletLayout: { layout: PLANS.walletLayout.layout, warnings: ["WALLET_IS_FUND"] } };
  const { corp } = createLuCorpUiAdapter({ corp: fakeCorp({ plans }) }).describe({ characterID: CEO, corporationID: CORP });
  assert.deepEqual(corp.settings.divisionWarnings, ["INDUSTRY_SHARED_STOCK", "TRADE_SHARED"]);
  assert.deepEqual(corp.settings.walletWarnings, ["WALLET_IS_FUND"]);
});

test("setDivisions / setWallets / setFundDivision / setBlockedNotices go through the bridge calls with the player's ids and return the back end's own words", () => {
  const seen = [];
  const answer = (name, extra = {}) => (input) => { seen.push([name, input.characterID, input.corporationID, input.payload]); return { ok: true, message: `${name} ok`, ...extra }; };
  const adapter = createLuCorpUiAdapter({
    corp: fakeCorp({ calls: {
      SetDivisionLayout: answer("divisions"), SetWalletLayout: answer("wallets", { warnings: ["WALLET_ONE_FOR_ALL"] }),
      SetBlueprintFundDivision: answer("fund"), SetBlockedNotices: answer("notices"),
    } }),
  });
  const who = { characterID: CEO, corporationID: CORP };
  assert.deepEqual(adapter.setDivisions({ ...who, layout: { industry: 1, assets: 1 } }), { ok: true, message: "divisions ok" });
  assert.deepEqual(adapter.setWallets({ ...who, layout: { wages: 1002 } }), { ok: true, message: "wallets ok", warnings: ["WALLET_ONE_FOR_ALL"] });
  assert.deepEqual(adapter.setFundDivision({ ...who, division: 1 }), { ok: true, message: "fund ok" });
  assert.deepEqual(adapter.setBlockedNotices({ ...who, on: false }), { ok: true, message: "notices ok" });
  assert.deepEqual(seen, [
    ["divisions", CEO, CORP, { layout: { industry: 1, assets: 1 } }],
    ["wallets", CEO, CORP, { layout: { wages: 1002 } }],
    ["fund", CEO, CORP, { division: 1 }],
    ["notices", CEO, CORP, { on: false }],
  ]);
});

test("a refusal from the back end (not the CEO) comes back as ok false with its words; a missing call is a plain message, not a throw", () => {
  const adapter = createLuCorpUiAdapter({ corp: fakeCorp({ calls: { SetWalletLayout: () => ({ ok: false, message: "Only the CEO can choose which wallet pays for what." }) } }) });
  assert.deepEqual(adapter.setWallets({ characterID: 5, corporationID: CORP, layout: {} }), { ok: false, message: "Only the CEO can choose which wallet pays for what." });
  assert.equal(adapter.setDivisions({ characterID: CEO, corporationID: CORP, layout: {} }).ok, false);
});

test("loginNotice calls the back end's login summary once with the character, corp and a session key; a failure never throws", () => {
  const seen = [];
  const adapter = createLuCorpUiAdapter({ corp: fakeCorp({ calls: { BlockedNoticesLogin: (input) => { seen.push(input); return { ok: true, sent: 1 }; } } }) });
  assert.deepEqual(adapter.loginNotice({ characterID: CEO, corporationID: CORP, sessionKey: "tok-1" }), { sent: 1 });
  assert.deepEqual(seen, [{ characterID: CEO, corporationID: CORP, payload: { sessionKey: "tok-1" } }]);
  const broken = createLuCorpUiAdapter({ corp: fakeCorp({ calls: { BlockedNoticesLogin: () => { throw new Error("boom"); } } }) });
  assert.deepEqual(broken.loginNotice({ characterID: CEO, corporationID: CORP, sessionKey: "x" }), { sent: 0 });
  assert.deepEqual(createLuCorpUiAdapter({ corp: fakeCorp() }).loginNotice({ characterID: CEO, corporationID: CORP, sessionKey: "x" }), { sent: 0 });
});

test("through the REAL bridge into a planning: the wallet layout reaches planning.setWalletLayout, the warnings come back", () => {
  const seen = [];
  setActivePlanning({
    setWalletLayout: (request) => { seen.push(request); return { success: true, data: { layout: request.layout, warnings: ["WALLET_ONE_FOR_ALL"] } }; },
    setBlockedNotices: (request) => ({ success: true, data: { on: request.on } }),
  });
  try {
    const adapter = createLuCorpUiAdapter({ corp: { ...buildCorpDependencies(), getService: () => null } });
    const result = adapter.setWallets({ characterID: CEO, corporationID: CORP, layout: { wages: 1002 } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.warnings, ["WALLET_ONE_FOR_ALL"]);
    assert.deepEqual(seen, [{ characterID: CEO, corporationID: CORP, layout: { wages: 1002 } }]);
    assert.match(adapter.setBlockedNotices({ characterID: CEO, corporationID: CORP, on: false }).message, /No mail when corp jobs are blocked/);
  } finally {
    setActivePlanning(null);
  }
});

function service(mode = "ours", adapter = {}) {
  const acknowledged = [];
  const delivery = { acknowledge: (id, request) => { acknowledged.push([id, request]); return { success: true, token: request.token, version: request.version, stage: "" }; } };
  return { svc: createLuCorpUiService({ BaseService, delivery, adapter, getMode: () => mode }), acknowledged };
}
const rpc = (svc, method, payload, session = { characterID: CEO, corporationID: CORP }) =>
  JSON.parse(svc[`Handle_${method}`](payload === undefined ? [] : [JSON.stringify(payload)], session));

test("the Settings RPCs: SetDivisions, SetWallets, SetFundDivision, SetBlockedNotices reach the adapter with the session's ids", () => {
  const seen = [];
  const adapter = {
    setDivisions: (input) => { seen.push(["d", input]); return { ok: true, message: "d" }; },
    setWallets: (input) => { seen.push(["w", input]); return { ok: true, message: "w", warnings: [] }; },
    setFundDivision: (input) => { seen.push(["f", input]); return { ok: true, message: "f" }; },
    setBlockedNotices: (input) => { seen.push(["n", input]); return { ok: true, message: "n" }; },
  };
  const { svc } = service("ours", adapter);
  assert.equal(rpc(svc, "SetDivisions", { layout: { industry: 1 } }).ok, true);
  assert.equal(rpc(svc, "SetWallets", { layout: { wages: 1002 } }).ok, true);
  assert.equal(rpc(svc, "SetFundDivision", { division: 3 }).ok, true);
  assert.equal(rpc(svc, "SetBlockedNotices", { on: false }).ok, true);
  assert.deepEqual(seen, [
    ["d", { characterID: CEO, corporationID: CORP, layout: { industry: 1 } }],
    ["w", { characterID: CEO, corporationID: CORP, layout: { wages: 1002 } }],
    ["f", { characterID: CEO, corporationID: CORP, division: 3 }],
    ["n", { characterID: CEO, corporationID: CORP, on: false }],
  ]);
});

test("the Settings RPCs refuse unexpected fields, a layout that is not an object, and mode tokeiito", () => {
  const adapter = { setDivisions: () => ({ ok: true }), setWallets: () => ({ ok: true }), setFundDivision: () => ({ ok: true }), setBlockedNotices: () => ({ ok: true }) };
  const { svc } = service("ours", adapter);
  assert.deepEqual(rpc(svc, "SetWallets", { layout: {}, extra: 1 }), { success: false, message: "Unexpected field: extra" });
  assert.equal(rpc(svc, "SetDivisions", { layout: [1, 2] }).success, false);
  assert.equal(rpc(svc, "SetDivisions", { layout: "x" }).success, false);
  assert.equal(rpc(svc, "SetFundDivision", { division: "x" }).success, false);
  const off = service("tokeiito", adapter).svc;
  for (const [method, payload] of [["SetDivisions", { layout: {} }], ["SetWallets", { layout: {} }], ["SetFundDivision", { division: 2 }], ["SetBlockedNotices", { on: true }]]) {
    assert.equal(rpc(off, method, payload).success, false, `${method} is off in mode tokeiito`);
  }
});

test("ClientReady asks for the login summary with a per-LOGIN key (the connection's client id), not the per-process delivery token", () => {
  const seen = [];
  const { svc } = service("ours", { loginNotice: (input) => { seen.push(input.sessionKey); return { sent: 1 }; } });
  const login = (clientID, token) => rpc(svc, "ClientReady", { token, version: "0.1.0", stage: "ready" }, { characterID: CEO, corporationID: CORP, clientID });
  login(77, "process-token");
  login(77, "process-token"); // a second stage of the same login: the same key (the back end summarises once)
  login(78, "process-token"); // the next login, same server process, same token: a new key
  assert.deepEqual(seen, [`${CEO}:77`, `${CEO}:77`, `${CEO}:78`]);
  assert.notEqual(seen[0], seen[2], "two logins in one process get two keys");
});

test("ClientReady runs in every mode; without a client id the key is empty (a summary each time, never none); a failure never fails ClientReady", () => {
  const seen = [];
  for (const mode of ["ours", "tokeiito"]) {
    const { svc } = service(mode, { loginNotice: (input) => { seen.push([mode, input.characterID, input.corporationID, input.sessionKey]); return { sent: 1 }; } });
    assert.equal(rpc(svc, "ClientReady", { token: "tok-9", version: "0.1.0", stage: "ready" }).success, true);
  }
  assert.deepEqual(seen, [["ours", CEO, CORP, ""], ["tokeiito", CEO, CORP, ""]]);
  const broken = service("ours", { loginNotice: () => { throw new Error("boom"); } }).svc;
  assert.equal(rpc(broken, "ClientReady", { token: "t", version: "0.1.0", stage: "ready" }).success, true);
});
