"use strict";

// Pointing one alliance's hulls at another's, and deciding who wins when
// nobody is watching.
//
// Group declarations decide which alliance hulls are enemies. The legacy
// operator flags remain for callers that have not yet tagged their hulls.
// Combat target classes stay NPC-only, so raids ignore nearby capsuleers.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));

const catalog = require(path.join(__dirname, "allianceCatalog"));
const state = require(path.join(__dirname, "allianceState"));
const log = require(path.join(__dirname, "../../utils/logger"));

function getNpcService() {
  return engine.npcService;
}

// Persistent defenders are answered with the same order pair as alliance defence and
// escort protection, so they share its cache rather than comparing against whatever
// order the controller happens to be flying. One per process: these fleets are keyed
// by fleetID, which is unique across alliances. Built on first use, because reading a
// mod API domain at module scope runs before the runtime exists.
let orderDispatch = null;
function persistentDispatch() {
  return orderDispatch ||= engine.npcOrderDispatch.createNpcOrderDispatch({ npc: getNpcService });
}

// Declare the alliance pair explicitly. Admission reads combatGroupID before
// the legacy operator handshake; combatTeamID remains for fleet diagnostics.
// Re-tagging restores membership after a controller is rebuilt.
function tagCombatTeam(entityIDs, teamID) {
  const normalized = String(teamID || "").trim();
  if (!normalized) return 0;
  const groupID = `alliance-ai:${normalized}`;
  const enemy = catalog.getEnemyOf(normalized);
  if (enemy && catalog.getAllianceByKey(normalized)) {
    engine.npcCombatRelations.set(groupID, `alliance-ai:${enemy.key}`, "hostile");
  }
  const npcService = getNpcService();
  let tagged = 0;
  for (const entityID of entityIDs) {
    try {
      const controller = npcService.getControllerByEntityID(entityID);
      if (!controller) continue;
      controller.combatTeamID = normalized;
      controller.combatGroupID = groupID;
      tagged += 1;
    } catch (error) {
      log.warn(`[AllianceAI] team tag failed on ${entityID}: ${error.message}`);
    }
  }
  return tagged;
}

// Combat hulls hold their ground and orbit what they are shooting. Mining
// hulls get the same refusal to leave, which is what "does not warp away when
// attacked" means once the wing is real.
function combatOverrides(role) {
  const raid = role === catalog.ROLE.RAID;
  return {
    autoAggro: true,
    autoActivateWeapons: true,
    autoAggroTargetClasses: ["npc"],
    allowFriendlyNpcTargets: true,
    targetPreference: "nearestNpc",
    movementMode: "orbit",
    orbitDistanceMeters: raid ? 7_500 : 9_000,
    followRangeMeters: raid ? 5_000 : 6_000,
    useChasePropulsion: true,
    chasePropulsionActivateDistanceMeters: raid ? 16_000 : 18_000,
    chasePropulsionDeactivateDistanceMeters: raid ? 10_000 : 11_000,
    aggressionRangeMeters: 180_000,
    // A fleet that wanders home when it runs out of targets is a fleet the
    // brain has lost track of. Standing down is a decision made on the record.
    returnToHomeWhenIdle: false,
  };
}

// Miners are given no weapons and no aggression, but they are explicitly
// denied the one behaviour the POC forbids: leaving.
function minerOverrides() {
  return {
    autoAggro: false,
    autoActivateWeapons: false,
    allowFriendlyNpcTargets: true,
    movementMode: "hold",
    returnToHomeWhenIdle: false,
  };
}

// Keep the legacy operator handshake available while a materialized miner is
// being adopted. Group relations take precedence once tagCombatTeam runs.
// Merge the flag so the miner keeps its passive orbit and weapon settings.
function allowAllianceFire(entityIDs) {
  const npcService = getNpcService();
  let applied = 0;
  for (const entityID of entityIDs) {
    try {
      const controller = npcService.getControllerByEntityID(entityID);
      if (!controller) continue;
      npcService.setBehaviorOverrides(entityID, {
        ...(controller.behaviorOverrides || {}),
        allowFriendlyNpcTargets: true,
      });
      applied += 1;
    } catch (error) {
      log.warn(`[AllianceAI] friendly-fire flag failed on ${entityID}: ${error.message}`);
    }
  }
  return applied;
}

function applyOverrides(entityIDs, overrides, targetEntityID = 0) {
  const npcService = getNpcService();
  let applied = 0;
  for (const entityID of entityIDs) {
    try {
      npcService.setBehaviorOverrides(entityID, overrides);
      if (targetEntityID > 0) {
        const controller = npcService.getControllerByEntityID(entityID);
        if (controller) {
          controller.runtimeKind = "nativeCombat";
          controller.preferredTargetID = targetEntityID;
          controller.currentTargetID = targetEntityID;
          // Think now rather than on the next scheduled pass, so a fleet that
          // just arrived does not spend a cycle staring at its target.
          controller.nextThinkAtMs = 0;
        }
      }
      npcService.wakeNpcController(entityID, 0);
      applied += 1;
    } catch (error) {
      log.warn(`[AllianceAI] override failed on ${entityID}: ${error.message}`);
    }
  }
  return applied;
}

// Sets an attacking fleet onto a target fleet, spreading hulls across the
// targets so a four-ship raid does not all shoot the same miner.
function engageFleet(attackerFleet, defenderFleet) {
  if (!attackerFleet.materialized || !defenderFleet.materialized) return 0;
  if (defenderFleet.entityIDs.length <= 0) return 0;

  // Re-tagged on every pass rather than at spawn alone: a controller that was
  // rebuilt, restored or replaced underneath us would otherwise quietly rejoin
  // the free-for-all, and the symptom of that is a hull shooting its wingman.
  tagCombatTeam(attackerFleet.entityIDs, attackerFleet.allianceKey);
  tagCombatTeam(defenderFleet.entityIDs, defenderFleet.allianceKey);

  const npcService = getNpcService();
  const overrides = combatOverrides(attackerFleet.role);
  let engaged = 0;
  for (let index = 0; index < attackerFleet.entityIDs.length; index += 1) {
    const entityID = attackerFleet.entityIDs[index];
    const targetID = defenderFleet.entityIDs[index % defenderFleet.entityIDs.length];
    try {
      if (defenderFleet.persistent) {
        persistentDispatch().engageOne(`alliance-fleet:${attackerFleet.fleetID}`, entityID, targetID);
        engaged += 1;
        continue;
      }
      npcService.setBehaviorOverrides(entityID, overrides);
      const controller = npcService.getControllerByEntityID(entityID);
      if (controller) {
        controller.runtimeKind = "nativeCombat";
        controller.preferredTargetID = targetID;
        controller.currentTargetID = targetID;
        controller.nextThinkAtMs = 0;
      }
      npcService.wakeNpcController(entityID, 0);
      engaged += 1;
    } catch (error) {
      log.warn(`[AllianceAI] engage failed on ${entityID}: ${error.message}`);
    }
  }
  if (defenderFleet.persistent) persistentDispatch().prune();
  attackerFleet.targetFleetID = defenderFleet.fleetID;
  return engaged;
}

// Sets a fleet to shoot one specific hull -- the aggressor a defence fleet was
// launched to answer.
function engageEntity(fleet, targetEntityID) {
  if (!fleet.materialized || !targetEntityID) return 0;
  tagCombatTeam(fleet.entityIDs, fleet.allianceKey);
  return applyOverrides(fleet.entityIDs, combatOverrides(fleet.role), targetEntityID);
}

function holdPosition(fleet) {
  if (!fleet.materialized) return 0;
  tagCombatTeam(fleet.entityIDs, fleet.allianceKey);
  return applyOverrides(fleet.entityIDs, minerOverrides());
}

// ---------------------------------------------------------------------------
// Unobserved resolution
// ---------------------------------------------------------------------------

// Strength is hull count weighted by role. Both sides fly battleships now and
// both fleets are ten hulls, so the weights carry the whole of the balance:
// four to three is the declared-strength ratio in allianceWarDoctrineCatalog
// (950,000 a defence hull against ~710,000 a raid one). Mining hulls contribute
// nothing but targets.
//
// At equal numbers this means the defenders win the paper fight, which is the
// same answer the grid gives -- a raid that wants the Fortizar has to catch the
// defence wing already short of hulls.
const ROLE_WEIGHT = Object.freeze({
  [catalog.ROLE.DEFENCE]: 4,
  [catalog.ROLE.RAID]: 3,
  [catalog.ROLE.MINING]: 0,
});

function fleetStrength(fleet) {
  const hulls = fleet.materialized
    ? fleet.entityIDs.length
    : catalog.getFleetSize(fleet.role);
  return hulls * (ROLE_WEIGHT[fleet.role] || 0);
}

// A fight nobody is watching, settled on paper.
//
// Strength ratio decides it, so the balance that holds on grid holds off it
// too: a defence wing beats a raid, a raid beats miners, and a raid that runs
// into the defence fleet loses hulls doing it. Deliberately blunt -- this
// exists so an empty world still has a history, not to be a combat model.
function resolveVirtualEngagement(attacker, attackerFleet, defender, defenderFleet, nowMs) {
  const attackStrength = fleetStrength(attackerFleet);
  const defendStrength = fleetStrength(defenderFleet);

  // Miners cannot fight back, so a raid that catches one simply kills it.
  if (defendStrength <= 0) {
    state.markFleetLost(defender, defenderFleet, nowMs);
    return { winner: "attacker", attackerLost: false, defenderLost: true };
  }

  if (attackStrength > defendStrength) {
    state.markFleetLost(defender, defenderFleet, nowMs);
    return { winner: "attacker", attackerLost: false, defenderLost: true };
  }

  state.markFleetLost(attacker, attackerFleet, nowMs);
  return { winner: "defender", attackerLost: true, defenderLost: false };
}

module.exports = {
  ROLE_WEIGHT,
  tagCombatTeam,
  combatOverrides,
  minerOverrides,
  allowAllianceFire,
  applyOverrides,
  engageFleet,
  engageEntity,
  holdPosition,
  fleetStrength,
  resolveVirtualEngagement,
};
