"use strict";

require("./helpers/testEnv")();

// Owner 7 Dec 2026: "Where my miners are". The Corp window's Miners page (a new page on the
// UI framework: layouts/miners.main.json + components in lu_ui.py) groups the corp's miners
// by the system of their last idle window and shows, per member, the three lines the owner
// asked for: center; system, site kind (belt / ore anomaly / none) and site name; ore and
// how long ago the window ended. A member's Work tab shows the same three lines.
//
// The server side (playerCorpIdleMining/playerCorpSimulation): the site draw now also names
// the belt or ore anomaly it picked (display only, no decision changes), and the member row
// (idle.lastWindow) carries siteKind, siteName, beltID/siteID and the ore with type names.
// A row from before these fields shows "-" rather than a guessed name.
//
// Rows: the adapter row for a belt window, an anomaly window and a window with no site; the
// idle plan naming its belt and its anomaly; the shipped layout and its registered block
// types; the probe drawing the page with 0, 1 and N miners, the layout-missing fallback,
// the same three lines in the Work tab, and the CLI preview applying the layout. No client,
// no server, no world.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SRC = path.join(__dirname, "..", "src", "_secondary");
const CLIENT = path.join(SRC, "luCommand", "client");
const UI = path.join(CLIENT, "lu_ui.py");
const UI_PAGES = path.join(CLIENT, "lu_ui_pages.py");
const LAYOUT = path.join(CLIENT, "layouts", "miners.main.json");
const CORP_WINDOW = path.join(CLIENT, "corpWindow.py");
const PREVIEW = path.join(__dirname, "helpers", "playerCorp", "corp_window_preview.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_miners_probe.py");
const MOCK = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_miners.json");

const { createSimulation } = require(path.join(SRC, "playerCorporations", "playerCorpSimulation"));
const { createIdleMining } = require(path.join(SRC, "playerCorporations", "playerCorpIdleMining"));

// The Miners-specific block types lu_ui_miners_components() registers, pinned so a layout
// type cannot silently come from nowhere (repeat, scroll, hint and empty are the loader's
// and corpWindow.py's own).
const KINDS = ["miners_group", "miners_note"];
const WINDOW_TYPES = ["scroll", "hint", "empty"];

const NOW = 1_800_000_000_000;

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

// The sim's member row as GetCorp sends it: describeMemberWindow reads the stored idle row.
function describeWindow(lastWindow, names = {}) {
  const row = { characterID: 1, actorNumber: 7, serial: 4, settledThroughMs: NOW - 3_600_000,
    pending: null, lastWindow, oreOutbox: [] };
  const simulation = createSimulation({
    store: { getSimulation: (id) => (id === 1 ? row : null) },
    members: {}, ladders: {}, idleMining: {}, oreMarket: {}, wallets: {}, corpWallet: {},
    treasury: {}, getCorporationRecord: () => null,
    DeadlineQueue: class { peek() { return null; } push() { return null; } clear() {} },
    createRandom: () => () => 0.5,
    now: () => NOW,
    typeName: (typeID) => names[typeID] || null,
  });
  return simulation.describeMemberWindow(1, NOW);
}

const WINDOW = { windowStartMs: NOW - 1_200_000, windowEndMs: NOW - 600_000, gross: 394000 };

test("a belt window's member row carries the kind, the belt name and the named ore", () => {
  const described = describeWindow({
    ...WINDOW, activity: "mining", systemID: 2, beltID: 40009001,
    siteKind: "belt", siteName: "Obe IV - Asteroid Belt 2",
    ore: [{ typeID: 1230, quantity: 1000 }],
  }, { 1230: "Veldspar" });
  assert.equal(described.lastWindow.siteKind, "belt");
  assert.equal(described.lastWindow.siteName, "Obe IV - Asteroid Belt 2");
  assert.equal(described.lastWindow.beltID, 40009001);
  assert.equal(described.lastWindow.siteID, null);
  assert.deepEqual(described.lastWindow.ore, [{ typeID: 1230, quantity: 1000, name: "Veldspar" }],
    "the ore rows carry the server's type name");
  assert.equal(described.lastWindow.endedSecondsAgo, 600, "the row carries the last window time");
});

test("an ore-anomaly window's member row carries the anomaly kind and the site's name", () => {
  const described = describeWindow({
    ...WINDOW, activity: "mining", systemID: 3, beltID: 40009002, siteID: 40009002,
    siteKind: "anomaly", siteName: "Asteroid Belt Remnants",
    ore: [{ typeID: 22, quantity: 250 }],
  }, { 22: "Arkonor" });
  assert.equal(described.lastWindow.siteKind, "anomaly");
  assert.equal(described.lastWindow.siteName, "Asteroid Belt Remnants");
  assert.equal(described.lastWindow.siteID, 40009002);
  assert.deepEqual(described.lastWindow.ore, [{ typeID: 22, quantity: 250, name: "Arkonor" }]);
});

test('a window with no site says "none" and carries no invented name', () => {
  const described = describeWindow({ ...WINDOW, activity: "ratting", systemID: 1, ore: [] });
  assert.equal(described.lastWindow.siteKind, "none");
  assert.equal(described.lastWindow.siteName, null, "no site name is invented");
  assert.deepEqual(described.lastWindow.ore, []);
  // A row from before the site fields (a belt ID only): the kind still shows, the name is "-".
  const old = describeWindow({ ...WINDOW, activity: "mining", systemID: 2, beltID: 40009001,
    ore: [{ typeID: 1230, quantity: 1000 }] });
  assert.equal(old.lastWindow.siteKind, "belt");
  assert.equal(old.lastWindow.siteName, null);
  assert.deepEqual(old.lastWindow.ore, [{ typeID: 1230, quantity: 1000 }],
    "an ore row without a name stays nameless (the window shows -)");
});

const HOME = 30000142;
const BELT = 40009001;
const SITE = 40009002;
const MIN = 60 * 1000;

function idleWorld({ belts = () => [], oreAnomalies = null } = {}) {
  return createIdleMining({
    offGrid: {
      buildOffGridYieldSnapshots: () => [{ fake: true }],
      listOffGridMineables: () => [{ entityID: 1, yieldTypeID: 1230 }],
      runOffGridMiningCycles: () => ({ cyclesRun: 1, allocations: [{ entityID: 1, requestedQuantity: 10,
        transferredQuantity: 10, yieldTypeID: 1230, unitVolume: 0.1 }] }),
    },
    miningState: {}, belts, neighbours: () => [], skillMap: () => ({}),
    holdCapacityM3: () => 1000,
    ...(oreAnomalies ? { oreAnomalies } : {}),
  });
}

const PLAN_REQUEST = { homeSystemID: HOME, shipTypeID: 1, windowMs: 30 * MIN, nowMs: 1, random: () => 0.5 };

test("the idle plan names the belt it picked (display only, the draw is unchanged)", () => {
  const planned = idleWorld({ belts: () => [{ itemID: BELT, itemName: "Tanoo I - Asteroid Belt 1" }] }).plan(PLAN_REQUEST);
  assert.equal(planned.success, true, planned.errorMsg);
  assert.equal(planned.data.beltID, BELT, "the picked belt is the same");
  assert.equal(planned.data.siteKind, "belt");
  assert.equal(planned.data.siteName, "Tanoo I - Asteroid Belt 1");
});

test("the idle plan names the ore anomaly it picked", () => {
  const planned = idleWorld({
    belts: () => [],
    oreAnomalies: {
      list: () => [{ siteID: SITE, site: { anchor: { itemID: SITE, itemName: "Asteroid Belt Remnants" } } }],
      seed: () => true,
      percent: () => 100,
    },
  }).plan(PLAN_REQUEST);
  assert.equal(planned.success, true, planned.errorMsg);
  assert.equal(planned.data.siteID, SITE);
  assert.equal(planned.data.siteKind, "anomaly");
  assert.equal(planned.data.siteName, "Asteroid Belt Remnants");
});

test("the Miners page has a shipped layout file: ASCII, page miners, tab main, blocks", () => {
  assert.ok(fs.existsSync(LAYOUT), "layouts/miners.main.json is the Miners page's layout");
  assert.ok(fs.readFileSync(LAYOUT).every((byte) => byte < 128), "a layout file is ASCII (the client compiles bytes)");
  const layout = JSON.parse(fs.readFileSync(LAYOUT, "utf8"));
  assert.equal(layout.page, "miners");
  assert.equal(layout.tab, "main");
  assert.ok(Array.isArray(layout.blocks) && layout.blocks.length >= 1, "the layout lists its blocks");
});

test("the layout names only block types the window or the kit draws", { skip }, () => {
  const layout = JSON.parse(fs.readFileSync(LAYOUT, "utf8"));
  const types = Array.from(blockTypes(layout, new Set())).sort();
  const probe = `
import io, sys
scope = {'__name__': 'lu_ui_kinds'}
for path in sys.argv[1:]:
    exec(compile(io.open(path, encoding='ascii').read(), path, 'exec'), scope)
print(','.join(sorted(scope['lu_ui_miners_components']({}))))
`;
  const run = spawnSync(python, ["-I", "-c", probe, UI, UI_PAGES], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const kinds = run.stdout.trim().split(",").filter(Boolean).sort();
  assert.deepEqual(kinds, KINDS, "lu_ui_miners_components registers the pinned types");
  for (const type of types) {
    if (type === "repeat") continue;
    assert.ok(KINDS.includes(type) || WINDOW_TYPES.includes(type), `the layout uses ${type}, which nothing draws`);
  }
});

function probe(args) {
  const run = spawnSync(python, ["-I", PROBE, "--corp", MOCK, "--corp-window", CORP_WINDOW, ...args],
    { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("the probe draws the page from the layout with 0, 1 and N miners", { skip }, () => {
  const none = probe(["--members", "0"]);
  assert.deepEqual(none.problems, [], "the renderer reports no problem");
  assert.deepEqual(none.layout, ["miners.main", true], "the page drew from layouts/miners.main.json");
  assert.ok(none.text.includes("No miners yet"), "an empty corp says there are no miners yet");

  const one = probe(["--members", "1"]);
  assert.deepEqual(one.layout, ["miners.main", true]);
  assert.ok(one.text.includes("MINING: OBE (1 MINER)"), "one miner's group is one line: Mining: <system> (n miners)");
  assert.ok(one.text.includes("Pilot 0 - Obe VII"), "the center is the member's base station");
  assert.ok(one.text.includes("Obe - belt - Obe IV - Asteroid Belt 2"), "system, kind and site name");
  assert.ok(one.text.includes("Ore Veldspar 1,000 - 5m ago"), "ore and how long ago the window closed");

  const many = probe([]);
  assert.ok(many.text.includes("MINING: OBE (1 MINER)") && many.text.includes("MINING: SAISIO (1 MINER)"),
    "miners are grouped by the system of their last window");
  assert.ok(many.text.includes("Saisio - ore anomaly - Asteroid Belt Remnants"),
    "an anomaly window says ore anomaly and the site's name");
  assert.ok(many.text.includes("MINING: NO SYSTEM YET (1 MINER)"), "a miner with no window is grouped last");
  // Playtest-1 B (14 Dec): the dashes are gone; a miner with no window says what it does or why it is idle.
  assert.ok(!many.text.includes("Ore - - -") && !many.text.includes("- - - -"),
    "a member with no window shows a status, not dashes");
  assert.ok(many.text.includes("Between work windows, next in 2m 00s"), "Pilot 2's status line");
  assert.ok(!many.text.includes("Pilot 3 - Jita IV - Moon 4"),
    "a combat pilot's last window is not on the miners page");
});

test("a missing layout leaves the page on its own fallback, drawing the same groups", { skip }, () => {
  const fallback = probe(["--no-layouts"]);
  assert.deepEqual(fallback.problems, []);
  assert.deepEqual(fallback.layout, ["miners.main", false], "the page's own code drew it");
  assert.ok(fallback.text.includes("MINING: OBE (1 MINER)") && fallback.text.includes("Pilot 0 - Obe VII"),
    "the fallback lists the same groups and three lines");
  assert.ok(fallback.text.includes("Ore Veldspar 1,000 - 5m ago"));
});

test("a member's Work tab shows the same three lines", { skip }, () => {
  const work = probe(["--view", "member:work"]);
  assert.deepEqual(work.problems, []);
  assert.ok(work.text.includes("MINING SITE"), "the Work tab has the mining site card");
  assert.ok(work.text.includes("Pilot 0 - Obe VII"), "the same center line");
  assert.ok(work.text.includes("Obe - belt - Obe IV - Asteroid Belt 2"), "the same system/kind/site line");
  assert.ok(work.text.includes("Ore Veldspar 1,000 - 5m ago"), "the same ore/when line");
});

test("a combat member's Work tab shows no mining site card", { skip }, () => {
  // Pilot 3 is careerRole combat with a settled ratting window: no mining site to show.
  const work = probe(["--view", "member:work", "--member-index", "3"]);
  assert.deepEqual(work.problems, []);
  assert.ok(work.text.includes("EARNING"), "the Work tab drew (its Earning card)");
  assert.ok(!work.text.includes("MINING SITE"), "a ratting window is not a mining site");
  assert.ok(!work.text.includes("Jita - - - -"), "no dashed mining site lines");
});

test("the CLI preview tool reports the applied layout and draws the miners", { skip }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "lu-miners-preview-"));
  try {
    const run = spawnSync(python, ["-I", PREVIEW, "--corp", MOCK, "--view", "miners", "--out", out,
      "--name", "miners"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /^layout: miners\.main applied$/m, run.stdout);
    assert.match(run.stdout, /^problems: 0$/m, run.stdout);
    const dump = fs.readFileSync(path.join(out, "miners.txt"), "utf8");
    assert.ok(dump.includes("MINING: SAISIO (1 MINER)"), "the dump groups the miners by system");
    assert.ok(dump.includes("Ore Arkonor 250 - 1h ago"), "the dump shows ore and the last window");
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

// Owner 14 Dec: every system section is collapsible. A system with up to 5 miners starts
// open, one with more starts closed; the header press flips it and the page redraws.
function foldProbe(args) {
  const run = spawnSync(python, ["-I", path.join(__dirname, "helpers", "playerCorp", "corp_miners_probe.py"),
    "--corp", path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_miners.json")].concat(args),
  { encoding: "utf8", timeout: 240000 });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

test("My miners: a small system starts open and its header press closes it", { skip }, () => {
  const report = foldProbe(["--repeat", "5", "--flip", "miners:Obe"]);
  assert.deepEqual(report.problems, []);
  assert.ok(report.text.includes("- MINING: OBE (5 MINERS)") && report.text.includes("Clone 4 - Obe VII"),
    "5 miners: open, its miners show");
  assert.ok(report.text_flipped.includes("+ MINING: OBE (5 MINERS)") && !report.text_flipped.includes("Clone 4"),
    "the press closes it: the header stays, the miners go");
  assert.deepEqual(report.flipped_set, ["miners:Obe"]);
});

test("My miners: a system with more than 5 miners starts closed and its header press opens it", { skip }, () => {
  const report = foldProbe(["--repeat", "6", "--flip", "miners:Obe"]);
  assert.deepEqual(report.problems, []);
  assert.ok(report.text.includes("+ MINING: OBE (6 MINERS)") && !report.text.includes("Clone 5"),
    "6 miners: closed by default");
  assert.ok(report.text_flipped.includes("- MINING: OBE (6 MINERS)") && report.text_flipped.includes("Clone 5 - Obe VII"),
    "the press opens it");
});
