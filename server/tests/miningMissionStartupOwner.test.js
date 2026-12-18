"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

// Separate OS processes carry the serialized request across cold wallet and
// loaded world owners. This proves release ownership, not SQLite crash recovery.
const worker = `
const path = require("node:path"), fs = require("node:fs");
const repo = process.argv[1], input = JSON.parse(fs.readFileSync(0, "utf8"));
require(path.join(repo, "server/tests/helpers/testEnv"))();
const load = name => require(path.join(repo, "server/src", name));
const authorityModule = load("_secondary/miningMissions/miningMissionAuthority");
const createAuthority = authorityModule.createMiningMissionAuthority;
let authority;
authorityModule.createMiningMissionAuthority = () => authority;
const config = load("config"); config.miningMissionsEnabled = true;
const runtime = load("space/npc/ambientTraffic/livingUniverseRuntime");
const calls = { release: 0, checkpoints: 0, saves: 0 }, warnings = [];
if (input.loaded) runtime._testing.setRuntimeStateForTest({
  ...load("space/npc/ambientTraffic/livingUniverseState").buildDefaultState(),
  flights: { living_flight_probe: { flightID: "living_flight_probe", family: "miner",
    phase: "docked", currentSystemID: 30000140, actorIDs: [] } },
}, 1000);
runtime.missions.checkpointKnownSpaceIce = () => { calls.checkpoints++; return true; };
const rows = new Map(input.missions.map(row => [row.missionID, row]));
const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
  getMission: id => structuredClone(rows.get(id)),
  saveMission(row) { calls.saves++; rows.set(row.missionID, structuredClone(row)); return { success: true }; },
  flush: () => ({ success: true }), pruneClosedMissions() {} };
const fleet = load("_secondary/miningMissions/miningMissionFleetAdapter")
  .createMiningMissionFleetAdapter({ livingUniverse: runtime });
const release = fleet.releaseMiner;
fleet.releaseMiner = (...args) => { calls.release++; return release(...args); };
authority = createAuthority({ store, minerFleet: fleet, resourceIntelligence: {},
  logger: { warn: line => warnings.push(line) } });
const service = load("_secondary/miningMissions/server");
service.exec(); service._testing.runTick(); service.stop();
console.log("RELEASE_PROOF " + JSON.stringify({ missions: [...rows.values()], calls, warnings,
  role: process.env.EVEJS_GAMESTORE_OWNER_ROLE, enabled: service.enabled }));
`;

function run(role, missions, loaded = false) {
  const child = spawnSync(process.execPath, ["-e", worker, path.resolve(__dirname, "../..")], {
    env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: role }, input: JSON.stringify({ missions, loaded }),
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const line = child.stdout.split("\n").find(row => row.startsWith("RELEASE_PROOF "));
  assert.ok(line, child.stdout);
  return JSON.parse(line.slice("RELEASE_PROOF ".length));
}

test("cold wallet startup leaves pending ice releases for the loaded world scheduler", t => {
  const mission = { missionID: "MM-1000-0001", phase: "complete", resourceFamily: "ice", typeID: 16266,
    requestedUnits: 136, deliveredUnits: 136, phaseEnteredAtMs: 2000, createdAtMs: 1000,
    flightID: "living_flight_probe", deliveryReceipts: { "real-drop": 136 },
    pendingFlightRelease: { flightID: "living_flight_probe", missionID: "MM-1000-0001", requestedAtMs: 2000 } };
  const wallet = run("wallet", [mission]);
  t.diagnostic(JSON.stringify(wallet));
  const world = run("world", wallet.missions, true);
  t.diagnostic(JSON.stringify(world));
  assert.equal(wallet.enabled, false);
  assert.deepEqual(wallet.calls, { release: 0, checkpoints: 0, saves: 0 });
  assert.deepEqual(wallet.warnings, []);
  assert.deepEqual(wallet.missions, [mission], "the wallet cannot consume the world owner's release intent");
  assert.equal(world.enabled, true);
  assert.equal(world.calls.release, 1);
  assert.equal(world.calls.checkpoints, 1);
  assert.equal(world.missions[0].pendingFlightRelease, undefined);
  assert.equal(world.missions[0].flightID, null);
  assert.deepEqual(world.missions[0].deliveryReceipts, { "real-drop": 136 });
  assert.equal(world.missions[0].deliveredUnits, 136);
  assert.deepEqual(world.warnings, []);
});

test("scheduler database and reader processes cannot start world mining timers", () => {
  for (const role of ["scheduler", "reader"]) {
    const result = run(role, []);
    assert.equal(result.enabled, false, role);
    assert.deepEqual(result.calls, { release: 0, checkpoints: 0, saves: 0 });
  }
});
