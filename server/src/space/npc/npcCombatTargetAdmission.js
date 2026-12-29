"use strict";

const path = require("path");
const npcThreatMemory = require(path.join(__dirname, "./npcThreatMemory"));
const npcEngagementPolicy = require(path.join(__dirname, "./npcEngagementPolicy"));
const npcOrders = require(path.join(__dirname, "./npcOrders"));
const { ENTITY_TYPE } = require(path.join(__dirname, "../entityConstants"));
const defaultRelations = require(path.join(__dirname, "./npcCombatRelations"));
const defaultHostilityClasses = require(path.join(__dirname, "./npcHostilityClasses"));
const { createFactionReader } = require("./ambientTraffic/livingConflictFactions");
const relay = require("./ambientTraffic/hunterReportRelay");

const toPositiveInt = (value, fallback = 0) => {
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) && number > 0 ? number : fallback;
};
const toFiniteNumber = (value, fallback = 0) =>
  Number.isFinite(Number(value)) ? Number(value) : fallback;

// Hull aggression uses scene simulation time. Hunt coordination and faction
// aggression timers use wall time, matching their global runtime writers.

function retaliating(controller, nowMs) {
  return npcThreatMemory.active(controller, nowMs);
}

// The hunt modes that hold a hull off a mark the coordinator has not released.
// `stalking` is a scout shadowing at 100 km and blowing its cover is the whole
// cost; `committed` names its one target below.
//
// Ordinary gangs engage what is in front of them in every other mode. Scouts
// wait for commitment even while their movement order remains staging in transit.
// This used to refuse any
// target at all unless the hull had been shot inside the threat window, and
// `pirateHuntOrders.get` answers `{mode: "staging"}` for every living pirate
// whose flight has no order -- which is most of them, most of the time. One
// refusal here took the target, and with it the guns, the EWAR lane, the orbit
// and the drone wing (`syncFlightDroneEngagement` asks this same question), so a
// gang stood on a grid being shot and did nothing until someone landed a hit on
// it, then stopped again 60 seconds later when the memory expired.
const HUNT_ORDER_ENGAGES_ON_GRID = new Set(["staging", "returning", "regrouping"]);

function allowsHuntOrder(entity, target, order, nowMs, controller = null, scout = false) {
  return npcThreatMemory.matches(controller, target, nowMs) ||
    (!scout && (!order || HUNT_ORDER_ENGAGES_ON_GRID.has(order.mode))) ||
    (order?.mode === "committed" && order.targetID === target?.itemID);
}

function admitsFactionPlayerTarget(posture, systemID, characterID, factionID,
  factionHostilityRuntime, wallNowMs) {
  return npcEngagementPolicy.admitsUnprovokedPlayerTarget(posture, systemID, {
    aggressionHostile: factionHostilityRuntime.isAggressionHostile(characterID, factionID, wallNowMs),
    standingHostile: [npcEngagementPolicy.POSTURE.RESPONDER,
      npcEngagementPolicy.POSTURE.BYSTANDER].includes(posture) ? false :
      factionHostilityRuntime.isHostile(characterID, factionID, wallNowMs),
  });
}

const DRIFTER_FACTION_ID = 500024;

// Who may target an escape pod. Owner #295: NPCs never do. Two exceptions:
// - Owner 23 Dec 2026: enemies in Abyssal sites and Drifters, exactly where stock EveJS lets them
//   (options.allowPodKill, and stock's limit to one pilot's pod). Everybody else's opt-in is ignored:
//   rats, mission NPCs, LU pilots, CONCORD, Triglavians outside the Abyss.
// - SP (livingGank): a pirate hull on a null-sec gank, once its unlock time has passed; the gank runtime
//   sets gankPodUnlockSimMs on the wing's hulls (scene clock) after the player's ship dies.
// Player locks and weapons have their ordinary, separate admission path.
function mayTargetCapsule(entity, target, options, nowMs) {
  if (entity?.gankPodUnlockSimMs > 0 && nowMs >= entity.gankPodUnlockSimMs) return true;
  if (options.allowPodKill !== true) return false;
  // A live hull carries its profile's faction as warFactionID only (npcPresentation.js, nativeNpcService.js).
  const drifter = toPositiveInt(entity?.warFactionID) === DRIFTER_FACTION_ID && !entity.livingUniverseFlightID;
  if (!drifter && !toPositiveInt(entity?.evejsAbyssalInstanceID)) return false;
  const onlyOwnerID = toPositiveInt(options.allowedCapsuleOwnerID);
  return !onlyOwnerID || toPositiveInt(target.ownerID) === onlyOwnerID;
}

// Dependencies are queries only. Importing admission never constructs a scene.
// The C1 start check lives in the living runtime; with no runtime up (unit tests) every predator starts, as before.
function defaultPredatorMayStart(entity, nowMs, target) {
  const pilots = require("../../modApi").livingUniverseRuntime
    .getDefaultLivingUniverseRuntime({ create: false })?.combatPilots;
  return pilots ? pilots.startAllowed(entity, nowMs, { arriving: target, quiet: true }) : true;
}

// b22 B2 / #392 home-police: may this RESPONDER hull start on this non-friendly player? True only for a police wing of a pirate
// faction in its own home, not exempt (escort duty, help call, escaping), the player not of its corp/alliance and with raw
// standing <= 0. Pods are refused by the caller. Reads only; the standing read shares the relay's ten-second lease.
function defaultHomePolice(entity, target, characterID, systemID, controller = null) {
  const living = require("./ambientTraffic/livingUniverseRuntime").getDefaultLivingUniverseRuntime({ create: false });
  const flight = living?.inspect.isReady() ? living.inspect.getFlightByID(entity.livingUniverseFlightID) : null;
  if (!flight || !relay.homePoliceFlight(flight, systemID)) return false;
  if (relay.homeReportExempt(flight, entity, controller, living.fighterEscape.active(flight.flightID))) return false;
  const corporationID = toPositiveInt(entity.corporationID, 0), allianceID = toPositiveInt(entity.allianceID, 0);
  if ((corporationID && corporationID === toPositiveInt(target.corporationID, 0)) ||
      (allianceID && allianceID === toPositiveInt(target.allianceID, 0))) return false;
  return require("./ambientTraffic/standingSign").isNonPositiveStanding(
    relay.rawHomePlayerStanding(characterID, toPositiveInt(flight.homeFactionID, 0), systemID));
}

// combat-w3 H-admit: the licence of a LIVE help call (calls.licence: one Map lookup, then a Set lookup).
function defaultCallLicence(entity, characterID) {
  const pilots = require("../../modApi").livingCombatPilots;
  return Boolean(pilots && pilots.calls.licence(entity.livingUniverseFlightID, characterID));
}

function createCombatTargetAdmission({
  config, getControllerByEntityID, factionHostilityRuntime, pirateHuntOrders,
  resolveCombatActorClass, getEntityCharacterID, isCapsuleEntity,
  isTargetWithinEntityVisibilityScope, isEntityInActiveWarp,
  isEntityCloakedForCombatTargeting, isIgnoredInvulnerablePlayer, canSee,
  getSimTimeMs, wallClock = Date.now, relations = defaultRelations,
  hostilityClasses = defaultHostilityClasses,
  getCorporationAffiliation,
  predatorMayStart = defaultPredatorMayStart,
  callLicence = defaultCallLicence,
  homePolice = defaultHomePolice,
}) {
  function isLivingPlayerTargetWithoutHostility(entity, target, nowMs = getSimTimeMs(entity)) {
    if (!entity || !entity.livingUniverseFlightID) {
      return false;
    }
    if (!factionHostilityRuntime.isEnabled()) {
      return false;
    }
    if (resolveCombatActorClass(target) !== ENTITY_TYPE.PLAYER) {
      return false;
    }
    const characterID = getEntityCharacterID(target);
    if (!characterID) {
      return false;
    }
    // Being shot is admission enough, and it is checked FIRST. The threat memory holds every
    // attacker and its owner, so the ship currently killing this hull is always a legal target
    // for it — faction or no faction, standing or no standing.
    //
    // Without this clause the `!factionID` refusal below was absolute: a living pilot whose
    // doctrine names no faction excluded EVERY player target forever and could not fire back at
    // the person killing it. That is half of the 2026-09-03 "it never locked me back" report.
    // The owner comparison inside `matches` is what covers a player killing it with drones or
    // fighters: the aggressor entity is the drone, but the hull should answer the pilot who
    // sent it.
    const selfDefenseController = getControllerByEntityID(toPositiveInt(entity.itemID, 0));
    if (npcThreatMemory.matches(selfDefenseController, target, nowMs)) return false;
    // combat-w3 H-admit: a hull of a wing assigned to a LIVE help call that names this player may lock and shoot him for as
    // long as the call lasts -- whatever his faction timer (it lapses after minutes) and whatever the guard's warFactionID,
    // including 0, which the refusal below would otherwise turn away forever.
    if (callLicence(entity, characterID)) return false;
    const posture = npcEngagementPolicy.resolvePosture(entity);
    const systemID = npcEngagementPolicy.resolveEntitySystemID(entity, selfDefenseController);
    // A predator outside empire law needs no faction to justify itself, and this
    // is the one admission that costs nothing to answer. Asked first so a gate
    // camp in null never pays for a standings read it was going to ignore.
    if (
      posture === npcEngagementPolicy.POSTURE.PREDATOR &&
      npcEngagementPolicy.isHuntingGround(systemID)
    ) {
      // combat-w1 C1 (b): before a gang picks a NEW player target it asks whether, together, it is strong enough against
      // everything hostile on the grid. A target it is already fighting was admitted by the threat memory above.
      return predatorMayStart(entity, nowMs, target) === false;
    }
    const factionID = toPositiveInt(entity.warFactionID, 0);
    // b22 B2 / #392: a home-police responder keeps its aggression-timer admission and ALSO starts on a non-friendly
    // player when the would-win start check allows (HT10/HN1). Pods never. Any other responder is unchanged (HN5).
    if (posture === npcEngagementPolicy.POSTURE.RESPONDER && !isCapsuleEntity(target) &&
        homePolice(entity, target, characterID, systemID, selfDefenseController)) {
      if (factionID && admitsFactionPlayerTarget(posture, systemID, characterID, factionID, factionHostilityRuntime, wallClock())) {
        return false;
      }
      return predatorMayStart(entity, nowMs, target) === false;
    }
    if (!factionID) {
      return true;
    }
    return !admitsFactionPlayerTarget(posture, systemID, characterID, factionID,
      factionHostilityRuntime, wallClock());
  }

  function isFriendlyCombatTarget(entity, target) {
    if (entity?.fwOpenFaction || String(entity?.dungeonEncounterKey||"").startsWith("fw-open:")) {
      const runtime=require("../../services/seasons/eventHooks").fw;
      const faction=runtime.faction(target), sourceFaction=runtime.faction(entity);
      // Neutral players remain potential combat targets, but never capture a site.
      if (sourceFaction) return faction===sourceFaction || (target?.nativeNpc && !faction);
    }
    if (entity?.homefrontKey) {
      if (
        target?.homefrontKey &&
        target.dungeonSiteInstanceID !== entity.dungeonSiteInstanceID
      )
        return true;
      if (entity.homefrontRole === "cutter")
        return target?.homefrontRole === "cutter";
      if (entity.homefrontRole === "objectiveAttacker")
        return target?.homefrontRole !== "protected";
      if (entity.homefrontRole === "focusedNeutralizer")
        return target?.homefrontRole !== "dread";
      if (entity.homefrontRole === "werpost")
        return (
          !target?.homefrontKey ||
          ["werpost", "protected", "dread", "array"].includes(
            target.homefrontRole,
          )
        );
      if (["protected", "dread", "array"].includes(target?.homefrontRole))
        return true;
    }
    // 261115.2 replaced the AIR fleet battle rule (airCombatPolicy.isBattleShot, removed upstream)
    // with the flashpoint encounter rule: crossfire belongs to this encounter; ships on the same
    // side stay allies.
    if (entity?.flashpointKey && (target?.nativeNpc || target?.flashpointKey)) {
      const sameSite = Number(entity.flashpointInstanceID) > 0 &&
        Number(entity.flashpointInstanceID) === Number(target.flashpointInstanceID);
      const triglavian = actor => ["lobbyFriendly", "friendlyDread"].includes(actor?.flashpointRole);
      return !sameSite || triglavian(entity) === triglavian(target);
    }
    const sourceClass = resolveCombatActorClass(entity);
    const targetClass = resolveCombatActorClass(target);
    if (!sourceClass || !targetClass) {
      return false;
    }

    // Crimewatch: an LU hull that attacked an innocent player in high security is a criminal, and
    // CONCORD (which otherwise only fights CONCORD) may engage it. Nothing else changes for NPC pairs.
    if (sourceClass === ENTITY_TYPE.CONCORD && target?.livingUniverseFlightID &&
        require("../liveEvents/livingCriminalTimer").isCriminal(target, getSimTimeMs(entity))) {
      return false;
    }

    const npcPair = sourceClass === ENTITY_TYPE.NPC && targetClass === ENTITY_TYPE.NPC;
    if (npcPair && (entity.livingUniverseFlightID || target.livingUniverseFlightID)) {
      // Owner rule of 02 Nov 2026: an equal or friendly employer faction (factionFriendship) is a friend.
      if (createFactionReader(null, getCorporationAffiliation).friendly(entity, target)) return true;
    }
    const sourceController = npcPair ? getControllerByEntityID(toPositiveInt(entity.itemID, 0)) : null;
    const targetController = npcPair ? getControllerByEntityID(toPositiveInt(target.itemID, 0)) : null;
    // Explicit group declarations also govern hunters. Unregistered groups
    // retain the affiliation and operator rules below.
    const relation = npcPair && relations.between(entity, target, sourceController, targetController);
    if (relation) return relation !== "hostile";

    // Living hunters judge player and NPC ships by the same affiliations.
    if (npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity)) &&
      Number(entity.corporationID) > 0 && Number(target.corporationID) > 0) {
      return entity.corporationID === target.corporationID ||
        (Number(entity.allianceID) > 0 && entity.allianceID === target.allianceID) ||
        (entity.livingUniverseFlightID && entity.livingUniverseFlightID === target.livingUniverseFlightID);
    }

    // Pirates prey on working crews. The blanket NPC-to-NPC friendship at the
    // bottom of this function would otherwise make a rat ignore the mining crew
    // it spawned to rob, so the predation rule has to be settled before it.
    if (npcPair && hostilityClasses.isPiratePreyPair(entity, sourceController, target, targetController)) return false;
    if (npcPair) {
      // An explicit manual attack order comes from a server-side operator -- a
      // GM command or a managed fleet such as a hired escort wing -- never from
      // autonomous aggro. Honoring it here is what lets a player's escorts
      // engage a rat: both hulls are NPC-class, and the mutual
      // allowFriendlyNpcTargets handshake below can never exist between an
      // escort and an arbitrary aggressor.
      if (
        sourceController &&
        sourceController.manualOrder &&
        npcOrders.orderCommandsEngagement(sourceController.manualOrder) &&
        toPositiveInt(sourceController.manualOrder.targetID, 0) ===
          toPositiveInt(target && target.itemID, 0)
      ) {
        return false;
      }
      const sourceTeam = String(sourceController?.combatTeamID || "").trim();
      const targetTeam = String(targetController?.combatTeamID || "").trim();
      if (sourceTeam && sourceTeam === targetTeam) return true;
      const sourceAllowsFriendlyNpcTargets = Boolean(
        sourceController &&
        sourceController.behaviorOverrides &&
        sourceController.behaviorOverrides.allowFriendlyNpcTargets === true,
      );
      const targetAllowsFriendlyNpcTargets = Boolean(
        targetController &&
        targetController.behaviorOverrides &&
        targetController.behaviorOverrides.allowFriendlyNpcTargets === true,
      );
      const sourceOperatorKind = String(sourceController && sourceController.operatorKind || "").trim();
      const targetOperatorKind = String(targetController && targetController.operatorKind || "").trim();
      if (
        sourceAllowsFriendlyNpcTargets &&
        targetAllowsFriendlyNpcTargets &&
        sourceOperatorKind &&
        sourceOperatorKind === targetOperatorKind
      ) {
        return false;
      }
    }

    if (sourceClass === ENTITY_TYPE.CONCORD) {
      return targetClass === ENTITY_TYPE.CONCORD;
    }
    if (sourceClass === ENTITY_TYPE.NPC) {
      return targetClass === ENTITY_TYPE.NPC;
    }

    return false;
  }

  function isValidCombatTarget(entity, target, options = {}) {
    if (entity?.fabricatorRole === "npc" && target?.kind === "fighter") return false;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : getSimTimeMs(entity);
    if (entity?.livingUniversePirate &&
        !allowsHuntOrder(entity, target, pirateHuntOrders.get(entity, nowMs),
          nowMs, getControllerByEntityID(entity.itemID), pirateHuntOrders.isScout?.(entity))) return false;
    if (isCapsuleEntity(target) && !mayTargetCapsule(entity, target, options, nowMs)) return false;
    const targetClass = resolveCombatActorClass(target);
    if (targetClass === "drone") {
      if (config.npcPlayerDronesTargetable === false) {
        return false;
      }
      const minimumSignatureRadius = Math.max(
        0,
        toFiniteNumber(options.ignoreDronesBelowSignatureRadius, 0),
      );
      const signatureRadius = Math.max(
        0,
        toFiniteNumber(
          target && target.signatureRadius,
          toFiniteNumber(target && target.radius, 0),
        ),
      );
      if (signatureRadius < minimumSignatureRadius) {
        return false;
      }
    }
    return Boolean(
      entity &&
      target &&
      targetClass &&
      isTargetWithinEntityVisibilityScope(entity, target) &&
      target.itemID !== entity.itemID &&
      (!npcEngagementPolicy.huntsFleeingTargets(npcEngagementPolicy.resolvePosture(entity)) ||
        canSee(entity, target, nowMs)) &&
      !isEntityInActiveWarp(target) &&
      !isEntityCloakedForCombatTargeting(target) &&
      !isFriendlyCombatTarget(entity, target) &&
      !isIgnoredInvulnerablePlayer(target) &&
      !isLivingPlayerTargetWithoutHostility(entity, target, nowMs),
    );
  }


  // A behaviour profile's `autoAggroTargetClasses` decides which classes a hull
  // bothers to enumerate, and nearly every authored profile lists only players
  // and drones. That is the right default -- NPCs should not scan each other --
  // but it silently outranks the predation and group rules above, so a rat
  // never even considers the miner it is allowed to shoot. This names the pairs
  // that have been declared hostile outright, so the scan can admit them
  // without opening enumeration to every NPC on the grid.
  function isDeclaredHostileNpcPair(entity, target) {
    if (resolveCombatActorClass(entity) !== ENTITY_TYPE.NPC ||
      resolveCombatActorClass(target) !== ENTITY_TYPE.NPC) {
      return false;
    }
    if (entity.livingUniverseFlightID || target.livingUniverseFlightID) {
      if (createFactionReader(null, getCorporationAffiliation).friendly(entity, target)) return false;
    }
    const sourceController = getControllerByEntityID(toPositiveInt(entity.itemID, 0));
    const targetController = getControllerByEntityID(toPositiveInt(target.itemID, 0));
    if (relations.between(entity, target, sourceController, targetController) === "hostile") {
      return true;
    }
    return hostilityClasses.isPiratePreyPair(entity, sourceController, target, targetController);
  }

  return { isValidCombatTarget, isFriendlyCombatTarget, isDeclaredHostileNpcPair,
    isLivingPlayerTargetWithoutHostility };
}

module.exports = { createCombatTargetAdmission, retaliating, allowsHuntOrder,
  admitsFactionPlayerTarget };
