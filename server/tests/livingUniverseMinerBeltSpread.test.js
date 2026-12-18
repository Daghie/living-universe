"use strict";

// Which belt a mining wing actually works.
//
// A duty route is station, belt, station, and it named *one* belt for the life
// of the world. Every wing a system could hold therefore queued on the same
// rocks: sixty-odd wings across the cluster sharing a handful of anchors, on
// belts that do not regenerate until the server restarts. At a per-cycle rate
// that is slightly *under* live EVE, that still reads as the miners having
// eaten the belt -- which is the complaint this exists to answer.
//
// The route is a property of the station. The belt is a property of the trip,
// so it is chosen when the manifest is, and re-chosen on the next one: a wing
// that empties a belt moves off it by itself rather than returning to mine
// nothing.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const world = require("./helpers/referenceData").linkWorldData();
const livingUniverseRuntime = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));

// Its own instance rather than the process singleton, for the reason the
// relocation suite gives: machines taken off the module hold the singleton's
// state, and this file mints flights the next file should never inherit.
const runtime = livingUniverseRuntime.createLivingUniverseRuntime();
const { ensureMiningManifest } = runtime.machines;
const { setRuntimeStateForTest } = runtime._testing;

const MAURASI = { systemID: 30_000_140, stationID: 60_003_454, routeID: "mining_maurasi" };

const worldUnavailable = world.available
  ? false
  : (world.reason || "the static universe is not linked in");

// The authored anchor for Maurasi, which is what the route names and what every
// wing in the system used to be sent to without exception.
const AUTHORED_BELT = 40_008_922;

function beltsInMaurasi() {
  const worldData = require(path.join(repoRoot, "server/src/space/worldData"));
  return worldData.getAsteroidBeltsForSystem(MAURASI.systemID) || [];
}

function installMiner(flightID, overrides = {}) {
  const actor = {
    actorID: `${flightID}-actor`,
    role: "miner",
    profileID: require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
      .getLivingProfileID("jita_miner_standard_venture_v1"),
    currentSystemID: MAURASI.systemID,
    liveEntityID: 0,
    tripsCompleted: 0,
  };
  const flight = {
    flightID,
    family: "miner",
    actorIDs: [actor.actorID],
    routeID: MAURASI.routeID,
    currentSystemID: MAURASI.systemID,
    currentNodeIndex: 0,
    direction: 1,
    phase: "duty",
    materialized: false,
    missionID: null,
    miningManifest: null,
    miningCycleNumber: 0,
    nextTransitionAtMs: 10_000_000,
    ...overrides,
  };
  const state = {
    schemaVersion: 1,
    actors: { [actor.actorID]: actor },
    flights: { [flight.flightID]: flight },
    encounters: {},
    createdAtMs: 1,
    metrics: { completedTrips: 0 },
  };
  setRuntimeStateForTest(state, 1);
  return flight;
}

const ROUTE = {
  routeID: MAURASI.routeID,
  systemID: MAURASI.systemID,
  stationID: MAURASI.stationID,
  dutyAnchorID: AUTHORED_BELT,
  resourceFamily: "ore",
};

test("a wing is sent to a real belt in its own system", { skip: worldUnavailable }, () => {
  const flight = installMiner("belt-spread-one");
  const manifest = ensureMiningManifest(flight, ROUTE, 1_000);

  const beltIDs = beltsInMaurasi().map((belt) => Number(belt.itemID));
  assert.ok(beltIDs.length > 1, "Maurasi is expected to carry more than one belt");
  assert.ok(
    beltIDs.includes(Number(manifest.beltID)),
    `the chosen belt ${manifest.beltID} is not a belt in the system`,
  );
  assert.equal(Number(manifest.systemID), MAURASI.systemID);
});

test("two wings in one system do not queue on the same belt", { skip: worldUnavailable }, () => {
  // Not a guarantee for any *particular* pair -- the spread is a hash, and a
  // hash can collide. It is a guarantee about the population: a system's wings
  // land across its belts rather than all on the authored one, which is the
  // behaviour that had every miner three deep on one anchor.
  const chosen = new Set();
  for (let index = 0; index < 24; index += 1) {
    const flight = installMiner(`belt-spread-many-${index}`);
    chosen.add(Number(ensureMiningManifest(flight, ROUTE, 1_000).beltID));
  }

  assert.ok(
    chosen.size > 1,
    `every one of 24 wings picked the same belt (${[...chosen]})`,
  );
});

test("a wing moves belts between trips", { skip: worldUnavailable }, () => {
  // The same flight across consecutive manifests. A belt it has just worked is
  // not where it should be sent next, and the cycle number is what makes the
  // choice move without needing any shared record of who is where.
  const flight = installMiner("belt-spread-trips");
  const visited = new Set();
  for (let trip = 0; trip < 12; trip += 1) {
    // A settled manifest is what lets the next call mint a new one; this is the
    // same state `completeVirtualMiningDuty` leaves behind after a deposit.
    flight.miningManifest = null;
    visited.add(Number(ensureMiningManifest(flight, ROUTE, 1_000 + trip).beltID));
  }

  assert.ok(visited.size > 1, "twelve consecutive trips all worked one belt");
});

test("a manifest already in flight keeps its belt", { skip: worldUnavailable }, () => {
  // Re-picking mid-trip would move the rocks out from under a wing that is
  // already mining them, and the off-grid cycle would deplete one belt while
  // the hulls orbited another.
  const flight = installMiner("belt-spread-stable");
  const first = ensureMiningManifest(flight, ROUTE, 1_000);
  const again = ensureMiningManifest(flight, ROUTE, 900_000);

  assert.equal(again, first, "a live manifest was replaced rather than returned");
  assert.equal(Number(again.beltID), Number(first.beltID));
});

test("a generated resource site keeps its authored anchor", { skip: worldUnavailable }, () => {
  // An ice or moon site is one seeded anomaly, not a field of belts to spread
  // over, and its anchor was chosen by the thing that seeded it.
  const flight = installMiner("belt-spread-ice");
  const iceRoute = {
    ...ROUTE,
    routeID: "ice_halaima",
    resourceFamily: "ice",
    dutyAnchorID: 5_400_027_810_000,
    generatedResourceSite: true,
  };

  assert.equal(
    Number(ensureMiningManifest(flight, iceRoute, 1_000).beltID),
    5_400_027_810_000,
  );
});

test("a mission pinned to named rocks keeps its anchor", { skip: worldUnavailable }, () => {
  // `entityIDs` is a mission that already decided which rocks it wants. Moving
  // it to another belt would leave it filtering for rocks that are not there.
  const flight = installMiner("belt-spread-mission");
  const pinned = { ...ROUTE, entityIDs: [1, 2, 3] };

  assert.equal(
    Number(ensureMiningManifest(flight, pinned, 1_000).beltID),
    AUTHORED_BELT,
  );
});

test("an expedition aimed at a seeded anomaly is left where it was",
  { skip: worldUnavailable }, () => {
    // A lowsec ore expedition carries `seedBaselines: false` and one wanted ore.
    // Its rocks exist already and no other belt will fill on demand, so a wing
    // spread off it arrives at NO_PERSISTED_BELT_RESOURCES and mines nothing --
    // which is exactly how this was found.
    const flight = installMiner("belt-spread-expedition");
    const expedition = {
      ...ROUTE,
      yieldTypeIDs: [1_230],
      seedBaselines: false,
    };

    assert.equal(
      Number(ensureMiningManifest(flight, expedition, 1_000).beltID),
      AUTHORED_BELT,
    );
  });

test("a route wanting one particular ore is left where it was",
  { skip: worldUnavailable }, () => {
    // Half of the same guard, on its own: another belt in the system need not
    // carry the ore this trip was sent for.
    const flight = installMiner("belt-spread-oretype");
    assert.equal(
      Number(ensureMiningManifest(flight, { ...ROUTE, yieldTypeIDs: [1_230] }, 1_000).beltID),
      AUTHORED_BELT,
    );
  });

test("only a miner gets a manifest at all", () => {
  const hauler = installMiner("belt-spread-hauler", { family: "hauler" });
  assert.equal(ensureMiningManifest(hauler, ROUTE, 1_000), null);
});
