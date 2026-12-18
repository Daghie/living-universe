"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { patrolScouts, hullStrength, PATROL_REPLAN_MS } = require("../src/_secondary/pirateScouts");

function fixture(count = 2) {
  const flights = Array.from({ length: count }, (_, i) => ({ flightID: `s${i}`, pirateRole: "scout",
    currentSystemID: 1, dynamicRouteSpec: { offensiveSystemIDs: [2, 3] } }));
  const claims = [];
  const d = { contact: () => false, pinned: () => false, safe: () => true,
    path: (from, to) => [from, to], anchor: systemID => ({ systemID, anchorID: systemID * 10 }), mark() {},
    claim(f, spec) { claims.push(spec); f.missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    journeys: { divert(id, ownerID, destination) { claims.push({ id, ownerID, destination }); return { success: true }; } },
  };
  return { flights, claims, d };
}

test("scouts reserve different lowsec systems and do not retask outbound journeys", () => {
  const f = fixture();
  patrolScouts(f.flights, 1, f.d);
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [2, 3]);
  patrolScouts(f.flights, 30000, f.d);
  assert.equal(f.claims.length, 2);
});

test("scouts stay dispersed when all other systems already have scouts", () => {
  const f = fixture();
  f.flights[0].currentSystemID = 2; f.flights[1].currentSystemID = 3;
  patrolScouts(f.flights, 1, f.d);
  assert.equal(f.claims.length, 0);
});

test("contact, combat pins, and blocked transit preserve patrol custody", () => {
  for (const patch of [{ contact: () => true }, { pinned: () => true }, { blocked: () => true }]) {
    const f = fixture();
    patrolScouts(f.flights, 1, { ...f.d, ...patch });
    assert.equal(f.claims.length, 0);
  }
});

test("empire highsec on the way is a last resort, not a refusal", () => {
  const f = fixture(1);
  f.flights[0].dynamicRouteSpec.offensiveSystemIDs = [2, 3];
  // Reaching 2 crosses one system the pirate would rather not fly; reaching 3 does not.
  patrolScouts(f.flights, 1, { ...f.d, path: (from, to) => to === 2 ? [from, 9, to] : [from, to],
    pathSafe: id => id !== 9 });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [3]);
  const only = fixture(1);
  only.flights[0].dynamicRouteSpec.offensiveSystemIDs = [2];
  patrolScouts(only.flights, 1, { ...only.d, path: (from, to) => [from, 9, to], pathSafe: id => id !== 9 });
  assert.deepEqual(only.claims.map(c => c.destination.systemID), [2], "the only road is taken");
});

test("scouts fill every region of the work area before doubling up in one", () => {
  const f = fixture(4);
  const region = { 2: 10, 3: 10, 4: 20, 5: 30 };
  for (const flight of f.flights) flight.dynamicRouteSpec.offensiveSystemIDs = [2, 3, 4, 5];
  patrolScouts(f.flights, 1, { ...f.d, region: id => region[id] || 0 });
  const chosen = f.claims.map(c => c.destination.systemID);
  assert.equal(new Set(chosen.map(id => region[id])).size, 3, "all three regions covered");
  assert.deepEqual(chosen.slice(0, 3).map(id => region[id]).sort(), [10, 20, 30]);
});

test("a scout patrols ground it could lead a hunt from before ground it could not", () => {
  const f = fixture(1);
  patrolScouts(f.flights, 1, { ...f.d, viableHome: (_f, id) => id === 3 });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [3]);
});

test("a free huntable system outranks an emptier region", () => {
  const f = fixture(2);
  const region = { 2: 10, 3: 20, 4: 20 };
  f.flights[1].missionJourney = { kind: "elsewhere", destination: { systemID: 4 } }; // region 20 has a scout
  f.flights[0].dynamicRouteSpec.offensiveSystemIDs = [2, 3];
  patrolScouts(f.flights, 1, { ...f.d, region: id => region[id], viableHome: (_f, id) => id === 3 });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [3]);
});

test("each huntable system attracts one scout, then the old order keeps the coverage", () => {
  const f = fixture(2);
  const region = { 2: 10, 3: 20 };
  patrolScouts(f.flights, 1, { ...f.d, region: id => region[id], viableHome: (_f, id) => id === 3 });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [3, 2], "the second scout does not pile up");
});

test("among occupied systems, equal load is what lets the huntable one win", () => {
  const f = fixture(3);
  f.flights[1].missionJourney = { kind: "elsewhere", destination: { systemID: 2 } };
  f.flights[2].missionJourney = { kind: "elsewhere", destination: { systemID: 3 } };
  patrolScouts(f.flights, 1, { ...f.d, viableHome: (_f, id) => id === 3 });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [3], "the id would have picked 2");
});

test("a scout with no huntable ground in reach still patrols, spread as before", () => {
  const f = fixture(2);
  patrolScouts(f.flights, 1, { ...f.d, viableHome: () => false });
  assert.deepEqual(f.claims.map(c => c.destination.systemID), [2, 3]);
});

test("patrol occupancy reads the fleet population once, even with unrelated fleets", () => {
  const f = fixture(100);
  let reads = 0;
  for (let i = 0; i < 10000; i++) f.flights.push({ get pirateRole() { reads++; return null; } });
  patrolScouts(f.flights, 1, f.d);
  assert.equal(reads, 10000);
  assert.equal(f.claims.length, 100);
});

test("public hull classes scale required backup without reading private fit information", () => {
  assert.equal(hullStrength({ groupName: "Frigate" }), 1);
  assert.equal(hullStrength({ groupName: "Cruiser" }), 2);
  assert.equal(hullStrength({ groupName: "Battleship" }), 8);
  assert.equal(hullStrength({ groupName: "Dreadnought" }), 16);
});

test("D-60: a scout is looked at again only after a minute of sim time, not every 15 seconds", () => {
  assert.equal(PATROL_REPLAN_MS, 60000);
  const f = fixture(1);
  patrolScouts(f.flights, 1000, f.d);
  assert.equal(f.claims.length, 1);
  assert.equal(f.flights[0].scoutPatrolAtMs, 1000 + 60000, "the next look is a minute away");
  // Arrived, so only the timer holds it.
  f.flights[0].missionJourney.status = "arrived";
  const arrived = f.claims.length;
  patrolScouts(f.flights, 1000 + 15000, f.d);
  patrolScouts(f.flights, 1000 + 59999, f.d);
  assert.equal(f.claims.length, arrived, "not re-planned before the minute is up (it was after 15 s)");
  patrolScouts(f.flights, 1000 + 60000, f.d);
  assert.equal(f.claims.length, arrived + 1, "re-planned at the minute");
});
