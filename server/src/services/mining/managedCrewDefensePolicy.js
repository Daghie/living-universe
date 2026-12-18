"use strict";

// Whether a managed industrial crew fights an NPC, and with how many drones.
//
// This is the decision only -- state in, adapters in, a verdict out. It requires no config, no
// NPC engine, no world data and no database, which is the point: the script that covers this
// decision (server/scripts/verifyManagedIndustrialCrewDefense.js) reaches miningNpcOperations
// and therefore the gameStore, so it cannot run at all while a game server holds the world
// owner lease. On a machine where the server is usually up, that is a defense rule nothing
// executes. server/tests/managedCrewDefensePolicy.test.js runs it in the fast lane instead.
//
// miningNpcOperations.js owns the gathering: it resolves the controller, the item types, the
// co-located fleets and their drone doctrines, then calls assessManagedCrewDefense. The
// adapters are lazy on purpose -- this runs inside the 100 ms tick for every threat in range,
// and the original bailed out before paying for the module sweep or the hull attributes.
//
// Shape after livingRoamingKernel.js, which is the reference design for this.

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toFiniteNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

// Hulls a crew's light drones can reasonably kill without losses.
const ENGAGEABLE_SIZE_CLASSES = Object.freeze(["frigate", "destroyer"]);

const HULL_SIZE_CLASSES = Object.freeze([
  "frigate",
  "destroyer",
  "cruiser",
  "battlecruiser",
  "battleship",
  "capital",
]);

// Named variants carry officer/deadspace loadouts that are nothing like their hull class, so
// the size check alone would wave them through.
const REJECTED_NAME_PATTERN =
  /\b(?:dread|elite|commander|officer|overseer|deadspace|capital|battleship|battlecruiser|cruiser)\b/i;

// Anything that can hold a crew in place or shut its drones down. A frigate that cannot be
// disengaged from is not a zero-loss fight whatever the numbers say.
const HOSTILE_UTILITY_GROUP_IDS = Object.freeze(new Set([
  52, // Warp scramblers/disruptors.
  65, // Stasis webifiers.
  68, // Energy vampires.
  71, // Energy neutralizers.
  201, // ECM.
  379, // Target painters.
]));

// Hull class from what the item type says, falling back to physical size. The group name is
// authoritative; radius is how an entity with no resolvable type still gets classified.
function classifyHullSize({ groupName, radius } = {}) {
  const normalized = String(groupName || "").toLowerCase();
  for (const sizeClass of HULL_SIZE_CLASSES) {
    if (normalized.includes(sizeClass)) return sizeClass;
  }
  const meters = Math.max(0, toFiniteNumber(radius, 0));
  if (meters <= 0) return "unknown";
  if (meters <= 60) return "frigate";
  if (meters <= 100) return "destroyer";
  if (meters <= 250) return "cruiser";
  if (meters <= 400) return "battlecruiser";
  if (meters <= 800) return "battleship";
  return "unknown";
}

function getEntityCombatHealthSnapshot(entity) {
  const condition =
    entity && entity.conditionState && typeof entity.conditionState === "object"
      ? entity.conditionState
      : {};
  return {
    shieldRatio: Math.max(0, Math.min(1, toFiniteNumber(condition.shieldCharge, 1))),
    armorDamageRatio: Math.max(0, Math.min(1, toFiniteNumber(condition.armorDamage, 0))),
    structureDamageRatio: Math.max(0, Math.min(1, toFiniteNumber(condition.damage, 0))),
  };
}

function isPristine(health) {
  return (
    health.shieldRatio >= 0.99 &&
    health.armorDamageRatio <= 0 &&
    health.structureDamageRatio <= 0
  );
}

// The first authored flight rated for this target. An empty targetSizeClasses means "anything".
function selectManagedDefenseFlight(defenseFlights, targetSizeClass) {
  return (Array.isArray(defenseFlights) ? defenseFlights : []).find((flight) => {
    const droneTypeID = toInt(flight && (flight.droneTypeID ?? flight.typeID), 0);
    const launchCount = Math.max(
      0,
      toInt(flight && (flight.launchCount ?? flight.quantity), 0),
    );
    const targetSizeClasses = Array.isArray(flight && flight.targetSizeClasses)
      ? flight.targetSizeClasses.map((entry) => String(entry || "").trim().toLowerCase())
      : [];
    return (
      droneTypeID > 0 &&
      launchCount > 0 &&
      (targetSizeClasses.length <= 0 || targetSizeClasses.includes(targetSizeClass))
    );
  }) || null;
}

// Bounty is the cheap proxy for how hard a rat hits; hit points are the honest one. Take
// whichever is worse, and never zero.
function getThreatPower(bounty, hitPoints = {}) {
  return Math.max(
    1,
    Math.max(0, toFiniteNumber(bounty, 0)) / 5_000,
    (
      Math.max(0, toFiniteNumber(hitPoints.shieldCapacity, 0)) +
      Math.max(0, toFiniteNumber(hitPoints.armorHP, 0)) +
      Math.max(0, toFiniteNumber(hitPoints.structureHP, 0))
    ) / 2_000,
  );
}

function refuse(reason, extra = {}) {
  return { engage: false, reason, ...extra };
}

// input:
//   enabled                      the miningNpcManagedDefenseEnabled gate
//   maximumActiveDronesPerFleet  drone slots one fleet may commit
//   threat.known                 a scene, a fleet, and an NPC the engine owns
//   threat.trustedDefinition     a controller with a definition, and not a capital
//   threat.sizeClass             from classifyHullSize
//   threat.name                  every name the threat answers to, joined
//   threat.bounty
//
// adapters (all lazy, called at most once, in the order the checks need them):
//   hasHostileUtility()          does the threat fit scramblers/webs/neuts/ECM
//   listParticipatingFleets()    [{ record, doctrine }] -- every crew that would join in
//   listFleetMembers(record)     [{ entity, droneDoctrine }] for one fleet
//   flightPower(flight)          bandwidth-weighted strength of one staged flight
//   threatHitPoints()            { shieldCapacity, armorHP, structureHP }
function assessManagedCrewDefense(input = {}, adapters = {}) {
  if (input.enabled !== true) return refuse("DEFENSE_DISABLED");

  const threat = input.threat || {};
  if (threat.known !== true) return refuse("THREAT_NOT_KNOWN_NPC");
  if (threat.trustedDefinition !== true) return refuse("THREAT_DEFINITION_UNTRUSTED");

  const targetSizeClass = String(threat.sizeClass || "unknown");
  if (!ENGAGEABLE_SIZE_CLASSES.includes(targetSizeClass)) {
    return refuse("THREAT_HULL_TOO_LARGE", { targetSizeClass });
  }
  if (REJECTED_NAME_PATTERN.test(String(threat.name || ""))) {
    return refuse("THREAT_VARIANT_REJECTED", { targetSizeClass });
  }

  const participating = adapters.listParticipatingFleets();
  const bounty = Math.max(0, toFiniteNumber(threat.bounty, 0));
  const maximumBounty = Math.max(
    ...participating.map((fleet) => toFiniteNumber(fleet.doctrine.maximumThreatBountyISK, 0)),
  );
  if (bounty <= 0 || bounty > maximumBounty) {
    return refuse("THREAT_BOUNTY_OUT_OF_POLICY", { targetSizeClass, bounty, maximumBounty });
  }

  if (adapters.hasHostileUtility() === true) {
    return refuse("THREAT_HAS_CONTROL_MODULES", { targetSizeClass });
  }

  const defensePlans = [];
  let defensePower = 0;
  let plannedDroneCount = 0;
  const maximumActiveDronesPerFleet = Math.max(0, toInt(input.maximumActiveDronesPerFleet, 0));
  for (const fleet of participating) {
    let remainingDroneSlots = maximumActiveDronesPerFleet;
    for (const member of adapters.listFleetMembers(fleet.record)) {
      // A crew that is already taking damage does not start a second fight. One damaged hull
      // anywhere in the group calls the whole engagement off, not just that ship.
      if (!isPristine(getEntityCombatHealthSnapshot(member.entity))) {
        return refuse("CREW_NOT_PRISTINE", { targetSizeClass });
      }
      const doctrine = member.droneDoctrine || {};
      const selectedFlight = selectManagedDefenseFlight(doctrine.defenseFlights, targetSizeClass);
      const bayEntries = Array.isArray(doctrine.bayEntries) ? doctrine.bayEntries : [];
      if (!selectedFlight || bayEntries.length <= 0) continue;
      const authoredLaunchCount = Math.max(
        0,
        toInt(selectedFlight.launchCount ?? selectedFlight.quantity, 0),
      );
      const stagedLaunchCount = Math.min(authoredLaunchCount, remainingDroneSlots);
      if (stagedLaunchCount <= 0) break;
      const stagedFlight = { ...selectedFlight, launchCount: stagedLaunchCount };
      const flightPower = adapters.flightPower(stagedFlight);
      if (flightPower <= 0) continue;
      defensePlans.push({
        fleetRecord: fleet.record,
        controllerEntity: member.entity,
        bayEntries,
        selectedFlight: stagedFlight,
        flightPower,
      });
      defensePower += flightPower;
      plannedDroneCount += stagedLaunchCount;
      remainingDroneSlots -= stagedLaunchCount;
    }
  }
  if (defensePlans.length <= 0) {
    return refuse("NO_LEGAL_DEFENSE_FLIGHT", { targetSizeClass });
  }

  const threatPower = getThreatPower(bounty, adapters.threatHitPoints());
  const requiredOvermatch = Math.max(
    ...participating.map((fleet) => toFiniteNumber(fleet.doctrine.requiredCrewOvermatch, 0)),
  );
  if (defensePower < threatPower * requiredOvermatch) {
    return refuse("INSUFFICIENT_ZERO_LOSS_MARGIN", {
      targetSizeClass,
      defensePower,
      threatPower,
      requiredOvermatch,
    });
  }
  return {
    engage: true,
    reason: "KNOWN_NPC_OVERMATCH",
    targetSizeClass,
    bounty,
    defensePower,
    threatPower,
    requiredOvermatch,
    plannedDroneCount,
    defensePlans,
    participatingFleets: participating.map((fleet) => fleet.record),
  };
}

module.exports = {
  ENGAGEABLE_SIZE_CLASSES,
  HOSTILE_UTILITY_GROUP_IDS,
  REJECTED_NAME_PATTERN,
  assessManagedCrewDefense,
  classifyHullSize,
  getEntityCombatHealthSnapshot,
  getThreatPower,
  selectManagedDefenseFlight,
};
