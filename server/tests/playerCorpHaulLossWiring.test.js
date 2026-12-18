"use strict";

require("./helpers/testEnv")();

// 73c: the wiring sink both presence polls call for a drawn corp hull destroyed
// on grid (buildMemberHullKilled). It claims the wreck for member+corp and
// writes one durable marker through the module that owns the trip or window; it
// never books a loss itself. The last row pins the two production glue lines, so
// deleting either onHullLost: memberHullKilled goes red.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { buildMemberHullKilled } = require("../src/_secondary/playerCorporations/wiring");

function makeSink({ couriers = null, centerHauls = null, simulation = null, log = null } = {}) {
  const claims = [];
  const sink = buildMemberHullKilled({
    claim: (request) => claims.push(request),
    memberWrecks: { kind: "memberWrecks" },
    couriersOf: () => couriers,
    centerHaulsOf: () => centerHauls,
    simulationOf: () => simulation,
    log,
  });
  return { sink, claims };
}

test("73c: the wiring sink claims the wreck and marks a courier trip lost with the trip's own key", () => {
  const marked = [];
  const { sink, claims } = makeSink({ couriers: { markLost: (corp, key, info) => { marked.push([corp, key, info]); return { success: true }; } } });
  const scene = { kind: "scene" };
  sink({ trip: { kind: "courier", key: "courier:77", corporationID: 98 }, characterID: 2129, corporationID: 98,
    systemID: 30000142, entityID: 555, scene, wreck: { itemID: 9001 } });
  assert.equal(claims.length, 1, "the wreck is claimed at kill time");
  assert.deepEqual([claims[0].wreck.itemID, claims[0].characterID, claims[0].op.corporationID, claims[0].scene, claims[0].op.opID],
    [9001, 2129, 98, scene, "courier:77"], "member + corp + the trip key, with the scene");
  assert.equal(claims[0].memberWrecks.kind, "memberWrecks");
  assert.equal(marked.length, 1, "the trip is told, once");
  assert.deepEqual([marked[0][0], marked[0][1], marked[0][2].systemID], [98, "courier:77", 30000142],
    "the trip's own key, in the system it died in");
  assert.equal(marked[0][2].atMs > 0, true, "the kill time is recorded");
});

test("73c: the wiring sink marks a center haul with its own key", () => {
  const marked = [];
  const { sink, claims } = makeSink({ centerHauls: { markLost: (corp, key, info) => { marked.push([corp, key, info]); return { success: true }; } } });
  sink({ trip: { kind: "haul", key: "haul:8", corporationID: 98 }, characterID: 7, corporationID: 98,
    systemID: 30000144, scene: {}, wreck: { itemID: 9002 } });
  assert.equal(claims.length, 1);
  assert.deepEqual([marked[0][0], marked[0][1], marked[0][2].systemID], [98, "haul:8", 30000144]);
});

test("73c: the wiring sink marks a combat window by member and serial, with no claim without a wreck", () => {
  const marked = [];
  const { sink, claims } = makeSink({ simulation: { markHullLost: (id, info) => { marked.push([id, info]); return { success: true }; } } });
  sink({ characterID: 2129, corporationID: 98, systemID: 30000142, serial: 5, shipTypeID: 587 });
  assert.equal(claims.length, 0, "no wreck, no claim");
  assert.deepEqual([marked[0][0], marked[0][1].systemID, marked[0][1].shipTypeID], [2129, 30000142, 587]);
});

test("73c: a refused mark only warns; the sink never books a loss itself", () => {
  const warnings = [];
  const { sink, claims } = makeSink({
    couriers: { markLost: () => ({ success: false, errorMsg: "COURIER_HAUL_NOT_FOUND" }) },
    log: { warn: (line) => warnings.push(String(line)) },
  });
  sink({ trip: { kind: "courier", key: "courier:404", corporationID: 98 }, characterID: 7, corporationID: 98,
    systemID: 1, scene: {}, wreck: { itemID: 1 } });
  assert.equal(claims.length, 1, "the wreck claim still happened");
  assert.equal(warnings.length, 1, "the refusal is named");
  assert.match(warnings[0], /COURIER_HAUL_NOT_FOUND/);
});

test("73c: both presence configs pass the sink (the production glue lines are pinned)", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "wiring.js"), "utf8");
  const glue = source.match(/onHullLost: memberHullKilled,/g) || [];
  assert.equal(glue.length, 2, "the haul and combat presences both pass onHullLost: memberHullKilled");
});
