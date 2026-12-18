"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createRouteTaskDispatch } = require("../src/space/npc/ambientTraffic/livingCapsuleerRouteTasks");

function fixture(role = "shuttle") {
  const a = { actorID: "a", flightID: "f", role, corporationID: 1, factionID: 2, skillTier: "competent",
    stockDrawn: false, capsuleerRecovery: { phase: "boarding" } };
  const b = { ...a, actorID: "b", flightID: "g", stockDrawn: true, capsuleerRecovery: undefined, stockReservationID: "b-fit" };
  const f = { flightID: "f", actorIDs: ["a"], phase: "docked", stationID: 100, routeID: "r", replacementDemandIDs: ["demand-a"] };
  const g = { ...f, flightID: "g", actorIDs: ["b"], replacementDemandIDs: [] };
  const actors = { a, b }, flights = { f, g }, calls = { checkpoints: 0, flightLists: 0, wakes: [] };
  let fence = true;
  const d = { pilot: id => actors[id], flight: id => flights[id],
    flights: () => { calls.flightLists++; return Object.values(flights); }, actors: flight => flight.actorIDs.map(id => actors[id]),
    berth: flight => flight?.phase === "docked" && !flight.materialized ? flight.stationID : 0,
    idle: flight => !flight?.missionID && !flight?.retirementOperationID,
    mark() {}, markActor() {}, checkpoint: () => { calls.checkpoints++; return fence; }, wake: flight => calls.wakes.push(flight.flightID) };
  let dispatch = createRouteTaskDispatch(d);
  const restart = () => { dispatch = createRouteTaskDispatch(d); dispatch.rebuild(); };
  const hold = () => { dispatch.hold(f, { taskID: "route:r:f", lossID: "death", ownerPilotID: "a", holdUntilMs: 3600000 });
    f.capsuleerRouteTask.demandIDs = ["demand-a"]; };
  restart();
  return { a, b, f, g, actors, flights, calls, d, hold, restart, get dispatch() { return dispatch; }, fence: value => { fence = value; } };
}
for (const role of ["shuttle", "courier", "market_operator"]) {
  test(`${role} duty opens after one hour to a different qualified pilot while the casualty still waits for stock`, () => {
    const f = fixture(role); f.hold(); f.dispatch.tick(3599999);
    assert.deepEqual(f.f.actorIDs, ["a"]);
    f.restart(); f.dispatch.tick(3600000);
    assert.deepEqual(f.f.actorIDs, ["b"]); assert.deepEqual(f.g.actorIDs, ["a"]);
    assert.equal(f.a.flightID, "g"); assert.equal(f.b.flightID, "f");
    assert.equal(f.b.stockReservationID, "b-fit"); assert.equal(f.a.stockDrawn, false);
    assert.equal(f.f.capsuleerRouteTask.assignedPilotID, "b");
    assert.deepEqual(f.f.replacementDemandIDs, []); assert.deepEqual(f.g.replacementDemandIDs, ["demand-a"]);
    f.restart(); f.dispatch.tick(7200000); assert.deepEqual(f.f.actorIDs, ["b"]);
  });
}
test("an away, busy, less skilled, or different-faction pilot cannot claim the held route", () => {
  for (const change of [f => f.g.stationID = 200, f => f.g.missionID = "other-job",
    f => f.b.skillTier = "entry", f => f.b.factionID = 3, f => f.b.corporationID = 3]) {
    const f = fixture(); change(f); f.restart(); f.hold(); f.dispatch.tick(3600000);
    assert.deepEqual(f.f.actorIDs, ["a"]); assert.equal(f.f.capsuleerRouteTask.status, "held");
  }
});
test("failed custody checkpoint fences both rosters and reconstructs the same exchange", () => {
  const f = fixture(); f.hold(); f.fence(false); f.dispatch.tick(3600000, 1);
  assert.deepEqual(f.f.actorIDs, ["a"]); assert.ok(f.g.capsuleerRouteTransfer);
  f.restart(); f.fence(true); f.dispatch.tick(3660000);
  assert.deepEqual(f.f.actorIDs, ["b"]); assert.deepEqual(f.g.actorIDs, ["a"]);
  assert.equal(f.f.capsuleerRouteTransfer, undefined); assert.equal(f.g.capsuleerRouteTransfer, undefined);
});
test("eleven thousand unrelated rosters are indexed once, never scanned per route dispatch", () => {
  const f = fixture();
  for (let i = 0; i < 11000; i++) {
    const id = `unrelated-${i}`, actor = { ...f.b, actorID: id, flightID: id };
    f.actors[id] = actor; f.flights[id] = { ...f.g, flightID: id, actorIDs: [id], stationID: 999 };
  }
  f.restart(); const lists = f.calls.flightLists; f.hold();
  for (let i = 0; i < 64; i++) f.dispatch.tick(3600000 + i);
  assert.equal(f.calls.flightLists, lists); assert.equal(f.dispatch.status().candidateReads, 1);
  assert.deepEqual(f.f.actorIDs, ["b"]);
});
