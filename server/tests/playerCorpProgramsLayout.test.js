"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, fourth batch (7 Dec 2026): the Corp window's
// Programs page (Ore buyback, SRP and SRP claims, the cards the four money presses live in)
// is drawn from layouts/programs.main.json, with its block components in lu_ui.py so
// corpWindow.py stays under its growth tripwire. PagePrograms only binds the scope the
// layout names; a missing or broken layout draws a plain read-only list with no control.
//
// Rows: the shipped layout loads and names only block types the kit draws; the headless
// preview draws the page from the layout in both card states and its full text dump equals
// the dump the legacy page drew (fixtures captured from d9c420cac before the migration; at
// the union merges db44771f6 and d53fdaca5 only the nav block was refreshed for the 87
// line's "My miners"
// entry - the page body is unchanged);
// with no layout the plain fallback draws and holds no press; a copy of the layout with two
// blocks swapped changes the draw order; and every press the page can send (SetBuyback,
// SetSrp, ApproveClaim, DenyClaim) sends the same call and payload the legacy page sent.
// None of this starts the EVE client.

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
const LAYOUT = path.join(CLIENT, "layouts", "programs.main.json");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_programs_probe.py");
const FIXTURES = path.join(__dirname, "fixtures", "playerCorp", "programs");

// The block types lu_ui_programs_components() registers, pinned so a layout type cannot
// silently come from nowhere (columns is the kit's shared two-column block).
const KINDS = ["columns", "program_buyback", "program_claims", "program_srp"];
const WINDOW_TYPES = ["empty", "hint", "line", "repeat", "scroll"];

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
  return JSON.parse(fs.readFileSync(LAYOUT, "utf8"));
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

// One preview run: draws the view with the given extra arguments and returns its dump and
// its stdout (the 'layout:' line says whether the page was drawn from its layout file).
function preview(args) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-programs-"));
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

// The probe draws the page in the edit state and presses each control on a fresh window,
// recording the call the press sent. One run serves every press row.
let pressed = null;
function presses() {
  if (pressed) return pressed;
  const run = spawnSync(python, ["-I", PROBE, "--corp-window", CORP_WINDOW], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  pressed = JSON.parse(lines[lines.length - 1]);
  return pressed;
}

// What each press must send: the legacy page's call and payload, captured from d9c420cac
// with this probe before the migration (the method is the page's own start_call method, not
// a CorpCall wrapper, so the authority path is unchanged too).
const PRESSES = {
  buyback_field: [["SetBuyback", { percent: 91 }]],
  buyback_slider: [["SetBuyback", { percent: 95 }]],
  srp_enabled: [["SetSrp", { enabled: false }]],
  srp_cover_idle: [["SetSrp", { coverIdle: true }]],
  srp_basis: [["SetSrp", { basis: "fixed" }]],
  srp_percent: [["SetSrp", { percent: 75 }]],
  srp_auto_approve: [["SetSrp", { autoApproveLimit: 5000000 }]],
  srp_classes: [["SetSrp", { hullClass: "frigate", amount: 1500000 }]],
  claim_approve: [["ApproveClaim", { claimID: "c1" }]],
  claim_deny: [["DenyClaim", { claimID: "c1" }]],
};

test("the programs page has a shipped layout file: ASCII, page, tab and blocks", () => {
  assert.ok(fs.existsSync(LAYOUT), "layouts/programs.main.json is the programs page's layout");
  assert.ok(fs.readFileSync(LAYOUT).every((byte) => byte < 128),
    "a layout file is ASCII (the client compiles bytes)");
  const layout = readLayout();
  assert.equal(`${layout.page}.${layout.tab}`, "programs.main", "the file names its page and tab");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
});

test("the programs layout names only block types the kit draws", { skip }, () => {
  const layout = readLayout();
  const types = Array.from(blockTypes(layout, new Set())).sort();
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_programs_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean);
  assert.deepEqual(kinds, KINDS, "lu_ui_programs_components registers the pinned types");
  for (const type of types) {
    assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type),
      `the layout uses ${type}, which nothing draws`);
  }
});

for (const [state, view] of [["summary", "programs:summary"], ["edit", "programs"]]) {
  for (const size of ["large", "medium", "small"]) {
    test(`the programs page (${state}) drawn from its layout matches the legacy text dump (${size})`, { skip }, () => {
      const report = preview(["--view", view, "--size", size, "--name", `programs-${state}-${size}`]);
      assert.match(report.stdout, /^layout: programs\.main applied$/m, report.stdout);
      assert.match(report.stdout, /^problems: 0$/m, report.stdout);
      const fixture = fs.readFileSync(path.join(FIXTURES, `programs-${state}-${size}.txt`), "utf8");
      assert.equal(report.dump, fixture,
        `the programs page at ${size} draws the same text tree the legacy page drew`);
    });
  }
}

test("with no layout the programs page draws a plain read-only list with no control", { skip }, () => {
  const report = preview(["--view", "programs:summary", "--no-layouts", "--name", "programs-fallback"]);
  assert.match(report.stdout, /^layout: programs\.main fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["PROGRAMS", "Ore buyback", "Price  90% of regional value",
    "Ship replacement (SRP)", "SRP CLAIMS"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  assert.doesNotMatch(report.dump, /\b(Button|Slider|SingleLineEditInteger|Combo|Clickable) @/,
    "the fallback draws no press widget");
  for (const label of ["Edit", "Done", "Approve", "Deny"]) {
    assert.ok(!report.dump.includes(`text="${label}"`), `the fallback draws no ${label} press`);
  }
});

test("the programs layout drives the block order (two left blocks swapped)", { skip }, () => {
  const layout = readLayout();
  const shipped = preview(["--view", "programs", "--layout", writeLayout(layout), "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: programs\.main applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes("Ore buyback") && shipped.dump.includes("SRP CLAIMS"),
    "both card anchors are drawn");
  assert.ok(shipped.dump.indexOf("Ore buyback") < shipped.dump.indexOf("SRP CLAIMS"),
    "the shipped layout draws the buyback card before the claims card");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].left[0], swapped.blocks[0].left[1]] = [swapped.blocks[0].left[1], swapped.blocks[0].left[0]];
  const changed = preview(["--view", "programs", "--layout", writeLayout(swapped), "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: programs\.main applied$/m, changed.stdout);
  assert.ok(changed.dump.includes("Ore buyback") && changed.dump.includes("SRP CLAIMS"),
    "both card anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf("SRP CLAIMS") < changed.dump.indexOf("Ore buyback"),
    "the swapped layout draws the claims card before the buyback card");
});

test("the programs page is drawn from its layout, not its own code", { skip }, () => {
  const report = presses();
  assert.deepEqual(report.problems, [], "the renderer reports no problem");
  assert.deepEqual(report.layout, ["programs.main", true],
    "the page drew from layouts/programs.main.json");
});

for (const [name, expected] of Object.entries(PRESSES)) {
  test(`the ${name} press sends the legacy SetBuyback/SetSrp/ApproveClaim/DenyClaim call`, { skip }, () => {
    const report = presses();
    assert.deepEqual(report.problems, [], "the renderer reports no problem");
    assert.deepEqual(report.presses[name].sends, expected,
      `${name} sends the same method and payload the legacy page sent`);
  });
}

function writeLayout(layout) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-programs-layout-"));
  const file = path.join(folder, "programs.main.json");
  fs.writeFileSync(file, JSON.stringify(layout));
  return file;
}
