"use strict";

// A miner is a row that becomes a ship only while somebody is watching, and the
// hold has to survive both directions of that.
//
// The round trip is the acceptance test, not a nice-to-have: materialise then
// immediately dematerialise must leave the row as it was, and a hold that
// crosses the boundary must not gain or lose a unit.
//
// It used to lose the *shape*. The hold lived on the flight's manifest, so
// `buildMiningCargoOverrides` split it evenly across the flight's miners on the
// way out and `capturePhysicalMiningCargo` re-merged it on the way back: three
// miners carrying 900, 100 and 0 units came back carrying 334, 333 and 333. The
// totals matched, which is why nothing noticed. The hold is per ship now.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const livingUniverseRuntime = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));

// Expedition settlement may start the unreferenced persistence worker. Close
// it before isolatedGameStore removes this file's SQLite directory on exit.
test.after(async () => {
  await require("../src/gameStore")._shutdownPersistenceWorkerForTests();
});

// An instance of its own rather than the process singleton, and the machines come off it: taken
// off the module they would read the singleton's state, which is where the fixture below used to
// land and where the next file to run would have found it.
const runtime = livingUniverseRuntime.createLivingUniverseRuntime();

const {
  buildMiningCargoOverrides,
  ensureActorMiningHolds,
  getActorMiningHold,
  setActorMiningHold,
  sumFlightMiningHolds,
  clearFlightMiningHolds,
  listFlightDutyOre,
} = runtime.machines;
const world = require("./helpers/livingWorld");

const VELDSPAR = 1_230;
const SCORDITE = 1_228;

// The runtime reads actors off `runtimeState.actors` by ID, so a flight under
// test needs both halves present. Both come from helpers/livingWorld now, which
// builds off livingUniverseState.buildDefaultState().
//
// This file used to build the state as an object literal, and it was **already
// wrong**: it omitted `populationRevision`, `roamingConflict` and
// `pendingRoamingContacts`, and declared `metrics: {}` where the schema declares
// nineteen counters. A fixture drifted from its own schema, in the one test whose
// whole subject is a shape surviving a round trip.
function installFlight(actors) {
  return world.installUniverse({ runtime, actors }).flight;
}

function buildActor(actorID, role = "miner") {
  return world.actor(actorID, { role });
}

function oreEntry(typeID, quantity) {
  return { typeID, typeName: `type ${typeID}`, quantity, volume: 0.1 };
}

test("three miners with different holds get their own back, not an average", () => {
  const actors = [buildActor("a-1"), buildActor("a-2"), buildActor("a-3")];
  const flight = installFlight(actors);

  setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 900)]);
  setActorMiningHold(actors[1], [oreEntry(VELDSPAR, 100)]);
  setActorMiningHold(actors[2], []);

  const overrides = buildMiningCargoOverrides(flight);

  assert.deepEqual(
    overrides[0].map((entry) => entry.quantity),
    [900],
    "the first miner undocked with something other than its own 900 units",
  );
  assert.deepEqual(overrides[1].map((entry) => entry.quantity), [100]);
  assert.deepEqual(
    overrides[2],
    [],
    "a miner with nothing aboard must not inherit default cargo",
  );
});

// What a wing is cutting, for an observer, while the hold is still empty. A
// duty settles as one transaction at the end of its dwell, so for the whole
// time a wing reads as "at work" there is nothing in the hold to show -- the
// belt it chose is the only thing that can answer.
//
// The gates are what is worth pinning here: every one of them is a case where
// answering with a belt would be a claim about a trip that is not happening.
test("only a live duty on a chosen belt says what a wing is cutting", () => {
  const flight = installFlight([buildActor("c-1")]);

  flight.miningManifest = null;
  assert.deepEqual(listFlightDutyOre(flight), [],
    "a flight between trips has no belt to name");

  // Settled: the wing has a hold now, and the belt is last trip's fact.
  flight.miningManifest = { systemID: 30000142, beltID: 40000001, completedAtMs: 10 };
  assert.deepEqual(listFlightDutyOre(flight), [],
    "a settled duty went on claiming the wing was still cutting");

  // A manifest that never chose a belt cannot name rocks. Answering with the
  // system's whole composition would be a different and unasked question.
  flight.miningManifest = { systemID: 30000142, beltID: 0, completedAtMs: 0 };
  assert.deepEqual(listFlightDutyOre(flight), []);
  flight.miningManifest = { systemID: 0, beltID: 40000001, completedAtMs: 0 };
  assert.deepEqual(listFlightDutyOre(flight), []);
});

test("an expedition deposits surviving return cargo rather than its earlier site manifest", () => {
  let credited = 0;
  const expeditionRuntime = livingUniverseRuntime.createLivingUniverseRuntime({
    livingEconomyRuntime: { notifyMiningArrival(flight) {
      credited += flight.miningManifest.ore.reduce((sum, row) => sum + row.quantity, 0);
      return true;
    } },
  });
  const actors = [buildActor("lost-miner"), buildActor("survivor")];
  const { flight } = world.installUniverse({ runtime: expeditionRuntime, actors });
  expeditionRuntime.machines.setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 900)]);
  expeditionRuntime.machines.setActorMiningHold(actors[1], [oreEntry(VELDSPAR, 100)]);
  flight.miningManifest = { ore: [oreEntry(VELDSPAR, 1000)], completedAtMs: 10 };
  flight.lowsecExpedition = { ownerID: "return", status: "returning", typeID: VELDSPAR, homeStationID: 100 };
  flight.lastMissionJourney = { ownerID: "return", status: "returned", casualties: ["lost-miner"] };
  expeditionRuntime.expeditions.tick(20);
  expeditionRuntime.expeditions.tick(30);
  assert.equal(credited, 100);
  assert.equal(flight.lowsecExpedition.deliveredUnits, 100);
  assert.equal(expeditionRuntime.machines.sumFlightMiningHolds(flight).length, 0);
});

test("a hold crossing the boundary gains and loses nothing", () => {
  const actors = [buildActor("b-1"), buildActor("b-2")];
  const flight = installFlight(actors);

  setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 4_137), oreEntry(SCORDITE, 91)]);
  setActorMiningHold(actors[1], [oreEntry(SCORDITE, 12_004)]);
  const before = actors.map((actor) => getActorMiningHold(actor));
  const flightTotalBefore = sumFlightMiningHolds(flight);

  // Materialise: what each ship undocks carrying.
  const overrides = buildMiningCargoOverrides(flight);
  // Dematerialise: what comes off each ship goes back to the actor that flew it.
  overrides.forEach((cargo, index) => {
    setActorMiningHold(
      actors[index],
      (cargo || []).map((entry) => oreEntry(entry.typeID, entry.quantity)),
    );
  });

  assert.deepEqual(
    actors.map((actor) => getActorMiningHold(actor)),
    before,
    "a round trip changed a ship's hold",
  );
  assert.deepEqual(
    sumFlightMiningHolds(flight),
    flightTotalBefore,
    "the flight's total moved across a round trip",
  );
});

test("a flight persisted before per-ship holds keeps its ore", () => {
  const actors = [buildActor("c-1"), buildActor("c-2")];
  const flight = installFlight(actors);
  // The old shape: ore on the manifest, nothing on the actors.
  flight.miningManifest = {
    cycleID: "c:1",
    ore: [oreEntry(VELDSPAR, 1_001)],
    completedAtMs: 0,
    depositStatus: null,
  };

  ensureActorMiningHolds(flight);

  assert.equal(
    sumFlightMiningHolds(flight).find((entry) => entry.typeID === VELDSPAR).quantity,
    1_001,
    "the upgrade lost or invented ore that was already in flight",
  );
  assert.deepEqual(
    actors.map((actor) => getActorMiningHold(actor)[0].quantity),
    [501, 500],
    "the seeded split must account for the odd unit rather than dropping it",
  );
});

test("seeding runs once, so a hold is never re-seeded over real cargo", () => {
  const actors = [buildActor("d-1"), buildActor("d-2")];
  const flight = installFlight(actors);
  flight.miningManifest = { cycleID: "d:1", ore: [oreEntry(VELDSPAR, 800)] };

  ensureActorMiningHolds(flight);
  setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 5)]);
  ensureActorMiningHolds(flight);

  assert.equal(
    getActorMiningHold(actors[0])[0].quantity,
    5,
    "a second seeding pass overwrote a hold that had already diverged",
  );
});

test("the deposit empties the holds it took, so nothing is credited twice", () => {
  const actors = [buildActor("e-1"), buildActor("e-2")];
  const flight = installFlight(actors);
  setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 300)]);
  setActorMiningHold(actors[1], [oreEntry(VELDSPAR, 700)]);

  clearFlightMiningHolds(flight);

  assert.deepEqual(sumFlightMiningHolds(flight), []);
  assert.deepEqual(buildMiningCargoOverrides(flight), [[], []]);
});

test("a support hauler's cargo is its own, not shared out among the miners", () => {
  const actors = [buildActor("f-1"), buildActor("f-2", "mining_support")];
  const flight = installFlight(actors);

  setActorMiningHold(actors[0], [oreEntry(VELDSPAR, 40)]);
  setActorMiningHold(actors[1], [oreEntry(VELDSPAR, 60)]);

  const overrides = buildMiningCargoOverrides(flight);
  assert.equal(overrides[0][0].quantity, 40);
  assert.equal(
    overrides[1][0].quantity,
    60,
    "ore captured off a support ship was handed back to a miner instead",
  );
});
