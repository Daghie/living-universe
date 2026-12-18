"use strict";

// The four reads LU Monitor asked the Living Universe runtime for: a region and
// an "uncovered" filter on the pilot list, the fights that have ended, and what
// replacing each lost hull costs across every corporation. Each is driven from a
// state literal and each must hand that state back unchanged: an operator read
// that wrote to the world would be an input to the NPCs it is watching.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ambient = path.join(__dirname, "../src/space/npc/ambientTraffic");
const inspector = require(path.join(ambient, "livingUniverseInspector"));
const conflict = require(path.join(ambient, "livingConflictRuntime"));
const economyInspector = require(path.join(ambient, "livingEconomyInspector"));

const clone = (value) => JSON.parse(JSON.stringify(value));

// ---- pilots by region, and pilots waiting for cover ------------------------

const REGION_OF = { 30000142: 10000002, 30000144: 10000002, 30002659: 10000032 };

function pilotState() {
  const flights = {
    "f-jita": { flightID: "f-jita", currentSystemID: 30000142, actorIDs: ["a-1"] },
    // Asked for cover, and the escort is on station.
    "f-covered": {
      flightID: "f-covered", currentSystemID: 30000144, actorIDs: ["a-2"],
      securityAssignment: { flightIDs: ["g-1"] }, securityStatus: "protection-on-station",
    },
    // Asked, and nobody capable came.
    "f-waiting": {
      flightID: "f-waiting", currentSystemID: 30002659, actorIDs: ["a-3"],
      securityStatus: "waiting-for-capable-protection",
    },
    // An escort assigned but still on its way is not cover yet.
    "f-enroute": {
      flightID: "f-enroute", currentSystemID: 30000142, actorIDs: ["a-4"],
      securityAssignment: { flightIDs: ["g-2"] }, securityStatus: "protection-enroute",
    },
    // A threat report with no status yet is still in the question.
    "f-reported": {
      flightID: "f-reported", currentSystemID: 30000144, actorIDs: ["a-5"],
      securityReports: [{ id: "r-1", systemID: 30000144, observedAtMs: 1 }],
    },
  };
  const actors = {};
  for (const flight of Object.values(flights)) {
    for (const actorID of flight.actorIDs) {
      actors[actorID] = { actorID, flightID: flight.flightID, role: "hauler",
        pilot: { characterName: "Pilot " + actorID } };
    }
  }
  return { flights, actors };
}

const actorIDs = (result) => result.pilots.map((entry) => entry.actor.actorID).sort();
const regionDeps = { regionIDOf: (systemID) => REGION_OF[systemID] || 0 };

test("the region filter keeps the pilots whose system is in that region", () => {
  const state = pilotState();
  const before = clone(state);
  let lookups = 0;
  const deps = { regionIDOf: (systemID) => { lookups += 1; return REGION_OF[systemID] || 0; } };
  const forge = inspector.listPilots(state, deps, { regionID: 10000002 });
  assert.deepEqual(actorIDs(forge), ["a-1", "a-2", "a-4", "a-5"]);
  assert.equal(forge.matched, 4);
  assert.equal(lookups, 3, "one lookup per system (three), not per pilot (five)");
  assert.deepEqual(actorIDs(inspector.listPilots(state, regionDeps, { regionID: "10000032" })), ["a-3"]);
  assert.deepEqual(state, before, "the read writes nothing");
});

test("a region the runtime cannot place matches nobody rather than everybody", () => {
  const state = pilotState();
  assert.equal(inspector.listPilots(state, {}, { regionID: 10000002 }).matched, 0);
  const throwing = { regionIDOf: () => { throw new Error("no SDE"); } };
  assert.equal(inspector.listPilots(state, throwing, { regionID: 10000002 }).matched, 0);
  assert.equal(inspector.listPilots(state, {}, {}).matched, 5, "no region asked is no filter");
});

test("uncovered is a flight the protection layer tracks with no escort on station", () => {
  const state = pilotState();
  const before = clone(state);
  const result = inspector.listPilots(state, {}, { uncovered: true });
  assert.deepEqual(actorIDs(result), ["a-3", "a-4", "a-5"],
    "not the covered hauler, and not the one that never asked");
  assert.deepEqual(actorIDs(inspector.listPilots(state, regionDeps, { uncovered: true, regionID: 10000002 })),
    ["a-4", "a-5"], "the two filters narrow together");
  assert.deepEqual(state, before, "the read writes nothing");
});

test("the uncovered filter agrees with the protection rows the territorial read marks uncovered", () => {
  const state = pilotState();
  const activity = inspector.listTerritorialActivity(state, {}, 1_770_000_000_000);
  const flagged = activity.protection.filter((row) => !row.covered).map((row) => row.flightID).sort();
  const filtered = inspector.listPilots(state, {}, { uncovered: true }).pilots
    .map((entry) => entry.flight.flightID).sort();
  assert.deepEqual(filtered, flagged);
});

// ---- the fights that have ended --------------------------------------------

function conflictState() {
  return {
    encounters: {
      "LUC-1": { encounterID: "LUC-1", phase: conflict.PHASE.RESOLVED, resolvedAtMs: 1_000, targetSystemID: 30002659,
        attackerFlightID: "p-1", defenderFlightID: "d-1", victimActorIDs: ["a-1", "a-2"], battleClass: "skirmish",
        participantSnapshots: { "p-1": { big: true } }, evidence: [{ wreck: 1 }] },
      "LUC-2": { encounterID: "LUC-2", phase: conflict.PHASE.ACTIVE, startsAtMs: 2_000, targetSystemID: 30000142 },
      "LUC-3": { encounterID: "LUC-3", phase: conflict.PHASE.RESOLVED, resolvedAtMs: 3_000, targetSystemID: 30000142,
        attackerFlightIDs: ["p-2"], victimActorIDs: [], resolutionReason: "side-destroyed" },
    },
  };
}

test("listResolvedEncounters lists only the ended fights, newest first, without their snapshots", () => {
  const state = conflictState();
  const before = clone(state);
  const listed = conflict.listResolvedEncounters(state, {});
  assert.deepEqual(listed.encounters.map((row) => row.encounterID), ["LUC-3", "LUC-1"]);
  assert.equal(listed.total, 2);
  const first = listed.encounters[1];
  assert.equal(first.victimCount, 2);
  assert.equal(first.attackerFlightID, "p-1");
  assert.equal("participantSnapshots" in first, false);
  assert.equal("evidence" in first, false);
  assert.deepEqual(state, before, "the read writes nothing, not even ensureState's defaults");
});

test("listResolvedEncounters honours since and limit, and reads an empty state as nothing", () => {
  const state = conflictState();
  assert.deepEqual(conflict.listResolvedEncounters(state, { since: 1_000 }).encounters.map((row) => row.encounterID),
    ["LUC-3"], "since is exclusive");
  assert.equal(conflict.listResolvedEncounters(state, { limit: 1 }).encounters.length, 1);
  assert.equal(conflict.listResolvedEncounters(state, { limit: 1 }).total, 2);
  assert.deepEqual(conflict.listResolvedEncounters({}, {}).encounters, []);
  assert.deepEqual(conflict.listResolvedEncounters(null, {}).encounters, []);
});

// ---- replacement cost per loss ---------------------------------------------

function economyState() {
  return {
    replacementDemands: {
      "RD-1": { demandID: "RD-1", encounterID: "enc-9", actorID: "hauler-9", status: "pending",
        valueISK: 32_000_000.456, requestedUnits: 14, fulfilledQuantities: { 34: 2, 35: 1 },
        stationID: 60003760, createdAtMs: 10 },
      // Recorded without an actor.
      "RD-2": { demandID: "RD-2", encounterID: "enc-4", status: "fulfilled", valueISK: 9_000_000,
        requestedUnits: 5, fulfilledQuantities: { 34: 5 }, stationID: 60011866, createdAtMs: 20 },
      // A second corporation's station: still in the one pass.
      "RD-3": { demandID: "RD-3", encounterID: "enc-5", actorID: "miner-7", status: "pending",
        valueISK: 21_000_000, requestedUnits: 9, stationID: 60011866, createdAtMs: 30 },
      "RD-old": { demandID: "RD-old", encounterID: "enc-9", actorID: "hauler-9", status: "fulfilled",
        valueISK: 1, requestedUnits: 1, createdAtMs: 5 },
      "RD-none": { demandID: "RD-none", status: "pending", valueISK: 1, createdAtMs: 40 },
    },
  };
}

test("the replacement costs are keyed by encounter and actor, every corporation in one pass", () => {
  const state = economyState();
  const before = clone(state);
  const costs = economyInspector.listReplacementCostsByLoss(state);
  assert.deepEqual([...costs.keys()].sort(), ["enc-4:", "enc-5:miner-7", "enc-9:hauler-9"]);
  assert.deepEqual(costs.get("enc-9:hauler-9"), {
    demandID: "RD-1", status: "pending", valueISK: 32_000_000.46, requestedUnits: 14, fulfilledUnits: 3, createdAtMs: 10,
  });
  assert.equal(costs.get("enc-4:").status, "fulfilled");
  assert.deepEqual(state, before, "the read writes nothing");
});

test("the replacement costs are not capped the way one corporation's detail is", () => {
  const state = { replacementDemands: {} };
  for (let index = 0; index < 120; index += 1) {
    state.replacementDemands["RD-" + index] = { demandID: "RD-" + index, encounterID: "enc-" + index,
      actorID: "a-" + index, status: "pending", valueISK: index, requestedUnits: 1, stationID: 60003760,
      createdAtMs: index };
  }
  assert.equal(economyInspector.listReplacementCostsByLoss(state).size, 120);
  assert.equal(economyInspector.listReplacementCostsByLoss({}).size, 0);
});
