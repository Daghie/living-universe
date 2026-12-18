"use strict";

const path = require("path");

const { PIRATE_FACTION_BY_FACTION_ID } = require(path.join(__dirname, "./pirateFactionPolicy"));

// The roles a pirate will break off to attack: a crew working a belt, which
// cannot leave and cannot shoot back without launching for it.
//
// Deliberately not every unarmed role. Haulers, shuttles and ambient traffic
// stay out, because pirates preying on them is a roaming-piracy decision with
// its own policy rather than a consequence of sharing a grid -- see the
// `npcCombatTargetAdmission` case that pins a passing hauler as safe.
//
// `industrial` is not a taxonomy role. Managed crews default their members to
// it, and a crew that never received an explicit role still has to read as prey.
const PREY_NPC_ROLES = new Set([
  "miner",
  "mining_support",
  "industrial",
]);

const BELT_RAT_OPERATOR_KIND = "asteroidBeltRat";

function toInt(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
}

function normalizeRole(entity) {
  return String(entity && entity.npcRole || "").trim();
}

function isPreyNpc(entity) {
  return Boolean(entity) && PREY_NPC_ROLES.has(normalizeRole(entity));
}

// The three spawn paths that produce a hostile pirate answer to three different
// markers, and only one of them is set by the spawner: Living Universe flights
// carry `livingUniversePirate`, the belt rat runtime carries its operator kind,
// and everything authored -- the NPC pools behind `/npc` and the LU monitor
// sandbox -- carries only the profile faction. Reading all three is what lets a
// crew treat a sandbox-spawned Guristas gang the same as a simulated one.
//
// A prey role always wins. A pirate-employed mining crew inherits its
// employer's faction, and without this it would read as a pirate and its own
// hulls would qualify as each other's prey.
function isPirateNpc(entity, controller = null) {
  if (!entity || isPreyNpc(entity)) {
    return false;
  }
  if (entity.livingUniversePirate === true) {
    return true;
  }
  if (String(controller && controller.operatorKind || "").trim() === BELT_RAT_OPERATOR_KIND) {
    return true;
  }
  if (normalizeRole(entity) === "highsec_pirate") {
    return true;
  }
  return Boolean(PIRATE_FACTION_BY_FACTION_ID[toInt(entity.warFactionID)]);
}

// A hull that belongs to a pirate faction or was spawned as a pirate, whatever its job: a pirate-employed
// miner is prey to other pirates (isPirateNpc) but is still a pirate to a player and to CONCORD.
function isPirateFactionHull(entity) {
  if (!entity) {
    return false;
  }
  return entity.livingUniversePirate === true ||
    Boolean(PIRATE_FACTION_BY_FACTION_ID[toInt(entity.warFactionID)]);
}

function isPiratePreyPair(entity, entityController, target, targetController) {
  return (
    (isPirateNpc(entity, entityController) && isPreyNpc(target)) ||
    (isPirateNpc(target, targetController) && isPreyNpc(entity))
  );
}

module.exports = {
  BELT_RAT_OPERATOR_KIND,
  PREY_NPC_ROLES,
  isPiratePreyPair,
  isPirateFactionHull,
  isPirateNpc,
  isPreyNpc,
};
