"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const path = require("node:path");

const { CORP_WINDOW_FILE, buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const CLIENT_UI_FILE = path.join(path.dirname(CORP_WINDOW_FILE), "lu_ui.py");
const CLIENT_PAGES_FILE = path.join(path.dirname(CORP_WINDOW_FILE), "lu_ui_pages.py");
// P4: the Settings page's editors are drawn by components in lu_ui_pages.py (the page chunk,
// 92-SIZE; the kit and layout engine stay in lu_ui.py). The three files together carry the
// page's calls, as they resolve in the one client module.
const windowText = () => fs.readFileSync(CLIENT_UI_FILE, "utf8") + "\n"
  + fs.readFileSync(CLIENT_PAGES_FILE, "utf8") + "\n" + fs.readFileSync(CORP_WINDOW_FILE, "utf8");
const { setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");

test("the corp dependency object has exactly LU's keys, lazily reading the runtime", () => {
  const corp = buildCorpDependencies();
  assert.deepEqual(Object.keys(corp).sort(), [
    "calls", "describeAcceptance", "describeClaim", "describeTreasury", "getOps", "getPrograms", "getRecruitment",
    "getService", "getSimulation", "opErrors", "programErrors", "recruitErrors",
  ]);
  for (const key of ["getService", "getRecruitment", "getSimulation", "getPrograms", "getOps", "describeAcceptance", "describeClaim", "describeTreasury"]) {
    assert.equal(typeof corp[key], "function", key);
  }
  for (const key of ["recruitErrors", "programErrors", "opErrors"]) assert.equal(typeof corp[key], "object", key);
});

test("corpWindow.py is ASCII (the client bootstrap requires it)", () => {
  const text = fs.readFileSync(CORP_WINDOW_FILE);
  assert.ok(text.every((byte) => byte < 128));
});

test("calls.SetStockpileSpares reaches the active planning lazily and refuses cleanly", () => {
  const { SetStockpileSpares } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { spares: 4 } };
  setActivePlanning(null);
  assert.deepEqual(SetStockpileSpares(input), { ok: false, message: "Corp planning is not running on this server." });
  const seen = [];
  setActivePlanning({
    setStockpileSpares(request) {
      seen.push(request);
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      if (!Number.isInteger(request.spares) || request.spares > 20) return { success: false, errorMsg: "PLAYER_CORP_STOCKPILE_SPARES_INVALID" };
      return { success: true, data: { spares: request.spares } };
    },
  });
  try {
    assert.deepEqual(SetStockpileSpares(input), { ok: true, message: "Spare hulls per step: 4." });
    assert.deepEqual(seen[0], { characterID: 5, corporationID: 98000001, spares: 4 });
    assert.deepEqual(SetStockpileSpares({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set spare hulls." });
    assert.match(SetStockpileSpares({ ...input, payload: { spares: 21 } }).message, /0 to 20/);
    assert.equal(SetStockpileSpares({ ...input, payload: null }).ok, false);
  } finally {
    setActivePlanning(null);
  }
});

test("the Settings page sends SetStockpileSpares through CorpCall", () => {
  const text = windowText();
  assert.match(text, /def call\(method, payload\):\n\s+window\.controller\.start_call\('CorpCall', \{'method': method, 'payload': payload\}\)/);
  assert.match(text, /call\('SetStockpileSpares', \{'spares': value\}\)/);
});

test("calls.SetPiSurplusWeeks reaches the active planning and names the refusal", () => {
  const { SetPiSurplusWeeks } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { weeks: 3 } };
  setActivePlanning(null);
  assert.deepEqual(SetPiSurplusWeeks(input), { ok: false, message: "Corp planning is not running on this server." });
  const seen = [];
  setActivePlanning({
    setPiSurplusWeeks(request) {
      seen.push(request);
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      if (!Number.isInteger(request.weeks) || request.weeks > 8) return { success: false, errorMsg: "PLAYER_CORP_PI_WEEKS_INVALID" };
      return { success: true, data: { weeks: request.weeks } };
    },
  });
  try {
    assert.deepEqual(SetPiSurplusWeeks(input), { ok: true, message: "PI surplus: 3 weeks." });
    assert.deepEqual(SetPiSurplusWeeks({ ...input, payload: { weeks: 1 } }).message, "PI surplus: 1 week.");
    assert.deepEqual(seen[0], { characterID: 5, corporationID: 98000001, weeks: 3 });
    assert.deepEqual(SetPiSurplusWeeks({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set the PI surplus." });
    assert.match(SetPiSurplusWeeks({ ...input, payload: { weeks: 9 } }).message, /0 to 8/);
    assert.equal(SetPiSurplusWeeks({ ...input, payload: null }).ok, false);
  } finally {
    setActivePlanning(null);
  }
});

test("the Settings page sends SetPiSurplusWeeks through CorpCall", () => {
  const text = windowText();
  assert.match(text, /call\('SetPiSurplusWeeks', \{'weeks': value\}\)/);
});

test("calls.SetDivisionLayout reaches the active planning and names the refusal", () => {
  const { SetDivisionLayout } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { layout: { industry: 2, blueprints: 1 } } };
  setActivePlanning(null);
  assert.equal(SetDivisionLayout(input).ok, false);
  const seen = [];
  setActivePlanning({
    setDivisionLayout(request) {
      seen.push(request);
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      return { success: true, data: { layout: { industry: 2, blueprints: 1, assets: 3, consumables: 4, trade: 5 } } };
    },
  });
  try {
    assert.deepEqual(SetDivisionLayout(input), { ok: true, message: "Divisions: Industry 2, Blueprints 1, Assets 3, Consumables 4, Trade goods 5." });
    assert.deepEqual(seen[0], { characterID: 5, corporationID: 98000001, layout: { industry: 2, blueprints: 1 } });
    assert.deepEqual(SetDivisionLayout({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set hangar divisions." });
  } finally {
    setActivePlanning(null);
  }
});

test("calls.SetJobWage reaches the active planning and names the refusal", () => {
  const { SetJobWage } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { perJob: 25000 } };
  setActivePlanning(null);
  assert.equal(SetJobWage(input).ok, false);
  setActivePlanning({
    setJobWage(request) {
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      return { success: true, data: { perJob: request.perJob } };
    },
  });
  try {
    assert.deepEqual(SetJobWage(input), { ok: true, message: "Members earn 25,000 ISK per corp job, before corp tax." });
    assert.deepEqual(SetJobWage({ ...input, payload: { perJob: 0 } }), { ok: true, message: "No wage is paid for corp jobs." });
    assert.deepEqual(SetJobWage({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set the job wage." });
  } finally {
    setActivePlanning(null);
  }
  const text = windowText();
  assert.match(text, /call\('SetJobWage', \{'perJob': value\}\)/);
});

test("calls.SetWalletFloor reaches the active planning and names the refusal", () => {
  const { SetWalletFloor } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { floor: 50000000 } };
  setActivePlanning({
    setWalletFloor(request) {
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      return { success: true, data: { floor: request.floor } };
    },
  });
  try {
    assert.deepEqual(SetWalletFloor(input), { ok: true, message: "Below 50,000,000 ISK the corp sells surplus ore and minerals." });
    assert.deepEqual(SetWalletFloor({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set the wallet floor." });
  } finally {
    setActivePlanning(null);
  }
  const text = windowText();
  assert.match(text, /call\('SetWalletFloor', \{'floor': value\}\)/);
});

test("calls.SetStockReserve reaches the active planning; the Settings page sends it", () => {
  const { SetStockReserve } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { percent: 30 } };
  setActivePlanning({
    setStockReserve(request) {
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      if (request.percent > 100) return { success: false, errorMsg: "PLAYER_CORP_RESERVE_INVALID" };
      return { success: true, data: { percent: request.percent } };
    },
  });
  try {
    assert.deepEqual(SetStockReserve(input), { ok: true, message: "The corp keeps 30% of each ore, mineral and gas stack (minerals: at least 7 days of use) when it sells." });
    assert.equal(SetStockReserve({ ...input, payload: { percent: 0 } }).message, "The corp keeps nothing back beyond what the plans need.");
    assert.deepEqual(SetStockReserve({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set the stock kept back." });
    assert.equal(SetStockReserve({ ...input, payload: { percent: 101 } }).message, "The share kept back must be a whole number from 0 to 100.");
  } finally {
    setActivePlanning(null);
  }
  const text = windowText();
  assert.match(text, /call\('SetStockReserve', \{'percent': value\}\)/);
});

test("calls.SetMarketStance reaches the active planning; the Settings page sends it (V-9)", () => {
  const { SetMarketStance } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { stance: "cautious" } };
  setActivePlanning({
    setMarketStance(request) {
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      if (!["cautious", "steady", "aggressive"].includes(request.stance)) return { success: false, errorMsg: "PLAYER_CORP_STANCE_INVALID" };
      return { success: true, data: { stance: request.stance } };
    },
  });
  try {
    assert.deepEqual(SetMarketStance(input), { ok: true, message: "Cautious: sells only 5% above the higher of cost and the 30-day low, aims at 75% of the corp's costs, sale runs fly at most 5 jumps." });
    assert.deepEqual(SetMarketStance({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can set the market stance." });
    assert.equal(SetMarketStance({ ...input, payload: { stance: "reckless" } }).message, "The stance must be Cautious, Steady or Aggressive.");
  } finally {
    setActivePlanning(null);
  }
  const text = windowText();
  assert.match(text, /call\('SetMarketStance', \{'stance': value\}\)/);
});

test("calls.SetBlueprintFundDivision reaches the active planning; the Settings page sends it", () => {
  const { SetBlueprintFundDivision } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { division: 3 } };
  setActivePlanning({
    setBlueprintFundDivision(request) {
      if (request.division === 0) return { success: false, errorMsg: "PLAYER_CORP_FUND_DIVISION_INVALID" };
      return { success: true, data: { division: request.division } };
    },
  });
  try {
    assert.deepEqual(SetBlueprintFundDivision(input), { ok: true, message: "The blueprint fund now uses wallet division 3. ISK already in the old division stays there." });
    assert.equal(SetBlueprintFundDivision({ ...input, payload: { division: 0 } }).message, "The blueprint fund uses a wallet division from 1 to 7 (1 is the master wallet: nothing is set aside).");
    // Division 1 is the master wallet (#622): accepted, with its own words.
    assert.match(SetBlueprintFundDivision({ ...input, payload: { division: 1 } }).message, /uses the master wallet: nothing is set aside/);
  } finally {
    setActivePlanning(null);
  }
  const text = windowText();
  assert.match(text, /call\('SetBlueprintFundDivision', \{'division': value\}\)/);
  // P4d moved the Blockers aside (and its Blueprints-to-buy card) from corpWindow.py into the
  // kit; the call it pinned is now the kit's own blueprints_to_buy(parent, plans). Pin the
  // CALL line in blocker_aside (8 spaces of indent), not the definition (4 spaces, "def "),
  // so deleting the call turns this row red instead of the def satisfying the pin.
  assert.match(text, /^ {8}blueprints_to_buy\(parent, plans\)$/m);
});

test("the Settings page sends SetDivisionLayout and the Jobs tab reads GetJobBoard", () => {
  const text = windowText();
  // 24 Nov: the picker sends the layout with that one function changed (no swap): dict(layout, **{role: value}).
  assert.match(text, /call\('SetDivisionLayout', \{'layout': dict\(layout, \*\*\{role: value\}\)\}\)/);
  assert.match(text, /remote\('CorpCall', \{'method': 'GetJobBoard', 'payload': \{/);
});

test("calls.SetCenter, SetSecurityFloor and RemoveCenter reach the active planning and name the refusal", () => {
  const { SetCenter, SetSecurityFloor, RemoveCenter } = buildCorpDependencies().calls;
  const input = { characterID: 5, corporationID: 98000001, payload: { stationID: 60000002, roles: ["mining", "combat"], radius: 2 } };
  setActivePlanning(null);
  assert.equal(SetCenter(input).ok, false);
  setActivePlanning({
    setCenter(request) {
      if (request.characterID !== 5) return { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" };
      if (request.stationID === 1) return { success: false, errorMsg: "PLAYER_CORP_CENTER_NO_OFFICE" };
      return { success: true, data: { stationName: "Saisio VII - Moon 1", roles: request.roles, radius: request.radius, decommissioned: false } };
    },
    setSecurityFloor(request) {
      if (request.floor === 7) return { success: false, errorMsg: "PLAYER_CORP_FLOOR_INVALID" };
      return { success: true, data: { kind: request.kind, hullClass: request.hullClass, floor: request.floor } };
    },
    removeCenter: () => ({ success: false, errorMsg: "PLAYER_CORP_CENTER_HQ_STAYS" }),
  });
  try {
    assert.deepEqual(SetCenter(input), { ok: true, message: "Saisio VII - Moon 1 is now a mining base and combat staging, 2 jumps out." });
    assert.deepEqual(SetCenter({ ...input, payload: { stationID: 1 } }), { ok: false, message: "A center needs a corp office at that station. Rent one there in EVE first." });
    assert.deepEqual(SetCenter({ ...input, characterID: 6 }), { ok: false, message: "Only the CEO can change operation centers." });
    assert.deepEqual(SetSecurityFloor({ ...input, payload: { kind: "combat", hullClass: "battlecruiser", floor: -0.3 } }), { ok: true, message: "Battlecruisers rat in systems of -0.3 and above." });
    assert.equal(SetSecurityFloor({ ...input, payload: { kind: "mining", hullClass: "barge", floor: 7 } }).message, "The floor must be a security from -1.0 to 1.0, in steps of 0.1.");
    assert.equal(RemoveCenter(input).message, "The HQ is always a center; it cannot be decommissioned or removed.");
  } finally {
    setActivePlanning(null);
  }
});
