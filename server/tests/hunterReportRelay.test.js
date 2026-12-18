"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHunterReportRelay } = require("../src/space/npc/ambientTraffic/hunterReportRelay");
const { createHunterIntel } = require("../src/space/npc/hunterIntel");

test("radio delivers dated reports to virtual corporation/alliance flights, then expires them", () => {
  const relay = createHunterReportRelay();
  const report = { source: "scan", observerCorporationID: 10, observerAllianceID: 5,
    observedAtMs: 1, expiresAtMs: 60_001, systemID: 12, targetID: 99 };
  const state = { actors: { a: { corporationID: 10 }, b: { corporationID: 20, allianceID: 5 },
    c: { corporationID: 30 } }, flights: {
    source: { flightID: "source", actorIDs: ["a"], huntReport: report },
    ally: { flightID: "ally", actorIDs: ["b"], materialized: false },
    stranger: { flightID: "stranger", actorIDs: ["c"] },
  } };
  const writes = [];
  relay(state, 1, f => writes.push(f.flightID));
  assert.deepEqual(state.flights.ally.receivedHuntReport, report);
  assert.notEqual(state.flights.ally.receivedHuntReport, report);
  assert.equal(state.flights.stranger.receivedHuntReport, undefined);
  writes.length = 0;
  relay(state, 2001, f => writes.push(f.flightID));
  assert.equal(writes.length, 0, "no repeated persistence write for unchanged evidence");
  relay(state, 60_001, f => writes.push(f.flightID));
  assert.equal(state.flights.ally.receivedHuntReport, null);
});

test("materialization accepts actual carried reports without freshening or inventing them", () => {
  const intel = createHunterIntel();
  const entity = { itemID: 1, kind: "ship", corporationID: 10, position: { x: 0, y: 0, z: 0 } };
  const scene = { systemID: 12, dynamicEntities: new Map([[1, entity]]) };
  const controller = {};
  const report = { source: "scan", observerCorporationID: 10,
    observedAtMs: 1, expiresAtMs: 60_001, systemID: 12, targetID: 99 };
  intel.deliver(scene, entity, controller, report, 30_000);
  assert.equal(intel.latest(controller, 30_000).observedAtMs, 1);
  intel.deliver(scene, entity, controller, { ...report, observerCorporationID: 20,
    observedAtMs: 30_001, targetID: 100 }, 30_001);
  assert.equal(intel.latest(controller, 30_001).targetID, 99);
  intel.clear(controller, 30_002);
  intel.deliver(scene, entity, controller, report, 30_003);
  assert.equal(intel.latest(controller, 30_003), null, "a cancelled hunt cannot be revived by its old radio report");
  assert.equal(intel.latest(controller, 60_001), null);
});

test("radio work is bounded and reset worlds cannot inherit old reports", () => {
  const relay = createHunterReportRelay();
  const state = { actors: {}, flights: {} };
  for (let i = 0; i < 1000; i++) state.flights[i] = { flightID: String(i) };
  let delivered = 0;
  relay(state, 1, () => {}, () => delivered++);
  assert.equal(delivered, 128);
  relay(state, 2, () => {}, () => delivered++);
  assert.equal(delivered, 128);
  relay(state, 2001, () => {}, () => delivered++);
  assert.equal(delivered, 256);
  const fresh = { actors: { a: { corporationID: 10 } },
    flights: { a: { actorIDs: ["a"] } } };
  relay(fresh, 1, () => {});
  assert.equal(fresh.flights.a.receivedHuntReport, undefined);
});
