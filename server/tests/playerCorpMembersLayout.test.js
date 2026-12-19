"use strict";

require("./helpers/testEnv")();

// P4e of the owner's UI framework request (9 Dec 2026): the Corp window's Members page moves
// onto layouts/members.<tab>.json - the member list and the Fits & ships detail tab (part A),
// the Skills, Work and History detail tabs (part B) and the Summary tab (part C: its CEO
// Change control presses SetMemberRole; the press rows are in playerCorpOperationsPress.test.js,
// which the Summary move must leave byte-identical) - with the block components in
// lu_ui_pages.py so corpWindow.py stays under its growth tripwire.
//
// Rows per part: the shipped layout loads and names only block types the kit draws; the
// headless preview draws the part from its layout at the page's sizes and its full text
// dump equals the dump the legacy page drew (fixtures captured from d4d298208 before the
// migration); with no layout the plain fallback draws the same text with no controls; a copy
// of the layout with two blocks swapped changes the draw order; a damaged layout draws
// exactly what a missing one draws. The 0/1-item rows draw committed mocks of the sample
// corp (cases/<name>.json) and compare with the dump the legacy page at an earlier commit drew for
// the same mock, so these are the same legacy-text oracle at the list edges. None of this
// starts the EVE client.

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
const FIXTURES = path.join(__dirname, "fixtures", "playerCorp", "members");

// The block types lu_ui_members_components() registers, pinned so a layout type cannot
// silently come from nowhere (columns is the kit's shared two-column block).
const KINDS = ["columns", "members_body", "members_fits_card", "members_head",
  "members_history_events", "members_history_kinds", "members_history_nothing",
  "members_history_recorded", "members_history_rollup", "members_rows", "members_ships_card",
  "members_skills_ladder", "members_skills_needed", "members_skills_note",
  "members_skills_status", "members_skills_training", "members_summary_attention",
  "members_summary_earned", "members_summary_hours", "members_summary_ladder",
  "members_summary_now", "members_toolbar", "members_work_earning",
  "members_work_planets", "members_work_range", "members_work_recorded", "members_work_sections",
  "members_work_site"];
const WINDOW_TYPES = ["empty", "hint", "line", "repeat", "scroll"];
// Every migrated part and the preview view that draws it.
const TABS = ["list", "fits", "skills", "work", "history", "summary"];
const VIEWS = { list: "members", fits: "member:fits", skills: "member:skills", work: "member:work",
  history: "member:history", summary: "member:summary" };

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
  return JSON.parse(fs.readFileSync(path.join(LAYOUTS, `members.${tab}.json`), "utf8"));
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
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-members-"));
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

for (const tab of TABS) {
  test(`the members ${tab} layout ships: ASCII, page, tab and blocks`, () => {
    const file = path.join(LAYOUTS, `members.${tab}.json`);
    assert.ok(fs.existsSync(file), `layouts/members.${tab}.json is the ${tab} part's layout`);
    assert.ok(fs.readFileSync(file).every((byte) => byte < 128),
      "a layout file is ASCII (the client compiles bytes)");
    const layout = readLayout(tab);
    assert.equal(`${layout.page}.${layout.tab}`, `members.${tab}`,
      "the file names its page and tab");
    assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1,
      "the layout lists its blocks");
  });
}

test("the members layout names only block types the kit draws", { skip }, () => {
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_members_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean);
  assert.deepEqual(kinds, KINDS, "lu_ui_members_components registers the pinned types");
  for (const tab of TABS) {
    const types = Array.from(blockTypes(readLayout(tab), new Set())).sort();
    for (const type of types) {
      assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type),
        `the ${tab} layout uses ${type}, which nothing draws`);
    }
  }
});

// The migrated parts' normal look: the layout version must draw the same text tree the legacy
// page drew, at all three window sizes.
for (const tab of TABS) {
  for (const size of ["large", "medium", "small"]) {
    test(`the members ${tab} drawn from its layout matches the legacy text dump (${size})`, { skip }, () => {
      const report = preview(["--view", VIEWS[tab], "--size", size, "--name", `${tab}-${size}`]);
      assert.match(report.stdout, new RegExp(`^layout: members\\.${tab} applied$`, "m"),
        report.stdout);
      assert.match(report.stdout, /^problems: 0$/m, report.stdout);
      const fixture = fs.readFileSync(path.join(FIXTURES, `${tab}-${size}.txt`), "utf8");
      assert.equal(report.dump, fixture,
        `the members ${tab} at ${size} draws the same text tree the legacy page drew`);
    });
  }
}

test("with no layout the member list draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "members", "--no-layouts", "--name", "list-fallback"]);
  assert.match(report.stdout, /^layout: members\.list fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["M0", "M7", "Ind"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  // The search field, the career and group-by chips and the sortable column header are the
  // layout's controls: the fallback draws none of them (member rows stay clickable links to
  // the detail, the list's one way on).
  assert.ok(!report.dump.includes("SingleLineEditText"), "the fallback draws no search field");
  for (const gone of ["Group by", "All 9", "Miner 8", "Industry 1", "DOING", "CAREER",
    "NEXT STEP"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} control`);
  }
});

test("with no layout the fits tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "member:fits", "--no-layouts", "--name", "fits-fallback"]);
  assert.match(report.stdout, /^layout: members\.fits fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["CORP FITS FOR THIS MEMBER", "Miner 1", "Venture",
    "SELECTED FIT: MINER 1 (VENTURE)", "Miner I", "SHIPS", "No hull in the hangar."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  for (const gone of ["Their ladder", "All corp fits", "WHAT IS MISSING"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} control`);
  }
});

test("with no layout the skills tab draws a plain read-only list", { skip }, () => {
  // The Skills tab has no controls at all: the fallback keeps every line and the layout
  // path's chip is plain text here.
  const report = preview(["--view", "member:skills", "--corp",
    path.join(FIXTURES, "cases", "skills-1.json"), "--no-layouts", "--name", "skills-fallback"]);
  assert.match(report.stdout, /^layout: members\.skills fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Not training", "NEEDED FOR THE MINER 2 (RETRIEVER)", "Mining II",
    "has I", "LADDER", "1 \\u00b7 Miner 1 (Venture)", "trained",
    "Only ladder skills are shown."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
});

test("with no layout the work tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "member:work", "--no-layouts", "--name", "work-fallback"]);
  assert.match(report.stdout, /^layout: members\.work fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["EARNING", "Windows  37", "Earned  21.32M", "RECORDED WORK", "MINING",
    "MANUFACTURING", "HAULING", "Recorded from 06 Nov."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  // The range chips are the layout's controls: the fallback draws no range chip.
  for (const gone of ["7 days", "30 days"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} range chip`);
  }
});

test("with no layout the history tab draws a plain read-only list", { skip }, () => {
  const report = preview(["--view", "member:history", "--no-layouts", "--name", "history-fallback"]);
  assert.match(report.stdout, /^layout: members\.history fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["Recorded from 06 Nov.", "11 NOV", "15 older events."]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  // The kind chips and the pager are the layout's controls: none of them draw.
  for (const gone of ["Older", "Newer", "Career", "Ships", "Money"]) {
    assert.ok(!report.dump.includes(gone), `the fallback draws no ${gone} control`);
  }
});

test("with no layout the summary tab draws the same cards read only", { skip }, () => {
  const report = preview(["--view", "member:summary", "--no-layouts", "--name", "summary-fallback"]);
  assert.match(report.stdout, /^layout: members\.summary fallback$/m, report.stdout);
  assert.match(report.stdout, /^problems: 0$/m, report.stdout);
  for (const want of ["CAREER LADDER", "NEEDS ATTENTION", "RIGHT NOW", "EARNED PER DAY, LAST 7 DAYS"]) {
    assert.ok(report.dump.includes(want), `the fallback shows ${JSON.stringify(want)}`);
  }
  // The CEO's Career row (the career combo and the Change button) is the layout's control:
  // the fallback draws neither, and presses nothing.
  const layout = preview(["--view", "member:summary", "--name", "summary-layout"]);
  for (const control of ["Button ", "Combo "]) {
    assert.ok(layout.dump.includes(control), `the layout draws the CEO's ${control.trim()}`);
    assert.ok(!report.dump.includes(control), `the fallback draws no ${control.trim()}`);
  }
});

// A layout the client cannot draw (an unknown block type here) must draw the same plain
// fallback a missing layout draws: the tab body is flushed and redrawn, the header and the
// tab strip above it are untouched.
for (const tab of TABS) {
  test(`a damaged ${tab} layout draws exactly what a missing layout draws`, { skip }, () => {
    const damaged = JSON.parse(JSON.stringify(readLayout(tab)));
    damaged.blocks = [{ type: "no_such_block" }];
    const report = preview(["--view", VIEWS[tab], "--layout", writeLayout(damaged),
      "--name", `${tab}-damaged`]);
    assert.match(report.stdout, new RegExp(`^layout: members\\.${tab} fallback$`, "m"),
      report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    const plain = preview(["--view", VIEWS[tab], "--no-layouts", "--name", `${tab}-plain`]);
    assert.match(plain.stdout, new RegExp(`^layout: members\\.${tab} fallback$`, "m"),
      plain.stdout);
    assert.equal(report.dump, plain.dump,
      `a damaged ${tab} layout draws exactly what a missing layout draws`);
  });
}

test("the members list layout drives the block order (toolbar and header swapped)", { skip }, () => {
  const layout = readLayout("list");
  const inner = layout.blocks[0].blocks;
  const toolbarAt = inner.findIndex((block) => block.type === "members_toolbar");
  const headAt = inner.findIndex((block) => block.type === "members_head");
  assert.ok(toolbarAt >= 0 && headAt >= 0,
    "the shipped layout draws the toolbar and the column header");
  const left = "Group by";
  const right = "DOING";
  const shipped = preview(["--view", "members", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.list applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the toolbar before the header");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[toolbarAt], swapped.blocks[0].blocks[headAt]] =
    [swapped.blocks[0].blocks[headAt], swapped.blocks[0].blocks[toolbarAt]];
  const changed = preview(["--view", "members", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.list applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the header before the toolbar");
});

test("the fits layout drives the block order (the two cards swapped)", { skip }, () => {
  const layout = readLayout("fits");
  const columns = layout.blocks[0];
  assert.deepEqual(columns.left.map((block) => block.type), ["members_fits_card"],
    "the shipped layout draws the fits card on the left");
  assert.deepEqual(columns.right.map((block) => block.type), ["members_ships_card"],
    "and the ships card on the right");
  const left = "CORP FITS FOR THIS MEMBER";
  const right = "SHIPS";
  const shipped = preview(["--view", "member:fits", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.fits applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both card anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the fits card before the ships card");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].left[0], swapped.blocks[0].right[0]] =
    [swapped.blocks[0].right[0], swapped.blocks[0].left[0]];
  const changed = preview(["--view", "member:fits", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.fits applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both card anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the ships card before the fits card");
});

test("the skills layout drives the block order (needed card and ladder swapped)", { skip }, () => {
  const layout = readLayout("skills");
  const inner = layout.blocks[0].blocks;
  const neededAt = inner.findIndex((block) => block.type === "members_skills_needed");
  const ladderAt = inner.findIndex((block) => block.type === "members_skills_ladder");
  assert.ok(neededAt >= 0 && ladderAt >= 0,
    "the shipped layout draws the needed card and the ladder");
  const corp = path.join(FIXTURES, "cases", "skills-1.json");
  const left = "NEEDED FOR THE MINER 2 (RETRIEVER)";
  const right = "LADDER";
  const shipped = preview(["--view", "member:skills", "--corp", corp,
    "--layout", writeLayout(layout), "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.skills applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the needed card before the ladder");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[neededAt], swapped.blocks[0].blocks[ladderAt]] =
    [swapped.blocks[0].blocks[ladderAt], swapped.blocks[0].blocks[neededAt]];
  const changed = preview(["--view", "member:skills", "--corp", corp,
    "--layout", writeLayout(swapped), "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.skills applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the ladder before the needed card");
});

test("the work layout drives the block order (earning card and range row swapped)", { skip }, () => {
  const layout = readLayout("work");
  const inner = layout.blocks[0].blocks;
  const earningAt = inner.findIndex((block) => block.type === "members_work_earning");
  const rangeAt = inner.findIndex((block) => block.type === "members_work_range");
  assert.ok(earningAt >= 0 && rangeAt >= 0,
    "the shipped layout draws the earning card and the recorded-work row");
  const left = "EARNING";
  const right = "RECORDED WORK";
  const shipped = preview(["--view", "member:work", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.work applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the earning card before the recorded-work row");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[earningAt], swapped.blocks[0].blocks[rangeAt]] =
    [swapped.blocks[0].blocks[rangeAt], swapped.blocks[0].blocks[earningAt]];
  const changed = preview(["--view", "member:work", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.work applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the recorded-work row before the earning card");
});

test("the summary layout drives the block order (the two left cards swapped)", { skip }, () => {
  const layout = readLayout("summary");
  const columns = layout.blocks[0];
  assert.deepEqual(columns.left.map((block) => block.type),
    ["members_summary_ladder", "members_summary_attention"],
    "the shipped layout draws the ladder card above the attention card");
  assert.deepEqual(columns.right.map((block) => block.type),
    ["members_summary_now", "members_summary_hours", "members_summary_earned"],
    "and Right now, the hours and the earned chart on the right");
  const left = "CAREER LADDER";
  const right = "NEEDS ATTENTION";
  const shipped = preview(["--view", "member:summary", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.summary applied$/m, shipped.stdout);
  assert.ok(shipped.dump.indexOf(left) >= 0 && shipped.dump.indexOf(right) >= 0,
    "both card anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the ladder before the attention card");
  const swapped = JSON.parse(JSON.stringify(layout));
  swapped.blocks[0].left.reverse();
  const changed = preview(["--view", "member:summary", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.summary applied$/m, changed.stdout);
  assert.ok(changed.dump.indexOf(right) >= 0 && changed.dump.indexOf(left) >= 0,
    "both card anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the attention card before the ladder");
});

test("the history layout drives the block order (recorded line and event card swapped)", { skip }, () => {
  const layout = readLayout("history");
  const inner = layout.blocks[0].blocks;
  const recordedAt = inner.findIndex((block) => block.type === "members_history_recorded");
  const eventsAt = inner.findIndex((block) => block.type === "members_history_events");
  assert.ok(recordedAt >= 0 && eventsAt >= 0,
    "the shipped layout draws the recorded line and the event card");
  const left = "Recorded from";
  const right = "Older";
  const shipped = preview(["--view", "member:history", "--layout", writeLayout(layout),
    "--name", "shipped"]);
  assert.match(shipped.stdout, /^layout: members\.history applied$/m, shipped.stdout);
  assert.ok(shipped.dump.includes(left) && shipped.dump.includes(right),
    "both anchors are drawn");
  assert.ok(shipped.dump.indexOf(left) < shipped.dump.indexOf(right),
    "the shipped layout draws the recorded line before the event card's pager");
  const swapped = JSON.parse(JSON.stringify(layout));
  [swapped.blocks[0].blocks[recordedAt], swapped.blocks[0].blocks[eventsAt]] =
    [swapped.blocks[0].blocks[eventsAt], swapped.blocks[0].blocks[recordedAt]];
  const changed = preview(["--view", "member:history", "--layout", writeLayout(swapped),
    "--name", "swapped"]);
  assert.match(changed.stdout, /^layout: members\.history applied$/m, changed.stdout);
  assert.ok(changed.dump.includes(left) && changed.dump.includes(right),
    "both anchors are drawn after the swap");
  assert.ok(changed.dump.indexOf(right) < changed.dump.indexOf(left),
    "the swapped layout draws the event card's pager before the recorded line");
});

// 0-item and 1-item rows and the missing-data cases. Each row draws a committed mock
// (cases/<name>.json) and compares the text with the dump the legacy page at an earlier commit drew
// for the same mock with its own corpWindow.py. The list's long-name case has a member row
// with no career, skills, schedule or hangar; the fits cases draw no fit, one fit and a
// failed fits read ('fits-missing' is a null GetMemberDetail reply).
const ITEM_CASES = [
  { name: "list-0", view: "members", layout: "members.list", items: "no members",
    corp: "members-0", want: ["No NPC members yet"], gone: ["M0"] },
  { name: "list-1", view: "members", layout: "members.list",
    items: "one long-named member with missing data", corp: "members-1",
    want: ["Pilot With An Extremely Long Name That Never Fits The Column"] },
  { name: "fits-0", view: "member:fits", layout: "members.fits", items: "no fits",
    detail: "fits-0", want: ["This career has no steps with a fit yet.", "No hull in the hangar."] },
  { name: "fits-1", view: "member:fits", layout: "members.fits", items: "one fit",
    corp: "members-1", detail: "fits-1",
    want: ["Miner 1", "SELECTED FIT: MINER 1 (VENTURE)"] },
  { name: "fits-missing", view: "member:fits", layout: "members.fits",
    items: "a failed fits read", corp: "members-1", detail: "fits-missing",
    want: ["The fits could not be read.", "No hull in the hangar."] },
  { name: "skills-1", view: "member:skills", layout: "members.skills",
    items: "one ladder rung and one skill short", corp: "skills-1",
    want: ["Not training", "NEEDED FOR THE MINER 2 (RETRIEVER)", "Mining II", "has I",
      "LADDER", "trained", "Only ladder skills are shown."] },
  { name: "skills-n", view: "member:skills", layout: "members.skills",
    items: "three rungs, trained and missing requirements", corp: "skills-n",
    want: ["2 skills left for the Miner 2 (Retriever); 1 trained.", "Astrogeology II",
      "Mining Upgrades With A Very Long Skill Name That Will Not Fit II", "trained"] },
  { name: "work-0", view: "member:work", layout: "members.work",
    items: "no recorded work", detail: "work-0",
    want: ["No work recorded in this range.", "Recorded from 06 Nov."] },
  { name: "work-1", view: "member:work", layout: "members.work",
    items: "one recorded-work section", detail: "work-1",
    want: ["MINING", "Windows", "394k ISK", "Recorded from 06 Nov."] },
  { name: "work-site", view: "member:work", layout: "members.work",
    items: "a mining site and a planet", corp: "work-site", detail: "work-pi",
    want: ["MINING SITE", "Idle: it has no ship yet", "Obe - belt - Obe IV - Asteroid Belt 2", "PLANETS", "PI ship",
      "Planet 0", "First trip waiting", "Occator"] },
  { name: "summary-member", view: "member:summary", layout: "members.summary",
    items: "a non-CEO viewer (no Career row)", corp: "summary-member",
    want: ["CAREER LADDER", "NEEDS ATTENTION"], gone: ["CAREER\"", "Button ", "Combo "] },
  { name: "summary-warnings", view: "member:summary", layout: "members.summary",
    items: "two warnings on the attention card", corp: "summary-warnings",
    want: ["! No fit", "! Skills short"], gone: ["Ship, fit and skills are fine."] },
  { name: "summary-ladder", view: "member:summary", layout: "members.summary",
    items: "a next step, a training line and missing skills", corp: "summary-ladder",
    want: ["Step 2 in", "Training", "Astrogeology II", "Left for step 2"] },
  { name: "summary-top", view: "member:summary", layout: "members.summary",
    items: "the top of the ladder (no next step)", corp: "summary-top",
    want: ["Top of the ladder. Nothing left to train."] },
  { name: "history-0", view: "member:history", layout: "members.history",
    items: "no events (the hour rollup)", detail: "history-0",
    want: ["Recorded from 06 Nov.", "windows (mining)", "Lost Venture", "Joined the corp"] },
  { name: "history-1", view: "member:history", layout: "members.history",
    items: "one event", detail: "history-1",
    want: ["11 NOV", "1 mining window  1k ISK"], gone: ["Older", "Newer"] },
];

for (const entry of ITEM_CASES) {
  test(`the members ${entry.name} case draws the legacy text (${entry.items})`, { skip }, () => {
    const args = ["--view", entry.view, "--name", entry.name];
    if (entry.corp) {
      args.push("--corp", path.join(FIXTURES, "cases", `${entry.corp}.json`));
    }
    if (entry.detail) {
      args.push("--member-detail", path.join(FIXTURES, "cases", `${entry.detail}.json`));
    }
    const report = preview(args);
    assert.match(report.stdout,
      new RegExp(`^layout: ${entry.layout.replace(/\./g, "\\.")} applied$`, "m"), report.stdout);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    const fixture = fs.readFileSync(path.join(FIXTURES, `${entry.name}-large.txt`), "utf8");
    assert.equal(report.dump, fixture,
      `the ${entry.name} case draws the text the legacy page drew`);
    for (const want of entry.want) {
      assert.ok(report.dump.includes(want), `the dump shows ${JSON.stringify(want)}`);
    }
    for (const gone of entry.gone || []) {
      assert.ok(!report.dump.includes(gone), `the dump does not show ${JSON.stringify(gone)}`);
    }
  });
}

// Owner item 3c: the miner's status is a line on the Work tab's site card. It must stay ONE
// line (a drawn height of 16, no wrap or clip) at the smallest window as well as the largest.
for (const size of ["large", "small"]) {
  test(`the members work-site status line is one unwrapped line at the ${size} size`, { skip }, () => {
    const report = preview(["--view", "member:work", "--name", `work-site-${size}`, "--size", size,
      "--corp", path.join(FIXTURES, "cases", "work-site.json"),
      "--member-detail", path.join(FIXTURES, "cases", "work-pi.json")]);
    assert.match(report.stdout, /^problems: 0$/m, report.stdout);
    const line = report.dump.split("\n").find((row) => row.includes('text="Idle: it has no ship yet"'));
    assert.ok(line, "the status line is drawn on the card");
    const box = /Widget @(\d+),(\d+) (\d+)x(\d+) /.exec(line);
    assert.equal(Number(box[4]), 16, `one line high, not wrapped: ${line.trim()}`);
    assert.ok(Number(box[3]) >= 24 * 6, `the column is wide enough for the text: ${line.trim()}`);
  });
}

function writeLayout(layout) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lu-members-layout-"));
  const file = path.join(folder, `members.${layout.tab}.json`);
  fs.writeFileSync(file, JSON.stringify(layout));
  return file;
}
