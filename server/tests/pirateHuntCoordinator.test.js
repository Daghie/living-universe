"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHuntCoordinator } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");
const { judgeReport } = require("../src/space/npc/ambientTraffic/pirateHuntCoordinator");

function fixture() {
  const flights = ["scout", "corp-backup", "home", "ally-backup", "ally-home"].map((id, i) => ({
    flightID: id, currentSystemID: 1, actorIDs: [`${id}-pilot`], strength: 2, ready: false,
    corporationID: i < 3 ? 10 : 20, allianceID: 5, baseID: i < 3 ? 100 : 200,
  }));
  const leader = flights[0], orders = new Map(), assigned = [], logs = [];
  const report = { source: "sighting", observerFlightID: "scout", observedAtMs: 1,
    expiresAtMs: 60000, targetID: 99, systemID: 1, typeID: 1, certainty: "confirmed",
    location: { position: { x: 1000, y: 0, z: 0 } } };
  const d = {
    flights: () => flights, flight: id => flights.find(f => f.flightID === id),
    type: id => ({ groupName: id === 1 ? "Industrial" : "Battleship" }),
    safe: id => id > 0 && id < 8, available: f => !f.missionJourney && !f.busy,
    affiliation: f => f, hulls: f => f.actorIDs.length,
    atHome: f => f.currentSystemID === 1,
    anchor: systemID => ({ systemID, anchorID: systemID * 100 }),
    strength: f => f.strength, near: f => f.ready, tackle: f => f.tackle === true,
    order: (f, o) => orders.set(f.flightID, o), mark() {},
    log: (_f, r) => logs.push(r), clear: f => { f.huntReport = null; }, follow: () => true,
    journeys: {
      pathTo: (s, t) => s === t ? [s] : [s, t],
      assign(id, spec) {
        const f = d.flight(id);
        if (f.missionJourney) return { success: false };
        f.missionJourney = { ownerID: spec.ownerID, home: { systemID: f.currentSystemID },
          status: "outbound", casualties: [], destination: spec.destination };
        assigned.push(id);
        return { success: true };
      },
      divert(id, _owner, destination) { d.flight(id).missionJourney.destination = destination; return { success: true }; },
      returnHome(id) { d.flight(id).missionJourney.pending = { returning: true }; return { success: true }; },
    },
  };
  const coordinator = createPirateHuntCoordinator(d);
  const start = () => coordinator.start(leader, [report], 1);
  const update = (now, next = report) => coordinator.update(leader, [next], now);
  const ready = () => { for (const f of flights) if (f.missionJourney) {
    f.ready = true; f.missionJourney.status = "arrived";
  } flights[1].tackle = true; };
  return { flights, leader, report, d, coordinator, orders, assigned, logs, start, update, ready };
}

function dedicatedFixture() {
  const f = fixture();
  f.leader.pirateRole = "scout";
  f.leader.tackle = true;
  f.leader.ready = true;
  f.d.scouts = ship => ship.actorIDs;
  f.d.targetStrength = reports => reports.reduce((sum, r) => sum + (r.typeID === 2 ? 8 : 1), 0);
  f.d.inSystem = (ship, report) => ship.currentSystemID === report.systemID;
  f.flights[1].currentSystemID = 3;
  f.flights[3].currentSystemID = 2;
  f.d.journeys.pathTo = (from, to) => from === to ? [from] : from === 3 ? [3, 2, to] : [from, to];
  return f;
}

// A scout out on patrol at system 1 with its home in system 5, reached along `wayHome`.
function patrollingScout(wayHome) {
  const f = dedicatedFixture();
  // The fixture's supply check refuses any journey; a patrol is handed over, so only busy counts here.
  f.d.available = flight => !flight.busy;
  f.leader.missionJourney = { ownerID: "pirate-scout:scout", kind: "pirate_scout_patrol",
    status: "arrived", home: { systemID: 5 }, casualties: [], destination: { systemID: 1, anchorID: 100 } };
  f.d.journeys.handoff = (_id, _owner, spec) => {
    Object.assign(f.leader.missionJourney, { ownerID: spec.ownerID, kind: spec.kind, destination: spec.destination });
    return { success: true };
  };
  const pathTo = f.d.journeys.pathTo;
  f.d.journeys.pathTo = (from, to) => from === 1 && to === 5 ? wayHome : pathTo(from, to);
  return f;
}

test("a scout with a clean low and null way home hunts as it always did", () => {
  const f = patrollingScout([1, 3, 5]);
  assert.equal(f.start(), true);
  assert.equal(f.leader.pirateHunt.phase, "stalking");
  assert.equal(f.orders.get("scout").mode, "stalking");
  f.update(2);
  assert.equal(f.leader.pirateHunt.phase, "stalking");
  assert.deepEqual(f.leader.pirateHunt.supportIDs, ["ally-backup"]);
  assert.ok(!f.logs.includes("no-bounded-return"));
});

test("a scout whose way home crosses highsec still cannot lead a hunt", () => {
  const f = patrollingScout([1, 9, 5]);
  assert.equal(f.d.safe(9), false);
  assert.equal(f.start(), false);
  assert.equal(f.leader.pirateHunt, undefined);
  assert.equal(f.leader.missionJourney.kind, "pirate_scout_patrol", "the scout stays on its patrol");
});

test("viable says no on a target the hunt rule refuses, so Gridcheck's canHunt can be trusted", () => {
  const road = {
    "1:2": [1, 2], "2:5": [2, 5], // the control: yes
    "1:3": [1, 9, 3], "3:5": [3, 5], // the road there crosses highsec
    "1:4": [1, 4], "4:5": [4, 9, 5], // the way home crosses highsec
  };
  const f = patrollingScout([1, 3, 5]);
  f.d.journeys.pathTo = (from, to) => from === to ? [from] : road[`${from}:${to}`] || null;
  // The two shapes Gridcheck's trigger asks with: the flight as it is, and a copy already there.
  const there = systemID => ({ ...f.leader, currentSystemID: systemID });
  assert.equal(f.coordinator.viable(f.leader, { systemID: 2 }), true);
  assert.equal(f.coordinator.viable(there(2), { systemID: 2 }), true);
  assert.equal(f.coordinator.viable(f.leader, { systemID: 3 }), false);
  assert.equal(f.coordinator.viable(f.leader, { systemID: 4 }), false);
  assert.equal(f.coordinator.viable(there(4), { systemID: 4 }), false);
  assert.equal(f.coordinator.viable(f.leader, { systemID: 6 }), false, "no road at all");
});

test("viable can be asked for a flight standing elsewhere without touching it", () => {
  const f = patrollingScout([1, 9, 5]);
  const before = JSON.stringify(f.leader);
  const pathTo = f.d.journeys.pathTo;
  f.d.journeys.pathTo = (from, to) => from === 2 && to === 5 ? [2, 5] : from === 3 && to === 5 ? [3, 9, 5] : pathTo(from, to);
  const at = currentSystemID => Object.assign(Object.create(f.leader), { currentSystemID });
  assert.equal(f.coordinator.viable(at(2), { systemID: 2 }), true);
  assert.equal(f.coordinator.viable(at(3), { systemID: 3 }), false, "crosses highsec");
  f.d.permits = (_flight, id) => id !== 2;
  assert.equal(f.coordinator.viable(at(2), { systemID: 2 }), false, "outside its work area");
  assert.equal(JSON.stringify(f.leader), before);
});

test("a scout call can bring more than two combat fleets into the same system", () => {
  const f = dedicatedFixture();
  f.flights.push({ ...f.flights[3], flightID: "third-backup", actorIDs: ["third-pilot"] });
  f.report.typeID = 2;
  f.start(); f.update(2);
  assert.equal(f.leader.pirateHunt.supportIDs.length, 3);
  for (const id of f.leader.pirateHunt.supportIDs) {
    const flight = f.d.flight(id);
    flight.currentSystemID = 1;
    flight.missionJourney.status = "arrived";
  }
  f.update(3);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.leader.pirateHunt.supportIDs.length, 3);
});

test("dedicated scouts call nearest backup immediately after sighting and size the call to hull strength", () => {
  const small = dedicatedFixture(); small.start(); small.update(2);
  assert.deepEqual(small.leader.pirateHunt.supportIDs, ["ally-backup"]);
  assert.equal(small.leader.pirateHunt.phase, "stalking");
  const large = dedicatedFixture(); large.report.typeID = 2; large.start(); large.update(2);
  assert.deepEqual(large.leader.pirateHunt.supportIDs, ["ally-backup", "corp-backup"]);
  assert.equal(large.flights[2].missionJourney, undefined, "home defender retained");
});

test("the first combat fleet in system releases scout tackle without waiting for staging or other fleets", () => {
  const f = dedicatedFixture(); f.report.typeID = 2; f.start(); f.update(2);
  f.flights[3].currentSystemID = 1;
  f.update(3);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.flights[3].missionJourney.status, "outbound");
  assert.equal(f.flights[1].currentSystemID, 3);
  assert.deepEqual(f.leader.pirateHunt.tackleIDs, ["scout-pilot"]);
});

test("multiple observed targets recruit nearby scouts and give each its own tackle target", () => {
  const f = dedicatedFixture();
  const extra = { ...f.flights[2], flightID: "extra", pirateRole: "scout", actorIDs: ["extra-pilot"], tackle: true, ready: true };
  f.flights.push(extra);
  f.start();
  const second = { ...f.report, targetID: 101, observedAtMs: 2 };
  f.coordinator.update(f.leader, [f.report, second], 2);
  assert.equal(extra.huntLeaderID, "scout");
  extra.missionJourney.status = "arrived";
  f.flights[3].currentSystemID = 1;
  f.coordinator.update(f.leader, [f.report, second], 3);
  assert.equal(f.orders.get("extra").targetID, 101);
  assert.equal(f.orders.get("extra").mode, "committed");
  assert.ok(f.leader.pirateHunt.tackleIDs.includes("extra-pilot"));
});

test("a scan without a sighting does not call backup", () => {
  const f = dedicatedFixture(); f.report.source = "scan"; f.leader.ready = false;
  f.start(); f.update(12000);
  assert.deepEqual(f.leader.pirateHunt.supportIDs, []);
});

test("new lowsec assignments ignore nullsec reports and return when prey leaves the work area", () => {
  const f = fixture(); f.d.permits = (_flight, id) => id === 1;
  f.report.systemID = 2; assert.equal(f.start(), false);
  f.report.systemID = 1; assert.equal(f.start(), true);
  f.update(10001); f.ready(); f.update(12000);
  f.update(13000, { ...f.report, systemID: 2, observedAtMs: 13000 });
  assert.equal(f.leader.pirateHunt.phase, "returning");
  assert.equal(f.leader.pirateHunt.reason, "outside-lowsec-assignment");
  assert.ok(f.flights.filter(ship => ship.missionJourney).every(ship => ship.missionJourney.pending.returning));
});

test("a response fleet commits even when prey is stronger and never cuts its losses", () => {
  const f = fixture();
  f.report.typeID = 2;
  f.start(); f.update(10001); f.ready(); f.update(12000);
  assert.equal(f.leader.pirateHunt.phase, "committed", "arrived response commits against a battleship");
  f.leader.missionJourney.casualties.push("scout-pilot");
  f.flights[1].strength = 0.01;
  f.update(14000);
  assert.equal(f.leader.pirateHunt.phase, "committed", "casualties do not order a retreat");
  f.update(300001);
  assert.equal(f.leader.pirateHunt.phase, "committed", "visible prey keeps the fight alive beyond the hunt deadline");
});

test("responders stage while only the scout stalks prey", () => {
  const f = fixture(); f.start(); f.update(10001); f.update(12000);
  assert.equal(f.orders.get("scout").mode, "stalking");
  assert.equal(f.orders.get("corp-backup").mode, "staging");
  assert.equal(f.orders.get("ally-backup").mode, "staging");
});

test("discovery stalks, books corporation then ally ships, and commits only to arrived fitted tackle", () => {
  const f = fixture(); assert.equal(f.start(), true);
  assert.equal(f.orders.get("scout").mode, "stalking");
  f.update(10000); assert.deepEqual(f.assigned, ["scout"]);
  f.update(10001);
  assert.deepEqual(f.assigned, ["scout", "corp-backup", "ally-backup"]);
  assert.equal(f.leader.pirateHunt.phase, "stalking");
  assert.equal(f.flights[2].missionJourney, undefined, "home defense retained");
  assert.equal(f.flights[4].missionJourney, undefined, "allied home defense retained");
  f.ready(); f.update(12000);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.orders.get("corp-backup").targetID, 99);
  assert.ok(f.logs.some(r => r === "confirmed-nearby-support-and-fitted-tackle"));
});

test("support claims recheck pins and reservations after the candidate scan", () => {
  for (const change of [f => { f.encounterID = "battle"; }, f => { f.pinned = true; }]) {
    const f = fixture();
    f.d.pinned = flight => flight.pinned;
    assert.equal(f.start(), true);
    const anchor = f.d.anchor;
    f.d.anchor = (...args) => { change(f.flights[1]); return anchor(...args); };
    f.update(10001);
    assert.equal(f.flights[1].missionJourney, undefined);
    assert.ok(!f.assigned.includes("corp-backup"));
  }
});

test("occupied and unsupported ships decline, with no spawning or allocation API", () => {
  const f = fixture(); f.flights.slice(1).filter(ship => ship.flightID !== "home")
    .forEach(ship => { ship.busy = true; });
  f.start(); f.update(10001);
  assert.deepEqual(f.assigned, ["scout"]);
  assert.equal(f.leader.pirateHunt.phase, "stalking");
  assert.ok(f.logs.includes("support-declined-or-home-defense"));
  f.update(60000);
  assert.equal(f.leader.pirateHunt.phase, "returning");
});

test("player and NPC identities do not affect reward or reveal cargo and fits", () => {
  const f = fixture();
  const observed = { ...f.report, targetCharacterID: 123 };
  Object.defineProperties(observed, {
    cargo: { get() { throw Error("hidden cargo"); } }, fittedItems: { get() { throw Error("hidden fit"); } },
  });
  assert.deepEqual(judgeReport(observed, 1, f.d.type), judgeReport({ ...f.report, targetCharacterID: 0 }, 1, f.d.type));
  assert.equal(judgeReport({ ...f.report, source: "local" }, 1, f.d.type), null);
  assert.equal(judgeReport(f.report, 60000, f.d.type), null);
});

test("a second scout cannot reserve the same prey or borrow already committed responders", () => {
  const f = fixture(); f.start(); f.update(10001);
  const other = f.flights[2];
  assert.equal(f.coordinator.start(other, [{ ...f.report, observerFlightID: other.flightID }], 10002), false);
  assert.equal(f.coordinator.start(f.flights[1], [{ ...f.report, targetID: 100, observerFlightID: "corp-backup" }], 10002), false);
});

test("outmatched hunters remain committed when support is lost", () => {
  const f = fixture(); f.start(); f.update(10001); f.ready(); f.update(12000);
  f.flights[1].ready = false; f.flights[3].ready = false; f.leader.strength = 1;
  f.update(14000);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.orders.get("scout").mode, "committed");
  f.ready(); f.update(30000);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  f.update(32000, { ...f.report, observedAtMs: 31000, expiresAtMs: 90000 });
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.leader.pirateHunt.retries, 0);
  f.flights[1].ready = false; f.flights[3].ready = false;
  f.update(34000);
  f.ready(); f.update(100000, { ...f.report, observedAtMs: 99000, expiresAtMs: 160000 });
  assert.equal(f.leader.pirateHunt.phase, "committed");
});

test("highsec and an expired search cancel every participant without deleting hulls", () => {
  for (const reason of ["highsec", "time"]) {
    const f = fixture(); f.start(); f.update(10001);
    let report = { ...f.report, expiresAtMs: 999999 };
    if (reason === "highsec") report = { ...report, source: "gate", observedAtMs: 12000, location: { exitSystemID: 8 } };
    f.update(reason === "time" ? 300001 : 12000, report);
    assert.equal(f.leader.pirateHunt.phase, "returning", reason);
    for (const ship of [f.leader, f.flights[1], f.flights[3]]) {
      assert.equal(ship.missionJourney.pending.returning, true);
      assert.equal(f.orders.get(ship.flightID).mode, "returning");
      assert.equal(ship.actorIDs.length, 1);
    }
  }
});

test("reservations survive cancellation and release only after the real return", () => {
  const f = fixture(); f.start(); f.update(10001); f.update(60000);
  f.update(61000); assert.equal(f.flights[1].huntLeaderID, "scout");
  for (const ship of f.flights) ship.missionJourney = null;
  f.update(62000);
  assert.equal(f.leader.pirateHunt, null);
  assert.equal(f.leader.lastPirateHunt.phase, "returning");
  assert.equal(f.flights[1].huntLeaderID, null);
});

test("the last home defender cannot start its own hunt", () => {
  const f = fixture();
  f.flights[1].busy = true; f.flights[2].busy = true;
  assert.equal(f.start(), false);
  assert.equal(f.leader.missionJourney, undefined);
});

test("losing sight of prey retains commitment while searching fresh evidence", () => {
  const f = fixture(); f.start(); f.update(10001); f.ready(); f.update(12000);
  for (const ship of f.flights) ship.ready = false;
  f.update(14000);
  assert.equal(f.leader.pirateHunt.phase, "committed");
  assert.equal(f.leader.pirateHunt.retries, 0);
});

test("hull value does not rank industrials ahead of equally recent battleships", () => {
  const f = fixture();
  assert.equal(f.coordinator.start(f.leader, [
    { ...f.report, typeID: 2, targetID: 100, targetCharacterID: 123 },
    { ...f.report, targetCharacterID: 0 },
  ], 1), true);
  assert.equal(f.leader.pirateHunt.report.targetID, 100);
});

test("a fresh sighting follows the same pilot through a changed physical entity ID", () => {
  const f = fixture();
  f.report.targetActorID = "prey-pilot";
  f.start();
  f.update(1000, { ...f.report, targetID: 123, observedAtMs: 1000 });
  assert.equal(f.leader.pirateHunt.report.targetID, 123);
  assert.equal(f.leader.pirateHunt.id, "pirate-hunt:scout:1");
  f.update(2000, { ...f.report, targetID: "virtual:prey-pilot", observedAtMs: 2000 });
  assert.equal(f.leader.pirateHunt.report.targetID, "virtual:prey-pilot");
});
