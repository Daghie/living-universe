"use strict";

require("./helpers/testEnv")();

// P4 of the owner's UI framework request (25 Nov 2026): the Corp window's Settings page is
// drawn from layouts/settings.<topic>.json, with its block components in lu_ui.py so
// corpWindow.py stays under its growth tripwire. One layout per topic (ships, divisions,
// industry, wallet); each row's editor keeps the same CorpCall, and the wallet topic keeps
// its surplus-sales card.
//
// Rows: the shipped layouts load and name only block types the window or the kit draws; the
// headless preview tool draws every topic and every editor state from them; the CLI preview
// run says which layout it applied; and with the layouts taken away the page draws its plain
// read-only list. None of this starts the EVE client.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const CLIENT = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const LAYOUTS = path.join(CLIENT, "layouts");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_settings_probe.py");
const TOPICS = ["ships", "divisions", "industry", "wallet"];

// The block types lu_ui_settings_components() registers, pinned so a layout type cannot
// silently come from nowhere (scroll is corpWindow.py's own block for the topic body).
const KINDS = ["card", "settings_empty", "settings_floor_sales", "settings_head",
  "settings_member_note", "settings_row", "settings_side"];
const WINDOW_TYPES = ["scroll"];

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}

const python = findPython();
const skip = python ? false : "python3 is not installed";

function layoutPath(topic) {
  return path.join(LAYOUTS, `settings.${topic}.json`);
}

function readLayout(topic) {
  return JSON.parse(fs.readFileSync(layoutPath(topic), "utf8"));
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

test("every Settings topic has a shipped layout file: ASCII, page settings, its own tab, blocks", () => {
  for (const topic of TOPICS) {
    assert.ok(fs.existsSync(layoutPath(topic)), `layouts/settings.${topic}.json is the topic's layout`);
    assert.ok(fs.readFileSync(layoutPath(topic)).every((byte) => byte < 128),
      "a layout file is ASCII (the client compiles bytes)");
    const layout = readLayout(topic);
    assert.equal(layout.page, "settings");
    assert.equal(layout.tab, topic);
    assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
  }
});

test("the layouts name only block types the window or the kit draws, and keep the topic list first", { skip }, () => {
  const probeSource = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_settings_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probeSource, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean).sort();
  assert.deepEqual(kinds, KINDS, "lu_ui_settings_components registers the pinned types");
  for (const topic of TOPICS) {
    const layout = readLayout(topic);
    for (const type of blockTypes(layout, new Set())) {
      if (type === "repeat") continue;
      assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type),
        `settings.${topic}.json uses ${type}, which nothing draws`);
    }
    assert.equal(layout.blocks[0].type, "settings_side", "the topic list draws first, as before");
  }
});

test("the preview tool draws every topic and every editor from the layouts", { skip }, () => {
  const report = probe(["--corp-window", CORP_WINDOW]);
  assert.deepEqual(report.problems, [], "the renderer reports no problem");
  assert.equal(Object.keys(report.states).length, 28, "every topic, editor, the sale card and the member view drew");
  assert.deepEqual(report.layout, ["settings.ships", true], "the first topic drew from its layout");
  assert.deepEqual(report.layouts["topic:ships"], ["settings.ships", true]);
  assert.deepEqual(report.layouts["topic:divisions"], ["settings.divisions", true]);
  assert.deepEqual(report.layouts["topic:industry"], ["settings.industry", true]);
  assert.deepEqual(report.layouts["topic:wallet"], ["settings.wallet", true]);
  assert.deepEqual(report.layouts["edit:ships:spares"], ["settings.ships", true]);
  const states = report.states;
  for (const want of ["Ships & stock", "Spare hulls per step", "Members may buy ships", "Edit"]) {
    assert.ok(states["topic:ships"].includes(want), `the ships topic draws ${JSON.stringify(want)}`);
  }
  for (const want of ["Hangar divisions", "Blueprints"]) {
    assert.ok(states["topic:divisions"].includes(want), `the divisions topic draws ${JSON.stringify(want)}`);
  }
  assert.ok(states["topic:industry"].includes("Job wage"), "the industry topic draws its wage row");
  for (const want of ["Tax & wallet", "Job fees", "Wallet floor"]) {
    assert.ok(states["topic:wallet"].includes(want), `the wallet topic draws ${JSON.stringify(want)}`);
  }
  assert.ok(states["edit:ships:spares"].includes("Done"), "an open editor shows Done in place of Edit");
  assert.ok(states["edit:ships:spares"].includes("hulls"), "the spares editor keeps its unit");
  assert.match(states["edit:ships:spares"], /\n\s+SingleLineEditInteger @/m,
    "the spares editor is the same number field");
  assert.match(states["edit:wallet:wallet:jobFees"], /\n\s+Combo @/m,
    "a wallet division editor is the same combo");
  assert.ok(!states["edit:wallet:notices"].includes("text=\"On\""),
    "the notices editor replaces its now value with the switch");
  assert.match(states["edit:rich:wallet:spendingReserve"], /\n\s+SingleLineEditInteger @/m,
    "the fleet spending reserve editor is a number field");
  assert.match(states["edit:rich:industry:piWeeks"], /\n\s+SingleLineEditInteger @/m,
    "the PI weeks editor is a number field");
  assert.ok(states["edit:rich:industry:piWeeks"].includes("weeks"), "the PI weeks editor keeps its unit");
  assert.match(states["edit:rich:wallet:stance"], /\n\s+Combo @/m,
    "the market stance editor is the same combo");
  assert.ok(states["edit:rich:ships:buying"].includes("Done"),
    "the ship-buying editor shows Done in place of Edit");
  assert.ok(!states["edit:rich:ships:buying"].includes("off, not available yet"),
    "the ship-buying row's now value makes way for its switch");
  // C97: the hauler routes row, its value, and its editor with the two choices.
  assert.ok(states["rich:ships"].includes("Hauler routes") && states["rich:ships"].includes("text=\"Shorter\""),
    "the ships topic shows the chosen hauler routes");
  assert.match(states["edit:rich:ships:haulRoutes"], /\n\s+Combo @/m, "the hauler routes editor is the same combo");
  assert.ok(!states["topic:ships"].includes("Hauler routes"), "a server without the setting sends none and shows no row");
  for (const want of ["SURPLUS SALES", "15 unclaimed sale jobs"]) {
    assert.ok(states["wallet:sales"].includes(want), `the wallet topic draws ${JSON.stringify(want)}`);
  }
  assert.ok(states["member:ships"].includes("Only the CEO can change these."),
    "a member is told only the CEO changes these");
  assert.ok(!states["member:ships"].includes("text=\"Edit\""), "a member gets no Edit links");
});

test("with the layouts taken away the page draws its plain read-only list", { skip }, () => {
  const report = probe(["--corp-window", CORP_WINDOW, "--layouts", "none"]);
  assert.deepEqual(report.problems, [], "the plain list draws without a problem");
  assert.deepEqual(report.layouts["topic:ships"], ["settings.ships", false],
    "the page reports that it drew from its own code");
  const ships = report.states["topic:ships"];
  assert.ok(ships.includes("Spare hulls per step") && ships.includes("Members may buy ships"),
    "the plain list keeps the setting rows");
  assert.ok(!ships.includes("What it does"), "the plain list has no column headers");
  assert.ok(!ships.includes("Each topic is one short page."), "the plain list has no topic sidebar");
});

test("the CLI preview run reports the applied topic layout and the same page", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-settings-preview-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--view", "settings:wallet", "--out", out,
      "--name", "settings"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^layout: settings\.wallet applied$/m, run.stdout);
    assert.match(run.stdout, /^problems: 0$/m, run.stdout);
    const dump = fs.readFileSync(path.join(out, "settings.txt"), "utf8");
    assert.ok(dump.includes("Tax & wallet") && dump.includes("Job fees"), "the CLI dump shows the wallet topic");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
