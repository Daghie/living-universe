"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createVirtualHunterIntel, LIMITS } = require("../src/space/npc/ambientTraffic/virtualHunterIntel");
const { virtualHuntLocation } = require("../src/space/npc/ambientTraffic/virtualHuntLocation");
const { judgeReport } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");

function fixture() {
  const scout = { flightID: "scout", family: "pirate", currentSystemID: 1, anchorID: 10 };
  const prey = { flightID: "prey", family: "hauler", currentSystemID: 1, anchorID: 10 };
  const published = [];
  const intel = createVirtualHunterIntel({ safe: id => id === 1,
    location: f => f.anchorID ? { anchorID: f.anchorID, position: { x: 1, y: 2, z: 3 } } : null,
    supplied: f => !f.unfunded, friendly: (_a, b) => b.friendly,
    actor: f => ({ actorID: f.flightID, shipTypeID: 42 }), affiliation: () => ({}),
    publish: (f, r) => published.push([f, r]),
  });
  return { scout, prey, published, intel, run: now => intel.tick([scout, prey], [scout], now) };
}

test("only supplied hostile traffic at the observed anchor produces dated public evidence", () => {
  const f = fixture();
  const report = f.run(100).reports.get("scout");
  assert.equal(report.targetFlightID, "prey");
  assert.equal(report.observedAtMs, 100);
  assert.equal(report.expiresAtMs, 100 + LIMITS.lifetimeMs);
  assert.deepEqual(report.observedHullTypes, [42]);
  for (const [key, value] of [["anchorID", 11], ["currentSystemID", 2], ["materialized", true],
    ["unfunded", true], ["friendly", true], ["encounterID", "scheduled-encounter"]]) {
    const old = f.prey[key]; f.prey[key] = value;
    assert.equal(f.run(200).reports.size, 0, key);
    f.prey[key] = old;
  }
  f.scout.currentSystemID = 2; f.prey.currentSystemID = 2;
  assert.equal(f.run(300).reports.size, 0, "highsec cannot originate a hunt");
});

test("large populations obey the comparison budget and rotate scouts", () => {
  const f = fixture();
  const scouts = Array.from({ length: 100 }, (_, i) => ({ ...f.scout, flightID: `s${i}` }));
  const prey = Array.from({ length: 5000 }, (_, i) => ({ ...f.prey, flightID: `p${i}`, anchorID: 11 }));
  const result = f.intel.tick([...scouts, ...prey], scouts, 100);
  assert.equal(result.comparisons, LIMITS.comparisons);
  assert.equal(result.reports.size, 0);
  prey.forEach(p => { p.anchorID = 10; });
  const next = f.intel.tick([...scouts, ...prey], scouts, 200);
  assert.equal(next.reports.size, LIMITS.scouts);
  assert.equal(next.reports.has("s32"), true);
  assert.equal(next.reports.has("s0"), false);
});

test("gate transit protection and warp intervals reveal no virtual location", () => {
  const route = { edges: [{ destinationGateID: 10 }] };
  const d = { route: () => route, anchor: (_system, id) => ({ itemID: id, position: { x: 0, y: 0, z: 0 } }) };
  const flight = { currentSystemID: 1, currentNodeIndex: 1, direction: 1, phase: "virtual_transit",
    virtualTravel: { startedAtMs: 100, gateTransitMs: 1000, arrivesAtMs: 3000 } };
  assert.equal(virtualHuntLocation(flight, 1099, d), null);
  assert.equal(virtualHuntLocation(flight, 1100, d).anchorID, 10);
  assert.equal(virtualHuntLocation(flight, 3000, d), null);
  flight.phase = "virtual_crossing";
  assert.equal(virtualHuntLocation(flight, 2000, d), null);
});

test("observed escorts do not change the decision to hunt", () => {
  const report = { source: "scan", expiresAtMs: 1000, typeID: 1, observedHullTypes: [1, 2, 2] };
  const result = judgeReport(report, 100, id => ({ groupName: id === 1 ? "Industrial" : "Battleship" }));
  assert.deepEqual(result, judgeReport({ ...report, observedHullTypes: [] }, 100));
  assert.equal(judgeReport(report, 1000, () => ({})), null);
});
