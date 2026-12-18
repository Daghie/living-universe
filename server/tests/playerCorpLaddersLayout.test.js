"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request (25 Nov 2026): the Corp window's Ladders page is
// drawn from layouts/ladders.main.json, with its block components in lu_ui.py so
// corpWindow.py stays under its growth tripwire. The layout decides the bar, the picker on
// the left and the right side's help, setup problems, All view or one ladder's steps; each
// ladder's first step can open its step card.
//
// Rows: the shipped layout loads and names only block types the window or the kit draws; the
// headless preview tool draws every view, every ladder and an opened step from it; the CLI
// preview run says which layout it applied; a server without reference data keeps its
// message; and with the layout taken away the page draws its plain read-only list. None of
// this starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const LAYOUT = path.join(CLIENT, "layouts", "ladders.main.json");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_ladders_probe.py");

// The block types lu_ui_ladders_components() registers, pinned so a layout type cannot
// silently come from nowhere (repeat and card are the loader's and the kit's own).
const KINDS = ["card", "ladders_all", "ladders_bar", "ladders_body", "ladders_help",
  "ladders_left", "ladders_pi", "ladders_pick", "ladders_problems", "ladders_right", "ladders_steps"];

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

function probe(args) {
  const run = spawnSync(python, ["-I", PROBE].concat(args), { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("the Ladders page has a shipped layout file: ASCII, page ladders, tab main, blocks", () => {
  assert.ok(fs.existsSync(LAYOUT), "layouts/ladders.main.json is the Ladders page's layout");
  assert.ok(fs.readFileSync(LAYOUT).every((byte) => byte < 128),
    "a layout file is ASCII (the client compiles bytes)");
  const layout = readLayout();
  assert.equal(layout.page, "ladders");
  assert.equal(layout.tab, "main");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
});

test("the layout names only block types the kit draws, and keeps the picker before the view", { skip }, () => {
  const probeSource = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_ladders_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probeSource, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean).sort();
  assert.deepEqual(kinds, KINDS, "lu_ui_ladders_components registers the pinned types");
  const layout = readLayout();
  for (const type of blockTypes(layout, new Set())) {
    if (type === "repeat") continue;
    assert.ok(KINDS.includes(type), `ladders.main.json uses ${type}, which nothing draws`);
  }
  const body = layout.blocks[0];
  assert.equal(body.type, "ladders_body", "the page has one body");
  const order = body.blocks.map((block) => block.type);
  assert.deepEqual(order, ["ladders_bar", "ladders_left", "ladders_right"],
    "the bar, the picker and the view draw in the page's order");
});

test("the preview tool draws every Ladders view, ladder and opened step from the layout", { skip }, () => {
  const report = probe(["--corp-window", CORP_WINDOW]);
  assert.deepEqual(report.problems, [], "the renderer reports no problem");
  assert.deepEqual(report.layout, ["ladders.main", true], "the page drew from layouts/ladders.main.json");
  assert.equal(Object.keys(report.states).length, 30, "every view, ladder and step state drew");
  assert.deepEqual(report.layouts["help"], ["ladders.main", true]);
  assert.deepEqual(report.layouts["step:miner:1"], ["ladders.main", true]);
  const states = report.states;
  for (const want of ["Setup problems", "what is stuck", "Fleet Logistics 1 has no fit",
    "Fix opens the step with the full advice.", "31 skills, every member"]) {
    assert.ok(states["default"].includes(want), `the default view draws ${JSON.stringify(want)}`);
  }
  for (const want of ["Ladders:", "Occupations:", "match occupation and step"]) {
    assert.ok(states["help"].includes(want), `the help page draws ${JSON.stringify(want)}`);
  }
  assert.ok(states["all"].includes("every member"), "the All view says every member");
  // Owner playtest 15 Dec, item 14: PI is a ladder entry under All, always drawn.
  const pick = states["default"].split("\n").map((line) => line.trim());
  const allAt = pick.findIndex((line) => line.endsWith('text="All"'));
  const piAt = pick.findIndex((line) => /text="[^"]*\bPI"$/.test(line));
  assert.ok(allAt >= 0 && piAt > allAt, "the picker lists PI right under All");
  for (const want of ["PI blocked:", "Pilot One (step 2)", "Last pickup", "Next pickup"]) {
    assert.ok(states["pi"].includes(want), `the PI view draws ${JSON.stringify(want)}`);
    assert.ok(states["all"].includes(want), `the All view carries the PI row: ${JSON.stringify(want)}`);
  }
  assert.ok(states["pi:none"].includes("no PI pilots yet"), "the PI view says when nobody is a PI pilot");
  assert.ok(states["all:pi-none"].includes("no PI pilots yet"), "the All view says it too");
  assert.ok(states["pi:running"].includes("PI running") && states["pi:running"].includes("Next pickup due now"),
    "a running PI row says running and the due pickup");
  assert.ok(!states["default"].includes("PI blocked:"), "the header strip no longer carries the PI row");
  // Item 15: the help page describes every ladder and role, the Combat Supply Hauler text moved there.
  for (const want of ["Miner", "Combat", "Fleet Logistics", "Explorer", "Industrial", "Salvager", "Mining Logistics",
    "Combat Supply Hauler", "Tackle", "Scout", "Hauler", "Trader", "Scientist", "PI", "All"]) {
    assert.ok(states["help"].includes(`text="${want}  `), `the help page describes ${want}`);
  }
  assert.ok(states["help"].includes("hauls supplies for the combat center; not a remote-repair role"),
    "the Combat Supply Hauler text is in the help page");
  assert.ok(!states["row:combatCommand"] || !states["row:combatCommand"].includes("hauls supplies for the combat center"),
    "and no longer on the ladder's own page");
  assert.ok(states["step:miner:1"].includes("Flying it"), "an opened step draws its body");
  assert.ok(states["step:miner:1"].includes("Nothing stuck on this step."),
    "an opened step with no advice says so");
  assert.ok(states["member:problems"].includes("Only the CEO can fix these."),
    "a member is told only the CEO can fix these");
  for (const label of ["no-refdata", "no-setup"]) {
    assert.deepEqual(report.layouts[label], null, `${label} never asks for a layout`);
    assert.ok(states[label].includes("Ladders need reference data on this server."),
      `${label} keeps the reference-data message`);
  }
});

test("with the layout taken away the page draws its plain read-only list", { skip }, () => {
  const report = probe(["--corp-window", CORP_WINDOW, "--layouts", "none"]);
  assert.deepEqual(report.problems, [], "the plain list draws without a problem");
  assert.deepEqual(report.layouts["default"], ["ladders.main", false],
    "the page reports that it drew from its own code");
  const shown = report.states["default"];
  assert.ok(shown.includes("Setup problems") && shown.includes("what is stuck"),
    "the plain list keeps the picker rows");
  assert.ok(shown.includes("Fleet Logistics 1 has no fit"), "the plain list keeps the problem lines");
  assert.ok(!shown.includes("Fix opens the step with the full advice."),
    "the plain list has no setup-problems card sentence");
  assert.ok(!shown.includes("NOT FLOWN YET"), "the plain list has no Not flown yet card");
});

test("the CLI preview run reports the applied layout and the same page", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-ladders-preview-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--view", "ladders", "--out", out, "--name", "ladders"],
      { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^layout: ladders\.main applied$/m, run.stdout);
    assert.match(run.stdout, /^problems: 0$/m, run.stdout);
    const dump = fs.readFileSync(path.join(out, "ladders.txt"), "utf8");
    assert.ok(dump.includes("Setup problems") && dump.includes("Fleet Logistics 1 has no fit"),
      "the CLI dump shows the picker and the setup problems");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
