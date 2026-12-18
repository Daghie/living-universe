"use strict";

// The runtime's side of the legacy conflict lane: which flights it offers as attackers,
// what picking a roaming raider does to its roam, and a threatened defender carrying on
// with its work. The engine's own rules are in livingConflictRuntime.test.js.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");

const GURISTAS = 500010;
const GALLENTE = 500004;
const SYSTEM_ID = 30_000_142;
// Maurasi and its authored belt, as livingUniverseMinerBeltSpread.test.js uses them.
const MAURASI = 30_000_140;
const MAURASI_BELT = 40_008_922;
const reference = require("./helpers/referenceData").linkWorldData();
const worldUnavailable = reference.available
  ? false
  : (reference.reason || "the static universe is not linked in");

test.after(async () => {
  // Drain the persistence worker before the isolated store's exit cleanup.
  const result = await require("../src/gameStore").shutdown("legacy-conflict-fixture-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

function gang(flightID, factionID, overrides = {}) {
  const pilot = world.actor(`${flightID}-pilot`, { role: "highsec_pirate", flightID });
  return {
    pilot,
    flight: world.flight(flightID, [pilot], { family: "pirate", homeFactionID: factionID, ...overrides }),
  };
}

// The adapters the real runtime hands its conflict engine, captured from one pass.
function captureAdapters(t, runtime) {
  let captured = null;
  const tick = t.mock.method(conflict, "tick", (state, now, adapters) => {
    captured = adapters;
    return { changed: false, active: 0 };
  });
  runtime.pass.dispatchConflict({ scenes: new Map() }, 1_000);
  tick.mock.restore();
  return captured;
}

test("the legacy lane offers only free pirate-faction raiders as attackers", t => {
  const runtime = createLivingUniverseRuntime();
  const rows = {
    idle: gang("idle", GURISTAS),
    empire: gang("empire", GALLENTE),
    journey: gang("journey", GURISTAS, { missionJourney: { ownerID: "job", kind: "pirate_hunt" } }),
    hunt: gang("hunt", GURISTAS, { huntLeaderID: "hunt" }),
    expedition: gang("expedition", GURISTAS, { lowsecExpedition: { status: "outbound" } }),
    doneExpedition: gang("doneExpedition", GURISTAS, { lowsecExpedition: { status: "complete" } }),
    roaming: gang("roaming", GURISTAS, { roamingGroupID: "roaming_roaming", roamingPhase: "dwelling" }),
    camping: gang("camping", GURISTAS, { roamingGroupID: "roaming_camping", roamingPhase: "camping" }),
    contact: gang("contact", GURISTAS, { roamingGroupID: "roaming_contact", roamingPhase: "transit" }),
    encounter: gang("encounter", GURISTAS, { encounterID: "LUC-1" }),
  };
  world.installUniverse({
    runtime,
    actors: Object.values(rows).map(row => row.pilot),
    flights: Object.values(rows).map(row => row.flight),
    pendingRoamingContacts: [{ candidateID: "c1", attackerFlightIDs: ["contact"], defenderFlightIDs: ["x"] }],
  });
  const { isLegacyAttacker } = captureAdapters(t, runtime);
  const offered = Object.keys(rows).filter(key => isLegacyAttacker(rows[key].flight));
  assert.deepEqual(offered, ["idle", "doneExpedition", "roaming"]);
});

// The travel itself, and the roam it parks and restores, are in livingConflictTravel.test.js
// against the same mover. Here: the runtime hands that mover to the engine, and the wings
// are sent to the belt the threatened miner is working.
test("the runtime flies the legacy lane's wings on the mission mover, to the miner's belt",
  { skip: worldUnavailable }, t => {
    const runtime = createLivingUniverseRuntime();
    const miner = world.actor("miner-pilot", { currentSystemID: MAURASI });
    const defender = world.flight("miner", [miner], {
      family: "miner", currentSystemID: MAURASI, miningManifest: { beltID: MAURASI_BELT },
    });
    const raider = gang("raider", GURISTAS, { currentSystemID: MAURASI });
    world.installUniverse({
      runtime, actors: [miner, raider.pilot], flights: [defender, raider.flight],
    });
    const adapters = captureAdapters(t, runtime);
    assert.equal(adapters.claimAttacker, undefined, "a picked raider's roam is no longer ended");
    assert.deepEqual(
      adapters.fightDestination({ targetSystemID: MAURASI, defenderFlightID: "miner" }),
      { systemID: MAURASI, anchorID: MAURASI_BELT },
    );
    const elsewhere = adapters.fightDestination({ targetSystemID: MAURASI, defenderFlightID: "gone" });
    assert.equal(elsewhere.systemID, MAURASI);
    assert.ok(elsewhere.anchorID > 0, "with no belt, the anchor a response would be sent to");
    // The mover's own refusals stand: this raider has no route to leave from.
    const refused = adapters.dispatchWing(raider.flight, {
      encounterID: "LUC-9", side: "attacker", destination: { systemID: MAURASI, anchorID: MAURASI_BELT },
    }, 2_000);
    assert.equal(refused.success, false);
    assert.equal(raider.flight.missionJourney, undefined);
  });

// Flights with no route take the ROUTE_NOT_FOUND branch of the flight tick, which lies
// just past the encounter hold: reaching it is reaching the flight's normal work, and
// the spawn it does when observed.
test("a threatened defender reaches its normal work while the attacker is held", () => {
  const runtime = createLivingUniverseRuntime();
  const miner = world.actor("miner-pilot", { currentSystemID: SYSTEM_ID });
  const raider = gang("raider", GURISTAS, { currentSystemID: SYSTEM_ID, encounterID: "LUC-1" });
  const defender = world.flight("miner", [miner], {
    currentSystemID: SYSTEM_ID, encounterID: "LUC-1", phase: "docked", nextTransitionAtMs: 0,
  });
  raider.flight.phase = "docked";
  raider.flight.nextTransitionAtMs = 0;
  const encounter = {
    encounterID: "LUC-1", phase: "staging", defendersKeepWorking: true,
    attackerFlightID: "raider", defenderFlightID: "miner",
    attackerFlightIDs: ["raider"], defenderFlightIDs: ["miner"], participantSnapshots: {},
  };
  world.installUniverse({
    runtime, actors: [miner, raider.pilot], flights: [defender, raider.flight],
    encounters: { "LUC-1": encounter },
  });
  const scene = { systemID: SYSTEM_ID, sceneKey: `solar-system:${SYSTEM_ID}`, sessions: new Map([[1, {}]]) };
  const space = { scenes: new Map([[scene.sceneKey, scene]]) };

  assert.notEqual(runtime.plan.resolveFlightAssignment(defender), "combat");
  runtime.machines.runScheduledFlights(space, 10_000);
  assert.equal(defender.lastError, "ROUTE_NOT_FOUND", "the defender's own work ran");
  assert.equal(raider.flight.lastError, undefined, "the attacker stayed held for the fight");

  encounter.phase = "active";
  delete defender.lastError;
  defender.nextTransitionAtMs = 0;
  runtime.machines.rebuildFlightSchedule(10_000);
  runtime.machines.runScheduledFlights(space, 20_000);
  assert.equal(defender.lastError, undefined, "once the fight is live the defender is held too");
  assert.equal(runtime.plan.resolveFlightAssignment(defender), "combat");
});
