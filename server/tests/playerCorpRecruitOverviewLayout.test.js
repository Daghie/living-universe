"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request, second batch (7 Dec 2026): the Corp window's
// Recruitment and Overview pages are drawn from layouts/recruitment.main.json and
// layouts/overview.main.json, with their block components in lu_ui.py so corpWindow.py
// stays under its growth tripwire. PageRecruitment and PageOverview only bind the scope
// the layout names; a missing or broken layout draws a plain read-only list.
//
// Rows: both shipped layouts load and name only block types the kit draws; the headless
// preview tool draws each page from its layout (the layout decision is printed, so a
// fallback is not mistaken for a drawn page) and draws the plain fallback when no layout
// file is delivered. None of this starts the EVE client.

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
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");

// The pages, the layout file, the block types the kit registers for each page, and the
// strings the shipped sample corp makes the page draw. Pinned so a layout cannot name a
// type nothing draws, and a component cannot quietly drop a card.
const PAGES = [
  { page: "recruitment", share: 0.54,
    left: ["recruit_applications", "recruit_bonus"],
    right: ["recruit_reputation", "recruit_campaigns"],
    kinds: ["columns", "recruit_applications", "recruit_bonus", "recruit_campaigns", "recruit_reputation"],
    drawn: ["APPLICATIONS", "JOIN BONUSES", "REPUTATION", "CAMPAIGNS", "Starter program",
      "Nobody is waiting", "Members"],
    fallback: ["RECRUITMENT", "Nobody is waiting"] },
  { page: "overview", share: 0.56,
    left: ["overview_needs"],
    right: ["overview_tiles", "overview_recent"],
    kinds: ["columns", "overview_needs", "overview_recent", "overview_tiles"],
    drawn: ["NEEDS YOU", "WORKING", "PRODUCTION", "OPERATIONS", "EARNED 24H", "RECENT"],
    fallback: ["NEEDS YOU", "People:"] },
];

// The loader's own block types (corpWindow.py registers these) plus repeat, which the
// loader draws without a page component.
const WINDOW_TYPES = ["empty", "line", "repeat", "scroll"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

function layoutFile(page) {
  return path.join(CLIENT, "layouts", `${page}.main.json`);
}

function readLayout(page) {
  return JSON.parse(fs.readFileSync(layoutFile(page), "utf8"));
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-p4b2-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp-window", CORP_WINDOW, "--out", out].concat(args),
      { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const name = args[args.indexOf("--name") + 1];
    return { stdout: run.stdout, dump: fs.readFileSync(path.join(out, name + ".txt"), "utf8") };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

for (const spec of PAGES) {
  test(`the ${spec.page} page has a shipped layout file: ASCII, page, tab main, two columns`, () => {
    const file = layoutFile(spec.page);
    assert.ok(fs.existsSync(file), `layouts/${spec.page}.main.json is the ${spec.page} page's layout`);
    assert.ok(fs.readFileSync(file).every((byte) => byte < 128),
      "a layout file is ASCII (the client compiles bytes)");
    const layout = readLayout(spec.page);
    assert.equal(layout.page, spec.page);
    assert.equal(layout.tab, "main");
    const columns = layout.blocks[0];
    assert.equal(columns.type, "columns", "the page keeps its two columns");
    assert.equal(columns.share, spec.share, "the left column keeps its share");
    assert.deepEqual(columns.left.map((block) => block.type), spec.left, "the left column's cards and order");
    assert.deepEqual(columns.right.map((block) => block.type), spec.right, "the right column's cards and order");
  });

  test(`the ${spec.page} layout names only block types the kit draws`, { skip }, () => {
    const layout = readLayout(spec.page);
    const types = Array.from(blockTypes(layout, new Set())).sort();
    const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_recruitment_components']({}))))
print(','.join(sorted(scope['lu_ui_overview_components']({}))))
`;
    const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const [recruitment, overview] = run.stdout.trim().split("\n").map((line) => line.split(",").filter(Boolean).sort());
    assert.deepEqual(recruitment, PAGES[0].kinds, "lu_ui_recruitment_components registers the pinned types");
    assert.deepEqual(overview, PAGES[1].kinds, "lu_ui_overview_components registers the pinned types");
    for (const type of types) {
      assert.ok(spec.kinds.includes(type) || WINDOW_TYPES.includes(type),
        `the layout uses ${type}, which nothing draws`);
    }
  });

  test(`the preview tool draws the ${spec.page} page from its layout`, { skip }, () => {
    const report = preview(["--view", spec.page, "--name", spec.page]);
    assert.match(report.stdout, new RegExp(`^layout: ${spec.page}\\.main applied$`, "m"), report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    for (const want of spec.drawn) {
      assert.ok(report.dump.includes(want), `the ${spec.page} page drawn from its layout shows ${JSON.stringify(want)}`);
    }
  });

  test(`with no layout the ${spec.page} page draws its plain fallback`, { skip }, () => {
    const report = preview(["--view", spec.page, "--no-layouts", "--name", spec.page + "-fallback"]);
    assert.match(report.stdout, new RegExp(`^layout: ${spec.page}\\.main fallback$`, "m"), report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    for (const want of spec.fallback) {
      assert.ok(report.dump.includes(want), `the fallback ${spec.page} page shows ${JSON.stringify(want)}`);
    }
  });
}
