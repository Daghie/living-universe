"use strict";

require("./helpers/testEnv")();

// Playtest-1 B (14 Dec 2026), owner notes 2 and 3b:
//  (2) My Miners: the "- - - -" a miner with no settled window used to show is a clear status: what it
//      is doing, or WHY it is idle. The status only words what the member row carries (read only):
//      sim.describeMemberWindow now also carries `planned` (the saved window plan) and `flight`
//      (the live flight phase), and lu_ui_miner_status turns the row into one line and one code.
//  (3b) A refused squad order says WHY: the server words the codes that had none, and the window keeps
//      the reason in the Squads card until the next call.
// Red on 27107ea6d: lu_ui_miner_status does not exist (the probe fails), the codes below have no words,
// and describeMemberWindow carries no planned/flight.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const SRC = path.join(__dirname, "..", "src", "_secondary");
const CORP_WINDOW = path.join(SRC, "luCommand", "client", "corpWindow.py");
const PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_miner_status_probe.py");
const MOCK = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_miner_status.json");
const SQUAD_PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_squad_probe.py");
const SQUAD_MOCK = path.join(__dirname, "helpers", "playerCorp", "mock_getcorp_squad_eta.json");
const MINERS_PROBE = path.join(__dirname, "helpers", "playerCorp", "corp_miners_probe.py");

const { createSimulation } = require(path.join(SRC, "playerCorporations", "playerCorpSimulation"));
const { OP_ERRORS } = require(path.join(SRC, "playerCorporations", "playerCorpOpsCommand"));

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

function statusProbe() {
  const run = spawnSync(python, ["-I", PROBE, "--corp", MOCK, "--corp-window", CORP_WINDOW], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

// The codes lu_ui_miner_status can return, pinned (a new code needs a row here).
const CODES = ["op", "relocating", "podded", "fetching_ship", "no_ship", "offline", "break", "flying", "jumping",
  "flying_home", "mining_site", "undocking", "window_open", "idle_note", "lost", "between", "first_window", "no_simulation"];

test("every status code has a miner in the mock, and its text names what it does or why it is idle", { skip }, () => {
  const { rows } = statusProbe();
  const by = (name) => rows.find((row) => row.name === name);
  const expected = {
    "S op": ["op", "On Rock Run"],
    "S relocating": ["relocating", "Relocating to the HQ, arrives in 10m 00s"],
    "S podded": ["podded", "Podded, flying home, arrives in 5m 00s"],
    "S fetching": ["fetching_ship", "Idle: Fetching its ship from Jita hub"],
    "S noship": ["no_ship", "Idle: it has no ship yet"],
    "S offline": ["offline", "Idle: offline, off duty by its schedule"],
    "S break": ["break", "Idle: on a break"],
    "S flying": ["flying", "Flying to Obe, next step in 2m 05s"],
    "S jumping": ["jumping", "Jumping gates toward Obe"],
    "S onsite": ["mining_site", "On site in Obe, mining"],
    "S undocking": ["undocking", "At its station, about to fly to Obe"],
    "S windowopen": ["window_open", "Working: mining"],
    "S plannone": ["idle_note", "Idle: every belt in range had a pilot in it"],
    "S lastnone": ["idle_note", "Idle: no ore left in range"],
    "S lost": ["lost", "Lost its ship in the last window (1m ago)"],
    "S between": ["between", "Last window: mining, 5m ago. Next in 15m 00s"],
    "S dockedmover": ["between", "Last window: mining, 5m ago. Next in 15m 00s"],
    "S flyinghome": ["flying_home", "Flying home from Jita"],
    "S first": ["first_window", "Waiting for its first work window"],
    "S nosim": ["no_simulation", "No work info: the corp simulation is not running for it"],
  };
  assert.equal(rows.length, Object.keys(expected).length, "one mock miner per case");
  for (const [name, [code, text]] of Object.entries(expected)) {
    assert.ok(by(name), `${name} is in the mock`);
    assert.equal(by(name).code, code, `${name} code`);
    assert.equal(by(name).text, text, `${name} text`);
  }
  assert.deepEqual([...new Set(rows.map((row) => row.code))].sort(), [...CODES].sort(), "the pinned code list");
});

test("no miner line is a bare dash row, and the status is the second line", { skip }, () => {
  const { rows } = statusProbe();
  for (const row of rows) {
    assert.equal(row.lines[1], row.text, `${row.name}: line 2 is the status`);
    for (const line of row.lines) assert.ok(!/^[- ]+$/.test(line) && !line.includes("- - -"), `${row.name}: '${line}'`);
  }
});

test("the status never invents a place: a miner with no plan and no flight names no system", { skip }, () => {
  const { rows } = statusProbe();
  const window = rows.find((row) => row.name === "S windowopen");
  assert.equal(window.text, "Working: mining", "no planned system, so none is named");
});

test("the Miners page draws every status line (render harness)", { skip }, () => {
  // The 15 miners with no system form one group above the fold limit (5): it starts closed (pt1-A), so
  // the probe opens it (--flip miners:) and the status lines are read from the opened page.
  const run = spawnSync(python, ["-I", MINERS_PROBE, "--corp", MOCK, "--corp-window", CORP_WINDOW, "--flip", "miners:"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const report = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(report.problems, []);
  assert.ok(report.text.includes("+ MINING: NO SYSTEM YET (15 MINERS)") && !report.text.includes("Idle: it has no ship yet"),
    "the 15-miner group starts closed");
  for (const text of ["Idle: every belt in range had a pilot in it", "Flying to Obe, next step in 2m 05s",
    "Idle: it has no ship yet", "On Rock Run", "Waiting for its first work window"]) {
    assert.ok(report.text_flipped.includes(text), `the page shows: ${text}`);
  }
});

function describeWith({ row, flightOf, flightsEnabled = true }) {
  const simulation = createSimulation({
    store: { getSimulation: (id) => (id === 1 ? row : null) },
    members: {}, ladders: {}, idleMining: {}, oreMarket: {}, wallets: {}, corpWallet: {}, treasury: {},
    getCorporationRecord: () => null,
    DeadlineQueue: class { peek() { return null; } push() { return null; } clear() {} },
    createRandom: () => () => 0.5,
    now: () => NOW,
    typeName: () => null,
    systemName: (id) => ({ 2: "Obe", 3: "Jita" })[id] || String(id),
    flights: { get: flightOf },
    flightsEnabled: () => flightsEnabled,
  });
  return simulation.describeMemberWindow(1, NOW);
}

const BASE_ROW = { characterID: 1, actorNumber: 7, serial: 4, settledThroughMs: NOW - 60_000, pending: { stage: "planned", activity: "mining" },
  lastWindow: null, oreOutbox: [] };

test("describeMemberWindow carries the saved window plan and the live flight phase (read only)", () => {
  const row = { ...BASE_ROW, flight: { windowIntent: { serial: 4, key: "pcs:1:4", windowStartMs: NOW - 60_000, windowEndMs: NOW + 600_000,
    planned: { activity: "mining", systemID: 2, beltID: 9 } } } };
  const described = describeWith({ row, flightOf: () => ({ phase: "mission_travel", currentSystemID: 3, nextTransitionAtMs: NOW + 125_000 }) });
  assert.deepEqual(described.planned, { activity: "mining", systemName: "Obe", note: null });
  assert.deepEqual(described.flight, { phase: "mission_travel", dir: null, systemName: "Jita", inSeconds: 125 });
  const homeward = describeWith({ row, flightOf: () => ({ phase: "mission_travel", currentSystemID: 3, nextTransitionAtMs: NOW + 40_000, missionJourney: { status: "returning" } }) });
  assert.equal(homeward.flight.dir, "returning", "the journey direction rides the flight view");
});

test("a no-work plan keeps the planner's own note; a flight with no due time says null, never a guess", () => {
  const row = { ...BASE_ROW, flight: { windowIntent: { serial: 4, key: "pcs:1:4", windowStartMs: NOW - 60_000, windowEndMs: NOW + 600_000,
    planned: { activity: "none", note: "every belt in range had a pilot in it" } } } };
  const described = describeWith({ row, flightOf: () => ({ phase: "docked", currentSystemID: 2, nextTransitionAtMs: 0 }) });
  assert.deepEqual(described.planned, { activity: "none", systemName: null, note: "every belt in range had a pilot in it" });
  assert.equal(described.flight.inSeconds, null);
});

test("a stale plan (another window serial) and flights off carry nothing", () => {
  const row = { ...BASE_ROW, flight: { windowIntent: { serial: 3, key: "pcs:1:3", planned: { activity: "mining", systemID: 2 } } } };
  const described = describeWith({ row, flightOf: () => ({ phase: "docked" }), flightsEnabled: false });
  assert.equal(described.planned, null, "an older window's plan is never shown");
  assert.equal(described.flight, null, "flights off: no flight view");
});

test("the refusal words: every squad-order code that had none now says what to do", () => {
  for (const code of ["PLAYER_CORP_CAREER_HOLD_PENDING", "PLAYER_CORP_MINING_CYCLE_PENDING", "PLAYER_CORP_LIVE_LOSS_PENDING",
    "PLAYER_CORP_OP_STAGING_STATION_MISSING", "PLAYER_CORP_FLIGHT_ON_ANOTHER_OP", "PLAYER_CORP_FLIGHT_ROUTE_UNAVAILABLE"]) {
    assert.ok(typeof OP_ERRORS[code] === "string" && OP_ERRORS[code].length > 20, `${code} has plain words`);
    assert.ok(!/PLAYER_CORP_/.test(OP_ERRORS[code]), `${code}: the words carry no raw code`);
  }
});

function squadProbe(extra = []) {
  const run = spawnSync(python, ["-I", SQUAD_PROBE, "--corp", SQUAD_MOCK, "--corp-window", CORP_WINDOW, ...extra], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop());
}

test("pilot ETA texts: flight, estimate, arrived, returning and unknown-with-a-reason (never a made-up number)", { skip }, () => {
  const { etas, elsewhere } = statusProbe();
  assert.deepEqual(etas.arrived, ["arrived", "At the rally point (Obe)", "good"]);
  assert.deepEqual(etas.flight, ["eta_flight", "Arrives in 3m 20s at Obe", null]);
  assert.equal(etas.estimate, undefined, "no timer/estimate source exists");
  assert.deepEqual(etas.returning, ["returning", "Flying home, arrives in 45s", null]);
  assert.equal(etas.unknown_leaves[0], "eta_unknown");
  assert.match(etas.unknown_leaves[1], /^ETA unknown: it is finishing its current work first.*\(leaves in 10m 00s\)$/);
  assert.equal(etas.unknown[1], "ETA unknown: its flight has no arrival time yet");
  assert.equal(etas.empty[0], "eta_unknown", "an attendee with no eta from an older server is unknown, not a number");
  assert.equal(elsewhere[1], "Arrives in 3m 20s at Obe, the rally point is not where you are");
});

test("the Squads card shows each pilot's ETA, and keeps a refused order's reason", { skip }, () => {
  const plain = squadProbe();
  assert.deepEqual(plain.problems, []);
  // pt3-5 (owner 15 Dec): one pilot per row; the ETA never draws over the pilot's name or ship. At every
  // window size the texts of one row do not cross (probe: 0 overlaps), each pilot has its own row, and
  // an ETA that does not fit beside the name wraps UNDER it, above the next pilot.
  const names = ["Pilot Flying Venture", "Pilot Waiting Venture", "Pilot Here Venture", "Pilot NoFlights Venture", "Pilot Home Venture"];
  const statuses = ["Arrives in 3m 20s at Obe, the rally point is not where you are",
    "ETA unknown: it is finishing its current work first", "At the rally point (Obe)",
    "ETA unknown: corp flights are off, so there is no real travel to read", "Flying home, arrives in 45s"];
  for (const size of ["large", "medium", "small"]) {
    const drawn = squadProbe(["--size", size]);
    assert.deepEqual(drawn.problems, [], size);
    assert.deepEqual(drawn.overlaps, [], `${size}: no text crosses another in its row`);
    const box = (text) => {
      const hits = drawn.text.split("\n").filter((line) => line.includes(`text="${text}`))
        .map((line) => line.match(/@(\d+),(\d+) (\d+)x(\d+)/)).filter(Boolean)
        .map((m) => ({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) }));
      assert.equal(hits.length, 1, `${size}: ${text} is drawn once`);
      return hits[0];
    };
    names.forEach((name, index) => {
      const who = box(name);
      const status = box(statuses[index]);
      if (index > 0) assert.ok(who.y > box(names[index - 1]).y, `${size}: ${name} has its own row`);
      if (status.y === who.y) assert.ok(status.x >= who.x + who.w, `${size}: ${name}: the ETA starts right of the name`);
      else assert.ok(status.y >= who.y + who.h, `${size}: ${name}: a wrapped ETA sits under the name`);
      if (index + 1 < names.length) {
        assert.ok(status.y + status.h <= box(names[index + 1]).y, `${size}: ${name}: its ETA ends above the next pilot`);
      }
    });
  }
  assert.ok(!plain.text.includes("Refused:"), "no refusal kept, none drawn");
  const message = "The squad is still signing on to the op. Wait a few seconds and press again.";
  const refused = squadProbe(["--refusal", JSON.stringify({ method: "OrderSquad", opID: "op1", message })]);
  assert.deepEqual(refused.problems, []);
  assert.ok(refused.text.includes(`Refused: ${message}`), "the reason stays in the Squads card");
  const other = squadProbe(["--refusal", JSON.stringify({ method: "OrderSquad", opID: "op-other", message })]);
  assert.ok(!other.text.includes("Refused:"), "another op's refusal is not shown here");
});

test("each attendee gets statusText (the Squads rows' field) from its ETA; an older server's attendee gets none", { skip }, () => {
  assert.deepEqual(statusProbe().texts, ["Arrives in 3m 20s at Obe", null]);
});

test("the op box ETA: rallying = slowest pilot, returning = last pilot home, unknown with a reason, never a partial maximum", { skip }, () => {
  const { op_eta: eta, op_text: text } = statusProbe();
  assert.equal(eta.rally_max, "everyone at the rally point in 5m 00s (slowest pilot)");
  assert.equal(eta.rally_unknown, "unknown: its flight is being ordered (no route or arrival time yet)", "one unknown pilot makes the line unknown");
  assert.equal(eta.rally_none, null);
  assert.equal(eta.return_max, "last pilot home in 1m 35s");
  assert.match(eta.return_unknown, /^unknown: its flight home has no travel time to read$/);
  assert.equal(eta.old_server, null, "an older server's attendee has no eta: nothing is made up");
  assert.equal(eta.running, null);
  assert.ok(text.rally_max.includes("everyone at the rally point in 5m 00s"), text.rally_max);
  assert.ok(!text.rally_max.includes("next ship in"), "the op's own 60 s check clock is not shown as an ETA");
  assert.equal(text.return_max, "Returning home \u00b7 last pilot home in 1m 35s");
  assert.ok(text.return_unknown.startsWith("Returning home \u00b7 Unknown: its flight home"), text.return_unknown);
});
