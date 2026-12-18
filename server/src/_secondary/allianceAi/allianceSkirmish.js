"use strict";

// A raid wing and a defence wing, dropped on whichever grid you are sitting on
// and pointed at each other.
//
// This exists because watching the POC used to mean flying to Otosela, waiting
// for the brain to decide a raid was due, waiting out a 45 second transit and
// then hoping the fight happened where you were looking. Every visual defect
// found so far -- turrets that never drew, wingmen shooting each other -- was
// found by standing on the grid, so getting onto a grid with a fight on it has
// to be one button.
//
// It is deliberately outside the brain. These wings are not fleet records, so
// no cooldown, no cap, no replenishment and no ledger applies to them: they are
// two piles of hulls with the alliance's own team tags, doctrine and combat
// overrides, and they behave on grid exactly the way the brain's wings do
// because the same three calls configure them. What they do not do is affect
// the war -- the alliances go on raiding each other on their own schedule while
// you watch this.
//
// One skirmish at a time. Pressing the button again clears the last one first,
// because the alternative is finding out what forty battleships do to the tick.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const catalog = require(path.join(__dirname, "allianceCatalog"));
const combat = require(path.join(__dirname, "allianceCombat"));
const fleets = require(path.join(__dirname, "allianceFleets"));
const state = require(path.join(__dirname, "allianceState"));
const log = require(path.join(__dirname, "../../utils/logger"));

function getNpcService() {
  return engine.npcService;
}

const OPERATOR_KIND = "allianceAi";

// Half a doctrine wing a side by default; five against five is the same
// doctrine, the same balance and a result inside a couple of minutes, which
// is what a test button is for. LU-Monitor can ask for more (see
// docs/FLEET-SCALE.md for what a bigger grid costs).
const SKIRMISH_HULLS_PER_SIDE = 5;

// Where the two wings land relative to the observer. By default they start
// 10 km apart -- well inside the 180 km both sides will aggress at, close
// enough that the first volley goes out almost immediately, and far enough that
// neither wing spawns inside the other. The 12 km sideways offset puts the
// observer off the axis of the fight rather than in the middle of it.
//
// The gap is what LU-Monitor's "Sides apart" box sets, and it is the whole
// separation rather than the half-offset each wing gets. Bounded for the same
// reason the FC duel's is: inside half a kilometre the wings spawn on top of
// each other, past 200 km neither side ever sees the other.
const DEFAULT_SEPARATION_METERS = 10_000;
const MIN_SEPARATION_METERS = 500;
const MAX_SEPARATION_METERS = 200_000;
const OBSERVER_STANDOFF_METERS = 12_000;

// Each wing lands as one tight formation: every hull on a ring this far from
// its side's centre, so wingmen sit within a kilometre of each other instead
// of the engine's default 20 km scatter.
const WING_CLUSTER_RADIUS_METERS = 400;

// The last skirmish's hulls, so the next press can clean up after it.
let liveSkirmish = null;

function offsetFrom(position, alongX, alongZ) {
  return {
    x: (Number(position && position.x) || 0) + alongX,
    y: Number(position && position.y) || 0,
    z: (Number(position && position.z) || 0) + alongZ,
  };
}

// Explicit per-hull spawn positions: the first hull on the centre, the rest on
// a ring around it. Handing these to the engine as spawnStateOverrides bypasses
// its jitter-and-spacing placement entirely.
function clusterSpawnStates(center, count) {
  const states = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (2 * Math.PI * index) / Math.max(1, count - 1 || 1);
    const radius = index === 0 ? 0 : WING_CLUSTER_RADIUS_METERS;
    states.push({
      position: {
        x: center.x + Math.cos(angle) * radius,
        y: center.y,
        z: center.z + Math.sin(angle) * radius,
      },
    });
  }
  return states;
}

function spawnWing(alliance, role, systemID, position, hulls, shipClass) {
  const profileID = catalog.getSkirmishProfileID(alliance.definition, role, shipClass);
  if (!profileID) {
    return { success: false, errorMsg: `no ${role} profile for ${alliance.key}` };
  }

  // Same call, same overrides and same ownership as allianceFleets
  // .materializeCombatFleet -- a skirmish wing that spawned differently would
  // prove nothing about the wings the brain raises.
  const result = getNpcService().spawnNpcBatchInSystem(systemID, {
    profileID,
    amount: hulls,
    position,
    spawnStateOverrides: clusterSpawnStates(position, hulls),
    anchorName: `${alliance.definition.allianceTicker} ${role} skirmish`,
    transient: true,
    runtimeKind: "nativeCombat",
    operatorKind: OPERATOR_KIND,
    operatorID: `${alliance.key}:skirmish`,
    preferredTargetID: 0,
    corporationIDOverride: alliance.corporationID || 0,
    allianceIDOverride: alliance.allianceID || 0,
    warFactionIDOverride: 0,
    slimNameOverride: `${alliance.definition.allianceTicker} ${
      role === catalog.ROLE.RAID ? "Raider" : "Defender"
    }`,
  });
  if (!result || result.success !== true || !result.data) {
    return { success: false, errorMsg: (result && result.errorMsg) || "SPAWN_REFUSED" };
  }

  const entityIDs = Array.isArray(result.data.spawnedEntityIDs)
    ? result.data.spawnedEntityIDs.map((value) => Number(value) || 0).filter(Boolean)
    : fleets.extractSpawnedEntityIDs(result.data.spawned);
  if (entityIDs.length <= 0) {
    destroyHulls(fleets.extractSpawnedEntityIDs(result.data.spawned));
    return { success: false, errorMsg: "SPAWN_RETURNED_NO_ADDRESSABLE_HULLS" };
  }

  return { success: true, entityIDs };
}

function destroyHulls(entityIDs) {
  const npcService = getNpcService();
  let destroyed = 0;
  for (const entityID of entityIDs || []) {
    try {
      npcService.destroyNpcControllerByEntityID(entityID, {
        destructionReason: "skirmish-cleared",
      });
      destroyed += 1;
    } catch (_error) {
      // A hull we cannot address is one we cannot clean up. The scene will
      // outlive it either way.
    }
  }
  return destroyed;
}

/**
 * Remove the hulls the last skirmish spawned, if any are still around.
 *
 * Returns how many were cleared, so the caller can say so.
 */
function clearSkirmish() {
  if (!liveSkirmish) return 0;
  const cleared = destroyHulls([
    ...liveSkirmish.raid.entityIDs,
    ...liveSkirmish.defence.entityIDs,
  ]);
  liveSkirmish = null;
  return cleared;
}

function describeSkirmish() {
  if (!liveSkirmish) return null;
  return {
    systemID: liveSkirmish.systemID,
    separationMeters: liveSkirmish.separationMeters,
    startedAtMs: liveSkirmish.startedAtMs,
    raid: {
      allianceKey: liveSkirmish.raid.allianceKey,
      allianceName: liveSkirmish.raid.allianceName,
      hulls: liveSkirmish.raid.entityIDs.length,
    },
    defence: {
      allianceKey: liveSkirmish.defence.allianceKey,
      allianceName: liveSkirmish.defence.allianceName,
      hulls: liveSkirmish.defence.entityIDs.length,
    },
  };
}

/**
 * Put a raid wing and a defence wing on one grid and start the fight.
 *
 * `runtimeState` is the POC's own state, and it is optional. When the war is
 * running it is where the two alliances' real corporation and alliance IDs
 * live, so the hulls are owned by the same registry records the brain's fleets
 * are and read as the alliances on the overview. With the war stopped the two
 * sides come straight out of the catalog and are unowned, which changes nothing
 * about the fight: the doctrine, the team tags and the three configuring calls
 * are the same either way. See `allianceState.listStagingSides`.
 */
function spawnSkirmish(runtimeState = null, options = {}) {
  const systemID = Number(options.systemID) || 0;
  const position = options.position;
  if (!systemID || !position) {
    return { success: false, errorMsg: "a systemID and a position are required" };
  }

  const alliances = state.listStagingSides(runtimeState);
  // Whoever is not raiding is defending. Which alliance takes which role is
  // arbitrary for a test fight; what matters is that the two sides are
  // different alliances, because that is what `tagCombatTeam` keys on.
  const [raidAlliance, defenceAlliance] = alliances;

  const hulls = Math.max(1, Number(options.hullsPerSide) || SKIRMISH_HULLS_PER_SIDE);
  const shipClass = catalog.normalizeShipClass(options.shipClass);
  // Clamped here rather than at the panel: the route is reachable without the
  // panel in front of it.
  const separationMeters = Math.round(Math.max(
    MIN_SEPARATION_METERS,
    Math.min(
      MAX_SEPARATION_METERS,
      Number(options.separationMeters) || DEFAULT_SEPARATION_METERS,
    ),
  ));
  const sideOffsetMeters = separationMeters / 2;

  const cleared = clearSkirmish();

  const raid = spawnWing(
    raidAlliance,
    catalog.ROLE.RAID,
    systemID,
    offsetFrom(position, -sideOffsetMeters, OBSERVER_STANDOFF_METERS),
    hulls,
    shipClass,
  );
  if (!raid.success) {
    return { success: false, errorMsg: `raid wing: ${raid.errorMsg}`, cleared };
  }

  const defence = spawnWing(
    defenceAlliance,
    catalog.ROLE.DEFENCE,
    systemID,
    offsetFrom(position, sideOffsetMeters, OBSERVER_STANDOFF_METERS),
    hulls,
    shipClass,
  );
  if (!defence.success) {
    // Half a skirmish is worse than none: the raid wing would sit on the
    // observer's grid with nothing to shoot and nothing tracking it.
    destroyHulls(raid.entityIDs);
    return { success: false, errorMsg: `defence wing: ${defence.errorMsg}`, cleared };
  }

  const raidFleet = {
    fleetID: `${raidAlliance.key}:skirmish:raid`,
    allianceKey: raidAlliance.key,
    role: catalog.ROLE.RAID,
    entityIDs: raid.entityIDs,
    materialized: true,
  };
  const defenceFleet = {
    fleetID: `${defenceAlliance.key}:skirmish:defence`,
    allianceKey: defenceAlliance.key,
    role: catalog.ROLE.DEFENCE,
    entityIDs: defence.entityIDs,
    materialized: true,
  };

  // Both directions. engageFleet only points the attacker at the defender, so
  // calling it once leaves one wing waiting for autoAggro to notice; calling it
  // both ways is what makes the first volley go out on the same tick.
  const engagedRaid = combat.engageFleet(raidFleet, defenceFleet);
  const engagedDefence = combat.engageFleet(defenceFleet, raidFleet);

  liveSkirmish = {
    systemID,
    separationMeters,
    startedAtMs: Date.now(),
    raid: {
      allianceKey: raidAlliance.key,
      allianceName: raidAlliance.definition.allianceName,
      entityIDs: raid.entityIDs,
    },
    defence: {
      allianceKey: defenceAlliance.key,
      allianceName: defenceAlliance.definition.allianceName,
      entityIDs: defence.entityIDs,
    },
  };

  log.info(
    `[AllianceAI] skirmish in ${systemID}: ` +
    `${raidAlliance.definition.allianceTicker} raid ${raid.entityIDs.length} vs ` +
    `${defenceAlliance.definition.allianceTicker} defence ${defence.entityIDs.length}` +
    `, ${Math.round(separationMeters / 100) / 10} km apart` +
    (cleared > 0 ? ` (cleared ${cleared} from the last one)` : ""),
  );

  return {
    success: true,
    cleared,
    hullsPerSide: hulls,
    shipClass,
    separationMeters,
    engaged: engagedRaid + engagedDefence,
    skirmish: describeSkirmish(),
  };
}

module.exports = {
  SKIRMISH_HULLS_PER_SIDE,
  DEFAULT_SEPARATION_METERS,
  MIN_SEPARATION_METERS,
  MAX_SEPARATION_METERS,
  spawnSkirmish,
  clearSkirmish,
  describeSkirmish,
  __testing: {
    offsetFrom,
    reset() {
      liveSkirmish = null;
    },
  },
};
