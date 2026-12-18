"use strict";

require("./helpers/testEnv")();

// P4e Operations + Members Summary (owner order 7 Dec 14:57, UI-P4-PLAN item 6): the two
// pages that PRESS things move onto the UI framework with no press change. These rows press
// EVERY control the page draws (corp_window_press.py: buttons, links, chips, switches, every
// option of every combo, a typed value in every number field, every entry of the + New op
// menu), on a fresh draw each, and compare the remote calls each press sent (method +
// payload) and the window state it changed with fixtures captured from the legacy page
// (58adc98d4, before the migration). A migrated page must send exactly the same calls.
// A control the page draws disabled is listed with enabled=false and has no presses.
// None of this starts the EVE client or reads a database.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const HELPERS = path.join(__dirname, "helpers", "playerCorp");
const PRESS = path.join(HELPERS, "corp_window_press.py");
const FIXTURES = path.join(__dirname, "fixtures", "playerCorp", "operations", "press");

const OPS_CASES = ["ceo-empty", "member-empty", "ceo-full", "ceo-draft-fleet", "ceo-draft-fleet-who",
  "ceo-draft-fleet-share", "ceo-draft-roam", "ceo-draft-mining-share", "ceo-scheduled-fleet",
  "ceo-scheduled-mining", "ceo-running-mining", "ceo-waiting-mining", "ceo-running-fleet",
  "ceo-returning-fleet", "ceo-report-mining", "ceo-report-fleet", "member-running-mining",
  "member-draft-fleet"];
const SUMMARY_CASES = ["summary-ceo", "summary-ceo-changed", "summary-ceo-busy", "summary-member",
  "summary-ceo-warnings", "summary-ceo-top"];
const CASES = SUMMARY_CASES.concat(OPS_CASES);

// Every server method the two pages can send (item 87 adds EmergencyDraftOp); each must appear in at least one fixture, so a
// fixture set that lost a control (or never had it) cannot pass.
const METHODS = ["CallOp", "ScheduleOp", "CloseOp", "ReinforceOp", "RecallOp", "CreateOp", "SetOpSlots",
  "SetOpRules", "OrderSquad", "SetMemberRole", "SetOpTarget", "SetOpRoamLength", "SetOpHoldLimit",
  "SetOpRole", "SetOpEscape", "EmergencyDraftOp"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

// Presses one case on the given corpWindow.py (default: this tree's) and returns the text
// the helper wrote (one control a line) plus its stdout.
function press(name, extra = [], corpWindow = CORP_WINDOW) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-press-"));
  try {
    const file = path.join(out, `${name}.json`);
    const run = spawnSync(python, ["-I", PRESS, "--corp-window", corpWindow, "--case", name, "--out", file]
      .concat(extra), { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return { text: fs.readFileSync(file, "utf8"), stdout: run.stdout };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8");
}

function callsOf(document) {
  const found = [];
  for (const control of document.controls) {
    for (const pressed of control.presses) {
      for (const sent of pressed.sent) found.push(sent);
      for (const entry of pressed.menu || []) for (const sent of entry.sent) found.push(sent);
    }
  }
  return found;
}

function methodOf(sent) {
  return sent.method === "CorpCall" ? sent.payload.method : sent.method;
}

for (const name of CASES) {
  test(`press every control: ${name} sends exactly the legacy calls`, { skip }, () => {
    const drawn = press(name);
    assert.equal(drawn.text, fixture(name),
      `${name}: a control's call, payload, state change or enabled flag differs from the legacy fixture`);
    assert.match(drawn.stdout, /, 0 problems/, "no press raised");
  });
}

test("the press fixtures cover every server method the two pages send", () => {
  const seen = new Set();
  for (const name of CASES) {
    for (const sent of callsOf(JSON.parse(fixture(name)))) seen.add(methodOf(sent));
  }
  for (const method of METHODS) assert.ok(seen.has(method), `no fixture presses ${method}`);
});

test("the Emergency draft picker's All presses EmergencyDraftOp with roles [] (the whole fleet)", () => {
  // METHODS only names the method; All (value '') must itself be clickable, so assert its payload.
  for (const name of ["ceo-running-mining", "ceo-waiting-mining", "ceo-running-fleet"]) {
    const drafts = callsOf(JSON.parse(fixture(name))).filter((sent) => methodOf(sent) === "EmergencyDraftOp");
    assert.ok(drafts.some((sent) => sent.payload.payload.roles.length === 0),
      `${name}: no press sends EmergencyDraftOp with roles []`);
    assert.ok(drafts.some((sent) => sent.payload.payload.roles.length === 1), `${name}: a single role is pressable`);
  }
});

test("the + New op menu presses CreateOp for mining, fleet and roam", () => {
  const document = JSON.parse(fixture("ceo-empty"));
  const menus = [];
  for (const control of document.controls) {
    for (const pressed of control.presses) if (pressed.menu) menus.push(pressed.menu);
  }
  // The empty page draws the + New op menu button (list side) and the two body buttons.
  assert.ok(menus.length >= 1, "the + New op button opens a menu");
  const payloads = menus[0].map((entry) => JSON.stringify(entry.sent));
  assert.deepEqual(payloads, [
    JSON.stringify([{ method: "CreateOp", payload: {} }]),
    JSON.stringify([{ method: "CreateOp", payload: { here: true } }]),
    JSON.stringify([{ method: "CreateOp", payload: { type: "fleet" } }]),
    JSON.stringify([{ method: "CreateOp", payload: { roamLength: 3, type: "roam" } }]),
  ]);
});

test("Change presses SetMemberRole with the character and the picked career, only when it differs", () => {
  const changed = JSON.parse(fixture("summary-ceo-changed"));
  const change = changed.controls.filter((control) => control.label === "Change");
  assert.equal(change.length, 1, "one Change button on the Summary tab");
  assert.equal(change[0].enabled, true);
  const sent = change[0].presses[0].sent;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "SetMemberRole");
  assert.deepEqual(Object.keys(sent[0].payload).sort(), ["careerRole", "characterID"]);
  // Same career as the member's own: Change is drawn disabled and cannot press.
  const same = JSON.parse(fixture("summary-ceo")).controls.filter((control) => control.label === "Change");
  assert.equal(same.length, 1);
  assert.equal(same[0].enabled, false);
  assert.deepEqual(same[0].presses, []);
  // Busy window: disabled too, whatever career is picked.
  const busy = JSON.parse(fixture("summary-ceo-busy")).controls.filter((control) => control.label === "Change");
  assert.equal(busy[0].enabled, false);
  // A member who is not the CEO is not offered the career control at all.
  const member = JSON.parse(fixture("summary-member")).controls.filter((control) => control.label === "Change");
  assert.equal(member.length, 0);
});

test("a member (not the CEO) can press nothing that sends a call on the Operations page", () => {
  for (const name of ["member-empty", "member-running-mining", "member-draft-fleet"]) {
    const calls = callsOf(JSON.parse(fixture(name))).map(methodOf);
    assert.deepEqual(calls.filter((method) => method !== "GetCorp"), [],
      `${name}: a non-CEO control sent ${calls.join(", ")}`);
  }
});

test("at the open-op limit the New op buttons are disabled with the limit hint", () => {
  const document = JSON.parse(fixture("ceo-full"));
  const news = document.controls.filter((control) => /New op|Mining op|Fleet op/.test(control.label));
  assert.ok(news.length >= 1, "the page draws the New op controls");
  for (const control of news) {
    assert.equal(control.enabled, false, `${control.label} is disabled at the limit`);
    assert.deepEqual(control.presses, []);
  }
});

test("the press helper bites: a payload field changed in a copy of the window changes the press", { skip }, () => {
  // Mutant: the Cancel button sends opID under another name. The press row must see it.
  const source = fs.readFileSync(CORP_WINDOW, "utf8");
  const mutated = source.replace("args=('CloseOp', {'opID': opID})", "args=('CloseOp', {'opId': opID})");
  // The migrated page draws Cancel from the Corp chunk; mutate whichever file holds the call.
  const holder = mutated === source ? path.join(CLIENT, "lu_ui_pages.py") : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-press-mutant-"));
  try {
    for (const name of fs.readdirSync(CLIENT)) {
      if (name.endsWith(".py")) fs.copyFileSync(path.join(CLIENT, name), path.join(dir, name));
    }
    fs.cpSync(path.join(CLIENT, "layouts"), path.join(dir, "layouts"), { recursive: true });
    const target = path.join(dir, holder ? "lu_ui_pages.py" : "corpWindow.py");
    const text = fs.readFileSync(target, "utf8");
    const changed = text.replace(/\('CloseOp', \{'opID': opID\}\)/, "('CloseOp', {'opId': opID})");
    assert.notEqual(changed, text, "the mutant changed the Cancel payload");
    fs.writeFileSync(target, changed);
    const drawn = press("ceo-draft-fleet", [], path.join(dir, "corpWindow.py"));
    assert.notEqual(drawn.text, fixture("ceo-draft-fleet"), "the changed payload is visible in the press");
    assert.match(drawn.text, /"opId"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A custom layout that holds a repeat block can rebind the scope values the two press pages'
// builders read (`repeat ... as:"ops"`), which turned "+ New op" on at the open-op limit. The
// two pages refuse such a layout and draw their own plain page (no controls). The layout is
// written into a COPY of the client folder; nothing in the tree changes.
function clientCopy(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-press-repeat-"));
  for (const name of fs.readdirSync(CLIENT)) {
    if (name.endsWith(".py")) fs.copyFileSync(path.join(CLIENT, name), path.join(dir, name));
  }
  fs.cpSync(path.join(CLIENT, "layouts"), path.join(dir, "layouts"), { recursive: true });
  for (const [name, layout] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, "layouts", name), JSON.stringify(layout));
  }
  return dir;
}

test("an operations layout with a repeat that shadows ops draws the plain page: no live + New op, no CreateOp", { skip }, () => {
  const shadow = { page: "operations", tab: "main", version: 1, blocks: [
    { type: "repeat", in: "[corp]", as: "ops", blocks: [
      { type: "repeat", in: "[[]]", as: "open_ops", blocks: [{ type: "operations_side" }] }] },
    { type: "scroll", key: "detail", blocks: [{ type: "operations_none" }, { type: "operations_report" },
      { type: "operations_op" }] }] };
  const dir = clientCopy({ "operations.main.json": shadow });
  try {
    // ceo-full sits at the 5/5 open-op limit: the shipped page draws "+ New op" disabled.
    const drawn = press("ceo-full", [], path.join(dir, "corpWindow.py"));
    const document = JSON.parse(drawn.text);
    const live = document.controls.filter((control) => control.enabled && control.presses.length);
    assert.deepEqual(live, [], "the plain page draws no live control");
    assert.deepEqual(callsOf(document), [], "and no press sends a call (no CreateOp)");
    // Bite: the shipped layout (fixture) draws live controls, so "none" above is a real change.
    const shipped = JSON.parse(fixture("ceo-full"));
    assert.ok(shipped.controls.some((control) => control.enabled && control.presses.length),
      "the layout page draws live controls (so the plain page's absence of them bites)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a members.summary layout with a repeat draws the plain tab: no Change control", { skip }, () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(CLIENT, "layouts", "members.summary.json"), "utf8"));
  const wrapped = Object.assign({}, shipped, { blocks: [
    { type: "repeat", in: "[1]", as: "spare", blocks: shipped.blocks }] });
  const dir = clientCopy({ "members.summary.json": wrapped });
  try {
    const drawn = press("summary-ceo-changed", [], path.join(dir, "corpWindow.py"));
    const document = JSON.parse(drawn.text);
    assert.deepEqual(document.controls.filter((control) => control.label === "Change"), [],
      "the plain Summary tab draws no Change control");
    assert.deepEqual(callsOf(document).filter((sent) => methodOf(sent) === "SetMemberRole"), [],
      "and nothing presses SetMemberRole (the tab strip still reads member detail)");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Round 2 (R1): a repeat nested under a container key other than `blocks` (columns left/right)
// is found too, so the plain page is drawn whatever the container.
const SHADOW_REPEAT = { type: "repeat", in: "[corp]", as: "ops", blocks: [
  { type: "repeat", in: "[[]]", as: "open_ops", blocks: [{ type: "operations_side" }] }] };

test("L6: an operations repeat inside columns.left draws the plain page: no live control, no CreateOp", { skip }, () => {
  const layout = { page: "operations", tab: "main", version: 1, blocks: [
    { type: "columns", left: [SHADOW_REPEAT], right: [{ type: "operations_none" }, { type: "operations_report" },
      { type: "operations_op" }] }] };
  const dir = clientCopy({ "operations.main.json": layout });
  try {
    const document = JSON.parse(press("ceo-full", [], path.join(dir, "corpWindow.py")).text);
    assert.deepEqual(document.controls.filter((control) => control.enabled && control.presses.length), []);
    assert.deepEqual(callsOf(document), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("L8: operations_none in columns.left under a shadowing repeat: Mining op / Fleet op not live, no CreateOp", { skip }, () => {
  const layout = { page: "operations", tab: "main", version: 1, blocks: [
    { type: "columns", left: [{ type: "repeat", in: "[[]]", as: "open_ops", blocks: [
      { type: "repeat", in: "[none]", as: "chosen", blocks: [{ type: "operations_none" }] }] }],
    right: [{ type: "operations_side" }, { type: "operations_op" }] }] };
  const dir = clientCopy({ "operations.main.json": layout });
  try {
    const document = JSON.parse(press("ceo-full", [], path.join(dir, "corpWindow.py")).text);
    const live = document.controls.filter((control) => control.enabled && control.presses.length);
    assert.deepEqual(live.filter((control) => /Mining op|Fleet op/.test(control.label)), []);
    assert.deepEqual(callsOf(document).filter((sent) => methodOf(sent) === "CreateOp"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a members.summary layout with a repeat in columns.left draws the plain tab: no Change control", { skip }, () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(CLIENT, "layouts", "members.summary.json"), "utf8"));
  const wrapped = Object.assign({}, shipped, { blocks: [
    { type: "columns", left: [{ type: "repeat", in: "[1]", as: "spare", blocks: shipped.blocks }], right: [] }] });
  const dir = clientCopy({ "members.summary.json": wrapped });
  try {
    const document = JSON.parse(press("summary-ceo-changed", [], path.join(dir, "corpWindow.py")).text);
    assert.deepEqual(document.controls.filter((control) => control.label === "Change"), []);
    assert.deepEqual(callsOf(document).filter((sent) => methodOf(sent) === "SetMemberRole"), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
