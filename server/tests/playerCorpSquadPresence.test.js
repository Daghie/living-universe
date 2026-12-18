"use strict";

require("./helpers/testEnv")();

// Rally batch 1b: the Squads card shows each pilot's presence - in space (a real hull) or virtual with the reason.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildOps, member, CORP_ID, SYSTEM_ID, MINUTE } = require("./helpers/playerCorp/opsHarness");

const A = 90000010;
const B = 90000011;

function build({ holds = () => false, describeError = null, moverMaterialized = false, rallyFirst = false } = {}) {
  const movers = new Map();
  const flights = {
    get: (id) => movers.get(id) || null,
    ensure(row) {
      if (!movers.has(row.characterID)) movers.set(row.characterID, { characterID: row.characterID, flightID: `corp:${row.characterID}`, corpID: CORP_ID,
        currentSystemID: row.homeSystemID, stationID: row.homeStationID, phase: "docked", materialized: moverMaterialized, missionJourney: null, opID: null });
      return movers.get(row.characterID);
    },
    assign(id, request) { movers.get(id).missionJourney = { destination: { ...request.destination }, status: "outbound" }; return { success: true }; },
    divert: () => ({ success: true }), returnHome: () => ({ success: true }), claimOp: (id, opID) => { movers.get(id).opID = opID; return { success: true }; },
    clearOp: () => ({ success: true }), saveFlight: (id, patch) => { Object.assign(movers.get(id), patch); return { success: true }; },
    timing: () => ({ jumps: 1, etaMs: 5 * MINUTE }),
  };
  const harness = buildOps({
    roster: [member(A, "Pilot A"), member(B, "Pilot B")], corpFlights: flights, flightsEnabled: () => true,
    neighbours: (s) => [s + 1, s - 1], systemExists: () => true, stagingStationOf: () => 60009999, stationSystemOf: () => SYSTEM_ID,
    squads: { holds, describe: () => ({ live: false, error: describeError }), isLive: () => false, attach() {}, wake() {} },
    simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }), beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) },
  });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: SYSTEM_ID, target: { kind: "hold" }, jumpRange: 0 });
  const opID = created.data.op.opID;
  harness.ops.callOp({ ...harness.base, opID });
  if (rallyFirst) harness.ops.advanceOp(CORP_ID, opID, (harness.clock.nowMs += MINUTE)); // the rally flights are sent
  return { harness, opID, flights };
}

const view = (harness, opID, id) => harness.ops.describe({ ...harness.base, characterID: harness.base.requestedByCharacterID })
  .data.ops.find((op) => op.opID === opID).attendees.find((a) => a.characterID === id);

test("a pilot still flying to the rally is virtual, with the reason in plain words", () => {
  const { harness, opID } = build();
  const presence = view(harness, opID, A).presence;
  assert.equal(presence.kind, "virtual");
  assert.match(presence.text, /^Virtual: ship on its way/);
});

test("Join R5: a long reason is cut to 40 characters ending in '...' (it fits the small card whole)", () => {
  const reason = "STAGING_BELT_NOT_IN_SCENE_AND_A_VERY_LONG_EXTRA_EXPLANATION_THAT_DOES_NOT_FIT";
  const { harness, opID, flights } = build({ describeError: reason, rallyFirst: true });
  for (const id of [A, B]) { const m = flights.get(id); m.stationID = 60009999; m.currentSystemID = SYSTEM_ID; m.missionJourney.status = "arrived"; }
  for (let i = 0; i < 9; i += 1) harness.ops.advanceOp(CORP_ID, opID, (harness.clock.nowMs += MINUTE));
  const text = view(harness, opID, A).presence.text;
  assert.equal(text.length, 40, text);
  assert.ok(text.endsWith("..."), text);
  assert.ok(text.startsWith("Virtual: STAGING_BELT"), text);
});

test("a pilot with a hull on grid shows in space", () => {
  const { harness, opID } = build({ holds: (id) => id === A });
  assert.equal(view(harness, opID, A).presence.kind, "physical");
  assert.match(view(harness, opID, A).presence.text, /^In space/);
  assert.equal(view(harness, opID, B).presence.kind, "virtual", "the other pilot has no hull");
});

test("a pilot whose flight is a real hull in space shows in space", () => {
  const { harness, opID } = build({ moverMaterialized: true, rallyFirst: true });
  assert.equal(view(harness, opID, A).presence.kind, "physical");
});

test("the squad engine's refusal reason reaches the card of a staged pilot", () => {
  const { harness, opID, flights } = build({ describeError: "STAGING_BELT_NOT_IN_SCENE", rallyFirst: true });
  for (const id of [A, B]) { const m = flights.get(id); m.stationID = 60009999; m.currentSystemID = SYSTEM_ID; m.missionJourney.status = "arrived"; }
  for (let i = 0; i < 9; i += 1) harness.ops.advanceOp(CORP_ID, opID, (harness.clock.nowMs += MINUTE));
  const shown = view(harness, opID, A);
  assert.equal(shown.state, "staged");
  assert.match(shown.presence.text, /^Virtual: STAGING_BELT_NOT_IN_SCENE$/);
});

test("the Squads card text carries the presence (and stays as before for an older server)", () => {
  const { spawnSync } = require("node:child_process");
  const path = require("node:path");
  const probe = path.join(__dirname, "helpers", "playerCorp", "corp_presence_probe.py");
  const corpWindow = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py");
  const python = ["python3", "python"].find((name) => { const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]); return run.status === 0; });
  if (!python) return; // the client probes run where python3 exists (same as playerCorpMinerStatus)
  const run = spawnSync(python, ["-I", probe, "--corp-window", corpWindow], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const [plain, virtual, physical] = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.doesNotMatch(plain, /space/i, "no presence = the text is the ETA alone, as before");
  assert.match(virtual, /^Virtual: no belt ordered yet . Arrives in /);
  assert.match(physical, /^In space \(on grid\) . /);
});

test("the card line is not cut into nonsense at the smallest window: the presence text comes first and fits whole", () => {
  const { spawnSync } = require("node:child_process");
  const path = require("node:path");
  const python = ["python3", "python"].find((name) => spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]).status === 0);
  if (!python) return;
  const helpers = path.join(__dirname, "helpers", "playerCorp");
  const corpWindow = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py");
  const presence = `Virtual: ${"x".repeat(31)}`; // the longest text the server sends (40 characters)
  assert.equal(presence.length, 40);
  const status = `${presence} · Arrives in 3m 20s at Obe, the rally point is not where you are`;
  const run = spawnSync(python, ["-I", path.join(helpers, "corp_squad_probe.py"), "--corp", path.join(helpers, "mock_getcorp_squad_eta.json"),
    "--corp-window", corpWindow, "--size", "small", "--status", status], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const shown = JSON.parse(run.stdout.trim().split("\n").pop());
  assert.deepEqual(shown.problems, []);
  const box = (needle) => {
    const line = shown.text.split("\n").find((entry) => entry.includes(needle));
    assert.ok(line, needle);
    const m = line.match(/@(\d+),(\d+) (\d+)x(\d+)/);
    return { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) };
  };
  const statusBox = box("text=\"Virtual: xxx");
  const nameBox = box("text=\"Pilot Flying Venture\"");
  // the status is right-aligned in the row's box; the name takes the left of it. 6 points a letter (the renderer's stand-in).
  // At the narrowest small window (720, pt3 UI) the status wraps UNDER the name in a box of its own: then it has the whole
  // box width for its first line; beside the name it has what the name leaves.
  const free = statusBox.y >= nameBox.y + nameBox.h ? statusBox.w : statusBox.w - nameBox.w;
  assert.ok(free >= 6 * (presence.length + 3), `the presence text and its separator (${6 * (presence.length + 3)}) fit the free width ${free} at the smallest window`);
});
