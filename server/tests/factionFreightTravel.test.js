"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createFactionFreightTravel } = require("../src/_secondary/factionFreightTravel");

test("one read-only freight scope caches crew, claim and route answers without visiting unrelated pilots", () => {
  let actorReads = 0, claimReads = 0, routeChecks = 0;
  const actors = {};
  for (let i = 0; i < 5000; i++) Object.defineProperty(actors, "unrelated-" + i,
    { enumerable: true, get() { throw Error("UNRELATED_ACTOR_VISITED"); } });
  Object.defineProperty(actors, "carrier", { get() { actorReads++; return { role: "hauler" }; } });
  const flight = { family: "hauler", actorIDs: ["carrier"], homeCorporationID: 1 };
  const corporation = { corporationID: 1, factionID: 500010, pirateTerritory: {
    get claimedSystemIDs() { claimReads++; return [10, 11, 12]; },
  } };
  const graph = new Map([[10, [11]], [11, [10, 12]], [12, [11]]]);
  const route = { systemIDs: [10, 11, 12] };
  const make = () => createFactionFreightTravel({ state: { actors },
    plan: { baseFor: () => ({}), corporation: () => corporation, empireCorporation: () => null },
    authority: () => { routeChecks++; return { graph }; }, station: () => null, stationTransfer: () => false,
    pirateHomeTrip: (claimed, ids) => ids.every(id => claimed.has(id)), findPaths: () => new Map(),
  });
  let scope = make();
  for (let i = 0; i < 1000; i++) assert.equal(scope.domestic(flight, route), true);
  assert.equal(actorReads, 1); assert.equal(claimReads, 1); assert.equal(routeChecks, 1);
  Object.defineProperty(corporation.pirateTerritory, "claimedSystemIDs", { get() { claimReads++; return [10, 11]; } });
  scope = make();
  assert.equal(scope.domestic(flight, route), false, "the next slice sees a revoked claim");
  assert.equal(actorReads, 2); assert.equal(claimReads, 2);
});
