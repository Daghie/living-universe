"use strict";

// Listing eligible ice fleets runs on every ice planning call. The expensive
// part of qualifying a miner is building its ice yield snapshots, which depend
// only on hull, fit and pilot skills; a fleet of identical hulls shares one.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createKnownSpaceIceEligibility,
} = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceEligibility");

function fixture(flightCount, { skillFor = () => 5, loadoutFor = () => "loadout-a" } = {}) {
  const flights = {};
  const actors = {};
  for (let index = 0; index < flightCount; index += 1) {
    const flightID = `flight-${String(index).padStart(4, "0")}`;
    flights[flightID] = { flightID, family: "miner", phase: "docked", materialized: false,
      homeCorporationID: 98_190_101, homeFactionID: 500_001, currentSystemID: 30_000_142 };
    actors[flightID] = { actorID: `pilot-${index}`, role: "miner", profileID: `profile-${loadoutFor(index)}`,
      shipTypeID: 648, flightID, index };
  }
  const calls = { snapshots: 0, authorized: 0 };
  const eligibility = createKnownSpaceIceEligibility({
    state: () => ({ flights }),
    actors: flight => [actors[flight.flightID]],
    authorizeDestination: () => { calls.authorized += 1; return { stationID: 60_000_880 }; },
    departureBlocker: () => null,
    profile: profileID => ({ loadoutID: profileID, shipTypeID: 648 }),
    loadout: loadoutID => ({ modules: [{ typeID: 1 }, { typeID: String(loadoutID).length }] }),
    buildSnapshots: () => { calls.snapshots += 1; return [{ yield: 1 }]; },
    shipTypeID: actor => actor.shipTypeID,
    skillMap: actor => new Map([[3_385, skillFor(actor.index)]]),
    supplied: () => true,
    holdUnits: () => 0,
  });
  return { eligibility, calls, flights };
}

test("one listing builds ice snapshots once per distinct hull, fit and skills", () => {
  const f = fixture(400);
  const result = f.eligibility.list({ missionID: "MM-1" });
  assert.equal(result.fleets.length, 400);
  assert.equal(f.calls.snapshots, 1, "identical miners must share one capability answer");

  const mixed = fixture(400, { skillFor: index => (index % 2 ? 4 : 5),
    loadoutFor: index => (index % 4 < 2 ? "alt" : "loadout-a") });
  mixed.eligibility.list({ missionID: "MM-1" });
  assert.equal(mixed.calls.snapshots, 4, "two skill levels x two loadouts");
});

test("capability answers are not retained between listings", () => {
  const f = fixture(10);
  f.eligibility.list({ missionID: "MM-1" });
  f.eligibility.list({ missionID: "MM-1" });
  assert.equal(f.calls.snapshots, 2);
});

test("a hull that cannot harvest ice is rejected per flight even when the answer is shared", () => {
  const f = fixture(3);
  const eligibility = createKnownSpaceIceEligibility({
    state: () => ({ flights: f.flights }),
    actors: flight => [{ actorID: flight.flightID, role: "miner", profileID: "p", shipTypeID: 648 }],
    authorizeDestination: () => true, departureBlocker: () => null,
    profile: () => ({ loadoutID: "l" }), loadout: () => ({ modules: [] }),
    buildSnapshots: () => [], shipTypeID: () => 648, skillMap: () => new Map(),
    supplied: () => true, holdUnits: () => 0,
  });
  const result = eligibility.list({ missionID: "MM-1" });
  assert.equal(result.fleets.length, 0);
  assert.deepEqual(result.rejections.map(row => row.reason),
    ["NO_ICE_HARVESTING_CAPABILITY", "NO_ICE_HARVESTING_CAPABILITY", "NO_ICE_HARVESTING_CAPABILITY"]);
});

test("forty ore wings can offer stocked ice refits without a switch cap or per-pilot yield rebuild", () => {
  const flights = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`wing-${i}`,
    { flightID: `wing-${i}`, family: "miner", phase: "docked" }]));
  let snapshots = 0, checks = 0;
  const crew = flight => ["miner", "mining_support"].map(role => ({ actorID: `${flight.flightID}:${role}`,
    role, profileID: "ore", shipTypeID: 10 }));
  const eligibility = createKnownSpaceIceEligibility({
    state: () => ({ flights }), actors: crew, authorizeDestination: () => true,
    departureBlocker: () => null, profile: id => ({ loadoutID: id }),
    loadout: id => ({ modules: [id] }), shipTypeID: actor => actor.shipTypeID, skillMap: () => new Map(),
    buildSnapshots: options => { snapshots++; return options.modules.includes("ice") ? [{}] : []; },
    supplied: () => true, holdUnits: () => 0,
    refitReady: flight => { checks++; return { success: true, refitRequired: true,
      rows: crew(flight).map(actor => ({ actor, next: { ...actor, profileID: "ice" } })) }; },
  });
  assert.equal(eligibility.list({ missionID: "ice-request" }).fleets.length, 40);
  assert.equal(snapshots, 2); assert.equal(checks, 40);
  assert.ok(Object.values(flights).every(flight => !flight.miningRefitIntent), "discovery stays read-only");
});
