"use strict";

require("./helpers/testEnv")();

// P4e of the owner's UI framework request (9 Dec 2026): the Corp window's Operations page is
// drawn from layouts/operations.main.json - the side list and the detail (no operation yet,
// a finished op's report, an open op) are blocks in lu_ui_pages.py that call the page's own
// methods, so every control still sends the call it sent (the press rows in
// playerCorpOperationsPress.test.js pin that against fixtures captured from 58adc98d4).
//
// Rows here: the layout ships and names only block types the kit draws; the headless
// preview's text dump from the layout equals the dump the legacy page drew (fixtures in
// fixtures/playerCorp/operations/dumps, captured from 5776735d7 before the migration) at the
// page's three sizes and for 14 mock corps (no op, a draft, a scheduled op, running and
// waiting mining, a running and a returning fleet, finished reports, a plain member's view);
// with no layout the plain page draws the same ops read only; a damaged layout draws what a
// missing one draws; the layout drives the draw order. None of this starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const LAYOUTS = path.join(CLIENT, "layouts");
const HELPERS = path.join(__dirname, "helpers", "playerCorp");
const PREVIEW = path.join(HELPERS, "corp_window_preview.py");
const MOCK = path.join(HELPERS, "corp_window_press_mock.py");
const DUMPS = path.join(__dirname, "fixtures", "playerCorp", "operations", "dumps");

const KINDS = ["operations_none", "operations_op", "operations_report", "operations_side"];
const WINDOW_TYPES = ["empty", "hint", "line", "repeat", "scroll"];
const CASES = ["ceo-empty", "member-empty", "ceo-full", "ceo-draft-fleet", "ceo-draft-mining-share",
  "ceo-scheduled-fleet", "ceo-running-mining", "ceo-waiting-mining", "ceo-running-fleet",
  "ceo-returning-fleet", "ceo-report-mining", "ceo-report-fleet", "member-running-mining",
  "member-draft-fleet"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

function readLayout() {
  return JSON.parse(fs.readFileSync(path.join(LAYOUTS, "operations.main.json"), "utf8"));
}

function blockTypes(value, found) {
  if (Array.isArray(value)) {
    for (const item of value) blockTypes(item, found);
  } else if (value && typeof value === "object") {
    if (typeof value.type === "string") found.add(value.type);
    for (const key of Object.keys(value)) {
      if (key !== "type") blockTypes(value[key], found);
    }
  }
  return found;
}

function preview(args) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-operations-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp-window", CORP_WINDOW, "--out", out]
      .concat(args), { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const name = args[args.indexOf("--name") + 1];
    return { stdout: run.stdout, dump: fs.readFileSync(path.join(out, name + ".txt"), "utf8") };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

// A press case's mock corp, written to a file the preview reads with --corp.
function mock(name) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-operations-mock-"));
  const file = path.join(folder, name + ".json");
  const run = spawnSync(python, ["-I", MOCK, name, file], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return file;
}

function writeLayout(layout) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-operations-layout-"));
  const file = path.join(folder, "operations.main.json");
  fs.writeFileSync(file, JSON.stringify(layout));
  return file;
}

test("the operations layout ships: ASCII, page, tab and blocks", () => {
  const file = path.join(LAYOUTS, "operations.main.json");
  assert.ok(fs.existsSync(file), "layouts/operations.main.json is the Operations page's layout");
  assert.ok(fs.readFileSync(file).every((byte) => byte < 128),
    "a layout file is ASCII (the client compiles bytes)");
  const layout = readLayout();
  assert.equal(`${layout.page}.${layout.tab}`, "operations.main");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1);
});

test("the operations layout names only block types the kit draws", { skip }, () => {
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_operations_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.stdout.trim().split(",").filter(Boolean), KINDS,
    "lu_ui_operations_components registers the pinned types");
  for (const type of blockTypes(readLayout(), new Set())) {
    assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type),
      `the layout uses ${type}, which nothing draws`);
  }
});

for (const size of ["large", "medium", "small"]) {
  test(`the operations page drawn from its layout matches the legacy text dump (${size})`, { skip }, () => {
    const report = preview(["--view", "operations", "--size", size, "--name", `operations-${size}`]);
    assert.match(report.stdout, /^layout: operations\.main applied$/m, report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    assert.equal(report.dump, fs.readFileSync(path.join(DUMPS, `operations-${size}.txt`), "utf8"),
      `the operations page at ${size} draws the same text tree the legacy page drew`);
  });
}

for (const name of CASES) {
  test(`the operations ${name} case draws the legacy text`, { skip }, () => {
    const report = preview(["--view", "operations", "--corp", mock(name), "--name", name]);
    assert.match(report.stdout, /^layout: operations\.main applied$/m, report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    assert.equal(report.dump, fs.readFileSync(path.join(DUMPS, `${name}-large.txt`), "utf8"),
      `the ${name} case draws the text the legacy page drew`);
  });
}

test("with no layout the operations page draws the ops read only", { skip }, () => {
  const report = preview(["--view", "operations", "--corp", mock("ceo-draft-fleet"), "--no-layouts",
    "--name", "ops-fallback"]);
  assert.match(report.stdout, /^layout: operations\.main fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Operations", "Fleet draft", "Testsystem"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  // The controls are the layout's: the fallback draws no button, picker or entry field (a
  // button's label is not in the text dump, the widget kind is) and no Setup card.
  for (const gone of ["Button ", "Combo ", "SingleLineEdit", "SETUP"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone.trim()} control`);
  }
  const layout = preview(["--view", "operations", "--corp", mock("ceo-draft-fleet"),
    "--name", "ops-layout"]);
  for (const control of ["Button ", "Combo ", "SETUP"]) {
    assert.ok(layout.dump.includes(control),
      `the layout draws ${control.trim()} (so the fallback's absence of it bites)`);
  }
});

test("with no layout a finished op's report still draws, read only", { skip }, () => {
  const report = preview(["--view", "operations", "--corp", mock("ceo-report-mining"),
    "--no-layouts", "--name", "ops-report-fallback"]);
  assert.match(report.stdout, /^layout: operations\.main fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  assert.ok(report.dump.includes("Finished"), "the report's page shows its Finished chip");
  assert.ok(!report.dump.includes("Button "), "and no button");
});

test("a damaged operations layout draws exactly what a missing layout draws", { skip }, () => {
  const damaged = JSON.parse(JSON.stringify(readLayout()));
  damaged.blocks = [{ type: "no_such_block" }];
  const corp = mock("ceo-running-mining");
  const broken = preview(["--view", "operations", "--corp", corp, "--layout", writeLayout(damaged),
    "--name", "ops-damaged"]);
  assert.match(broken.stdout, /^layout: operations\.main fallback$/m, broken.stdout);
  const plain = preview(["--view", "operations", "--corp", corp, "--no-layouts",
    "--name", "ops-plain"]);
  assert.equal(broken.dump, plain.dump,
    "a damaged layout draws exactly what a missing layout draws");
});

test("the operations layout drives the draw order (side list and detail swapped)", { skip }, () => {
  const layout = readLayout();
  assert.deepEqual(layout.blocks.map((block) => block.type), ["operations_side", "scroll"],
    "the shipped layout draws the side list before the detail");
  const corp = mock("ceo-running-mining");
  const left = "of 5 open";
  const shipped = preview(["--view", "operations", "--corp", corp, "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: operations\.main applied$/m, shipped.stdout);
  const swapped = JSON.parse(JSON.stringify(layout));
  swapped.blocks.reverse();
  const changed = preview(["--view", "operations", "--corp", corp, "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: operations\.main applied$/m, changed.stdout);
  assert.notEqual(changed.dump, shipped.dump, "swapping the blocks changes the drawn tree");
  const side = (dump) => dump.indexOf(left);
  const body = (dump) => dump.indexOf("ORE MINED");
  assert.ok(side(shipped.dump) >= 0 && body(shipped.dump) >= 0, "both anchors are drawn");
  assert.ok(side(shipped.dump) < body(shipped.dump), "the shipped layout draws the side list first");
  assert.ok(body(changed.dump) < side(changed.dump), "the swapped layout draws the detail first");
});

// Owner 14 Dec (pt1-A fix1): a pilot's status text on its Squads row must end left of the
// squad's order buttons (it ran under them at x 1010-1160 vs buttons 1030-1150).
test("a Squads row's status text never runs under the squad's order buttons", { skip }, () => {
  const file = mock("ceo-running-mining");
  const corp = JSON.parse(fs.readFileSync(file, "utf8"));
  const body = corp.corp || corp;
  for (const attendee of body.ops.ops[0].attendees) attendee.statusText = "Warping to Testsystem, ETA 12 min";
  fs.writeFileSync(file, JSON.stringify(corp));
  const report = preview(["--view", "operations", "--corp", file, "--name", "squad-status"]);
  const lines = report.dump.split("\n");
  const box = (line) => { const m = line.match(/@(\d+),(\d+) (\d+)x(\d+)/); return m && { x: +m[1], w: +m[3] }; };
  const statuses = lines.filter((line) => line.includes("Warping to Testsystem"));
  assert.ok(statuses.length >= 3, "each pilot row draws its status text");
  const buttons = lines.map((line, index) => ({ line, index }))
    .filter((entry) => /Container @\d+,\d+ 120x\d+ align=TORIGHT/.test(entry.line));
  assert.ok(buttons.length >= 2, "the squads draw their order buttons");
  const left = Math.min(...buttons.map((entry) => box(entry.line).x));
  for (const line of statuses) {
    const spot = box(line);
    assert.ok(spot.x + spot.w <= left, `status text ends at ${spot.x + spot.w}, buttons start at ${left}`);
  }
});

// Owner 14 Dec (item 13): a greyed Call now / In 30 min / Schedule says why.
test("a greyed call button says why: no share, not the CEO, already scheduled", { skip }, () => {
  const share = preview(["--view", "operations", "--corp", mock("ceo-draft-mining-share"), "--name", "why-share"]);
  assert.ok(share.dump.includes("Set the pilot profit share to call or schedule."), "no share set");
  const member = preview(["--view", "operations", "--corp", mock("member-draft-fleet"), "--name", "why-member"]);
  assert.ok(member.dump.includes("Only the CEO can call or schedule this op."), "not the CEO");
  const scheduled = preview(["--view", "operations", "--corp", mock("ceo-scheduled-mining"), "--name", "why-sched"]);
  assert.ok(scheduled.dump.includes("Already scheduled: In 30 min is off."), "already scheduled");
  const ready = preview(["--view", "operations", "--corp", mock("ceo-draft-fleet"), "--name", "why-none"]);
  assert.ok(!ready.dump.includes("Set the pilot profit share") && !ready.dump.includes("Only the CEO") &&
    !ready.dump.includes("Already scheduled"), "an enabled Call now shows no reason");
});

test("typing 0 into Attendee share while the share is unset sends the 0", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-share0-"));
  try {
    const file = path.join(out, "press.json");
    const run = spawnSync(python, ["-I", path.join(HELPERS, "corp_window_press.py"), "--corp-window", CORP_WINDOW,
      "--case", "ceo-draft-mining-share", "--type", "0", "--out", file], { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const sent = [];
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line.startsWith("{\"enabled\"")) continue;
      const control = JSON.parse(line.replace(/,$/, ""));
      if (control.kind === "SingleLineEditInteger") for (const press of control.presses) sent.push(...press.sent);
    }
    assert.ok(sent.some((call) => call.method === "SetOpRules" && call.payload.attendeeSharePercent === 0),
      "Enter on a typed 0 commits the share: " + JSON.stringify(sent));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
