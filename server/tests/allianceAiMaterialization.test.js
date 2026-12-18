"use strict";

// Regression tests for the respawn loop.
//
// The first time the POC ran on a real grid it put roughly ninety Serpentis
// battleships around a Fortizar and made mining wings blink in and out once a
// tick. One cause, two spellings: the spawn results were read with field
// names that do not exist, so `entityIDs` came back empty, the fleet never
// counted as materialized, and the presence pass spawned it again five
// seconds later -- while the despawn path, which begins `if (!materialized)
// return`, never cleaned up the batch before it.
//
// Reading a field wrongly is silent, so these tests pin the shapes the two
// spawn calls actually answer with, and pin the backoff that stops any future
// version of the same mistake from filling a grid.

// Must precede anything that reaches space/runtime.js: requiring it constructs
// the world and starts the 100 ms tick unless this is 0. SKIP_NPC_STARTUP keeps
// the world's own rats out of the hull counts below.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const modulePath = (name) =>
  path.join(repoRoot, "server/src/_secondary/allianceAi", name);

const state = require(modulePath("allianceState"));
const fleets = require(modulePath("allianceFleets"));
const catalog = require(modulePath("allianceCatalog"));

function newFleet(overrides = {}) {
  return state.createFleetRecord({
    fleetID: "kaalakiota_compact-0001",
    allianceKey: "kaalakiota_compact",
    role: "defence",
    systemID: 30000196,
    nowMs: 1_000_000,
    ...overrides,
  });
}

test("hull IDs are read from the shape nativeNpcService actually answers", () => {
  // One entry per hull, exactly as spawnNativeDefinitionsInContext builds it.
  const spawned = [
    { entity: { itemID: 9_000_001 }, controller: {}, entityRecord: { itemID: 9_000_001 } },
    { entity: { itemID: 9_000_002 }, controller: {}, entityRecord: { itemID: 9_000_002 } },
    { entity: { itemID: 9_000_003 }, controller: {}, entityRecord: { itemID: 9_000_003 } },
  ];
  assert.deepEqual(
    fleets.extractSpawnedEntityIDs(spawned),
    [9_000_001, 9_000_002, 9_000_003],
  );
});

test("a hull whose entity is missing still yields its ID from the record", () => {
  // A virtualized spawn (materializeRuntime: false) has no runtime ball, so the
  // ID has to come off the store record -- where the key is `entityID`. The
  // fallback used to read `entityRecord.itemID`, which nothing answers, so a
  // virtualized batch produced the same silent empty list as the original bug.
  const spawned = [{ entity: null, entityRecord: { entityID: 9_000_004 } }];
  assert.deepEqual(fleets.extractSpawnedEntityIDs(spawned), [9_000_004]);
});

test("the shape that caused the bug yields nothing, rather than a wrong ID", () => {
  // `itemID` at the top level is what the original code looked for. Nothing
  // answers that shape, which is precisely why it failed silently.
  assert.deepEqual(fleets.extractSpawnedEntityIDs([{ itemID: 1 }, { itemID: 2 }]), []);
  assert.deepEqual(fleets.extractSpawnedEntityIDs([]), []);
  assert.deepEqual(fleets.extractSpawnedEntityIDs(undefined), []);
});

test("a failed materialization backs off instead of retrying every tick", () => {
  const fleet = newFleet();
  const nowMs = 1_000_000;

  assert.equal(fleet.materializeRetryAtMs, 0, "a fresh fleet may try immediately");

  fleets.failMaterialization(fleet, nowMs, "SPAWN_REFUSED");
  assert.equal(fleet.materialized, false);
  assert.deepEqual(fleet.entityIDs, []);
  assert.equal(fleet.materializeFailures, 1);
  assert.ok(
    fleet.materializeRetryAtMs >= nowMs + fleets.MATERIALIZE_BACKOFF_MS,
    "the next attempt must be held off",
  );
});

test("repeated failures back off further, and are capped", () => {
  const fleet = newFleet();
  let nowMs = 1_000_000;
  let previousGap = 0;

  for (let attempt = 1; attempt <= 6; attempt += 1) {
    fleets.failMaterialization(fleet, nowMs, "SPAWN_REFUSED");
    const gap = fleet.materializeRetryAtMs - nowMs;
    assert.ok(gap >= previousGap, "each failure waits at least as long as the last");
    assert.ok(gap <= 300_000, "the wait is capped so a fleet can still recover");
    previousGap = gap;
    nowMs += gap;
  }
  assert.equal(fleet.materializeFailures, 6);
});

test("materializeFleet refuses while a backoff is running", () => {
  const fleet = newFleet();
  const nowMs = 1_000_000;
  fleets.failMaterialization(fleet, nowMs, "SPAWN_REFUSED");

  // No stubbing needed: a refusal on the backoff check returns before
  // anything touches the scene or the NPC service.
  const alliance = { key: "kaalakiota_compact", definition: { allianceTicker: "OTSC" } };
  assert.equal(
    fleets.materializeFleet(alliance, fleet, nowMs + 1_000),
    false,
    "a fleet inside its backoff must not spawn again",
  );
});

test("a fleet already carrying hulls is never materialized twice", () => {
  const fleet = newFleet();
  fleet.materialized = true;
  fleet.entityIDs = [9_000_001];
  const alliance = { key: "kaalakiota_compact", definition: { allianceTicker: "OTSC" } };
  assert.equal(fleets.materializeFleet(alliance, fleet, 2_000_000), false);
  assert.deepEqual(fleet.entityIDs, [9_000_001], "its hulls are left alone");
});

test("a fleet in transit has nothing to stand on and does not spawn", () => {
  const fleet = newFleet({ state: state.FLEET_STATE.TRANSITING });
  const alliance = { key: "kaalakiota_compact", definition: { allianceTicker: "OTSC" } };
  assert.equal(fleets.materializeFleet(alliance, fleet, 2_000_000), false);
});

test("a fleet record starts with the fields the backoff needs", () => {
  const fleet = newFleet();
  // These used to be created ad hoc on first failure, which made the backoff
  // depend on whichever path happened to run first.
  assert.equal(fleet.materializeFailures, 0);
  assert.equal(fleet.materializeRetryAtMs, 0);
  assert.equal(fleet.lastMaterializedAtMs, 0);
  assert.equal(fleet.miningFleetID, 0);
});

// ---------------------------------------------------------------------------
// On grid: the same paths, with hulls that exist
// ---------------------------------------------------------------------------
//
// Everything above is the pure half, and passing it is what the POC had when it
// shipped three defects to a player: a respawn loop, raid fleets idling on
// default aggression settings, and hulls owned by Serpentis. All three needed a
// hull to exist before they were visible, and every verification path built for
// the POC ran unobserved, where nothing materializes -- verifySimulation runs
// ten simulated minutes and passes without a single hull.
//
// So this half builds a real scene out of the generated world, injects a session
// so the system reads as observed, and runs materializeFleet for real. It costs
// about two seconds and it is the only thing here that would have caught any of
// the three.
//
// Skips rather than fails without a generated world (`SetupEveJS.bat`), because
// a bare checkout has no universe to build a scene from.
const world = require("./helpers/referenceData").linkWorldData();
const skipWorld = world.available ? false : world.reason;

const OTOSELA = 30000196;

let bootedScene = null;
function scene() {
  if (!bootedScene) {
    const runtime = require(path.join(repoRoot, "server/src/space/runtime"));
    bootedScene = runtime.ensureScene(OTOSELA);
  }
  return bootedScene;
}

function npcService() {
  return require(path.join(repoRoot, "server/src/space/npc/npcService"));
}

// An alliance as allianceHome would have built it, minus the registry write:
// materialization only reads these four fields.
function onGridAlliance(index = 0) {
  return {
    key: catalog.ALLIANCES[index].key,
    definition: catalog.ALLIANCES[index],
    corporationID: 98_000_001 + index,
    allianceID: 99_000_001 + index,
    // No seeded Fortizar, so getFortizarPosition falls back to the catalog
    // offset. Where the hulls sit is not what these cases are about.
    fortizarStructureID: 0,
  };
}

// The presence pass keys off scene.sessions.size, because the extension host's
// space.scene.observed point is declared and never fired. One entry is enough:
// nothing here reads the session.
function withObserver(fn) {
  const key = `test-observer-${Math.random().toString(36).slice(2)}`;
  scene().sessions.set(key, { test: true });
  try {
    return fn();
  } finally {
    scene().sessions.delete(key);
  }
}

test("a combat fleet materializes into real hulls owned by its alliance", { skip: skipWorld }, () => {
  const alliance = onGridAlliance();
  const fleet = newFleet({ fleetID: "ongrid-defence", role: catalog.ROLE.DEFENCE, systemID: OTOSELA });

  withObserver(() => {
    assert.equal(
      fleets.isSystemObserved(OTOSELA),
      true,
      "the injected session must make the system read as observed",
    );
    assert.equal(
      fleets.materializeFleet(alliance, fleet, 1_000_000),
      true,
      "a defence fleet in an observed system must materialize",
    );
  });

  // The defect this pins: entityIDs came back empty because the spawn result
  // was read with field names that do not exist, and an empty array is
  // indistinguishable from a refused spawn.
  assert.equal(
    fleet.entityIDs.length,
    catalog.getFleetSize(catalog.ROLE.DEFENCE),
    "every hull the catalog asked for must be addressable",
  );
  assert.equal(fleet.materialized, true);

  for (const entityID of fleet.entityIDs) {
    const entity = scene().getEntityByID(entityID);
    assert.ok(entity, `hull ${entityID} is not on the scene it reported spawning into`);

    // The identity overrides. Without them every hull is the profile's own
    // pirate corporation with a bounty on it, which is what shipped.
    assert.equal(
      entity.corporationID,
      alliance.corporationID,
      "corporationIDOverride did not reach the hull",
    );
    assert.equal(
      entity.allianceID,
      alliance.allianceID,
      "allianceIDOverride did not reach the hull",
    );
    assert.equal(entity.warFactionID, 0, "the hull still reads as a faction pirate");
    assert.ok(
      String(entity.slimName || "").startsWith(alliance.definition.allianceTicker),
      `slimNameOverride did not reach the hull: ${entity.slimName}`,
    );

    // Not an override that exists. Native spawns are unpiloted by
    // construction; if this ever comes back non-zero, nativeNpcService gained
    // a pilot path and docs/AGENT-LAYER.md's scorecard row is stale.
    assert.equal(entity.pilotCharacterID, 0, "a native spawn cannot carry a pilot");
  }
});

test("behaviour overrides reach every controller, not just the first", { skip: skipWorld }, () => {
  const alliance = onGridAlliance();
  const fleet = newFleet({ fleetID: "ongrid-raid", role: catalog.ROLE.RAID, systemID: OTOSELA });

  withObserver(() => {
    assert.equal(fleets.materializeFleet(alliance, fleet, 2_000_000), true);
  });
  assert.equal(fleet.entityIDs.length, catalog.getFleetSize(catalog.ROLE.RAID));

  // A raid fleet that lands before its prey used to sit on the belt with the
  // spawn's own defaults -- aggressionRangeMeters 90000 and no permission to
  // shoot another NPC -- and the engagement log called it
  // `decision=idle reason=no_candidate gate=friendly`. These two are what turn
  // that into a fight, and nothing else in the tree sets them by default.
  for (const entityID of fleet.entityIDs) {
    const controller = npcService().getControllerByEntityID(entityID);
    assert.ok(controller, `hull ${entityID} has no controller`);
    const overrides = controller.behaviorOverrides || {};
    assert.equal(overrides.allowFriendlyNpcTargets, true, "the hull will not shoot another NPC");
    assert.equal(overrides.autoAggro, true);
    assert.equal(overrides.autoActivateWeapons, true);
    assert.equal(
      overrides.returnToHomeWhenIdle,
      false,
      "a fleet that wanders home is a fleet the brain has lost",
    );
    assert.ok(
      Number(overrides.aggressionRangeMeters) > 90_000,
      `aggression range is still the spawn default: ${overrides.aggressionRangeMeters}`,
    );
  }
});

// The bug this pins put a raider on the killmail of the raid it was flying in.
//
// NPC-versus-NPC fire is a mutual handshake keyed on `operatorKind`, and both
// alliances are one operator, so making a raid able to shoot the enemy made it
// able to shoot itself: with `autoAggro` and `targetPreference: "nearestNpc"`,
// the nearest NPC to a raider between two brain ticks is another raider. Four
// minutes on the live home scenes produced exactly one loss and it was
// own-fleet fire.
test("a hull will not shoot its own alliance, and will shoot the other one", { skip: skipWorld }, () => {
  const behaviorLoop = require(path.join(repoRoot, "server/src/space/npc/npcBehaviorLoop"));
  const { isFriendlyCombatTarget } = behaviorLoop.__testing;

  const mine = onGridAlliance(0);
  const theirs = onGridAlliance(1);
  const ourRaid = newFleet({
    fleetID: "team-raid",
    allianceKey: mine.key,
    role: catalog.ROLE.RAID,
    systemID: OTOSELA,
  });
  const theirDefence = newFleet({
    fleetID: "team-defence",
    allianceKey: theirs.key,
    role: catalog.ROLE.DEFENCE,
    systemID: OTOSELA,
  });

  withObserver(() => {
    assert.equal(fleets.materializeFleet(mine, ourRaid, 5_000_000), true);
    assert.equal(fleets.materializeFleet(theirs, theirDefence, 5_000_000), true);
  });

  for (const entityID of ourRaid.entityIDs) {
    const controller = npcService().getControllerByEntityID(entityID);
    assert.equal(
      controller.combatTeamID,
      mine.key,
      "a hull that carries no team rejoins the free-for-all",
    );
  }

  const [first, second] = ourRaid.entityIDs.map((id) => scene().getEntityByID(id));
  assert.ok(first && second, "a raid needs at least two hulls to shoot the wrong one");
  assert.equal(
    isFriendlyCombatTarget(first, second),
    true,
    "a raider read its own wingman as a target",
  );

  const enemyHull = scene().getEntityByID(theirDefence.entityIDs[0]);
  for (const entityID of [...ourRaid.entityIDs, ...theirDefence.entityIDs]) {
    const controller = npcService().getControllerByEntityID(entityID);
    controller.behaviorOverrides.allowFriendlyNpcTargets = false;
    controller.operatorKind = "";
  }
  assert.equal(
    isFriendlyCombatTarget(first, enemyHull),
    false,
    "declared enemies remain shootable without the legacy operator handshake",
  );

  // Twenty battleships is the heaviest thing this file spawns; the cases below
  // count hulls on the same scene.
  fleets.dematerializeFleet(mine, ourRaid);
  fleets.dematerializeFleet(theirs, theirDefence);
});

test("a mining fleet materializes and reports its managed fleet ID", { skip: skipWorld }, () => {
  const worldData = require(path.join(repoRoot, "server/src/space/worldData"));
  const belts = worldData.getAsteroidBeltsForSystem(OTOSELA) || [];
  assert.ok(belts.length > 0, "Otosela has no belts -- the world data did not link");

  const alliance = onGridAlliance();
  const fleet = newFleet({
    fleetID: "ongrid-mining",
    role: catalog.ROLE.MINING,
    systemID: OTOSELA,
    targetBeltID: belts[0].itemID,
  });

  withObserver(() => {
    assert.equal(fleets.materializeFleet(alliance, fleet, 3_000_000), true);
  });

  // The other half of the shape bug: spawnManagedMiningFleet answers
  // { fleetRecord, entityIDs }, and the fleet's own ID is on the record rather
  // than beside it. Reading `fleetID` from the top level yields undefined,
  // which fails the `!fleet.miningFleetID` guard and rolls the wing straight
  // back -- silently.
  assert.ok(fleet.miningFleetID > 0, "the managed fleet ID did not come back");
  assert.equal(
    fleet.entityIDs.length,
    catalog.MINING_FLEET_MINERS + catalog.MINING_FLEET_HAULERS,
    "miners plus haulers must all be addressable",
  );
  for (const entityID of fleet.entityIDs) {
    assert.ok(scene().getEntityByID(entityID), `mining hull ${entityID} is not on the scene`);
  }

  // The wing has to be reachable through the operator identity the POC spawned
  // it under, or holdMiningGround cannot correct a retreat.
  const mining = require(path.join(repoRoot, "server/src/services/mining/miningNpcOperations"));
  const record = mining.getManagedMiningFleet(fleet.miningFleetID, {
    operatorKind: fleets.OPERATOR_KIND,
    operatorID: `${alliance.key}:${fleet.fleetID}`,
  });
  assert.ok(record, "the wing cannot be found under the operator that spawned it");
});

test("the presence pass does not spawn a fleet it already materialized", { skip: skipWorld }, () => {
  // The runaway itself: syncPresence spawned every five seconds because the
  // fleet never counted as materialized, and the despawn path opens with
  // `if (!materialized) return`, so nothing cleaned up behind it. Ninety
  // Serpentis battleships around a Fortizar.
  const alliance = onGridAlliance();
  const allianceState = { alliances: new Map([[alliance.key, alliance]]) };
  alliance.fleets = new Map();
  alliance.stats = { hullsLost: 0 };

  const fleet = newFleet({ fleetID: "ongrid-presence", role: catalog.ROLE.DEFENCE, systemID: OTOSELA });
  alliance.fleets.set(fleet.fleetID, fleet);

  withObserver(() => {
    const first = fleets.syncPresence(allianceState, 4_000_000);
    assert.equal(first.materialized, 1, "the first pass must bring the fleet on grid");
    const hulls = [...fleet.entityIDs];
    assert.ok(hulls.length > 0);

    const second = fleets.syncPresence(allianceState, 4_005_000);
    assert.equal(second.materialized, 0, "the second pass must not spawn the fleet again");
    assert.deepEqual(fleet.entityIDs, hulls, "its hulls must be the same hulls");
  });

  // And the last observer leaving takes them away again, which is the half the
  // `if (!materialized) return` guard used to skip.
  const hulls = [...fleet.entityIDs];
  const away = fleets.syncPresence(allianceState, 4_010_000);
  assert.equal(away.dematerialized, 1, "an unobserved fleet must give its hulls back");
  assert.equal(fleet.materialized, false);
  assert.deepEqual(fleet.entityIDs, []);
  for (const entityID of hulls) {
    assert.equal(
      scene().getEntityByID(entityID),
      null,
      `hull ${entityID} is still on grid after the fleet dematerialized`,
    );
  }
});
