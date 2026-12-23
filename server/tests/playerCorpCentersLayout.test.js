"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request (25 Nov 2026), first migrated page after the pilot:
// the Corp window's Centers page is drawn from layouts/centers.main.json, with its block
// components in lu_ui.py so corpWindow.py stays under its growth tripwire.
//
// Owner 7 Dec (playing 261207.2): the distribution boxes per center are one collapsible
// field, closed by default, and refining has no pilot distribution so its box never draws;
// the work line under the boxes always carries the sale count (0 when none).
//
// Rows: the shipped layout loads and names only block types the window or the kit draws; the
// headless preview tool draws the page from it, with the boxes closed and no refining box,
// then with one center opened; and the CLI preview run says which layout it applied. None of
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
const LAYOUT = path.join(CLIENT, "layouts", "centers.main.json");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const MOCK = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_centers.json");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_centers_probe.py");

// The center-specific block types lu_ui_centers_components() registers, pinned so a layout
// type cannot silently come from nowhere (repeat, scroll, empty and line are the loader's
// and corpWindow.py's own).
const KINDS = ["card", "center_add", "center_distribution", "center_floors", "center_member_note",
  "center_proposals", "center_ranges", "center_row", "center_shortfall", "center_waiting"];
const WINDOW_TYPES = ["scroll", "empty", "line"];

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

function findBlock(value, match) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findBlock(item, match);
      if (hit) return hit;
    }
  } else if (value && typeof value === "object") {
    if (match(value)) return value;
    for (const key of Object.keys(value)) {
      const hit = findBlock(value[key], match);
      if (hit) return hit;
    }
  }
  return null;
}

test("the Centers page has a shipped layout file: ASCII, page centers, tab main, blocks", () => {
  assert.ok(fs.existsSync(LAYOUT), "layouts/centers.main.json is the Centers page's layout");
  assert.ok(fs.readFileSync(LAYOUT).every((byte) => byte < 128), "a layout file is ASCII (the client compiles bytes)");
  const layout = readLayout();
  assert.equal(layout.page, "centers");
  assert.equal(layout.tab, "main");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
});

test("the layout names only block types the window or the kit draws, and its page order", { skip }, () => {
  const layout = readLayout();
  const types = Array.from(blockTypes(layout, new Set())).sort();
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_centers_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean).sort();
  assert.deepEqual(kinds, KINDS, "lu_ui_centers_components registers the pinned types");
  for (const type of types) {
    if (type === "repeat") continue;
    assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type), `the layout uses ${type}, which nothing draws`);
  }
  const scroll = findBlock(layout, (block) => block.type === "scroll");
  assert.equal(scroll.key, "centers", "the page keeps its scroll position under the old key");
  const repeat = findBlock(layout, (block) => block.type === "repeat");
  assert.equal(repeat.in, "rows", "the center rows come from the scope's rows");
  assert.equal(repeat.as, "entry");
  assert.ok(findBlock(repeat, (block) => block.type === "center_row"), "each row is a center_row block");
  assert.ok(findBlock(layout, (block) => block.type === "center_member_note" && block.unless === "isCEO"),
    "a member is told only the CEO changes these");
});

test("the preview tool draws the Centers page from the layout: boxes closed, no refining box, selling counted", { skip }, () => {
  const run = spawnSync(python, ["-I", PROBE, "--corp", MOCK, "--corp-window", CORP_WINDOW], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  const report = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(report.problems, [], "the renderer reports no problem");
  assert.deepEqual(report.layout, ["centers.main", true], "the page drew from layouts/centers.main.json");
  const closed = report.closed;
  assert.ok(closed.includes("Pilot distribution"), "the mode switch and its hint draw");
  assert.ok(closed.includes("+ Distribution"), "each center's boxes are one collapsible field, closed");
  assert.ok(closed.includes("155 batches, 6 building, 16 researching, 0 selling"),
    "the work line carries the sale count, 0 when none");
  assert.ok(closed.includes("short 3: 2 hull too small for this sec, 1 out of range, 0 held/on op"),
    "a center below its minimum says why it is short");
  assert.ok(closed.includes("1 selling"), "a trade hub draws its sale count");
  assert.ok(!closed.includes("Miners here"), "the boxes are closed by default");
  assert.ok(!closed.includes("Refining here"), "refining has no pilot distribution, so it has no box");
  const open = report.open;
  assert.ok(open.includes("- Distribution"), "opening one center flips its field open");
  assert.ok(open.includes("Miners here") && open.includes("Trade here"), "the open field lists its role boxes");
  assert.ok(!open.includes("Refining here"), "the refining box stays out even when the server sends one");
});

test("the CLI preview run reports the applied layout and the same closed page", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-centers-preview-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp", MOCK, "--view", "centers", "--out", out,
      "--name", "centers"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^layout: centers\.main applied$/m, run.stdout);
    assert.match(run.stdout, /^problems: 0$/m, run.stdout);
    const dump = fs.readFileSync(path.join(out, "centers.txt"), "utf8");
    assert.ok(dump.includes("+ Distribution"), "the CLI dump shows the closed field");
    assert.ok(!dump.includes("Miners here") && !dump.includes("Refining here"), "nothing opens or refines by default");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// Owner 22 Dec (1.0.2): in the open Distribution field a two-digit value showed only its last digit (box too narrow
// for two digits) and the two longest labels ran under the box. Widths are read off the drawn
// page with the preview tool's stand-in measure, 6 points a letter; it is not the client's font.
const LETTER = 6;
const LINE = 16;
// A number box with its arrows needs this much for a value of so many digits: 44 shows one
// digit and not two (seen in the client); the 60 and 72 point boxes of this window show 100 and 1000.
const boxFor = (value) => 38 + LETTER * String(value).length;
const AT_LEAST = "At least this many stay here; the rest follow the split. 0 = no minimum.";
const BUILDERS = "Builders move here to meet this minimum.";
// Every role that gets a minimum box, with the server's words (operationCenters.js), and
// made-up saved values.
const ROLES = [
  ["mining", "Miners here", AT_LEAST, 4],
  ["combat", "Combat here", AT_LEAST, 3],
  ["manufacturing", "Manufacturing here", BUILDERS, 12],
  ["research", "Research here", BUILDERS, 5],
  ["trade", "Trade here", "not used for placement yet.", 2],
  ["miningLogistics", "Mining Logistics here", AT_LEAST, 6],
  ["combatLogistics", "Combat Supply Hauler here", AT_LEAST, 7],
];

function parseDump(text) {
  return text.split("\n").map((line) => {
    const hit = /^\s*(\S+) @(-?\d+),(-?\d+) (\d+)x(\d+)(?:.*? text=(".*"))?/.exec(line);
    assert.ok(hit, `a dump line: ${line}`);
    return { type: hit[1], x: Number(hit[2]), y: Number(hit[3]), w: Number(hit[4]), h: Number(hit[5]),
      text: hit[6] ? JSON.parse(hit[6]) : "" };
  });
}

// The narrowest window of each size class (the smallest the window can be made is 720).
const WINDOWS = [["small", 720], ["medium", 900], ["large", 1180]];

for (const [size, width] of WINDOWS) {
  test(`the open Distribution field at ${width} points: labels clear the boxes, 10 and 999 fit, hints line up and fit`,
    { skip }, () => {
      const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-centers-widths-"));
      try {
        const mock = JSON.parse(fs.readFileSync(MOCK, "utf8"));
        const given = mock.corp.plans.centers.list[0].distribution;
        given.fields = ROLES.map(([role, label, hint]) => [role, label, hint]);
        given.minimums = Object.fromEntries(ROLES.map(([role, , , value]) => [role, value]));
        const file = path.join(out, "corp.json");
        fs.writeFileSync(file, JSON.stringify(mock));
        const run = spawnSync(python, ["-I", PROBE, "--corp", file, "--corp-window", CORP_WINDOW,
          "--size", size, "--width", String(width)], { encoding: "utf8" });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        const report = JSON.parse(run.stdout.trim().split("\n").pop());
        assert.deepEqual(report.problems, [], "the renderer reports no problem");
        const drawn = parseDump(report.open);

        const hintStarts = [];
        for (const [, label, hint] of ROLES) {
          const at = drawn.findIndex((item) => item.text === label);
          assert.ok(at >= 0, `${label} draws`);
          const name = drawn[at];
          const box = drawn.slice(at).find((item) => item.type === "SingleLineEditInteger");
          const said = drawn.slice(at).find((item) => item.text === hint);
          for (const value of [10, 999]) {
            assert.ok(box.w >= boxFor(value), `${label}: a ${box.w} point box cuts ${value}`);
          }
          assert.ok(name.x + LETTER * label.length <= box.x,
            `${label}: the label ends at ${name.x + LETTER * label.length}, the box starts at ${box.x}`);
          hintStarts.push(said.x);
          const lines = Math.ceil((LETTER * hint.length) / said.w);
          assert.ok(lines * LINE <= said.h, `${label}: the hint needs ${lines} lines, it has ${said.h} points`);
        }
        assert.equal(new Set(hintStarts).size, 1, `the hints start in one line: ${hintStarts}`);

        const guards = drawn.findIndex((item) => item.text === "Guards");
        const box = drawn.slice(guards).find((item) => item.type === "SingleLineEditInteger");
        assert.ok(box.w >= boxFor(20), `Guards: a ${box.w} point box cuts 20`);
        assert.ok(drawn[guards].x + LETTER * "Guards".length <= box.x, "Guards: the label clears the box");
      } finally {
        fs.rmSync(out, { recursive: true, force: true });
      }
    });
}
