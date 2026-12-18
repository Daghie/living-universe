"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const inspector = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingUniverseInspector",
));

// The territorial read, driven from a state literal.
//
// Same discipline as livingUniverseInspector.test.js: no store, no worldData, no
// space/runtime.js, so this runs in the fast lane. The cases here are the four
// acceptance conditions the work item was written against, plus the one rule
// that matters more than any of them -- an operator read must not write.

const NOW = 1_770_000_000_000;
const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;

function sighting(overrides = {}) {
  return {
    source: "scan",
    certainty: "approximate",
    systemID: 30000142,
    targetID: "actor-prey",
    targetCharacterID: 90000001,
    observerFlightID: "f-hunter",
    observerCorporationID: 1000001,
    typeID: 621,
    observedAtMs: NOW - MINUTE,
    expiresAtMs: NOW + MINUTE,
    location: { kind: "public-search", candidates: [] },
    ...overrides,
  };
}

function hunt(overrides = {}) {
  return {
    id: "pirate-hunt:f-hunter:1",
    report: sighting(),
    value: { strength: 12, reward: 4_000_000, score: 0.8 },
    startedAtMs: NOW - 2 * MINUTE,
    changedAtMs: NOW - MINUTE,
    untilMs: NOW + 3 * MINUTE,
    supportIDs: ["f-support"],
    retries: 0,
    phase: "stalking",
    reason: "waiting-for-support-or-better-odds",
    initialHulls: 3,
    homeSystemID: 30000144,
    trace: [
      { atMs: NOW - 2 * MINUTE, phase: "stalking", reason: "scout-discovery" },
      { atMs: NOW - MINUTE, phase: "stalking", reason: "waiting-for-support-or-better-odds" },
    ],
    ...overrides,
  };
}

function state(overrides = {}) {
  return {
    actors: {},
    flights: {},
    shipLossLog: [],
    ...overrides,
  };
}

test("a hunting ground stays on the list after the contact has moved on", () => {
  // The acceptance condition this whole item exists for. The sighting is stale
  // and the ship that caused it is gone; the system it happened in is still the
  // answer to "where has it been worth being".
  const report = sighting({ observedAtMs: NOW - HOUR, expiresAtMs: NOW - HOUR + MINUTE });
  const activity = inspector.listTerritorialActivity(state({
    flights: { "f-hunter": { flightID: "f-hunter", homeCorporationID: 1000001, huntReport: report } },
    shipLossLog: [{ lostAtMs: NOW - 20 * MINUTE, systemID: 30000142, corporationID: 1000002 }],
  }), {}, NOW);

  const area = activity.areas.find((row) => row.systemID === 30000142);
  assert.ok(area, "the system with a kill and a sighting in it is on the list");
  assert.equal(area.losses, 1);
  assert.equal(area.sightings, 1);
  assert.equal(area.lastActivityAtMs, NOW - 20 * MINUTE);
  assert.ok(area.ageMs >= 20 * MINUTE, "and it says how old the last thing that happened is");

  const [row] = activity.sightings;
  assert.equal(row.expired, true, "the sighting is reported as expired rather than dropped");
  assert.equal(row.systemID, 30000142, "with the system it was made in still on it");
  assert.equal(row.ageMs, HOUR);
});

test("old activity ranks below new activity rather than beside it", () => {
  const activity = inspector.listTerritorialActivity(state({
    shipLossLog: [
      // Four kills a day ago against one kill five minutes ago. The recent
      // system wins, which is the judgement a pilot makes by hand.
      { lostAtMs: NOW - 24 * HOUR, systemID: 30000200 },
      { lostAtMs: NOW - 24 * HOUR, systemID: 30000200 },
      { lostAtMs: NOW - 24 * HOUR, systemID: 30000200 },
      { lostAtMs: NOW - 24 * HOUR, systemID: 30000200 },
      { lostAtMs: NOW - 5 * MINUTE, systemID: 30000201 },
    ],
  }), { windowMs: 48 * HOUR }, NOW);

  assert.equal(activity.areas[0].systemID, 30000201);
  assert.ok(activity.areas[0].weight > activity.areas[1].weight);
});

test("the window drops what is older than it, and says what the window was", () => {
  const activity = inspector.listTerritorialActivity(state({
    shipLossLog: [
      { lostAtMs: NOW - 30 * MINUTE, systemID: 30000142 },
      { lostAtMs: NOW - 10 * HOUR, systemID: 30000148 },
    ],
  }), { windowMs: HOUR }, NOW);

  assert.deepEqual(activity.areas.map((row) => row.systemID), [30000142]);
  assert.equal(activity.windowMs, HOUR);
  assert.equal(activity.halfLifeMs, inspector.TERRITORIAL_HALF_LIFE_MS);
});

test("an abandoned hunt keeps the reason it was abandoned", () => {
  const finished = hunt({
    id: "pirate-hunt:f-hunter:0",
    phase: "returning",
    reason: "outmatched-disengage",
    changedAtMs: NOW - 3 * MINUTE,
    trace: [
      { atMs: NOW - 9 * MINUTE, phase: "stalking", reason: "scout-discovery" },
      { atMs: NOW - 5 * MINUTE, phase: "committed", reason: "confirmed-nearby-support-and-fitted-tackle" },
      { atMs: NOW - 3 * MINUTE, phase: "returning", reason: "outmatched-disengage" },
    ],
  });
  const activity = inspector.listTerritorialActivity(state({
    flights: {
      "f-hunter": {
        flightID: "f-hunter", homeCorporationID: 1000001,
        pirateHunt: hunt(), lastPirateHunt: finished,
      },
    },
  }), {}, NOW);

  assert.equal(activity.huntCount, 2);
  assert.equal(activity.activeHuntCount, 1);
  // The live hunt sorts first; the finished one is what explains where the wing
  // has been.
  assert.deepEqual(activity.hunts.map((row) => row.status), ["active", "ended"]);
  const ended = activity.hunts[1];
  assert.equal(ended.reason, "outmatched-disengage");
  assert.deepEqual(ended.trace.map((step) => step.reason), [
    "scout-discovery",
    "confirmed-nearby-support-and-fitted-tackle",
    "outmatched-disengage",
  ]);
  assert.equal(ended.trace[2].ageMs, 3 * MINUTE);
  assert.equal(ended.estimate.score, 0.8, "and why the target was judged worth chasing");
});

test("an unanswered distress call is told apart from an unmeasured one", () => {
  const activity = inspector.listTerritorialActivity(state({
    flights: {
      "f-waiting": {
        flightID: "f-waiting", homeCorporationID: 1000002, currentSystemID: 30000142,
        securityStatus: "waiting-for-capable-protection",
        securityReports: [{
          id: "e-1", source: "distress", systemID: 30000142, corporationID: 1000002,
          observedAtMs: NOW - MINUTE, expiresAtMs: NOW + 29 * MINUTE, strength: 40,
        }],
      },
      "f-blind": {
        flightID: "f-blind", homeCorporationID: 1000002, currentSystemID: 30000148,
        securityStatus: "waiting-for-threat-assessment",
        securityReports: [{
          id: "e-2", source: "witness", systemID: 30000148, corporationID: 1000002,
          observedAtMs: NOW - MINUTE, expiresAtMs: NOW + 29 * MINUTE, strength: null,
        }],
      },
      "f-covered": {
        flightID: "f-covered", homeCorporationID: 1000002, currentSystemID: 30000144,
        securityStatus: "protection-on-station",
        securityAssignment: {
          ownerID: "protection:f-covered:1", flightIDs: ["f-guard"],
          startedAtMs: NOW - MINUTE, startedSystemID: 30000144, preventive: false,
        },
        securityReports: [],
      },
    },
  }), {}, NOW);

  assert.equal(activity.uncoveredCount, 2);
  assert.equal(activity.unknownThreatCount, 1);
  // The uncovered ones sort first: the operator opened this because something
  // did not happen.
  assert.equal(activity.protection[2].flightID, "f-covered");
  const blind = activity.protection.find((row) => row.flightID === "f-blind");
  assert.equal(blind.reports[0].strength, null,
    "an unmeasured attacker stays null rather than becoming a zero");
  assert.equal(blind.status, "waiting-for-threat-assessment");
});

test("forces split into available, committed and grounded, and grounded wins", () => {
  const activity = inspector.listTerritorialActivity(state({
    actors: {
      "a-free": { actorID: "a-free" },
      "a-stuck": { actorID: "a-stuck", awaitingStockShipTypeID: 621 },
    },
    flights: {
      "f-free": { flightID: "f-free", homeCorporationID: 1000001, actorIDs: ["a-free"] },
      "f-busy": {
        flightID: "f-busy", homeCorporationID: 1000001, actorIDs: ["a-free"],
        missionJourney: { ownerID: "x", kind: "reinforcement", status: "outbound", systemIDs: [], cursor: 0 },
      },
      // Committed *and* grounded. Grounded is the answer, because that is what
      // anybody waiting on this flight is actually experiencing.
      "f-stuck": {
        flightID: "f-stuck", homeCorporationID: 1000001, actorIDs: ["a-stuck"],
        missionJourney: { ownerID: "y", kind: "pirate_hunt", status: "outbound", systemIDs: [], cursor: 0 },
      },
    },
  }), {}, NOW);

  assert.deepEqual(activity.forces, { available: 1, committed: 1, grounded: 1, total: 3 });
  assert.deepEqual(activity.forcesByCorporation, [
    { corporationID: 1000001, available: 1, committed: 1, grounded: 1, total: 3 },
  ]);
});

test("exact positions are a separate block from the hunting grounds", () => {
  const activity = inspector.listTerritorialActivity(state({
    flights: {
      "f-hunter": {
        flightID: "f-hunter", homeCorporationID: 1000001, currentSystemID: 30000999,
        phase: "in_space", materialized: true, pirateHunt: hunt(),
        lastTransitionReason: "hunting-witnessed-off-route-gate",
      },
    },
  }), {}, NOW);

  const [live] = activity.diagnostics;
  assert.equal(live.systemID, 30000999);
  assert.equal(live.role, "hunt-leader");
  assert.equal(live.lastTransitionReason, "hunting-witnessed-off-route-gate");
  // The system it is standing in right now is NOT a hunting ground. The area
  // list is built from recorded events, and standing somewhere is not one.
  assert.equal(activity.areas.some((row) => row.systemID === 30000999), false);
  assert.ok(activity.areas.some((row) => row.systemID === 30000142),
    "the system its evidence came from is");
});

test("the read writes nothing", () => {
  // The rule this projection exists under. Operator omniscience must never
  // become an input to NPC sensing, and the cheapest way for that to happen by
  // accident is a reader that prunes an expired report or caches an index on a
  // flight row. Deep-compare the whole state before and after.
  const before = state({
    actors: { "a-stuck": { actorID: "a-stuck", awaitingStockShipTypeID: 621 } },
    flights: {
      "f-hunter": {
        flightID: "f-hunter", homeCorporationID: 1000001, currentSystemID: 30000142,
        actorIDs: ["a-stuck"], pirateHunt: hunt(),
        huntReport: sighting({ observedAtMs: NOW - HOUR, expiresAtMs: NOW - HOUR + MINUTE }),
        securityReports: [{
          id: "e-1", source: "loss", systemID: 30000142, corporationID: 1000001,
          observedAtMs: NOW - HOUR, expiresAtMs: NOW - MINUTE, strength: 3,
        }],
      },
    },
    shipLossLog: [{ lostAtMs: NOW - MINUTE, systemID: 30000142, corporationID: 1000001 }],
  });
  const snapshot = JSON.parse(JSON.stringify(before));

  const activity = inspector.listTerritorialActivity(before, {}, NOW);
  assert.deepEqual(before, snapshot, "the state is untouched");

  // And the rows handed out are copies: editing one must not edit a live flight.
  activity.hunts[0].reason = "tampered";
  activity.sightings[0].systemID = 1;
  assert.equal(before.flights["f-hunter"].pirateHunt.reason,
    "waiting-for-support-or-better-odds");
  assert.equal(before.flights["f-hunter"].huntReport.systemID, 30000142);
});

test("an empty world reports nothing rather than failing", () => {
  const activity = inspector.listTerritorialActivity(null, {}, NOW);
  assert.deepEqual(activity.areas, []);
  assert.deepEqual(activity.hunts, []);
  assert.deepEqual(activity.protection, []);
  assert.deepEqual(activity.forces, { available: 0, committed: 0, grounded: 0, total: 0 });
  assert.equal(activity.serverTime, NOW);
});

test("one corporation can be asked for on its own", () => {
  const activity = inspector.listTerritorialActivity(state({
    flights: {
      "f-ours": { flightID: "f-ours", homeCorporationID: 1000001, huntReport: sighting() },
      "f-theirs": {
        flightID: "f-theirs", homeCorporationID: 1000002,
        huntReport: sighting({ systemID: 30000900 }),
      },
    },
  }), { corporationID: 1000001 }, NOW);

  assert.deepEqual(activity.sightings.map((row) => row.heldByFlightID), ["f-ours"]);
  assert.equal(activity.areas.some((row) => row.systemID === 30000900), false);
});
