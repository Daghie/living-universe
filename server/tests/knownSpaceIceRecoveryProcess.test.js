"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

// This crosses real process boundaries with serialized service state. It does
// not claim gameStore crash durability or physical-client movement coverage.
const worker = `
  const fs = require("node:fs");
  const { createKnownSpaceIceExpeditions } = require(process.argv[1]);
  const input = JSON.parse(fs.readFileSync(0, "utf8"));
  const state = input.state;
  const flight = state.flights.miner;
  const counts = { deposits: 0, assignments: 0, losses: 0 };
  const service = createKnownSpaceIceExpeditions({
    state: () => state,
    candidateSystems: () => [],
    listFleets: () => [],
    ensureSystem: () => true,
    listFields: () => [],
    rankField: () => ({ success: false }),
    holdUnits: f => f.holdUnits,
    destinationStation: () => ({ stationID: 60000880, systemID: 30002781 }),
    rankSystem: () => ({ success: true }),
    checkpoint: () => true,
    journeys: {
      resumeIceCargo(id, spec) {
        counts.assignments++;
        flight.missionJourney = { ...spec, status: "outbound" };
        return { success: true };
      },
    },
    deposit: () => { counts.deposits++; return false; },
    clearCargo: () => { counts.losses++; flight.holdUnits = 0; },
  });
  service.tick(input.now);
  process.stdout.write(JSON.stringify({ state, counts, report: service.report("miner") }));
`;

test("separate OS processes retain the same loaded recovery trip without duplicate departure or early credit", () => {
  const modulePath = path.resolve(__dirname,
    "../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions.js");
  const state = { flights: { miner: {
    flightID: "miner", family: "miner", currentSystemID: 30000142,
    homeCorporationID: 98190101, holdUnits: 2000,
    miningManifest: { cycleID: "cycle", completedAtMs: 10 },
    lastMissionJourney: { ownerID: "mission", status: "returned" },
    knownSpaceIceExpedition: {
      ownerID: "mission", status: "recovery", startedAtMs: 1,
      destinationStationID: 60000880, destinationSystemID: 30002781,
      requestingCorporationID: 1000009, factionID: 500001, typeID: 16265,
      site: { siteID: 100 }, claimID: "claim", deliveredUnits: 0,
    },
  } } };
  const run = (saved, now) => {
    const result = spawnSync(process.execPath, ["--max-old-space-size=128", "-e", worker, modulePath], {
      input: JSON.stringify({ state: saved, now }), encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
      maxBuffer: 128 * 1024,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = run(state, 100);
  assert.equal(first.counts.assignments, 1);
  const second = run(first.state, 101);
  assert.equal(second.counts.assignments, 0);
  assert.equal(second.counts.deposits, 0);
  assert.equal(second.counts.losses, 0);
  assert.equal(second.state.flights.miner.holdUnits, 2000);
  assert.equal(second.state.flights.miner.missionJourney.ownerID, "mission");
  assert.equal(second.report.data.pendingCargoUnits, 2000);
  assert.equal(second.report.data.deliveryID, null);
});
