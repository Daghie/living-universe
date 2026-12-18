"use strict";

// The Alliances tab's server half: collectAlliances, in LU-Monitor bridge.
//
// Loading the bridge module directly is safe under a bare `node` -- it
// requires everything from the server lazily and defensively, which is the
// property that lets it be tested outside a booted world at all. The seams
// here are plain objects, so nothing touches the game store, the space
// runtime or the alliance AI's real timers.

const assert = require("node:assert/strict");
const path = require("node:path");
const { describe, it } = require("node:test");

const bridgeService = require(
  path.join(__dirname, "../../server/src/_secondary/luMonitor/server.js"),
);
const { collectAlliances } = bridgeService.__testing;

const SYSTEMS = {
  30000196: { solarSystemName: "Otosela", security: 0.24 },
  30000197: { solarSystemName: "Uemon", security: 0.2 },
};

function stubSeams(summary) {
  return {
    worldData: {
      getSolarSystemByID: (systemID) => SYSTEMS[systemID] || null,
      getAsteroidBeltByID: (beltID) =>
        beltID ? { itemName: `Otosela ${beltID} - Asteroid Belt 1` } : null,
    },
    allianceAi: summary === undefined ? null : { summarize: () => summary },
  };
}

function fleet(overrides = {}) {
  return {
    fleetID: "kaalakiota_compact-0001",
    role: "mining",
    state: "active",
    activity: "mining a belt",
    systemID: 30000196,
    beltID: 40001,
    targetFleetID: null,
    hulls: 0,
    expectedHulls: 4,
    materialized: false,
    cargoVolumeM3: 0,
    cargoFillPercent: 0,
    ageMs: 0,
    nextDecisionInMs: 0,
    ...overrides,
  };
}

function summary(overrides = {}) {
  return {
    enabled: true,
    bootstrapped: true,
    startedAtMs: 1_000,
    alliances: [
      {
        key: "kaalakiota_compact",
        allianceName: "Otosela Compact",
        allianceTicker: "OTSC",
        homeSystemID: 30000196,
        homeSystemName: "Otosela",
        fortizarStructureID: 1_500_001,
        fleets: { mining: [fleet()], defence: [], raid: [] },
        fleetCounts: { mining: { live: 1, cap: 3 }, defence: { live: 0, cap: 1 }, raid: { live: 0, cap: 1 } },
        resources: { 1230: 5000 },
        totalOreUnits: 5000,
        totalOreVolumeM3: 500,
        inTransitOreVolumeM3: 0,
        deliveryCount: 1,
        stats: { fleetsSpawned: 4, fleetsLost: 0, raidsDispatched: 0, defencesDispatched: 0, hullsLost: 0 },
      },
      {
        key: "uemon_directorate",
        allianceName: "Uemon Directorate",
        allianceTicker: "UEMD",
        homeSystemID: 30000197,
        homeSystemName: "Uemon",
        fortizarStructureID: 1_500_002,
        fleets: { mining: [], defence: [], raid: [] },
        fleetCounts: { mining: { live: 0, cap: 3 }, defence: { live: 0, cap: 1 }, raid: { live: 0, cap: 1 } },
        resources: {},
        totalOreUnits: 0,
        totalOreVolumeM3: 0,
        inTransitOreVolumeM3: 0,
        deliveryCount: 0,
        stats: { fleetsSpawned: 0, fleetsLost: 0, raidsDispatched: 0, defencesDispatched: 0, hullsLost: 0 },
      },
    ],
    ...overrides,
  };
}

describe("collectAlliances", () => {
  it("explains an absent alliance AI instead of failing", () => {
    const result = collectAlliances(stubSeams(undefined));
    assert.equal(result.running, false);
    assert.match(result.reason, /not present/);
  });

  it("explains a stopped alliance war, and names the switch", () => {
    const result = collectAlliances(stubSeams({ enabled: false, alliances: [] }));
    assert.equal(result.running, false);
    assert.match(result.reason, /allianceWarEnabled/);
    // The war is off by default, so this tab is the one most players see. It
    // has to say the staged fights are unaffected or it reads as a broken panel.
    assert.match(result.reason, /Fleet tab/);
  });

  it("survives an alliance AI that throws", () => {
    const seams = stubSeams(null);
    seams.allianceAi = { summarize() { throw new Error("boom"); } };
    const result = collectAlliances(seams);
    assert.equal(result.running, false);
    assert.match(result.reason, /boom/);
  });

  it("names systems and belts so the panel never shows a raw ID", () => {
    const result = collectAlliances(stubSeams(summary()));
    assert.equal(result.running, true);
    const [first] = result.alliances;
    assert.equal(first.homeSystemName, "Otosela");
    assert.equal(first.homeSecurity, 0.24);
    const wing = first.fleets.mining[0];
    assert.equal(wing.systemName, "Otosela");
    assert.match(wing.beltName, /Asteroid Belt/);
  });

  it("marks a fleet that is away from its own home", () => {
    const raiding = summary();
    raiding.alliances[0].fleets.raid = [
      fleet({ fleetID: "kaalakiota_compact-0004", role: "raid", state: "engaging", systemID: 30000197, beltID: 0 }),
    ];
    const result = collectAlliances(stubSeams(raiding));
    const [homeWing] = result.alliances[0].fleets.mining;
    const [raidWing] = result.alliances[0].fleets.raid;
    assert.equal(homeWing.awayFromHome, false);
    assert.equal(raidWing.awayFromHome, true, "a raid in enemy space must read as away");
    assert.equal(raidWing.systemName, "Uemon");
  });

  it("tells each alliance who it is at war with", () => {
    const result = collectAlliances(stubSeams(summary()));
    const [first, second] = result.alliances;
    assert.equal(first.enemyKey, second.key);
    assert.equal(first.enemyTicker, "UEMD");
    assert.equal(second.enemyTicker, "OTSC");
  });

  it("carries the ledger through untouched", () => {
    const result = collectAlliances(stubSeams(summary()));
    const [first] = result.alliances;
    assert.equal(first.totalOreUnits, 5000);
    assert.equal(first.deliveryCount, 1);
    assert.deepEqual(first.resources, { 1230: 5000 });
    assert.deepEqual(first.fleetCounts.mining, { live: 1, cap: 3 });
  });

  it("reports a bootstrap that has not finished", () => {
    const result = collectAlliances(stubSeams(summary({ bootstrapped: false })));
    assert.equal(result.running, true);
    assert.equal(result.bootstrapped, false, "the tab needs to be able to say so");
  });

  it("does not fall over when world data is unavailable", () => {
    const seams = stubSeams(summary());
    seams.worldData = {
      getSolarSystemByID() { throw new Error("no world"); },
      getAsteroidBeltByID() { throw new Error("no world"); },
    };
    const result = collectAlliances(seams);
    assert.equal(result.running, true);
    const wing = result.alliances[0].fleets.mining[0];
    assert.equal(wing.beltName, null);
    assert.equal(wing.systemID, 30000196, "the ID still gets through");
  });
});
