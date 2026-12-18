"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createLivingCapsuleerGroups, requirements } = require("../src/space/npc/ambientTraffic/livingCapsuleerGroups");
function fixture(stationDepth = 5) {
  const dead = { actorID: "dead", role: "escort", flightID: "f", capsuleerRecovery: {} },
    alive = { actorID: "alive", role: "hauler", flightID: "f", stockDrawn: true };
  const flight = { flightID: "f", family: "convoy", riskBand: "lowsec", actorIDs: ["dead", "alive"],
    currentSystemID: 10, homeSystemID: 1, homeStationID: 100, routeID: "r", phase: "virtual_transit", currentNodeIndex: 1,
    freightJobID: "shipment", direction: 1 };
  const state = { createdAtMs: 1, flights: { f: flight } }, records = {};
  const calls = { searched: [], orders: [], cancel: 0, finish: 0 }; let arrived = false;
  const d = { state: () => state, storage: { list: () => structuredClone(records), put: (_c, id, row) => {
    records[id] = structuredClone(row); return structuredClone(row); } },
    actors: () => [dead, alive], crew: () => [alive], freightOrigin: () => 100,
    world: { getStationByID: id => ({ stationID: id, systemID: 1 }),
      getStationsForSystem: s => s === 10 + stationDepth ? [{ stationID: 100 + s }] : [],
      getStargatesForSystem: s => { calls.searched.push(s); return [{ destinationSolarSystemID: s + 1 }]; } },
    journeys: { pathTo: () => [1], recoverCrew(_id, spec) {
      calls.orders.push(spec.destination); flight.missionJourney = { ...spec, status: "outbound", hulls: { alive: { cargo: [{ typeID: 1, quantity: 7 }] } } }; return { success: true }; },
      divert(_id, _owner, target) { calls.orders.push(target); flight.missionJourney.destination = target; return { success: true }; },
      tick(_rt, f, now) { f.nextTransitionAtMs = now + 1000; if (arrived) {
        f.currentSystemID = f.missionJourney.destination.systemID; f.missionJourney.status = "arrived"; } } },
    runtime: () => ({}), mark() {}, sync() {}, checkpoint: () => true, cleanup() {},
    route: () => ({ systemIDs: [1, 10] }), cancelTask: () => { calls.cancel++; return true; },
    finishTask: () => { calls.finish++; return true; } };
  const groups = createLivingCapsuleerGroups(d);
  return { groups, flight, calls, d, arrived: v => { arrived = v; } };
}
test("production fallback searches five legal jumps once, travels, docks, cancels and returns original cargo to origin", () => {
  const f = fixture(); f.groups.casualty(f.flight, { lossID: "death" }, 0); f.groups.tick(0);
  assert.deepEqual(f.calls.searched, [10, 11, 12, 13, 14]); assert.equal(f.flight.currentSystemID, 10);
  assert.deepEqual(f.calls.orders[0], { systemID: 15, anchorID: 115 });
  f.arrived(true); f.groups.tick(1000);
  assert.equal(f.flight.phase, "docked"); assert.equal(f.groups.get(f.flight).cancelAtMs, 3601000);
  f.groups.tick(3601000); assert.equal(f.calls.cancel, 1); assert.equal(f.calls.finish, 1);
  assert.equal(f.flight.currentSystemID, 1); assert.equal(f.flight.journeyHullState.alive.cargo[0].quantity, 7);
});
test("R4 a station at jump six is refused; the only order flies home without teleporting", () => {
  const f = fixture(6); f.groups.casualty(f.flight, { lossID: "death" }, 0); f.groups.tick(0);
  assert.equal(f.groups.get(f.flight).phase, "returning");
  assert.equal(f.groups.get(f.flight).blocker, null);
  assert.deepEqual(f.calls.orders, [{ systemID: 1, anchorID: 100 }]); assert.equal(f.flight.currentSystemID, 10);
  f.arrived(true); f.groups.tick(1000); assert.equal(f.flight.currentSystemID, 1);
});
test("R5 a no-station record logs one cancellation INFO, without WARN or blocked summary", () => {
  const f = fixture(6), logs = [];
  f.d.log = { info: line => logs.push(["INFO", line]), warn: line => logs.push(["WARN", line]) };
  const groups = createLivingCapsuleerGroups(f.d);
  groups.casualty(f.flight, { lossID: "death" }, 0);
  groups.tick(0); groups.tick(60_000); f.arrived(true); groups.tick(120_000); groups.tick(180_000);
  assert.deepEqual(logs, [["INFO", "[CapsuleerGroups] event=no_fallback_station group=LU%3A1%3Af flightID=f" +
    " reason=CAPSULEER_NO_STATION_WITHIN_FIVE_JUMPS cancelled=1"]]);
});
test("fallback docks only where the faction may dock and prefers the employer's own base", () => {
  for (const [bases, allowed, expected] of [
    [[113], id => id >= 112, { systemID: 13, anchorID: 113 }],
    [[], id => id >= 112, { systemID: 12, anchorID: 112 }],
    [[111], id => id >= 112, { systemID: 12, anchorID: 112 }],
    [[], () => false, null]]) {
    const f = fixture(); const checked = [];
    f.d.world.getStationsForSystem = s => s >= 10 && s <= 15 ? [{ stationID: 100 + s }] : [];
    f.d.dockAllowed = (flight, stationID) => { checked.push(stationID); assert.equal(flight, f.flight); return allowed(stationID); };
    f.d.employerBases = () => new Set(bases);
    const groups = createLivingCapsuleerGroups(f.d);
    groups.casualty(f.flight, { lossID: "death" }, 0); groups.tick(0);
    assert.ok(checked.includes(110) && checked.includes(111), "the nearer forbidden stations were refused");
    if (expected) assert.deepEqual(f.calls.orders[0], expected);
    else {
      assert.equal(groups.get(f.flight).phase, "returning");
      assert.equal(groups.get(f.flight).blocker, null);
      assert.deepEqual(f.calls.orders, [{ systemID: 1, anchorID: 100 }]); assert.equal(f.flight.currentSystemID, 10);
      f.arrived(true); groups.tick(1000); assert.equal(f.flight.currentSystemID, 1);
    }
  }
});
test("requirements include exposed convoy cover and an expedition's real external escort", () => {
  assert.deepEqual(requirements({ family: "convoy", riskBand: "lowsec" }, [{ role: "hauler" }, { role: "escort" }]), { hauler: 1, escort: 1 });
  assert.deepEqual(requirements({ family: "miner", lowsecExpedition: { escortFlightID: "cover" } }, [{ role: "miner" }]), { miner: 1, escort: 1 });
  assert.deepEqual(requirements({ family: "miner", requiredMiningSupport: true }, [{ role: "miner" }, { role: "mining_support" }]), { miner: 1, mining_support: 1 });
});
test("a loss keeps the original task snapshot even when unassignment already cleared the flight's mission", () => {
  const f = fixture(); f.groups.casualty(f.flight, { lossID: "death", continuation: { taskID: "mining:request", missionID: "request" } }, 0);
  assert.equal(f.groups.get(f.flight).task.missionID, "request"); assert.equal(f.groups.get(f.flight).task.taskID, "mining:request");
});
test("a legacy flight without its own home uses only one unambiguous existing pilot base", () => {
  const f = fixture(); f.flight.homeStationID = 0;
  f.d.world.getStationByID = id => id > 0 ? { stationID: id, systemID: 1 } : null;
  f.d.pilotHome = () => ({ stationID: 100, systemID: 1 });
  f.groups.casualty(f.flight, { lossID: "death" }, 0);
  assert.deepEqual(f.groups.get(f.flight).home, { stationID: 100, systemID: 1 });
});
test("two different pilot bases leave the legacy group home unresolved for the owner", () => {
  const f = fixture(); f.flight.homeStationID = 0;
  f.d.world.getStationByID = id => id > 0 ? { stationID: id, systemID: 1 } : null;
  f.d.pilotHome = actor => ({ stationID: actor.actorID === "alive" ? 100 : 200, systemID: 1 });
  f.groups.casualty(f.flight, { lossID: "death" }, 0);
  assert.equal(f.groups.get(f.flight).home, null);
});
test("an interrupted group completion adopts its custody receipt and preserves saved survivor cargo", () => {
  const f = fixture(); let interrupted = false;
  const put = f.d.storage.put;
  f.d.storage.put = (collection, id, row) => {
    if (row.phase === "complete" && !interrupted) { interrupted = true; throw Error("INTERRUPTED_GROUP_COMPLETION"); }
    return put(collection, id, row);
  };
  f.groups.casualty(f.flight, { lossID: "death" }, 0); f.groups.tick(0);
  f.arrived(true); f.groups.tick(1000); f.groups.tick(3601000);
  assert.equal(f.calls.finish, 1); assert.equal(f.flight.journeyHullState.alive.cargo[0].quantity, 7);
  const reopened = createLivingCapsuleerGroups(f.d); reopened.tick(3661000);
  assert.equal(reopened.get(f.flight).phase, "complete"); assert.equal(f.calls.finish, 1);
  assert.equal(f.flight.journeyHullState.alive.cargo[0].quantity, 7);
});
