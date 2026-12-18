"use strict";
require("./helpers/testEnv")();

// MARKETS LANE D (owner 7 Dec 2026 18:03): faction sell points. Rows D1-D12.
// Scope: /srv/drive1/lu/internal-docs/MARKETS-SELLPOINTS-DESIGN-20261207.md (coord FINAL DECISION
// e50a545c: 10 low-sec points, sell-only seam, home share 0.25 as a xeve number).

const test = require("node:test");
const assert = require("node:assert/strict");

const schema = require("../src/config/schema/xeve");
const gates = require("../src/config/subsystemGates");
const sellPoints = require("../src/_secondary/factionMarkets/sellPoints");

const PIRATE = 500010;
const EMPIRE = 500001;
const POLICY = Object.freeze({
  defaults: { maxStagingJumps: 36 },
  corridors: [{ pirateFactionID: PIRATE, lowsecRegionIDs: [10000069, 10000016, 10000033] }],
});
const MAIN = new Map([
  [30000001, 60000001], [30000002, 60000002], [30000003, 60000003],
  [30000011, 60000011], [30000012, 60000012], [30000021, 60000021],
]);

function systems(rows) {
  return rows.map(([solarSystemID, regionID, security]) => ({ solarSystemID, regionID, security }));
}

// One point per corridor lowsec region: the system with the most stations, then the higher security.
const SYSTEMS = systems([
  [30000001, 10000069, 0.25], [30000002, 10000069, 0.30], [30000003, 10000069, 0.10], // region A
  [30000011, 10000016, 0.40], [30000012, 10000016, 0.20],                            // region B
  [30000021, 10000033, 0.35],                                                        // region C (third: not used)
  [30000031, 10000069, 0.90],                                                        // high-sec: never a point
  [30000032, 10000069, 0.00],                                                        // null-sec: never a point
]);
const STATIONS = new Map([
  [30000001, [{ stationID: 60000001 }]],
  [30000002, [{ stationID: 60000002 }, { stationID: 60000022 }]],
  [30000003, [{ stationID: 60000003 }]],
  [30000011, [{ stationID: 60000011 }]],
  [30000012, [{ stationID: 60000012 }, { stationID: 60000013 }, { stationID: 60000014 }]],
  [30000021, [{ stationID: 60000021 }]],
  [30000031, [{ stationID: 60000031 }]],
  [30000032, [{ stationID: 60000032 }]],
]);
const noJumps = () => 5;

function pick(overrides = {}) {
  return sellPoints.pickSellPoints({ factionID: PIRATE, systems: SYSTEMS, stationsBySystem: STATIONS,
    mainStationIDForSystem: (systemID) => MAIN.get(Number(systemID)) || 0, jumpsFromHome: noJumps,
    maxJumps: 36, policy: POLICY, ...overrides });
}

function fakeWorld(existing = [60000002, 60000012]) {
  return { getStationByID: (stationID) => (existing.includes(Number(stationID)) ? { stationID } : null) };
}

function bound({ config = { livingEconomyMarketSellPointsEnabled: true, livingEconomyStationTradingEnabled: true },
  root = {}, pickOverride = null, existing = [60000002, 60000012] } = {}) {
  const deps = { worldData: fakeWorld(existing),
    pick: pickOverride || ((factionID) => (Number(factionID) === PIRATE ? pick() : [])) };
  const api = sellPoints.createSellPoints({ root, config, deps, nowMs: 1000, markDirty: () => { root.dirty = (root.dirty || 0) + 1; },
    policy: POLICY });
  return { api, root, deps };
}

test("D1 the schema ships the sell-points switch off and the home share at 0.25", () => {
  const byKey = new Map(schema.map((entry) => [entry.key, entry]));
  assert.equal(byKey.get("livingEconomyMarketSellPointsEnabled").defaultValue, false);
  assert.equal(byKey.get("livingEconomyMarketSellPointsHomeShare").defaultValue, 0.25);
  assert.equal(byKey.get("livingEconomyMarketSellPointsHomeShare").minValue, 0);
  assert.equal(byKey.get("livingEconomyMarketSellPointsHomeShare").maxValue, 1);
});

test("D2 the gate is off by default, on only with its chain, and pinned to the schema default", () => {
  const gate = gates.GATES["livingEconomy.marketSellPoints"];
  assert.equal(gate.key, "livingEconomyMarketSellPointsEnabled");
  assert.equal(gate.defaultValue, false);
  assert.equal(gates.isEnabled("livingEconomy.marketSellPoints", {}), false);
  assert.equal(gates.isEnabled("livingEconomy.marketSellPoints", { livingEconomyMarketSellPointsEnabled: true }), true);
  assert.equal(gates.isEnabled("livingEconomy.marketSellPoints",
    { livingEconomyMarketSellPointsEnabled: true, livingEconomyStationTradingEnabled: false }), false);
});

test("D3 pick: one low-sec point per corridor region, the busiest system, at its main station", () => {
  const points = pick();
  assert.deepEqual(points.map((point) => point.stationID), [60000002, 60000012]);
  assert.deepEqual(points.map((point) => point.regionID), [10000069, 10000016]);
  assert.equal(points[0].stationsInSystem, 2);
  assert.equal(points[1].stationsInSystem, 3);
  // The third corridor region is beyond MAX_POINTS_PER_FACTION, high-sec and null-sec systems are never picked.
  assert.ok(points.every((point) => point.security > 0 && point.security < 0.45));
});

test("D4 pick: the busiest system beyond the staging cap falls back to the next busiest of that region", () => {
  const jumps = (systemID) => (systemID === 30000002 ? 48 : 5);
  const points = pick({ jumpsFromHome: jumps });
  assert.equal(points[0].stationID, 60000001, "30000002 is over the cap, 30000001 is the next busiest reachable");
  assert.equal(points[0].systemID, 30000001);
});

test("D5 pick: an empire faction (no corridor) gets no sell points", () => {
  assert.deepEqual(pick({ factionID: EMPIRE }), []);
});

test("D6 pin: the first call writes the points and marks the meta row once, later calls reuse them", () => {
  const calls = [];
  const { api, root } = bound({ pickOverride: (factionID) => { calls.push(factionID); return pick(); } });
  const first = api.pointsFor(PIRATE);
  assert.equal(calls.length, 1);
  assert.equal(root.dirty, 1);
  assert.deepEqual(root.factionMarkets.sellPoints[String(PIRATE)].points.map((point) => point.stationID), [60000002, 60000012]);
  const second = api.pointsFor(PIRATE);
  assert.equal(calls.length, 1, "a pinned answer is not re-picked");
  assert.equal(root.dirty, 1);
  assert.deepEqual(second, first);
});

test("D7 pin: a vanished station re-picks the list; a pin with no points is never written", () => {
  const calls = [];
  let existing = [60000002, 60000012];
  const deps = { worldData: { getStationByID: (stationID) => (existing.includes(Number(stationID)) ? { stationID } : null) },
    pick: () => { calls.push(1); return pick(); } };
  const root = {};
  const api = sellPoints.createSellPoints({ root, deps, config: { livingEconomyMarketSellPointsEnabled: true },
    markDirty: () => { root.dirty = (root.dirty || 0) + 1; }, policy: POLICY });
  api.pointsFor(PIRATE);
  assert.equal(calls.length, 1);
  existing = [60000012];
  api.pointsFor(PIRATE);
  assert.equal(calls.length, 2, "a pin whose station disappeared is picked again");
  const empty = {};
  const none = sellPoints.createSellPoints({ root: empty, config: { livingEconomyMarketSellPointsEnabled: true },
    deps: { worldData: fakeWorld(), pick: () => [] }, policy: POLICY });
  assert.deepEqual(none.pointsFor(PIRATE), []);
  assert.equal(empty.factionMarkets, undefined, "no points, no state write");
});

test("D8 off: no points are read or picked, and sellStationFor returns the caller's station", () => {
  let picked = 0;
  const { api } = bound({ config: {}, pickOverride: () => { picked++; return pick(); } });
  assert.equal(api.enabled, false);
  assert.deepEqual(api.pointsFor(PIRATE), []);
  assert.equal(api.isSellPoint(PIRATE, 60000002), false);
  assert.equal(api.sellStationFor(PIRATE, null, { stationID: 60009999 }), 60009999);
  assert.equal(picked, 0);
});

test("D9 on: sellStationFor returns the sell point, prefers the given region and keeps a source already at a point", () => {
  const { api } = bound();
  assert.equal(api.sellStationFor(PIRATE, null, { stationID: 60009999 }), 60000002);
  assert.equal(api.sellStationFor(PIRATE, null, { stationID: 60009999, regionID: 10000016 }), 60000012);
  assert.equal(api.sellStationFor(PIRATE, null, { stationID: 60000012 }), 60000012);
  assert.equal(api.sellStationFor(EMPIRE, null, { stationID: 60009999 }), 60009999);
});

test("D10 on: isSellPoint answers only for that faction's points and only while the switch is on", () => {
  const { api } = bound();
  assert.equal(api.isSellPoint(PIRATE, 60000002), true);
  assert.equal(api.isSellPoint(PIRATE, 60009999), false);
  assert.equal(api.isSellPoint(EMPIRE, 60000002), false);
});

test("D11 home allowance: no sell-point stock keeps every home target, otherwise ceil(share x total)", () => {
  assert.equal(sellPoints.allowanceOf({ homeCount: 10, pointCount: 0 }), 10);
  assert.equal(sellPoints.allowanceOf({ homeCount: 10, pointCount: 10 }), 5);
  assert.equal(sellPoints.allowanceOf({ homeCount: 7, pointCount: 1 }), 2);
  assert.equal(sellPoints.allowanceOf({ homeCount: 3, pointCount: 1 }), 1);
  assert.equal(sellPoints.allowanceOf({ homeCount: 0, pointCount: 4 }), 0);
  assert.equal(sellPoints.allowanceOf({ homeCount: 4, pointCount: 4, share: 0 }), 0);
  assert.equal(sellPoints.allowanceOf({ homeCount: 4, pointCount: 4, share: 1 }), 4);
  assert.equal(sellPoints.allowanceOf({ homeCount: 4, pointCount: 4, share: 2 }), 2, "out of range falls back to 0.25");
  assert.equal(sellPoints.homeShareOf(undefined), 0.25);
  assert.equal(sellPoints.homeShareOf(0.4), 0.4);
  assert.equal(sellPoints.homeShareOf("x"), 0.25);
});

test("D12 the module-level sellStationFor answers from a plain state object (lane A/B seam)", () => {
  const state = {};
  const deps = { worldData: fakeWorld(), pick: () => pick() };
  const config = { livingEconomyMarketSellPointsEnabled: true };
  assert.equal(sellPoints.sellStationFor(PIRATE, null, { state, config, deps, stationID: 60009999 }), 60000002);
  assert.equal(sellPoints.sellStationFor(PIRATE, null, { root: state, config: {}, deps, stationID: 60009999 }), 60009999);
  assert.equal(sellPoints.sellStationFor(PIRATE, null, { stationID: 60009999 }), 60009999, "no state, no answer");
});

test("D24 sellStationCheck: only a pirate faction, only while the switch is on, only its own points", () => {
  const deps = { worldData: fakeWorld(), pick: () => pick() };
  const on = sellPoints.sellStationCheck({ root: {}, config: { livingEconomyMarketSellPointsEnabled: true }, deps });
  assert.equal(on({ pirate: true, factionID: PIRATE }, 60000002), true);
  assert.equal(on({ pirate: true, factionID: PIRATE }, 60009999), false);
  assert.equal(on({ pirate: false, factionID: PIRATE }, 60000002), false, "never an empire or a non-pirate employer");
  const off = sellPoints.sellStationCheck({ root: {}, config: {}, deps });
  assert.equal(off({ pirate: true, factionID: PIRATE }, 60000002), false);
});
