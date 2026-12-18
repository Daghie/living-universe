"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, second migrated page after Centers: the Corp
// window's Work Queue > Copying tab is drawn from layouts/queue.copying.json, with its block
// components in lu_ui.py so corpWindow.py stays under its growth tripwire.
//
// Owner 7 Dec (playing 261207.2): each research center is one collapsible list, closed by
// default; the goal field shows the server's goal (10 by default for a copyable original,
// never a blank box) and saves the player's edit through SetCopyGoal. The copy COUNTS are
// shown exactly as the server sends them (row 91 owns the counting, not this page).
//
// Rows: the shipped layout loads and names only block types the window or the kit draws; the
// headless renderer draws the tab closed, then one center open with its goal fields, then a
// row with no goal (the default 10). None of this starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const LAYOUT = path.join(CLIENT, "layouts", "queue.copying.json");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_copying_probe.py");

// The Copying-specific block types lu_ui_copying_components() registers, pinned so a layout
// type cannot silently come from nowhere (repeat, scroll, hint and empty are the loader's and
// corpWindow.py's own).
const KINDS = ["copy_center", "copy_note"];
const WINDOW_TYPES = ["scroll", "hint", "empty"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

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

test("the Copying tab has a shipped layout file: ASCII, page queue, tab copying, blocks", () => {
  assert.ok(fs.existsSync(LAYOUT), "layouts/queue.copying.json is the Copying tab's layout");
  assert.ok(fs.readFileSync(LAYOUT).every((byte) => byte < 128), "a layout file is ASCII (the client compiles bytes)");
  const layout = JSON.parse(fs.readFileSync(LAYOUT, "utf8"));
  assert.equal(layout.page, "queue");
  assert.equal(layout.tab, "copying");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
});

test("the Copying layout names only block types the window or the kit draws", { skip }, () => {
  const layout = JSON.parse(fs.readFileSync(LAYOUT, "utf8"));
  const types = Array.from(blockTypes(layout, new Set())).sort();
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_copying_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean).sort();
  assert.deepEqual(kinds, KINDS, "lu_ui_copying_components registers the pinned types");
  for (const type of types) {
    if (type === "repeat") continue;
    assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type), `the layout uses ${type}, which nothing draws`);
  }
});

test("the renderer draws the Copying tab from the layout: centers closed, goal field shown, default 10", { skip }, () => {
  const run = spawnSync(python, ["-I", PROBE, "--corp-window", CORP_WINDOW], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  const report = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(report.problems, [], "the renderer reports no problem");
  assert.deepEqual(report.layout, ["queue.copying", true], "the tab drew from layouts/queue.copying.json");
  const closed = report.closed;
  assert.ok(closed.includes("Blueprint originals in your research centers"), "the tab hint draws");
  assert.ok(closed.includes("HQ - JITA IV-4") && closed.includes("RESEARCH CENTER - AMARR VIII"),
    "both research centers show their titles");
  assert.ok(!closed.includes("Rifter blueprint") && !closed.includes("Copies 4"),
    "the lists are closed by default");
  assert.deepEqual(report.closed_edits, [], "no goal field draws while closed");
  const open = report.open;
  assert.ok(open.includes("Rifter blueprint") && open.includes("Copies 4") && open.includes("Coming 2"),
    "an opened center lists its blueprint rows with the server's copy counts");
  assert.ok(open.includes("Goal"), "the goal field's label draws");
  const values = report.open_edits.map((entry) => entry.value);
  assert.deepEqual(values, [6, 10], "the goal fields show the server's goals");
  // Owner 14 Dec: the number box was 40 wide (unreadable); it is at least 60 now.
  assert.ok(report.open_edits.every((entry) => entry.width >= 60), "the goal fields have a readable box");
  // The owner's blank field was its own field Container with no width/height (the row around
  // it was always wide). The probe pins the container that holds the Goal label and the edit
  // (the edit's second ancestor): it must DECLARE a width and a height. Removing them (the
  // old shape) makes this row red even though the stand-in layout would stretch it.
  assert.ok(report.open_edits.every((entry) => entry.ancestors.length > 1 &&
    entry.ancestors[1].given.includes('width') && entry.ancestors[1].given.includes('height') &&
    entry.ancestors[1].w >= 160 && entry.ancestors[1].h >= 20),
    "each goal field declares a width and height on its container: " +
    JSON.stringify(report.open_edits.map((entry) => entry.ancestors[1])));
  const defaults = report.default_edits.map((entry) => entry.value);
  assert.deepEqual(defaults, [10, 0], "a row with no goal shows 10 when copyable, 0 when not");
});

test("the CLI preview tool draws the Copying tab from the layout, centers closed", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-copying-preview-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--view", "queue:copying", "--out", out,
      "--name", "copying"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^layout: queue\.copying applied$/m, run.stdout);
    assert.match(run.stdout, /^problems: 0$/m, run.stdout);
    const dump = fs.readFileSync(path.join(out, "copying.txt"), "utf8");
    assert.ok(dump.includes("Blueprint originals in your research centers"), "the tab drew");
    assert.ok(!dump.includes("Rifter blueprint"), "the centers are closed by default");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
