"use strict";

require("./helpers/testEnv")();

// P4d of the owner's UI framework request (8 Dec 2026): the Corp window's Production page
// moves tab by tab onto layouts/production.<tab>.json, with the tab's block components in
// lu_ui.py so corpWindow.py stays under its growth tripwire. This file pins the tabs migrated
// so far: Blockers, Jobs, Stock, Offices and Work.
//
// Rows per tab: the shipped layout loads and names only block types the kit draws; the
// headless preview draws the tab from its layout at all three sizes and its full text dump
// equals the dump the legacy page drew (fixtures captured from 193ad8979 before the
// migration); with no layout the plain fallback draws the same text with no controls; a copy
// of the layout with two blocks swapped changes the draw order. None of this starts the EVE
// client.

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
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const FIXTURES = path.join(__dirname, "fixtures", "playerCorp", "production");

// The block types lu_ui_production_components() registers, pinned so a layout type cannot
// silently come from nowhere (columns is the kit's shared two-column block).
const KINDS = ["columns", "production_ammo", "production_blockers_aside",
  "production_blockers_left", "production_couriers", "production_jobs_aside",
  "production_jobs_left", "production_offices", "production_research",
  "production_stock_hulls"];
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

function readLayout(tab) {
  return JSON.parse(fs.readFileSync(path.join(LAYOUTS, `production.${tab}.json`), "utf8"));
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
// The fixtures were drawn on day 20796 since the epoch ("Since 20796d ago" in offices-0): the
// preview clock is pinned to that day's noon (UTC), so the row does not go red as the days pass.
const PREVIEW_NOW = String(20796 * 86400 + 43200);

function preview(args) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-production-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp-window", CORP_WINDOW, "--out", out]
      .concat(args), { encoding: "utf8", timeout: 240000,
      env: { ...process.env, LU_PREVIEW_NOW: PREVIEW_NOW } });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const name = args[args.indexOf("--name") + 1];
    return { stdout: run.stdout, dump: fs.readFileSync(path.join(out, name + ".txt"), "utf8") };
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

for (const tab of ["blockers", "jobs", "stock", "offices", "work"]) {
  test(`the production ${tab} layout ships: ASCII, page, tab and blocks`, () => {
    const file = path.join(LAYOUTS, `production.${tab}.json`);
    assert.ok(fs.existsSync(file), `layouts/production.${tab}.json is the ${tab} tab's layout`);
    assert.ok(fs.readFileSync(file).every((byte) => byte < 128),
      "a layout file is ASCII (the client compiles bytes)");
    const layout = readLayout(tab);
    assert.equal(`${layout.page}.${layout.tab}`, `production.${tab}`,
      "the file names its page and tab");
    assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1,
      "the layout lists its blocks");
  });
}

test("the production layout names only block types the kit draws", { skip }, () => {
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_production_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean);
  assert.deepEqual(kinds, KINDS, "lu_ui_production_components registers the pinned types");
  for (const tab of ["blockers", "jobs", "stock", "offices", "work"]) {
    const types = Array.from(blockTypes(readLayout(tab), new Set())).sort();
    for (const type of types) {
      assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type),
        `the ${tab} layout uses ${type}, which nothing draws`);
    }
  }
});

for (const tab of ["blockers", "jobs", "stock", "offices", "work"]) {
  for (const size of ["large", "medium", "small"]) {
    test(`the ${tab} tab drawn from its layout matches the legacy text dump (${size})`, { skip }, () => {
      const report = preview(["--view", `production:${tab}`, "--size", size,
        "--name", `${tab}-${size}`]);
      assert.match(report.stdout, new RegExp(`^layout: production\\.${tab} applied$`, "m"),
        report.stdout);
      assert.match(report.stdout, /^problems: 0$/m, report.stdout);
      const fixture = fs.readFileSync(path.join(FIXTURES, `${tab}-${size}.txt`), "utf8");
      assert.equal(report.dump, fixture,
        `the ${tab} tab at ${size} draws the same text tree the legacy page drew`);
    });
  }
}

test("with no layout the blockers tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "production:blockers", "--no-layouts",
    "--name", "blockers-fallback"]);
  assert.match(report.stdout, /^layout: production\.blockers fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Rent a corp office for 1 center", "Athanor for reactions",
    "OTHER BLOCKED WORK", "Kryos", "Ship order: Venture"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  for (const gone of ["Group by", "Copy list", "What fixes it"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} control`);
  }
});

test("the blockers layout drives the block order (the two columns swapped)", { skip }, () => {
  const layout = readLayout("blockers");
  const left = "Rent a corp office for 1 center";
  const right = "OTHER BLOCKED WORK";
  const shipped = preview(["--view", "production:blockers", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: production\.blockers applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right), "both column anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the left column before the aside");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].left[0], swapped.blocks[0].right[0]] =
    [swapped.blocks[0].right[0], swapped.blocks[0].left[0]];
  const changed = preview(["--view", "production:blockers", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: production\.blockers applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both column anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the aside before the left column");
});

test("with no layout the jobs tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "production:jobs", "--no-layouts",
    "--name", "jobs-fallback"]);
  assert.match(report.stdout, /^layout: production\.jobs fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Ships for members", "Venture + 3 modules",
    "Standup Manufacturing Plant I blueprint, invention",
    "no blueprint for this item in any corporation hangar the planner can reach",
    "4 ready  24 waiting  2 taken", "Tritanium",
    "Miners start with ore for these minerals."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  assert.doesNotMatch(report.dump, /\b(Button|Slider|SingleLineEditInteger|Combo|Clickable) @/,
    "the fallback draws no press widget");
  for (const gone of ["All 30", "Ready 4", "Waiting 24", "Taken 2"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} filter`);
  }
});

// A layout the client cannot draw (lu_ui_layout_problem: an unknown block type here) must
// draw the same plain fallback a missing layout draws, with no filter controls left on the
// tab strip. The filters are drawn before DrawLayoutPage because the layout key is present;
// the fallback path has to flush and restore the strip like the exception path does.
test("a damaged layout draws the plain fallback with no filter controls on the strip", { skip }, () => {
  for (const tab of ["blockers", "jobs"]) {
    const damaged = JSON.parse(JSON.stringify(readLayout(tab)));
    damaged.blocks = [{ type: "no_such_block" }];
    const report = preview(["--view", `production:${tab}`, "--layout", writeLayout(damaged),
      "--name", `${tab}-damaged`]);
    assert.match(report.stdout, new RegExp(`^layout: production\\.${tab} fallback$`, "m"),
      report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    const plain = preview(["--view", `production:${tab}`, "--no-layouts",
      "--name", `${tab}-plain`]);
    assert.match(plain.stdout, new RegExp(`^layout: production\\.${tab} fallback$`, "m"),
      plain.stdout);
    assert.equal(report.dump, plain.dump,
      `a damaged ${tab} layout draws exactly what a missing layout draws`);
    const filters = tab === "blockers"
      ? ["Group by", "What fixes it"] : ["All 30", "Ready 4", "Waiting 24", "Taken 2"];
    for (const gone of filters) {
      assert.ok(!report.dump.includes(gone), `the damaged ${tab} fallback leaves no ${gone} filter`);
    }
  }
});

test("with no layout the stock tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "production:stock", "--no-layouts",
    "--name", "stock-fallback"]);
  assert.match(report.stdout, /^layout: production\.stock fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["SPARE HULLS", "1 per step", "Kryos", "Hauler 1", "0 / 1",
    "Blocked", "AMMO STOCK", "last 7 days of use", "Scourge Light Missile", "20 / 100",
    "Short"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  assert.doesNotMatch(report.dump, /\b(Button|Slider|SingleLineEditInteger|Combo|Clickable) @/,
    "the fallback draws no press widget");
});

test("the stock layout drives the block order (hulls and the ammo card swapped)", { skip }, () => {
  const layout = readLayout("stock");
  const inner = layout.blocks[0].blocks;
  const hullsAt = inner.findIndex((block) => block.type === "production_stock_hulls");
  const ammoAt = inner.findIndex((block) => block.type === "production_ammo");
  assert.ok(hullsAt >= 0 && ammoAt >= 0, "the shipped layout draws the hulls card and the ammo card");
  const left = "SPARE HULLS";
  const right = "AMMO STOCK";
  const shipped = preview(["--view", "production:stock", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: production\.stock applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both card anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the hulls card before the ammo card");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[hullsAt], swapped.blocks[0].blocks[ammoAt]] =
    [swapped.blocks[0].blocks[ammoAt], swapped.blocks[0].blocks[hullsAt]];
  const changed = preview(["--view", "production:stock", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: production\.stock applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both card anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the ammo card before the hulls card");
});

test("with no layout the offices tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "production:offices", "--no-layouts",
    "--name", "offices-fallback"]);
  assert.match(report.stdout, /^layout: production\.offices fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Hek II", "Hek 0.5", "3 stacks, 90 m3", "Ore", "Items",
    "2 deliveries waiting, 1 flying", "Rens VI", "No center"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  assert.doesNotMatch(report.dump, /\b(Button|Slider|SingleLineEditInteger|Combo|Clickable) @/,
    "the fallback draws no press widget");
});

test("the offices layout drives the block order (the notice and the cards swapped)", { skip }, () => {
  const layout = readLayout("offices");
  // The built-in sample has no notice (the hint is a when-block), so the order row sets one
  // on the corp the preview itself draws with.
  const corp = sampleCorp();
  corp.plans = corp.plans || {};
  corp.plans.notice = "Office upkeep is due.";
  const notice = "Office upkeep is due.";
  const office = "Hek II";
  const shipped = preview(["--view", "production:offices", "--corp", writeCorp(corp),
    "--layout", writeLayout(layout), "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: production\.offices applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(notice) && shipped.dump.includes(office),
    "the notice and the first office card are drawn");
  assert.ok(shipped.dump.indexOf(notice) < shipped.dump.indexOf(office),
    "the shipped layout draws the notice before the cards");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[0], swapped.blocks[0].blocks[1]] =
    [swapped.blocks[0].blocks[1], swapped.blocks[0].blocks[0]];
  const changed = preview(["--view", "production:offices", "--corp", writeCorp(corp),
    "--layout", writeLayout(swapped), "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: production\.offices applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(notice) && changed.dump.includes(office),
    "the notice and the card are drawn after the swap");
  assert.ok(changed.dump.indexOf(office) < changed.dump.indexOf(notice),
    "the swapped layout draws the cards before the notice");
});

test("with no layout the work tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "production:work", "--no-layouts",
    "--name", "work-fallback"]);
  assert.match(report.stdout, /^layout: production\.work fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["COURIERS", "contracts assigned to the corp",
    "No corp courier contracts. Haulers take them when available.", "R&D AGENTS",
    "industrialists with Science V", "No research yet.",
    "Members pay 10,000 ISK per datacore."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  assert.doesNotMatch(report.dump, /\b(Button|Slider|SingleLineEditInteger|Combo|Clickable) @/,
    "the fallback draws no press widget");
});

test("with no couriers or R&D the work tab draws the not-running hint and no cards", { skip }, () => {
  const corp = sampleCorp();
  delete corp.plans.work;
  const report = preview(["--view", "production:work", "--corp", writeCorp(corp),
    "--name", "work-none"]);
  assert.match(report.stdout, /^layout: production\.work applied$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  assert.equal(report.dump.split("Couriers and R&D are not running on this server.").length - 1, 1,
    "the not-running hint is drawn once");
  assert.ok(!report.dump.includes("COURIERS"), "no couriers card is drawn");
  assert.ok(!report.dump.includes("R&D AGENTS"), "no R&D card is drawn");
});

test("the work layout drives the block order (couriers and R&D swapped)", { skip }, () => {
  const layout = readLayout("work");
  const inner = layout.blocks[0].blocks;
  const couriersAt = inner.findIndex((block) => block.type === "production_couriers");
  const researchAt = inner.findIndex((block) => block.type === "production_research");
  assert.ok(couriersAt >= 0 && researchAt >= 0,
    "the shipped layout draws the couriers and R&D cards");
  const left = "COURIERS";
  const right = "R&D AGENTS";
  const shipped = preview(["--view", "production:work", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: production\.work applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both card anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the couriers card before the R&D card");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[couriersAt], swapped.blocks[0].blocks[researchAt]] =
    [swapped.blocks[0].blocks[researchAt], swapped.blocks[0].blocks[couriersAt]];
  const changed = preview(["--view", "production:work", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: production\.work applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both card anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the R&D card before the couriers card");
});

test("the jobs layout drives the block order (the two columns swapped)", { skip }, () => {
  const layout = readLayout("jobs");
  const left = "Ships for members";
  const right = "JOB BOARD";
  const shipped = preview(["--view", "production:jobs", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: production\.jobs applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both column anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the board before the aside");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].left[0], swapped.blocks[0].right[0]] =
    [swapped.blocks[0].right[0], swapped.blocks[0].left[0]];
  const changed = preview(["--view", "production:jobs", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: production\.jobs applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both column anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the aside before the board");
});

// 0-item and 1-item rows for the four list tabs (the Work tab's 0-item row is work-none
// above). Each row draws a committed mock corp (cases/<name>.json) and compares the text
// with the dump the legacy page at an earlier commit drew for the same mock with its own
// corpWindow.py, so these are the same legacy-text oracle as the size dumps, at the list
// edges: blockers with no CEO blocker / one blocker; jobs with an empty job board (the
// GetJobBoard reply in cases/<name>.board.json) / one job line; stock with the stockpile
// off and no ammo / one spare hull and one ammo line; offices with no other office (the tab
// is hidden and the page draws Goals, as the legacy page did) / one office card.
const ITEM_CASES = [
  { tab: "blockers", name: "blockers-0", items: "no blockers", layout: "production.blockers",
    want: ["Nothing is blocked"], gone: ["BP 0"] },
  { tab: "blockers", name: "blockers-1", items: "one blocker", layout: "production.blockers",
    want: ["BP 0"], gone: ["Nothing is blocked"] },
  { tab: "jobs", name: "jobs-0", items: "an empty job board", layout: "production.jobs",
    want: ["No jobs here: nothing in the plans needs building."], gone: ["Goal: Athanor"] },
  { tab: "jobs", name: "jobs-1", items: "one job line", layout: "production.jobs",
    want: ["Goal: Athanor for reactions", "Athanor"] },
  { tab: "stock", name: "stock-0", items: "no spare hull and no ammo", layout: "production.stock",
    want: ["The stockpile is off.", "No ammo used."], gone: ["Kryos", "Scourge Light Missile"] },
  { tab: "stock", name: "stock-1", items: "one spare hull and one ammo line", layout: "production.stock",
    want: ["Kryos", "Scourge Light Missile"] },
  { tab: "offices", name: "offices-0", items: "no other office", layout: "production.goals",
    want: ["Athanor for reactions"], gone: ["Other offices"] },
  { tab: "offices", name: "offices-1", items: "one other office", layout: "production.offices",
    want: ["Hek II", "2 deliveries waiting, 1 flying"] },
];

for (const entry of ITEM_CASES) {
  test(`the ${entry.tab} tab with ${entry.items} draws the legacy text`, { skip }, () => {
    const args = ["--view", `production:${entry.tab}`,
      "--corp", path.join(FIXTURES, "cases", `${entry.name}.json`), "--name", entry.name];
    const board = path.join(FIXTURES, "cases", `${entry.name}.board.json`);
    if (fs.existsSync(board)) args.push("--job-board", board);
    const report = preview(args);
    assert.match(report.stdout,
      new RegExp(`^layout: ${entry.layout.replace(/\./g, "\\.")} applied$`, "m"), report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    const fixture = fs.readFileSync(path.join(FIXTURES, `${entry.name}-large.txt`), "utf8");
    assert.equal(report.dump, fixture,
      `the ${entry.tab} tab with ${entry.items} draws the text the legacy page drew`);
    for (const want of entry.want) {
      assert.ok(report.dump.includes(want), `the dump shows ${JSON.stringify(want)}`);
    }
    for (const gone of entry.gone || []) {
      assert.ok(!report.dump.includes(gone), `the dump does not show ${JSON.stringify(gone)}`);
    }
  });
}

// The corp the preview draws with, as the preview itself wrote it (NAME.mock.json): a test
// that needs a field the built-in sample lacks takes this copy and sets the field.
function sampleCorp() {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-production-corp-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp-window", CORP_WINDOW, "--out", out,
      "--view", "production:offices", "--no-layouts", "--name", "mock"],
      { encoding: "utf8", timeout: 240000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return JSON.parse(fs.readFileSync(path.join(out, "mock.mock.json"), "utf8"));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

function writeCorp(corp) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-production-corp-"));
  const file = path.join(folder, "corp.json");
  fs.writeFileSync(file, JSON.stringify({ corp: corp }));
  return file;
}

function writeLayout(layout) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-production-layout-"));
  const file = path.join(folder, `production.${layout.tab}.json`);
  fs.writeFileSync(file, JSON.stringify(layout));
  return file;
}
