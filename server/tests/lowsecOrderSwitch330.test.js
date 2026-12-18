"use strict";
require("./helpers/testEnv")();

// #330 owner choice (parked): one switch says whether an empire order wing fills its
// hold (A, default) or stops at the ordered amount (B). Both settings are proved here
// on the expedition runtime's mine port; the trip rows are in lowsecExpeditions.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const KEY = "miningMissionsStopAtOrderedAmount";

test("#330 the switch is in the schema and config/xeve.json, and defaults to A (fill the hold)", () => {
  const entry = require("../src/config/schema/xeve.js").find(row => row.key === KEY);
  assert.ok(entry, `${KEY} is in the schema`);
  assert.equal(entry.defaultValue, false);
  assert.equal(entry.envType, "boolean");
  const json = JSON.parse(fs.readFileSync(path.join(__dirname, "../../config/xeve.json"), "utf8"));
  assert.equal(json[entry.section][KEY], false);
  assert.equal(require("../src/config")[KEY], false);
});

function minePort(t, stop) {
  let ports;
  t.mock.method(require("../src/space/npc/ambientTraffic/livingLowsecExpeditions"), "createExpeditions", d => {
    ports = d; return {};
  });
  t.mock.method(require("../src/_secondary/pirateMining"), "createPirateMining", () => () => {});
  t.mock.method(require("../src/space/npc/ambientTraffic/livingEconomyReprocessing"), "listOreGoods", () => []);
  const calls = { continued: 0, stopped: 0, virtual: 0 };
  // The runtime binds createExpeditions when it loads, so load it fresh under the mock.
  const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingLowsecExpeditionRuntime");
  delete require.cache[runtimePath];
  const { createExpeditionRuntime } = require(runtimePath);
  delete require.cache[runtimePath];
  createExpeditionRuntime({
    world: { getAsteroidBeltsForSystem: () => [], getStationByID: () => ({}) },
    runtime: () => ({ scenes: new Map() }), offGrid: () => ({ listOffGridMineables: () => [] }),
    stopAtOrderedAmount: () => stop, orderUnitsHeld: flight => flight.held,
    register() {}, nativeReady: () => false, captureCargo() {}, captureHulls() {},
    continueMining: () => { calls.continued++; return true; }, stopMining: () => { calls.stopped++; },
    mineVirtual: () => { calls.virtual++; return true; },
  });
  return { ports, calls };
}
const order = (held, materialized) => ({ flightID: "w", materialized, held, miningFleetID: "m",
  miningManifest: {}, lowsecExpedition: { ownerID: "o", empireRequest: true, typeID: 46280, requestedUnits: 100 } });
const site = { systemID: 30002000, anchorID: 1, dutyAnchorID: 1 };

test("#330 A: a wing holding its order still hops on to fill the hold", t => {
  const { ports, calls } = minePort(t, false);
  assert.equal(ports.mine(order(300, false), site, 1, true), false, "virtual: the hop is taken");
  assert.equal(calls.continued, 1);
  assert.equal(ports.mine(order(300, true), site, 2, false), false, "live: work goes on while the hold has room");
  assert.equal(calls.stopped, 0);
});

test("#330 B: a wing holding its order stops and goes home instead of hopping", t => {
  const { ports, calls } = minePort(t, true);
  assert.equal(ports.mine(order(100, false), site, 1, true), true, "virtual: settled, no hop");
  assert.equal(calls.virtual, 1);
  assert.equal(ports.mine(order(100, true), site, 2, false), true, "live: holding the order ends the work");
  assert.equal(calls.stopped, 1);
  assert.equal(calls.continued, 0);
  assert.equal(ports.mine(order(40, false), site, 3, true), false, "short of the order it still hops for the rest");
  assert.equal(calls.continued, 1);
});
