"use strict";

// Item 87 lane C, design §3 mission bullet + §11 P2 mission row: the mission flight touchpoint. A combat member's
// window flight is the real corp mover (ambientTraffic/corp/corpFlights, lane A); this module drives its mission
// legs on the help-call/journey machinery, nothing is re-implemented:
//
//   home --journeys.assign/divert--> agent station   (dock: the mission is ACCEPTED)
//        --undock + divert-------> the unreachable point in the agent's system (the run; no site, no fight)
//        --divert-----------------> agent station   (dock: the mission is DELIVERED)
//
// One journey owner per member for all of its corp work (BC3): `corp_work:<characterID>`. The mission's pay and LP
// stay where they are (playerCorpSimulation settle, keys `pcs:<characterID>:<serial>` + `...:lp`); this module
// books NOTHING: no wallet, no LP, no ore.
//
// Interface used on the flights handle (frozen corpFlights + the item-87 additions lane A carries):
//   get(characterID), assign(characterID, {ownerID, kind, destination, delayMs}, at),
//   divert(characterID, ownerID, destination, at), returnHome(characterID, ownerID, at),
//   saveFlight(characterID, patch), dockAt(characterID, stationID, at), undock(characterID, at).
// The dock/undock pair is what makes "docked at the agent station before and after the run" observable; absence is
// reported once and the leg waits (never silently skipped).

const ACCEPT_DWELL_MS = 60 * 1000;
// fixR10 (FINAL-87-R9 P1): a leg the journey engine REFUSES is asked again, not forgotten. The pilot has no
// journey then and an idle mover is never due (undock/dockAt zero the wake), so without a wake the leg was
// never retried and the pilot sat undocked until its window ended. A refused leg arms its own wake RETRY_MS on
// and tries at most MAX_RETRIES times (about ten minutes); after that it holds (wake 0) and says so once. The return leg never gives up.
// One wake per minute per refused pilot, so no hot loop; the corp scheduler's floor is untouched.
const RETRY_MS = 60 * 1000;
const MAX_RETRIES = 10;
// fixR11 (FINAL-87-R10 M): the mission handler steers only the flight it owns. A flight an op has claimed
// (mover.opID), or a journey this handler did not start (an op rally or its release, a flight home), is never
// diverted; and no leg is started or retried once the pilot's own window is over (the settle's endWindow owns
// the pilot from then on).

function corpWorkOwner(characterID) {
  return `corp_work:${Math.trunc(Number(characterID) || 0)}`;
}

// The mission intent a window planner writes (lane A's window-start intent): activity "mission" plus the agent's
// station and system. Null when the intent is not a mission or is incomplete.
function missionIntentOf(intent) {
  if (!intent || intent.activity !== "mission") return null;
  const agentSystemID = Math.trunc(Number(intent.agentSystemID || intent.systemID) || 0);
  const agentStationID = Math.trunc(Number(intent.agentStationID || intent.stationID) || 0);
  if (!(agentSystemID > 0) || !(agentStationID > 0)) return null;
  return { ...intent, agentSystemID, agentStationID };
}

// The station anchor the flight docks at to accept/deliver: {systemID, anchorID}.
function missionStationDestination(intent) {
  const mission = missionIntentOf(intent);
  return mission ? { systemID: mission.agentSystemID, anchorID: mission.agentStationID } : null;
}

// The "unreachable point" of the run: the intent's own duty anchor when it names one, else the agent's system's
// static duty point (dutyAnchorOf(systemID) -> anchorID/position; supplied by wiring from worldData).
function missionDutyDestination(intent, dutyAnchorOf) {
  const mission = missionIntentOf(intent);
  if (!mission) return null;
  const named = Math.trunc(Number(mission.dutyAnchorID || mission.siteID) || 0);
  if (named > 0) return { systemID: mission.agentSystemID, anchorID: named };
  const found = typeof dutyAnchorOf === "function" ? dutyAnchorOf(mission.agentSystemID) : null;
  const anchorID = Math.trunc(Number(found && (found.anchorID || found.itemID)) || 0);
  return anchorID > 0 ? { systemID: mission.agentSystemID, anchorID } : null;
}

function createCombatMissionFlight(deps = {}) {
  const { flights } = deps;
  if (!flights || typeof flights.get !== "function") throw new TypeError("createCombatMissionFlight requires flights");
  const dutyAnchorOf = typeof deps.dutyAnchorOf === "function" ? deps.dutyAnchorOf : () => null;
  const acceptDwellMs = Number.isFinite(Number(deps.acceptDwellMs)) ? Math.max(0, Number(deps.acceptDwellMs)) : ACCEPT_DWELL_MS;
  const nowOf = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  // v2: the frozen corpFlights owner id wins when it can say (one owner per member, BC3).
  const ownerFor = (characterID) => (typeof flights.ownerOf === "function" ? flights.ownerOf(characterID) : corpWorkOwner(characterID));
  const missingDockLogged = new Set();

  function stateOf(mover) {
    return (mover && mover.intent && mover.intent.missionFlight) || null;
  }

  function save(mover, patch) {
    mover.intent = { ...(mover.intent || {}), missionFlight: { ...(stateOf(mover) || {}), ...patch } };
    if (typeof flights.saveFlight === "function") flights.saveFlight(mover.characterID, { intent: mover.intent });
  }

  // The retry record of the leg that is being refused: { leg, attempts[, gaveUp] } on the saved intent, so a
  // restart keeps the count (the bound survives a reboot).
  function retryOf(mover, leg) {
    const retry = mover && mover.intent && mover.intent.missionRetry;
    return retry && retry.leg === leg ? retry : null;
  }

  function gaveUp(mover, leg) {
    const retry = retryOf(mover, leg);
    return Boolean(retry && retry.gaveUp);
  }

  // Count one refusal of `leg`, arm the next try (or stop after MAX_RETRIES) and save, with the leg's own patch
  // (null = no stage record to write, only the retry record).
  // The return leg is never given up (a pilot must get its mission home and docked): it asks once a minute.
  function retryLater(mover, leg, at, patch, bounded = true) {
    const prior = retryOf(mover, leg);
    const attempts = (prior ? Number(prior.attempts) || 0 : 0) + 1;
    const exhausted = bounded && attempts > MAX_RETRIES;
    mover.intent = { ...(mover.intent || {}), missionRetry: { leg, attempts, ...(exhausted ? { gaveUp: true } : {}) } };
    mover.nextTransitionAtMs = exhausted ? 0 : at + RETRY_MS;
    if (exhausted && log) log.warn(`[combatMissions] ${mover.flightID} gave up the ${leg} leg after ${MAX_RETRIES} refusals; it holds`);
    if (patch) save(mover, patch);
    else if (typeof flights.saveFlight === "function") flights.saveFlight(mover.characterID, { intent: mover.intent });
    return !exhausted;
  }

  function dock(mover, stationID, at) {
    if (typeof flights.dockAt !== "function") {
      if (!missingDockLogged.has("dock")) {
        missingDockLogged.add("dock");
        if (log) log.warn("[combatMissions] flight dockAt() is missing on the corp flights interface: the mission dock cannot land");
      }
      return false;
    }
    const result = flights.dockAt(mover.characterID, stationID, at);
    return !result || result.success !== false;
  }

  function undock(mover, at) {
    if (typeof flights.undock !== "function") {
      if (!missingDockLogged.has("undock")) {
        missingDockLogged.add("undock");
        if (log) log.warn("[combatMissions] flight undock() is missing on the corp flights interface: the mission cannot leave the dock");
      }
      return false;
    }
    const result = flights.undock(mover.characterID, at);
    return !result || result.success !== false;
  }

  function journeyOf(mover) {
    return (mover && mover.missionJourney) || null;
  }

  // Arrived and holding at the destination anchor the leg asked for.
  function atDestination(mover, destination) {
    const journey = journeyOf(mover);
    return Boolean(journey && journey.status === "arrived" && journey.destination &&
      Number(journey.destination.systemID) === Number(destination.systemID) &&
      Number(journey.destination.anchorID) === Number(destination.anchorID));
  }

  // fixR11: the pilot's window is over (intent.windowEndMs). The state is kept on the intent so that a restart
  // does not warn again; a pilot holding no journey is idle (wake 0), one with a journey keeps the journey's wake.
  function windowClosed(mover, at) {
    const endMs = Number(mover && mover.intent && mover.intent.windowEndMs) || 0;
    if (!(endMs > 0) || at < endMs) return false;
    if (!gaveUp(mover, "window")) {
      mover.intent = { ...(mover.intent || {}), missionRetry: { leg: "window", attempts: 0, gaveUp: true } };
      if (log) log.warn(`[combatMissions] ${mover.flightID} window is over: no further mission legs`);
      if (typeof flights.saveFlight === "function") flights.saveFlight(mover.characterID, { intent: mover.intent });
    }
    if (!journeyOf(mover)) mover.nextTransitionAtMs = 0;
    return true;
  }

  // One flight tick (corpFlights registerRole onTick). Returns the new stage or null when there was nothing to do.
  function onTick(mover, at = nowOf()) {
    const mission = missionIntentOf(mover && mover.intent);
    if (!mission) return null;
    const owner = ownerFor(mover.characterID);
    const station = missionStationDestination(mover.intent);
    const duty = missionDutyDestination(mover.intent, dutyAnchorOf);
    let state = stateOf(mover);

    // fixR11: an op owns this flight (rally, hold, release): the mission legs wait, nothing is diverted.
    if (mover.opID) return state ? state.stage : null;
    // fixR11: no new leg and no retry after the pilot's own window end (wake cleared once, said once).
    const windowOver = windowClosed(mover, at);

    if (!state) {
      // The first leg is the window's own assign (lane A) when it already flew; otherwise send it now.
      if (gaveUp(mover, "start")) return null;
      if (windowOver && !journeyOf(mover)) return null;
      if (!journeyOf(mover)) {
        if (typeof flights.assign !== "function") return null;
        const result = flights.assign(mover.characterID, { ownerID: owner, kind: "corp_mission", destination: station, delayMs: 0 }, at);
        if (!result || result.success === false) {
          if (log) log.warn(`[combatMissions] mission flight assign refused for ${mover.flightID}: ${result && result.errorMsg}`);
          // No stage record exists yet: the retry record alone carries the count (no stage is invented).
          retryLater(mover, "start", at, null);
          return null;
        }
      }
      state = { stage: "to_agent", issuedAtMs: at };
      save(mover, state);
      if (log) log.info(`[combatMissions] ${mover.flightID} mission flight assigned: station ${station.anchorID} in ${station.systemID}`);
      return state.stage;
    }

    if (state.stage === "to_agent") {
      if (!atDestination(mover, station)) return state.stage;
      if (!dock(mover, station.anchorID, at)) return state.stage;
      // A docked mover is idle (0 = never due): the accept dwell is the next wake, so the undock actually runs.
      mover.nextTransitionAtMs = at + acceptDwellMs;
      save(mover, { stage: "accepted", acceptedAtMs: at, acceptDueMs: at + acceptDwellMs });
      if (log) log.info(`[combatMissions] ${mover.flightID} accepted the mission at station ${station.anchorID} (docked)`);
      return "accepted";
    }

    if (state.stage === "accepted") {
      if (at < Number(state.acceptDueMs)) return state.stage;
      if (gaveUp(mover, "duty") || windowOver) return state.stage;
      if (!duty) {
        if (log) log.warn(`[combatMissions] no unreachable point for agent system ${station.systemID}; ${mover.flightID} holds at the station`);
        retryLater(mover, "duty", at, { stage: "accepted", dutyMissing: true, retryAtMs: at + RETRY_MS });
        return state.stage;
      }
      // fixR11: in "accepted" this handler holds no journey (dockAt retired the arrived one), so a journey on the
      // pilot is somebody else's (an op rally or its release): wait, never divert it to the duty point.
      if (journeyOf(mover)) return state.stage;
      // A retry finds the pilot already undocked (the refused attempt did undock): that is not a failure.
      if (mover.phase === "docked" && !undock(mover, at)) return state.stage;
      // v2 dockAt retires the arrived journey: the next leg is a fresh assign, not a divert of a journey we no
      // longer hold. A same-system duty point is still a real warp in the journey engine.
      const result = !journeyOf(mover)
        ? flights.assign(mover.characterID, { ownerID: owner, kind: "corp_mission", destination: duty, delayMs: 0 }, at)
        : flights.divert(mover.characterID, owner, duty, at);
      if (!result || result.success === false) {
        if (log) log.warn(`[combatMissions] mission duty divert refused for ${mover.flightID}: ${result && result.errorMsg}`);
        retryLater(mover, "duty", at, { stage: "accepted", dutyRetryAtMs: at + RETRY_MS });
        return state.stage;
      }
      save(mover, { stage: "to_duty", dutyDestination: duty, dutyIssuedAtMs: at });
      return "to_duty";
    }

    if (state.stage === "to_duty") {
      const target = state.dutyDestination || duty;
      if (!atDestination(mover, target)) return state.stage;
      const untilMs = Number(mover.intent.dutyUntilMs ?? mover.intent.windowEndMs);
      if (Number.isFinite(untilMs) && untilMs > at) mover.nextTransitionAtMs = untilMs;
      save(mover, { stage: "duty", dutyStartedAtMs: at });
      return "duty";
    }

    if (state.stage === "duty") {
      const until = Number(state.dutyUntilMs ?? mover.intent.dutyUntilMs ?? mover.intent.windowEndMs);
      if (!Number.isFinite(until) || at < until) return state.stage;
      // fixR11: only the run's own arrived journey is turned round; a journey that is not the duty point's
      // (an op release, the settle's flight home) is not ours to divert to the agent station.
      if (!atDestination(mover, state.dutyDestination || duty)) return state.stage;
      const result = flights.divert(mover.characterID, owner, station, at);
      if (!result || result.success === false) {
        if (log) log.warn(`[combatMissions] mission return divert refused for ${mover.flightID}: ${result && result.errorMsg}`);
        retryLater(mover, "return", at, { stage: "duty", returnRetryAtMs: at + RETRY_MS }, false);
        return state.stage;
      }
      save(mover, { stage: "return", returnIssuedAtMs: at });
      return "return";
    }

    if (state.stage === "return") {
      if (!atDestination(mover, station)) return state.stage;
      if (!dock(mover, station.anchorID, at)) return state.stage;
      // DELIVERED: the pay/LP settle is the simulation's window key, untouched here.
      mover.nextTransitionAtMs = 0; // docked and done: idle until the window role flies it home
      save(mover, { stage: "delivered", deliveredAtMs: at });
      if (log) log.info(`[combatMissions] ${mover.flightID} delivered the mission at station ${station.anchorID} (docked)`);
      return "delivered";
    }

    return state.stage;
  }

  return { onTick, stateOf, missionIntentOf, missionStationDestination, missionDutyDestination, corpWorkOwner };
}

module.exports = { ACCEPT_DWELL_MS, MAX_RETRIES, RETRY_MS, corpWorkOwner, createCombatMissionFlight, missionDutyDestination, missionIntentOf, missionStationDestination };
