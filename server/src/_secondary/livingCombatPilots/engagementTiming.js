"use strict";

// Transient LU opening state only. All identity, permission and clock inputs
// belong to the existing callers; this module has no engine/world dependencies.
const PHASES = Object.freeze({ lock: 0, hostile: 1, weapon: 2, drone: 3 });
const MINIMUM = [200, 100, 250, 600];
const WIDTH = [401, 251, 351, 601];
const SALTS = [0x97e4a12d, 0xc31b568f, 0x6a092e73, 0xd8254fb1];
const FLIGHT_SPACING_MS = 600;
const HULL_SPACING_MS = 200;
const DEFENSE_STAY_MS = 90_000;

function mix(value) {
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

function hash(value, seed = 0x811c9dc5) {
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    seed = Math.imul(seed ^ text.charCodeAt(index), 0x01000193);
  }
  return mix(seed);
}

function isSpecialized(profile) {
  return Boolean(profile && (Array.isArray(profile.capitalFighterWingTypeIDs) ||
    Number(profile.capitalSuperweaponModuleTypeID) > 0));
}

function applies(entity, controller, profile) {
  return Boolean(entity && entity.nativeNpc === true &&
    entity.livingUniverseActorID && entity.livingUniverseFlightID &&
    !isSpecialized(profile) && !isSpecialized(controller && controller.behaviorOverrides) &&
    !isSpecialized(controller && controller.definitionSnapshot &&
      controller.definitionSnapshot.behaviorProfile));
}

// Coordinator R-ESCORT (05 Nov17:54): the existing drone-defense issuer
// remains independent of a follow order's cold parent lock/gun lanes.
function isFollowDefenseIntent(intent) {
  return Boolean(intent && intent.kind === "follow" && intent.lanes &&
    intent.lanes.lock === false && intent.lanes.weapons === false);
}

function createEngagementTiming() {
  let nextIdentity = 0;
  let episodes = new WeakMap();
  // The actual ledger, not an index into another store. Its owner removes it at
  // physical cleanup/reset. Keys and every retained record value are scalars.
  const flights = new Map();

  function createOwner() { return ++nextIdentity; }
  function flightKey(owner, flightID) { return `${owner}:${flightID}`; }

  function bindFlight({ owner, flightID, materializationID, materializationNonce = "", materializing = true, sceneKey, nowMs }) {
    const key = flightKey(owner, flightID);
    let flight = flights.get(key);
    if (!flight || flight.sceneKey !== sceneKey ||
        (materializing && (flight.materializationID !== materializationID ||
          flight.materializationNonce !== materializationNonce))) {
      flight = { owner, materializationID, materializationNonce, sceneKey, generation: ++nextIdentity,
        clockGeneration: 0, clockAtMs: nowMs, hostileAtMs: 0, weaponAtMs: 0,
        droneAtMs: 0, hullAtMs: 0, hullID: 0,
        defenseOwnerID: "", defenseClientFlightID: "", defenseStartAtMs: 0,
        defenseUntilMs: 0, defenseStage: 0, defenseGeneration: 0, defenseMembers: 0 };
      flights.set(key, flight);
    } else if (!materializing && flight.materializationID !== materializationID) {
      // A surviving wing keeps its actual pacing when its lead is lost/moved.
      flight.materializationID = materializationID;
      flight.materializationNonce = materializationNonce;
    }
    return flight.generation;
  }

  function captureFlight(owner, flightID, materializationID) {
    const flight = flights.get(flightKey(owner, flightID));
    return flight && flight.materializationID === materializationID
      ? { materializationID, materializationNonce: flight.materializationNonce, generation: flight.generation }
      : null;
  }

  function releaseFlight(owner, flightID, materializationID, materializationNonce, generation) {
    const key = flightKey(owner, flightID);
    const flight = flights.get(key);
    // Late cleanup of materialization A must not remove replacement B.
    if (flight && flight.materializationID === materializationID &&
        (materializationNonce === undefined || flight.materializationNonce === materializationNonce) &&
        (generation === undefined || flight.generation === generation)) flights.delete(key);
  }

  // Root teardown only, including a reset whose best-effort physical cleanup
  // threw. Ordinary reads/binds never enumerate this store.
  function releaseOwner(owner) {
    for (const [key, flight] of flights) if (flight.owner === owner) flights.delete(key);
  }

  function reanchorFlight(owner, flightID, previousID, nextID, nextNonce, previousGeneration, previousNonce) {
    const flight = flights.get(flightKey(owner, flightID));
    if (flight && flight.materializationID === previousID &&
        (previousGeneration === undefined || flight.generation === previousGeneration) &&
        (previousNonce === undefined || flight.materializationNonce === previousNonce)) {
      if (nextID) {
        flight.materializationID = nextID;
        if (nextNonce !== undefined) flight.materializationNonce = nextNonce;
      }
      else flights.delete(flightKey(owner, flightID));
    }
  }

  function clearEpisode(record) {
    record.targetID = 0;
    record.engagementGeneration += 1;
    record.seed = 0;
    record.lockAtMs = 0;
    record.hostileAtMs = 0;
    record.weaponAtMs = 0;
    record.droneAtMs = 0;
    record.armed = 0;
    record.completed = 0;
    record.woken = 0;
    record.lastPhaseAtMs = -Infinity;
    record.encounterPending = false;
    record.followDefense = false;
    record.followClientID = 0;
    record.commandID = "";
  }

  function bind(controller, entity, { owner, flightID, materializationID, materializationNonce = "", materializing = true, sceneKey, nowMs }) {
    if (!controller || !applies(entity, controller)) return null;
    const generation = bindFlight({ owner, flightID, materializationID, materializationNonce, materializing, sceneKey, nowMs });
    const key = flightKey(owner, flightID);
    let record = episodes.get(controller);
    if (record && record.key === key && record.generation === generation &&
        record.entityID === entity.itemID && record.actorID === entity.livingUniverseActorID &&
        record.logicalFlightID === entity.livingUniverseFlightID &&
        record.projectionID === String(entity.capsuleerProjectionID || "") &&
        record.pilotID === Number(entity.npcPilotCharacterID || 0)) return record;
    if (record) releaseDefense(record);
    record = { key, generation, sceneKey, entityID: entity.itemID,
      actorID: entity.livingUniverseActorID, logicalFlightID: entity.livingUniverseFlightID,
      projectionID: String(entity.capsuleerProjectionID || ""),
      pilotID: Number(entity.npcPilotCharacterID || 0), clockGeneration: 0,
      engagementGeneration: 0, nativeCommandID: "", nativeClientFlightID: "",
      nativeClientProjectionID: "", nativeOwnerID: "", nativeClientID: 0,
      nativeTargetID: 0, nativeStayStage: 0, nativeDefenseGeneration: 0, nativeReturnCommandID: "" };
    clearEpisode(record);
    episodes.set(controller, record);
    return record;
  }

  function bound(controller, entity, owner, flightID, sceneKey) {
    const record = controller && episodes.get(controller);
    if (!record || !entity || record.key !== flightKey(owner, flightID)) return false;
    const flight = flights.get(record.key);
    return Boolean(flight && flight.generation === record.generation &&
      record.sceneKey === sceneKey && flight.sceneKey === sceneKey &&
      record.entityID === entity.itemID && record.actorID === entity.livingUniverseActorID &&
      record.logicalFlightID === entity.livingUniverseFlightID &&
      record.projectionID === String(entity.capsuleerProjectionID || "") &&
      record.pilotID === Number(entity.npcPilotCharacterID || 0));
  }

  function read(controller, entity, { sceneKey, nowMs, current }) {
    const record = controller && episodes.get(controller);
    if (!record) return null;
    const flight = flights.get(record.key);
    if (!current || !flight || record.generation !== flight.generation ||
        sceneKey !== record.sceneKey || sceneKey !== flight.sceneKey ||
        record.entityID !== entity.itemID || record.actorID !== entity.livingUniverseActorID ||
        record.logicalFlightID !== entity.livingUniverseFlightID ||
        record.projectionID !== String(entity.capsuleerProjectionID || "") ||
        record.pilotID !== Number(entity.npcPilotCharacterID || 0)) {
      releaseDefense(record);
      episodes.delete(controller);
      return null;
    }
    if (nowMs < flight.clockAtMs) {
      flight.clockGeneration += 1;
      if (flight.defenseStage) flight.defenseStage = 2;
      flight.hostileAtMs = flight.weaponAtMs = flight.droneAtMs = flight.hullAtMs = 0;
      flight.hullID = 0;
    }
    flight.clockAtMs = nowMs;
    if (record.clockGeneration !== flight.clockGeneration) {
      leaveDefense(record);
      clearEpisode(record);
      record.clockGeneration = flight.clockGeneration;
    }
    return record;
  }

  function select(record, targetID, followDefense = false, followClientID = 0, commandID = "") {
    if (!record) return null;
    const clientID = followDefense ? Number(followClientID) || 0 : 0;
    // A native drone-only authority upgrade cannot reroll a lock/gun phase
    // already eligible under the same real command and target. Closing that
    // grant or replacing the command/client still ends the old episode.
    const upgrade = commandID && record.commandID === commandID &&
      record.targetID === targetID && !record.followDefense && followDefense;
    if (!upgrade && (record.targetID !== targetID || record.followDefense !== followDefense ||
        record.followClientID !== clientID || record.commandID !== commandID)) {
      if (record.nativeStayStage === 1 && (commandID !== record.nativeCommandID ||
          targetID !== record.nativeTargetID)) releaseDefense(record);
      clearEpisode(record);
      record.targetID = targetID;
      record.followDefense = followDefense;
      record.followClientID = clientID;
      record.commandID = commandID;
      record.seed = hash(targetID, hash(record.engagementGeneration,
        hash(record.generation, hash(record.entityID, hash(record.key)))));
    }
    if (upgrade) {
      record.followDefense = true;
      record.followClientID = clientID;
    }
    return record;
  }

  function selectController(controller, targetID, followDefense, followClientID = 0) {
    const record = controller && episodes.get(controller);
    const commandID = String(controller && controller.manualOrder && controller.manualOrder.orderID || "");
    if (followDefense !== undefined) return select(record, targetID, followDefense, followClientID,
      followDefense ? `follow:${followClientID}` : commandID);
    const preserve = record && record.followDefense && record.targetID === targetID &&
      record.commandID === commandID;
    return select(record, targetID, Boolean(preserve), preserve ? record.followClientID : 0, commandID);
  }

  // R-STAY: a single nonrenewing window on the existing physical-flight
  // ledger. Native reissues/retargets and late members share its remainder.
  function beginDefense(record, { ownerID, clientFlightID, clientProjectionID,
    clientID, targetID, commandID, nowMs }) {
    const flight = record && flights.get(record.key);
    if (!flight || flight.generation !== record.generation || !ownerID ||
        !clientFlightID || !clientID || !targetID || !commandID) return 0;
    if (flight.defenseOwnerID !== ownerID || flight.defenseClientFlightID !== clientFlightID ||
        (flight.defenseStage === 4 && !flight.defenseMembers && commandID !== record.nativeCommandID)) {
      flight.defenseOwnerID = ownerID;
      flight.defenseClientFlightID = clientFlightID;
      flight.defenseStartAtMs = nowMs;
      flight.defenseUntilMs = nowMs + DEFENSE_STAY_MS;
      flight.defenseStage = 1;
      flight.defenseGeneration += 1;
      flight.defenseMembers = 0;
    }
    if (nowMs < flight.defenseStartAtMs || nowMs >= flight.defenseUntilMs)
      flight.defenseStage = flight.defenseStage === 3 ? 6 : 2;
    if ((flight.defenseStage !== 1 && flight.defenseStage !== 3) ||
        (record.nativeDefenseGeneration === flight.defenseGeneration && record.nativeStayStage >= 2)) return 0;
    if (!record.nativeStayStage || record.nativeStayStage >= 5 || record.nativeDefenseGeneration !== flight.defenseGeneration ||
        record.nativeOwnerID !== ownerID || record.nativeClientFlightID !== clientFlightID) flight.defenseMembers += 1;
    record.nativeDefenseGeneration = flight.defenseGeneration;
    record.nativeCommandID = commandID;
    record.nativeOwnerID = ownerID;
    record.nativeClientFlightID = clientFlightID;
    record.nativeClientProjectionID = clientProjectionID;
    record.nativeClientID = clientID;
    record.nativeTargetID = targetID;
    record.nativeStayStage = 1;
    record.nativeReturnCommandID = "";
    return flight.defenseUntilMs;
  }

  function defenseState(record, nowMs) {
    const flight = record && flights.get(record.key);
    if (!flight || flight.generation !== record.generation || !record.nativeStayStage ||
        record.nativeDefenseGeneration !== flight.defenseGeneration ||
        record.nativeOwnerID !== flight.defenseOwnerID ||
        record.nativeClientFlightID !== flight.defenseClientFlightID) return 0;
    if (nowMs < flight.defenseStartAtMs ||
        ((flight.defenseStage === 1 || flight.defenseStage === 3) && nowMs >= flight.defenseUntilMs)) {
      flight.defenseStage = flight.defenseStage === 3 ? 6 : 2;
    }
    return record.nativeStayStage >= 2 || flight.defenseStage === 6 ? 2 :
      flight.defenseStage === 4 ? 3 : flight.defenseStage === 3 ? 1 : flight.defenseStage;
  }

  function canBeginDefense(record, ownerID, clientFlightID, nowMs) {
    const flight = record && flights.get(record.key);
    if (!flight || flight.generation !== record.generation) return false;
    if (flight.defenseOwnerID !== ownerID || flight.defenseClientFlightID !== clientFlightID) return true;
    if (flight.defenseStage === 4) return !flight.defenseMembers;
    if (record.nativeDefenseGeneration === flight.defenseGeneration && record.nativeStayStage >= 2) return false;
    return (flight.defenseStage === 1 || flight.defenseStage === 3) &&
      nowMs >= flight.defenseStartAtMs && nowMs < flight.defenseUntilMs;
  }

  function noteDefenseClient(record, local, rejoined = false) {
    const flight = record && flights.get(record.key);
    if (!flight || flight.generation !== record.generation ||
        record.nativeDefenseGeneration !== flight.defenseGeneration) return;
    if (local && rejoined) { releaseDefense(record, true); return; }
    if (flight.defenseStage === 1 && !local) flight.defenseStage = 3;
    else if (local && flight.defenseStage === 3) flight.defenseStage = 4;
  }

  function endDefense(record) {
    const flight = record && flights.get(record.key);
    if (flight && flight.generation === record.generation &&
        record.nativeDefenseGeneration === flight.defenseGeneration)
      flight.defenseStage = flight.defenseStage === 3 ? 6 : 2;
  }

  function leaveDefense(record) {
    // Offense ending is not physical return: its matching claim still needs
    // a fresh whole-wing owner visit and a finite native handoff.
    if (record?.nativeStayStage === 1) record.nativeStayStage = 2;
  }

  function releaseDefense(record, rejoined = false) {
    if (!record?.nativeStayStage || record.nativeStayStage >= 5) return;
    const flight = flights.get(record.key);
    if (flight && flight.generation === record.generation &&
        record.nativeDefenseGeneration === flight.defenseGeneration &&
        record.nativeOwnerID === flight.defenseOwnerID &&
        record.nativeClientFlightID === flight.defenseClientFlightID) {
      flight.defenseMembers = Math.max(0, flight.defenseMembers - 1);
      if (!flight.defenseMembers) {
        if (rejoined) flight.defenseStage = 4;
        else if (flight.defenseStage === 1 || flight.defenseStage === 3)
          flight.defenseStage = flight.defenseStage === 3 ? 6 : 2;
      }
    }
    // 4 remains committed END/native return in progress; 5 releases its claim.
    record.nativeStayStage = 5;
  }

  // Existing per-flight travel visits need no new member enumeration.
  function flightDefenseState(owner, flightID, materializationID, sceneKey, nowMs, cancelled = false) {
    const flight = flights.get(flightKey(owner, flightID));
    if (!flight || flight.materializationID !== materializationID || flight.sceneKey !== sceneKey ||
        !flight.defenseMembers) return 0;
    if (cancelled || nowMs < flight.defenseStartAtMs || nowMs >= flight.defenseUntilMs)
      flight.defenseStage = flight.defenseStage === 3 ? 6 : 2;
    return flight.defenseStage === 1 || flight.defenseStage === 3 ? 1 : 2;
  }

  function deadlineField(phase) { return `${phase}AtMs`; }
  function completed(record, phase) {
    return Boolean(record && (record.completed & (1 << PHASES[phase])));
  }

  function available(record, phase, nowMs) {
    if (!record || record.targetID <= 0) return false;
    const flight = flights.get(record.key);
    if (!flight || flight.generation !== record.generation ||
        flight.clockGeneration !== record.clockGeneration) return false;
    const bit = 1 << PHASES[phase];
    if (record.completed & bit) return true;
    if (!(record.armed & bit)) return true; // final owner still has to arm it
    if (nowMs < record[deadlineField(phase)]) return false;
    if (phase === "lock") return true;
    return Boolean(flight && flight.generation === record.generation &&
      nowMs >= flight[deadlineField(phase)] && nowMs >= record.lastPhaseAtMs + HULL_SPACING_MS &&
      ((record.completed & 14) || flight.hullID === record.entityID || nowMs >= flight.hullAtMs));
  }

  function ready(record, phase, nowMs) {
    if (!record || record.targetID <= 0) return false;
    const flight = flights.get(record.key);
    if (!flight || flight.generation !== record.generation ||
        flight.clockGeneration !== record.clockGeneration) return false;
    const index = PHASES[phase];
    const bit = 1 << index;
    if (!(record.armed & bit)) {
      record[deadlineField(phase)] = nowMs + MINIMUM[index] +
        (mix(record.seed ^ SALTS[index]) % WIDTH[index]);
      record.armed |= bit;
    }
    return available(record, phase, nowMs);
  }

  function commit(record, phase, nowMs) {
    if (!record || completed(record, phase) || !ready(record, phase, nowMs)) return false;
    if (phase !== "lock") {
      const flight = flights.get(record.key);
      flight[deadlineField(phase)] = nowMs + FLIGHT_SPACING_MS;
      if (!(record.completed & 14)) {
        flight.hullID = record.entityID;
        flight.hullAtMs = nowMs + FLIGHT_SPACING_MS;
      }
      record.lastPhaseAtMs = nowMs;
    }
    record.completed |= 1 << PHASES[phase];
    if (phase === "drone") record.encounterPending = false;
    return true;
  }

  function takeWake(record, nowMs) {
    if (!record) return null;
    let deadline = null;
    for (const phase of Object.keys(PHASES)) {
      const bit = 1 << PHASES[phase];
      if (!(record.armed & bit) || (record.woken & bit)) continue;
      record.woken |= bit;
      const atMs = record[deadlineField(phase)];
      if (atMs > nowMs) deadline = deadline === null ? atMs : Math.min(deadline, atMs);
    }
    return deadline;
  }

  function pending(record, phase) {
    return Boolean(record && (record.armed & ~record.completed &
      (phase ? 1 << PHASES[phase] : 15)));
  }
  function omit(controller, phase) {
    const record = controller && episodes.get(controller);
    if (!record || completed(record, phase)) return;
    record.armed &= ~(1 << PHASES[phase]);
    record[deadlineField(phase)] = 0;
    // Keep the wake bit: capability disappearing/reappearing cannot buy another
    // transition wake in this same episode.
    if (phase === "drone") record.encounterPending = false;
  }
  // keepStay: a lock-range miss resets the opening only; the item 14 stay
  // (stage 1) is ended by its own END terms, never by this cancel (#399).
  function cancel(controller, expectedTargetID, keepStay = false) {
    const record = controller && episodes.get(controller);
    if (!record || (expectedTargetID !== undefined && record.targetID !== expectedTargetID &&
        (record.targetID || record.nativeTargetID !== expectedTargetID))) return;
    if (!keepStay) leaveDefense(record);
    if (record.targetID) clearEpisode(record);
  }
  function detach(controller) {
    if (controller) { releaseDefense(episodes.get(controller)); episodes.delete(controller); }
  }

  return { createOwner, bindFlight, captureFlight, releaseFlight, releaseOwner, reanchorFlight, bind, bound, read, select, selectController, ready,
    available, commit, completed, takeWake, pending, omit, cancel, detach,
    beginDefense, canBeginDefense, defenseState, noteDefenseClient, endDefense, releaseDefense, flightDefenseState,
    // Fixed-size snapshots for deterministic lifetime/work-count tests.
    inspect(controller) { const record = episodes.get(controller); return record ? { ...record } : null; },
    version(controller) {
      const record = controller && episodes.get(controller);
      return record ? `${record.generation}:${record.clockGeneration}:${record.engagementGeneration}` : "";
    },
    follows(controller) { return Boolean(controller && episodes.get(controller)?.followDefense); },
    flightCount() { return flights.size; } };
}

// Native-owner reply: positive client = active voluntary operation, -1 =
// mobility work only, 0 = ordinary/unowned, -(client + 1) = current native
// continuation after its fixed budget. The offset keeps client 1 distinct
// from pending; no new record field or reply object is retained.
function continuedDefenseClient(clientID) { return -clientID - 1; }
function defenseClientID(reply) { return reply < -1 ? -reply - 1 : reply; }
function isDefenseContinuation(reply) { return reply < -1; }

module.exports = { createEngagementTiming, isSpecialized, applies, isFollowDefenseIntent,
  continuedDefenseClient, defenseClientID, isDefenseContinuation,
  engagementTiming: createEngagementTiming() };
