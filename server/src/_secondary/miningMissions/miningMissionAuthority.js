"use strict";

const { isDeepStrictEqual } = require("node:util");

// World time is the Living Universe clock's (named API, lazily resolved).
const simNow = () => require("../../modApi").livingSimClock.simNow();

// Which ore, by whom, and where.
//
// Our mining had no answer to any of the three. A fleet was spawned into a
// scene and mined whatever was in front of it: `chooseMineableTargetForMiner`
// is good within a grid -- distance scored with a claim penalty, so miners
// spread across roids -- and blind beyond it. Nothing asked for a particular
// ore, nothing picked a pilot to fetch it, and nothing knew which systems carry
// it.
//
// This is that missing layer. A demand names a typeID and a reason; the layer
// picks a miner, picks a system that carries the ore, sends the miner, watches
// what comes back, and replans onto the next candidate system when a belt turns
// out to be empty.
//
// Three things are deliberately different from Dhaginator's C3, which is the
// reference for the *shape*:
//
//   - **No single-mission lock.** His authority throws
//     C3_CONTROLLED_RESEARCH_MISSION_ALREADY_ACTIVE if a second mission is
//     requested, because his 607 proven missions ran strictly one after another.
//     That is a research-harness constraint. Ours runs many pilots at once,
//     which is why every write here is keyed per mission rather than per
//     process.
//   - **Our physics, not his timers.** Where he schedules a timer for a warp
//     leg, we already have a warp. This layer issues the order -- it assigns a
//     duty route to a living-universe miner flight -- and then waits. The
//     flight machine owns departure, travel, materialisation and the cycle. A
//     mission that simulated the journey itself would be a second opinion about
//     where a ship is, and a miner in two places is the failure this seam
//     exists to prevent.
//   - **The static table locates; the runtime decides.** `systemsForAsteroidType`
//     says a system carries Veldspar. Whether a roid of it exists right now is
//     answered by the persisted runtime state, which is what the miner reports
//     back. A system that turns out to be empty is recorded in `triedSystemIDs`
//     and never offered to this mission again.

const PHASE = Object.freeze({
  PLANNING: "planning",
  ASSIGNED: "assigned",
  MINING: "mining",
  RETURNING: "returning",
  COMPLETE: "complete",
  FAILED: "failed",
});

const CLOSED_PHASES = new Set([PHASE.COMPLETE, PHASE.FAILED]);

const REASONS = Object.freeze([
  "manufacturing-material-requirement",
  "corporation-stock-for-future-resale",
  "operator-request",
]);

// How long a mission may sit in one phase before the layer gives up on it and
// replans. A miner that never arrives is indistinguishable from a miner that
// arrived and found nothing, and both want the same answer: try elsewhere.
const DEFAULT_PHASE_TIMEOUT_MS = 30 * 60 * 1_000;
const DEFAULT_MAX_TRIED_SYSTEMS = 12;
const DANGER_WAIT = "DANGER_WAIT";
const MAX_GREEN_CANDIDATES = 8; // greens collected for the nearest-home ordering (LU Mining)
// A miner sent to a belt in another system is crossing gates for most of the
// phase, and a crossing is legitimately longer than a mining trip. It still
// gets a bound -- a claim held for ever is a miner no other mission can have --
// but a generous one, and running it out means "this miner never got there"
// rather than "that belt was empty", so the system is not struck off for it.
const RELOCATION_TIMEOUT_MULTIPLIER = 3;
// An ice request that cannot be planned (no capable fleet, oversized, nothing
// reachable) retries with a growing delay and is failed after this long, so the
// demand key closes, takes the demand layer's failure backoff and can be raised
// again at a size the world can satisfy. Without a bound a stuck request stays
// open for ever and every later request for the key is deduped into it.
const DEFAULT_ICE_PLANNING_LIFETIME_MS = 2 * 60 * 60 * 1_000;
const DEFAULT_ICE_PLANNING_BACKOFF_MAX_MS = 10 * 60 * 1_000;
// Persisted diagnostics and claim history are bounded: a row is rewritten and
// flushed on every ice save, so its size is a per-tick cost.
const DISCOVERY_SAMPLE_ROWS = 3;
const ICE_CLAIM_HISTORY_LIMIT = 8;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, 0);
  return numeric > 0 ? numeric : fallback;
}

function normalizeText(value, maximumLength = 120) {
  return String(value === undefined || value === null ? "" : value)
    .trim()
    .slice(0, maximumLength);
}

function normalizeFamily(value, fallback = "ore") {
  return String(value || "").trim().toLowerCase() || fallback;
}

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Discovery reports one rejection row per ineligible miner flight, which at fleet
// scale is thousands of rows. Persist counts by reason and a few samples.
function compactDiscovery(diagnostics) {
  if (!diagnostics || typeof diagnostics !== "object") return null;
  const compact = cloneValue(diagnostics);
  const rows = Array.isArray(compact.fleetRejections) ? compact.fleetRejections : [];
  delete compact.fleetRejections;
  if (rows.length > 0 || diagnostics.fleetRejections !== undefined) {
    const byReason = {};
    for (const row of rows) {
      const reason = normalizeText(row && row.reason, 80) || "UNKNOWN";
      byReason[reason] = (byReason[reason] || 0) + 1;
    }
    compact.fleetRejectionCount = rows.length;
    compact.fleetRejectionsByReason = byReason;
    compact.fleetRejectionSamples = rows.slice(0, DISCOVERY_SAMPLE_ROWS);
  }
  return compact;
}

// What changes between two passes of a healthy mission is only its clock fields.
function missionSignature(mission) {
  return JSON.stringify(mission, (key, value) => (
    key === "updatedAtMs" || key === "remainingMs" ? undefined : value
  ));
}

function createMiningMissionAuthority(dependencies = {}) {
  const store = dependencies.store;
  if (!store || typeof store.saveMission !== "function") {
    throw new Error("A mining mission store is required.");
  }
  // "Which systems carry this ore" -- the static index, injected so the
  // authority runs in the fast lane without a game database behind it.
  const resourceIntelligence = dependencies.resourceIntelligence || null;
  // The living-universe miner fleet: which flights exist, which are free, and
  // how to send one somewhere. This is the only way a mission moves a ship.
  const minerFleet = dependencies.minerFleet || null;
  const now = typeof dependencies.now === "function" ? dependencies.now : () => simNow();
  const log = dependencies.logger || null;
  // Danger map (owner Idea 10): red systems are skipped when choosing where an ore order mines.
  const danger = dependencies.danger || null;
  // Gate jumps between two systems (marketTopology.getJumpCount, cached); only used to order the
  // green candidates once a red one was skipped.
  const jumpCount = typeof dependencies.jumpCount === "function" ? dependencies.jumpCount : null;
  const stationSystemID = typeof dependencies.stationSystemID === "function" ? dependencies.stationSystemID : () => 0;
  const dangerLog = typeof dependencies.dangerLog === "function"
    ? dependencies.dangerLog
    : (fields) => require("../livingPilotLog/livingPilotLog").logPilotState(fields);
  const phaseTimeoutMs = Math.max(
    60_000,
    toInt(dependencies.phaseTimeoutMs, DEFAULT_PHASE_TIMEOUT_MS),
  );
  const maxTriedSystems = Math.max(
    1,
    toInt(dependencies.maxTriedSystems, DEFAULT_MAX_TRIED_SYSTEMS),
  );

  let missionSerial = 0;
  let planningSequence = 0;
  let pendingPlanningOrder = null;
  const pendingDurableMissionIDs = new Set();
  // Derived diagnostics only: one last reason per wing awaiting release. A
  // completed release clears it; the tick drops rows no longer in its work list.
  const pendingReleaseWarnings = new Map();
  const clock = dependencies.clock || (() => performance.now());
  const maxPlanningPerTick = Math.max(1, toInt(dependencies.maxPlanningPerTick, 4));
  const planningBudgetMs = Math.max(1, toInt(dependencies.planningBudgetMs, 10));
  const assignmentRetryMs = Math.max(1, toInt(dependencies.assignmentRetryMs, 30_000));
  const icePlanningLifetimeMs = Math.max(
    1,
    toInt(dependencies.icePlanningLifetimeMs, DEFAULT_ICE_PLANNING_LIFETIME_MS),
  );
  const orePlanningLifetimeMs = Math.max(1, toInt(dependencies.orePlanningLifetimeMs, DEFAULT_ICE_PLANNING_LIFETIME_MS));
  const icePlanningBackoffMaxMs = Math.max(
    assignmentRetryMs,
    toInt(dependencies.icePlanningBackoffMaxMs, DEFAULT_ICE_PLANNING_BACKOFF_MAX_MS),
  );

  // Open missions, plus closed rows still carrying a flight release the tick has
  // to finish. Hot paths read this instead of listing, cloning and sorting up to
  // maxClosedMissions rows of history on every call.
  function listUnsettledMissions() {
    const unsettled = typeof store.listUnsettledMissions === "function"
      ? store.listUnsettledMissions(CLOSED_PHASES) : store.listMissions().filter(mission => (
      !CLOSED_PHASES.has(String(mission && mission.phase || "")) ||
      Boolean(mission && mission.pendingFlightRelease)
    ));
    // A return can clear its last release marker before its receipt is durable.
    // Keep that closed row in the work list until the existing fence acknowledges it.
    if (pendingDurableMissionIDs.size) {
      const listed = new Set(unsettled.map(mission => String(mission.missionID)));
      for (const id of pendingDurableMissionIDs) {
        if (listed.has(id)) continue;
        const mission = store.getMission(id);
        if (mission) unsettled.push(mission);
        else pendingDurableMissionIDs.delete(id);
      }
    }
    return unsettled;
  }

  function warn(message) {
    if (log && typeof log.warn === "function") {
      log.warn(`[MiningMissions] ${message}`);
    }
  }

  function isIceMission(mission) {
    return normalizeFamily(mission && mission.resourceFamily) === "ice";
  }

  function persistMission(mission, options = {}) {
    const id = String(mission.missionID || "");
    // #430a: retry the frozen after-image, rather than creating a fresh worker
    // batch on every visit and waiting forever for that newer batch in turn.
    const unchanged = options.newMission !== true && typeof store.getMission === "function" &&
      isDeepStrictEqual(store.getMission(id), mission);
    const writeResult = unchanged ? { success: true } : store.saveMission(mission);
    const durable = options.durable === true || isIceMission(mission) || pendingDurableMissionIDs.has(id);
    if (!writeResult.success || !durable || typeof store.flush !== "function") {
      return writeResult;
    }
    const flushResult = store.flush();
    if (flushResult && flushResult.success === true) {
      pendingDurableMissionIDs.delete(id);
      return writeResult;
    }
    pendingDurableMissionIDs.add(id);
    return {
      ...flushResult,
      success: false,
      errorMsg: String(flushResult && flushResult.errorMsg || "DURABLE_FLUSH_FAILED"),
    };
  }

  function nextMissionID(nowMs) {
    missionSerial += 1;
    return `MM-${nowMs}-${String(missionSerial).padStart(4, "0")}`;
  }

  function syncPlanningSequence(missions) {
    for (const mission of missions) {
      planningSequence = Math.max(
        planningSequence,
        toPositiveInt(mission && mission.planningQueueOrder, 0),
      );
    }
  }

  function nextPlanningOrder() {
    planningSequence += 1;
    return planningSequence;
  }

  function comparePlanningOrder(left, right) {
    const leftOrder = toPositiveInt(left && left.planningQueueOrder, 0);
    const rightOrder = toPositiveInt(right && right.planningQueueOrder, 0);
    if (leftOrder && rightOrder && leftOrder !== rightOrder) {
      return leftOrder - rightOrder;
    }
    if (Boolean(leftOrder) !== Boolean(rightOrder)) {
      // Old saves predate the durable order. Let every legacy row take one turn
      // before work that already has a place at the back of the queue.
      return leftOrder ? 1 : -1;
    }
    return (
      toInt(left && left.createdAtMs, 0) - toInt(right && right.createdAtMs, 0) ||
      String(left && left.missionID || "").localeCompare(String(right && right.missionID || ""))
    );
  }

  // A mission serial that resumes above whatever is already on disk, so a
  // restart cannot mint an ID that collides with a mission still in flight.
  function resume() {
    const missions = store.listMissions();
    syncPlanningSequence(missions);
    for (const mission of missions) {
      const serial = toInt(String(mission.missionID || "").split("-").pop(), 0);
      if (serial > missionSerial) {
        missionSerial = serial;
      }
    }
    const open = missions.filter((mission) => !CLOSED_PHASES.has(String(mission.phase || "")));
    for (const mission of open) {
      if (isIceMission(mission)) pendingDurableMissionIDs.add(String(mission.missionID || ""));
    }
    return {
      missionCount: missions.length,
      openCount: open.length,
      openMissionIDs: open.map((mission) => mission.missionID),
    };
  }

  // Demand in: a typeID and a reason, which is the whole trigger. Ours had none
  // at all -- a scene came up, or an operator typed a command.
  function requestMission(request = {}) {
    const nowMs = toInt(request.nowMs, now());
    const typeID = toPositiveInt(request.typeID, 0);
    const reason = normalizeText(request.reason);
    if (typeID <= 0) {
      return { success: false, errorMsg: "ORE_TYPE_REQUIRED" };
    }
    if (!reason) {
      return { success: false, errorMsg: "REASON_REQUIRED" };
    }
    if (!REASONS.includes(reason)) {
      return { success: false, errorMsg: "REASON_NOT_RECOGNISED" };
    }
    const requestedUnits = toPositiveInt(request.requestedUnits, 0);
    if (requestedUnits <= 0) {
      return { success: false, errorMsg: "REQUESTED_UNITS_REQUIRED" };
    }

    const corporationID = toPositiveInt(request.corporationID, 0);
    const stationID = toPositiveInt(request.stationID, 0);
    const resourceFamily = normalizeFamily(request.resourceFamily);
    if (corporationID > 0 && stationID > 0) {
      const existing = listUnsettledMissions().find(candidate => (
        candidate &&
        !CLOSED_PHASES.has(String(candidate.phase || "")) &&
        toPositiveInt(candidate.corporationID, 0) === corporationID &&
        toPositiveInt(candidate.stationID, 0) === stationID &&
        toPositiveInt(candidate.typeID, 0) === typeID &&
        normalizeFamily(candidate.resourceFamily) === resourceFamily
        && (!request.demandID || !candidate.demandID || candidate.demandID === request.demandID)
      ));
      if (existing) {
        const durability = finishPendingDurability(existing);
        if (!durability.success) return { ...durability, duplicate: true };
        const reply = { success: true, duplicate: true };
        if (requestedUnits !== toInt(existing.requestedUnits, 0)) {
          // A larger request is honoured only while the mission is still being
          // planned and has not been clamped to what the world can supply;
          // otherwise a flight or field claim is already sized to the old figure.
          const raisable = requestedUnits > toInt(existing.requestedUnits, 0) &&
            existing.phase === PHASE.PLANNING && !existing.iceClaim &&
            existing.requestedUnitsBeforeClamp === undefined;
          if (raisable) {
            existing.requestedUnits = requestedUnits;
            existing.updatedAtMs = nowMs;
            const raised = persistMission(existing);
            if (raised.success) reply.requestedUnitsRaised = true;
            else if (raised.pending === true) return { ...raised, duplicate: true };
            else reply.requestedUnitsIgnored = requestedUnits;
          } else {
            reply.requestedUnitsIgnored = requestedUnits;
          }
        }
        reply.data = cloneValue(existing);
        return reply;
      }
    }

    const mission = {
      missionID: nextMissionID(nowMs),
      demandID: normalizeText(request.demandID, 120) || null,
      phase: PHASE.PLANNING,
      typeID,
      typeName: normalizeText(request.typeName),
      reason,
      requestedUnits,
      mineralTypeID: toPositiveInt(request.mineralTypeID, 0),
      deliveredUnits: 0,
      corporationID,
      stationID,
      destinationSystemID: toPositiveInt(request.destinationSystemID || request.requestedSystemID, 0),
      factionID: toPositiveInt(request.factionID, 0),
      systemID: 0,
      resourceFamily,
      requiredIceSupply: resourceFamily === "ice" && request.requiredIceSupply === true,
      flightID: null,
      routeID: null,
      triedSystemIDs: [],
      phaseEnteredAtMs: nowMs,
      // What the resume path reads: how long was left on this phase's clock
      // when the process last wrote the row.
      remainingMs: phaseTimeoutMs,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      closedAtMs: 0,
      lastError: null,
      planningQueueOrder: nextPlanningOrder(),
    };
    const writeResult = persistMission(mission, { newMission: true });
    if (!writeResult.success) {
      return writeResult;
    }
    return { success: true, data: cloneValue(mission) };
  }

  function setPhase(mission, phase, nowMs, reason = null) {
    mission.phase = phase;
    mission.phaseEnteredAtMs = nowMs;
    mission.remainingMs = phaseTimeoutMs;
    mission.updatedAtMs = nowMs;
    delete mission.planningWaitCount;
    if (CLOSED_PHASES.has(phase)) {
      mission.closedAtMs = nowMs;
    }
    if (reason !== null) {
      mission.lastError = reason;
    }
    return mission;
  }

  // The type the plain-grade fallback would switch to, without touching the order.
  function baseGradeProbe(mission) {
    const copy = cloneValue(mission);
    return require("../oreGradeFallback").applyFallback(copy, dependencies.typeName,
      dependencies.refiningProfile, dependencies.mineralForDemand) ? copy.typeID : 0;
  }

  function useBaseGrade(mission) {
    return require("../oreGradeFallback").applyFallback(mission, dependencies.typeName,
      dependencies.refiningProfile, dependencies.mineralForDemand);
  }

  function fail(mission, nowMs, reason) {
    if (isIceMission(mission)) archiveIceClaim(mission, nowMs, "released", reason);
    releaseFlight(mission, nowMs);
    return setPhase(mission, PHASE.FAILED, nowMs, reason);
  }

  function releaseFlight(mission, nowMs) {
    if (mission.nextStopFlightID) {
      minerFleet?.releaseWaitingMiner?.(mission.nextStopFlightID, mission.missionID);
      delete mission.nextStopFlightID;
    }
    if (!mission.flightID || !minerFleet || typeof minerFleet.releaseMiner !== "function") {
      mission.flightID = null;
      return;
    }
    if (isIceMission(mission)) {
      mission.pendingFlightRelease ||= {
        flightID: mission.flightID,
        missionID: mission.missionID,
        requestedAtMs: nowMs,
      };
      return;
    }
    releaseFlightNow(mission, nowMs);
  }

  function releaseFlightNow(mission, nowMs) {
    const flightID = normalizeText(
      mission && mission.pendingFlightRelease && mission.pendingFlightRelease.flightID ||
      mission && mission.flightID,
      80,
    );
    if (!flightID || !minerFleet || typeof minerFleet.releaseMiner !== "function") {
      if (mission) {
        mission.flightID = null;
        delete mission.pendingFlightRelease;
      }
      return true;
    }
    try {
      const released = minerFleet.releaseMiner(flightID, {
        nowMs,
        missionID: mission.missionID,
        resourceFamily: mission.resourceFamily,
      });
      // A flight that no longer exists in a loaded universe, or that another order
      // now owns, has nothing of this order's left to release.
      if (["MINER_FLIGHT_NOT_FOUND", "MINER_CLAIMED_ELSEWHERE"].includes(released?.errorMsg) && !isIceMission(mission)) {
        mission.flightID = null;
        delete mission.pendingFlightRelease;
        return true;
      }
      if (!released || released.success !== true) {
        warnPendingRelease(flightID,
          `releasing ${flightID} is pending: ` +
          String(released && released.errorMsg || "MINER_RELEASE_PENDING"),
        );
        return false;
      }
    } catch (error) {
      warnPendingRelease(flightID, `releasing ${flightID} threw: ${String(error && error.message || error)}`);
      return false;
    }
    pendingReleaseWarnings.delete(flightID);
    mission.flightID = null;
    delete mission.pendingFlightRelease;
    return true;
  }

  function warnPendingRelease(flightID, message) {
    if (pendingReleaseWarnings.get(flightID) === message) return;
    pendingReleaseWarnings.set(flightID, message);
    warn(message);
  }

  function finishPendingRelease(mission, nowMs) {
    if (!mission || !mission.pendingFlightRelease) return { success: true, mission };
    if (mission.pendingFlightRelease.capsuleerReturnLossID) return { success: true, mission };
    // Terminal/cancelled requests still own recovery custody. Preserve final
    // destruction receipts before releasing the only flight-side copy.
    if (typeof minerFleet?.reportMiner === "function") {
      const report = minerFleet.reportMiner(mission.pendingFlightRelease.flightID,
        { missionID: mission.missionID, nowMs });
      const state = report?.success ? report.data || {} : {};
      // A re-used miner reports another order's trip: none of it is this order's.
      const foreign = Boolean(state.missionID) && state.missionID !== mission.missionID;
      const lossesChanged = report?.success && !foreign && recordReportedCargoLoss(mission, state);
      const deliveredUnits = foreign ? 0 : toPositiveInt(state.deliveredUnits, 0);
      let deliveryChanged = false;
      if (deliveredUnits > 0 && state.deliveryID) {
        mission.deliveryReceipts ||= {};
        if (!mission.deliveryReceipts[state.deliveryID]) {
          mission.deliveryReceipts[state.deliveryID] = deliveredUnits;
          mission.deliveredUnits = toPositiveInt(mission.deliveredUnits, 0) + deliveredUnits;
          deliveryChanged = true;
        }
      }
      // Preserve the closed request's phase and released claim. Recovery credit
      // is a receipt for existing cargo, not permission to reopen its demand.
      if (lossesChanged || deliveryChanged) {
        const recorded = persistMission(mission);
        if (!recorded.success) return { ...recorded, mission };
      }
    }
    if (!releaseFlightNow(mission, nowMs)) {
      return { success: false, mission, errorMsg: "MINER_RELEASE_PENDING" };
    }
    const writeResult = persistMission(mission, { durable: Boolean(mission.capsuleerHold) });
    return writeResult.success
      ? { success: true, mission }
      : { ...writeResult, mission };
  }

  function recordReportedCargoLoss(mission, state) {
    let changed = false;
    const receipts = { ...(state.lossReceipts || {}) };
    const legacyID = normalizeText(state.lossID, 180);
    if (legacyID && !Object.hasOwn(receipts, String(state.lossID))) {
      receipts[legacyID] = toPositiveInt(state.lostUnits, 0);
    }
    for (const [receiptID, rawUnits] of Object.entries(receipts)) {
      const units = toPositiveInt(rawUnits, 0);
      if (!receiptID || units <= 0) continue;
      mission.lossReceipts ||= {};
      if (!mission.lossReceipts[receiptID]) {
        mission.lossReceipts[receiptID] = units;
        mission.lostUnits = toPositiveInt(mission.lostUnits, 0) + units;
        changed = true;
      }
    }
    return changed;
  }

  function finishPendingDurability(mission) {
    if (!mission || !pendingDurableMissionIDs.has(String(mission.missionID || ""))) {
      return { success: true };
    }
    const writeResult = persistMission(mission);
    return writeResult;
  }

  function activeIceClaims() {
    return listUnsettledMissions()
      .filter(candidate => !CLOSED_PHASES.has(String(candidate.phase || "")))
      .map(candidate => candidate && candidate.iceClaim)
      .filter(claim => claim && String(claim.status || "active") === "active")
      .map(claim => cloneValue(claim));
  }

  function closeIceClaim(mission, nowMs, status, reason = null) {
    if (!mission || !mission.iceClaim || mission.iceClaim.status !== "active") return;
    mission.iceClaim.status = status;
    mission.iceClaim.remainingUnits = 0;
    mission.iceClaim.closedAtMs = nowMs;
    if (reason) mission.iceClaim.closeReason = reason;
  }

  function archiveIceClaim(mission, nowMs, status, reason = null) {
    if (!mission || !mission.iceClaim) return;
    closeIceClaim(mission, nowMs, status, reason);
    mission.iceClaimHistory ||= [];
    if (!mission.iceClaimHistory.some(claim => claim.claimID === mission.iceClaim.claimID &&
        claim.closedAtMs === mission.iceClaim.closedAtMs)) {
      mission.iceClaimHistory.push(cloneValue(mission.iceClaim));
      if (mission.iceClaimHistory.length > ICE_CLAIM_HISTORY_LIMIT) {
        mission.iceClaimHistory.splice(0, mission.iceClaimHistory.length - ICE_CLAIM_HISTORY_LIMIT);
      }
    }
    delete mission.iceClaim;
    delete mission.icePlan;
  }

  // Where. The static table gives candidate systems for the ore; the ones this
  // mission has already found empty are struck off, and so are the ones no
  // miner can be sent to.
  function chooseSystem(mission, nowMs = now(), options = {}) {
    if (!resourceIntelligence) {
      return { success: false, errorMsg: "RESOURCE_INTELLIGENCE_UNAVAILABLE" };
    }
    const tried = new Set(mission.triedSystemIDs.map((systemID) => toPositiveInt(systemID, 0)));
    const family = normalizeFamily(mission.resourceFamily);
    if (family === "ice" && minerFleet && typeof minerFleet.planKnownSpaceIce === "function") {
      const remainingUnits = Math.max(0, mission.requestedUnits - mission.deliveredUnits);
      const plan = minerFleet.planKnownSpaceIce({
        ...cloneValue(mission),
        requestedUnits: remainingUnits,
        claims: activeIceClaims(),
      });
      if (!plan || plan.success !== true) {
        return {
          success: false,
          errorMsg: String(plan && plan.errorMsg || "KNOWN_SPACE_ICE_DISCOVERY_FAILED"),
          wait: true,
          diagnostics: compactDiscovery(plan && plan.data && plan.data.diagnostics),
        };
      }
      const data = cloneValue(plan.data);
      data.diagnostics = compactDiscovery(data.diagnostics);
      return { success: true, data, dynamicIce: true };
    }
    const lookup = family === "ice"
      ? resourceIntelligence.systemsForResourceType
      : resourceIntelligence.systemsForResourceType || resourceIntelligence.systemsForAsteroidType;
    if (typeof lookup !== "function") {
      return { success: false, errorMsg: "RESOURCE_INTELLIGENCE_UNAVAILABLE" };
    }
    const candidates = ((family === "ice"
      ? lookup.call(resourceIntelligence, mission.typeID, family)
      : resourceIntelligence.systemsForResourceType
        ? lookup.call(resourceIntelligence, mission.typeID, family)
        : lookup.call(resourceIntelligence, mission.typeID)) || [])
      .map((systemID) => toPositiveInt(systemID, 0))
      .filter((systemID) => systemID > 0 && !tried.has(systemID));
    if (candidates.length <= 0) {
      return { success: false, errorMsg: "NO_CANDIDATE_SYSTEMS" };
    }
    if (!minerFleet || typeof minerFleet.listMinableSystems !== "function") {
      return { success: true, data: { systemID: candidates[0], routeID: null } };
    }
    // A candidate system is only reachable if the miner fleet has a duty route
    // into it -- a station to dock at and a belt to work. Sending a miner to a
    // system with neither is how a mission reports success against nothing.
    const routesBySystemID = new Map(
      (minerFleet.listMinableSystems(mission) || [])
        .map((entry) => [toPositiveInt(entry && entry.systemID, 0), entry])
        .filter(([systemID]) => systemID > 0),
    );
    const checksBelt = typeof minerFleet.beltCarriesType === "function";
    // Red systems this order would otherwise use (in the index's own order, at most 50 looked at).
    const factionID = toPositiveInt(mission.factionID, 0);
    const watchDanger = Boolean(danger && factionID && family === "ore" && danger.hasReds(factionID, nowMs));
    const redSkipped = [];
    // b26 (review F1): a live Incursion system is never a pick, for every family (ore, ice, gas):
    // one Set lookup each. Only such systems left = the order waits docked like all-red (3A).
    const incursionBlocked = danger && typeof danger.isBlocked === "function" &&
      typeof danger.blockedCount === "function" && danger.blockedCount() > 0
      ? (systemID) => danger.isBlocked(systemID) : null;
    let incursionSkipped = 0;
    // Once a red candidate was skipped, the green ones are collected (at most 50) and the nearest to
    // the order's destination wins; with no red skipped the first valid candidate wins as before.
    const greens = [];
    const pickGreen = (green) => {
      if (redSkipped.length && !options.quiet) {
        dangerLog({
          scope: "observed", flightID: mission.flightID || mission.missionID, systemID: green.systemID,
          from: String(redSkipped[0].systemID), to: String(green.systemID), reason: "dangerSkipBelt",
          extra: { mission: mission.missionID },
        });
      }
      return { success: true, data: { systemID: green.systemID, routeID: green.routeID } };
    };
    const homeSystemID = toPositiveInt(mission.destinationSystemID, 0) ||
      toPositiveInt(stationSystemID(toPositiveInt(mission.stationID, 0)), 0);
    for (const systemID of candidates) {
      if (greens.length >= MAX_GREEN_CANDIDATES) break;
      const route = routesBySystemID.get(systemID);
      if (!route) {
        continue;
      }
      // The static table locates; the runtime decides. A system that carries
      // Veldspar on paper and has no Veldspar roid on its belt right now is
      // struck off here rather than fourteen jumps later.
      if (checksBelt && !minerFleet.beltCarriesType(route, mission.typeID)) {
        if (!mission.triedSystemIDs.includes(systemID)) {
          mission.triedSystemIDs.push(systemID);
        }
        continue;
      }
      if (incursionBlocked && incursionBlocked(systemID)) {
        incursionSkipped += 1;
        continue;
      }
      // isRed is an O(1) memory read, so red candidates are skipped without a cap; the existing belt
      // checks above still apply to every candidate that is not red.
      if (watchDanger && danger.isRed(factionID, systemID, nowMs)) {
        redSkipped.push({ systemID, routeID: normalizeText(route.routeID) || null });
        continue;
      }
      if (redSkipped.length && jumpCount && homeSystemID) {
        greens.push({ systemID, routeID: normalizeText(route.routeID) || null });
        continue;
      }
      return pickGreen({ systemID, routeID: normalizeText(route.routeID) || null });
    }
    if (greens.length) {
      let best = greens[0];
      let bestJumps = Infinity;
      for (const green of greens) {
        const known = jumpCount(homeSystemID, green.systemID);
        const jumps = known === undefined || known === null ? NaN : Number(known); // a cache miss is ignored
        if (Number.isFinite(jumps) && jumps >= 0 && jumps < bestJumps) {
          best = green;
          bestJumps = jumps;
        }
      }
      return pickGreen(best);
    }
    if (redSkipped.length) {
      // Every system this order may use is red. After 2 h of that the least recently attacked one
      // is mined aligned to its station (owner Q4); until then the order waits docked.
      const pick = danger.pickMiningSystem({ factionID, candidates: redSkipped.map((row) => row.systemID), nowMs });
      const chosen = redSkipped.find((row) => row.systemID === pick.systemID);
      if (pick.mode === "allRedMine" && chosen) {
        if (!options.quiet) dangerLog({
          scope: "observed", flightID: mission.flightID || mission.missionID, systemID: chosen.systemID,
          from: "waiting", to: "mining", reason: "dangerAllRedMine", extra: { mission: mission.missionID },
        });
        return { success: true, data: { systemID: chosen.systemID, routeID: chosen.routeID, allRedPick: true } };
      }
      return { success: false, errorMsg: "ALL_CANDIDATES_RED", waitUntilMs: pick.untilMs || 0 };
    }
    if (incursionSkipped) {
      return { success: false, errorMsg: "ALL_CANDIDATES_RED",
        waitUntilMs: nowMs + require("../livingDangerMap").BLOCKED_RECHECK_MS };
    }
    return { success: false, errorMsg: "NO_REACHABLE_CANDIDATE_SYSTEM" };
  }

  // An ice request that could not be planned this turn. Retry with a growing
  // delay, and give up once the request has outlived its planning lifetime.
  function deferIcePlanning(mission, nowMs, reason) {
    archiveIceClaim(mission, nowMs, "released", reason);
    const waitedMs = nowMs - toInt(mission.phaseEnteredAtMs, nowMs);
    if (waitedMs >= icePlanningLifetimeMs) {
      return fail(mission, nowMs, `ICE_PLANNING_TIMED_OUT:${reason}`);
    }
    const attempts = toPositiveInt(mission.planningWaitCount, 0) + 1;
    mission.planningWaitCount = attempts;
    mission.lastError = reason;
    // Budget-limited discovery is expected to clear on its own within a few
    // slices, so it keeps the base interval; everything else backs off.
    const delayMs = reason === "ICE_DISCOVERY_BACKLOG"
      ? assignmentRetryMs
      : Math.min(icePlanningBackoffMaxMs, assignmentRetryMs * (2 ** Math.min(attempts - 1, 16)));
    mission.nextAssignmentAtMs = nowMs + delayMs;
    mission.updatedAtMs = nowMs;
    return mission;
  }

  // An oversized request would wait for ever: no field will ever hold it. Size it
  // to the largest field that could, counting what has already been delivered.
  function clampIceRequest(mission, nowMs, diagnostics) {
    const remainingUnits = Math.max(0, mission.requestedUnits - mission.deliveredUnits);
    const largestFreeUnits = toPositiveInt(diagnostics && diagnostics.largestFreeUnits, 0);
    if (largestFreeUnits <= 0 || largestFreeUnits >= remainingUnits) return false;
    if (mission.requestedUnitsBeforeClamp === undefined) {
      mission.requestedUnitsBeforeClamp = mission.requestedUnits;
    }
    mission.requestedUnits = mission.deliveredUnits + largestFreeUnits;
    mission.lastError = "ICE_REQUEST_CLAMPED";
    mission.updatedAtMs = nowMs;
    delete mission.nextAssignmentAtMs;
    return true;
  }

  // Pilot out. His picks the first entry-tier Ore Miner docked at its own
  // corporation's HQ with an empty hold; ours asks the miner fleet for a flight
  // that is free, because the flight is what actually flies.
  function assignMission(mission, nowMs) {
    // A pending release can credit the last ice while an old timed-out order
    // is already planning. Close it before discovery or the planning deadline.
    if (isIceMission(mission) && mission.deliveredUnits >= mission.requestedUnits) {
      closeIceClaim(mission, nowMs, "fulfilled", "request-complete");
      releaseFlight(mission, nowMs);
      return setPhase(mission, PHASE.COMPLETE, nowMs, null);
    }
    const lifetime = isIceMission(mission) ? icePlanningLifetimeMs : orePlanningLifetimeMs;
    // An order waiting out a red danger map is not a stuck plan: the 2 h all-red rule ends it.
    if (mission.lastError !== DANGER_WAIT && nowMs - toInt(mission.phaseEnteredAtMs, nowMs) >= lifetime) {
      return fail(mission, nowMs, `${isIceMission(mission) ? "ICE" : "ORE"}_PLANNING_TIMED_OUT:${mission.lastError || "UNASSIGNED"}`);
    }
    if (Number(mission.nextAssignmentAtMs) > nowMs || Number(mission.capsuleerHold?.holdUntilMs) > nowMs) return mission;
    // The red wait is over: whatever this attempt finds, the planning clock starts again from here
    // (an order that waited 3 h must not fail on its old phaseEnteredAtMs).
    const wasDangerWait = mission.lastError === DANGER_WAIT;
    if (wasDangerWait) {
      mission.lastError = null;
      mission.phaseEnteredAtMs = nowMs;
    }
    const preparation = minerFleet?.prepareMiner?.({ ...mission, nowMs });
    if (preparation?.data?.nextStopFlightID) mission.nextStopFlightID = preparation.data.nextStopFlightID;
    else if (preparation?.data?.nextStopFlightID === null) delete mission.nextStopFlightID;
    if (preparation && !preparation.success) {
      mission.lastError = preparation.errorMsg;
      mission.nextAssignmentAtMs = nowMs + assignmentRetryMs;
      return mission;
    }
    // A saved field booking is already the result of the bounded world search.
    // Dispatch that selection after its durable save; the native claim rechecks
    // the crew, route, generation and live supply before starting the journey.
    const choice = isIceMission(mission) && mission.iceClaim?.status === "active" && mission.icePlan
      ? { success: true, data: cloneValue(mission.icePlan), dynamicIce: true }
      : chooseSystem(mission, nowMs);
    if (!choice.success) {
      if (isIceMission(mission) && choice.wait === true) {
        mission.lastDiscovery = choice.diagnostics || null;
        // Keep an unreachable order refused while freeing its home-belt crew.
        // Search backlog and temporary field claims retain their booking.
        if (choice.errorMsg === "NO_REACHABLE_PERMITTED_ICE_FIELD" && mission.nextStopFlightID) {
          minerFleet.releaseWaitingMiner?.(mission.nextStopFlightID, mission.missionID);
          delete mission.nextStopFlightID;
        }
        // A field claim only buys an assignment. If the selected supply can no
        // longer produce one, keeping the reservation would strand those units
        // while this mission waits for its next planning turn.
        if (choice.errorMsg === "INSUFFICIENT_UNCOMMITTED_ICE" &&
            clampIceRequest(mission, nowMs, choice.diagnostics)) {
          archiveIceClaim(mission, nowMs, "released", mission.lastError);
          return mission;
        }
        return deferIcePlanning(mission, nowMs, choice.errorMsg);
      }
      // Every allowed system is red: the plain grade (#330 rule) gets one try, then the order waits
      // docked with nothing claimed until the next red expires.
      if (choice.errorMsg === "ALL_CANDIDATES_RED") {
        // The plain grade is only taken when it has a green system; else the order keeps its grade
        // (nothing is changed on the order) and waits.
        const baseTypeID = baseGradeProbe(mission);
        const baseChoice = baseTypeID ? chooseSystem({ ...mission, typeID: baseTypeID }, nowMs, { quiet: true }) : null;
        if (baseChoice && baseChoice.success && baseChoice.data.allRedPick !== true && useBaseGrade(mission)) {
          mission.lastError = "GRADE_FALLBACK:ALL_CANDIDATES_RED";
          return persistMission(mission).success ? mission : fail(mission, nowMs, choice.errorMsg);
        }
        if (!wasDangerWait) {
          dangerLog({
            scope: "observed", flightID: mission.flightID || mission.missionID, systemID: mission.systemID || 0,
            from: "planning", to: "waiting", reason: "dangerWait", extra: { mission: mission.missionID },
          });
        }
        // Nothing stays held while waiting: the waiting miner is let go, no claim exists yet.
        if (mission.nextStopFlightID) {
          minerFleet.releaseWaitingMiner?.(mission.nextStopFlightID, mission.missionID);
          delete mission.nextStopFlightID;
        }
        mission.lastError = DANGER_WAIT;
        mission.nextAssignmentAtMs = Math.max(Number(choice.waitUntilMs) || 0, nowMs + 60_000);
        mission.updatedAtMs = nowMs;
        return mission;
      }
      // The requested grade is nowhere to be found: plan the plain grade of the same ore instead.
      if (["NO_CANDIDATE_SYSTEMS", "NO_REACHABLE_CANDIDATE_SYSTEM"].includes(choice.errorMsg) && useBaseGrade(mission)) {
        mission.lastError = `GRADE_FALLBACK:${choice.errorMsg}`;
        return persistMission(mission).success ? mission : fail(mission, nowMs, choice.errorMsg);
      }
      return fail(mission, nowMs, choice.errorMsg);
    }
    if (!minerFleet || typeof minerFleet.claimMiner !== "function") {
      return fail(mission, nowMs, "MINER_FLEET_UNAVAILABLE");
    }
    if (choice.dynamicIce === true) {
      const nextClaim = choice.data.claim;
      const sameGeneration = mission.iceClaim && mission.iceClaim.status === "active" &&
        String(mission.iceClaim.claimID) === String(nextClaim && nextClaim.claimID);
      mission.lastDiscovery = cloneValue(choice.data.diagnostics || null);
      delete mission.planningWaitCount;
      if (!sameGeneration) {
        if (mission.iceClaim) archiveIceClaim(mission, nowMs, "released", "replanned");
        mission.icePlan = cloneValue(choice.data);
        mission.iceClaim = cloneValue(nextClaim);
        mission.systemID = choice.data.systemID;
        mission.routeID = choice.data.routeID;
        mission.supplierCorporationID = choice.data.supplierCorporationID;
        mission.lastError = "ICE_SUPPLY_RESERVED";
        mission.updatedAtMs = nowMs;
        delete mission.nextAssignmentAtMs;
        // The mission row is saved and durably flushed by the tick before any
        // flight is assigned. The next planning turn may dispatch it.
        return mission;
      }
    }
    const claim = minerFleet.claimMiner({
      missionID: mission.missionID,
      systemID: choice.data.systemID,
      routeID: choice.data.routeID,
      typeID: mission.typeID,
      corporationID: mission.corporationID,
      stationID: mission.stationID,
      destinationSystemID: mission.destinationSystemID,
      factionID: mission.factionID,
      resourceFamily: mission.resourceFamily,
      requestedUnits: mission.requestedUnits - mission.deliveredUnits,
      requiredIceSupply: mission.requiredIceSupply === true,
      icePlan: choice.dynamicIce === true ? cloneValue(choice.data) : undefined,
      nextStopFlightID: mission.nextStopFlightID,
      iceClaim: choice.dynamicIce === true ? cloneValue(mission.iceClaim) : undefined,
      nowMs,
    });
    if (!claim || claim.success !== true) {
      // No free miner is a wait, not a failure -- the demand is still real and
      // a miner will finish its current trip.
      mission.lastError = String(claim && claim.errorMsg || "NO_MINER_AVAILABLE");
      if (choice.dynamicIce === true) {
        return deferIcePlanning(mission, nowMs, mission.lastError);
      }
      mission.nextAssignmentAtMs = nowMs + assignmentRetryMs;
      mission.updatedAtMs = nowMs;
      return mission;
    }
    mission.flightID = normalizeText(claim.data && claim.data.flightID, 80) || null;
    if (mission.nextStopFlightID) {
      minerFleet.releaseWaitingMiner?.(mission.nextStopFlightID, mission.missionID);
      delete mission.nextStopFlightID;
    }
    mission.systemID = choice.data.systemID;
    mission.routeID = choice.data.routeID;
    if (choice.dynamicIce === true) {
      mission.supplierCorporationID = toPositiveInt(
        claim.data && claim.data.supplierCorporationID,
        toPositiveInt(choice.data.supplierCorporationID, 0),
      );
      mission.chosenField = {
        systemID: choice.data.systemID,
        siteID: choice.data.siteID,
        instanceID: choice.data.instanceID,
        rotationIndex: choice.data.rotationIndex,
        generationKey: choice.data.generationKey,
        freeUnitsAtSelection: choice.data.freeUnits,
        committedUnitsAtSelection: choice.data.committedUnits,
        travelCostMs: choice.data.travelCostMs,
        jumpCount: choice.data.jumpCount,
        pathSystemIDs: cloneValue(choice.data.pathSystemIDs),
      };
    }
    delete mission.nextAssignmentAtMs;
    return setPhase(mission, PHASE.ASSIGNED, nowMs, null);
  }

  // A system that had no roid of the demanded ore is struck off and the mission
  // replans onto the next candidate, which is his `triedSystemIDs` loop.
  function markSystemTried(mission, nowMs, reason) {
    if (!isIceMission(mission) &&
        mission.systemID > 0 && !mission.triedSystemIDs.includes(mission.systemID)) {
      mission.triedSystemIDs.push(mission.systemID);
    }
    releaseFlight(mission, nowMs);
    if (isIceMission(mission)) archiveIceClaim(mission, nowMs, "released", reason);
    mission.systemID = 0;
    mission.routeID = null;
    if (!isIceMission(mission) && mission.triedSystemIDs.length >= maxTriedSystems && !useBaseGrade(mission)) {
      return fail(mission, nowMs, "TRIED_SYSTEM_LIMIT_REACHED");
    }
    if (reason === "MINER_LOST") mission.nextAssignmentAtMs = Math.max(Number(mission.nextAssignmentAtMs) || 0, nowMs + 3600000);
    return setPhase(mission, PHASE.PLANNING, nowMs, reason);
  }

  function advanceMission(mission, nowMs) {
    if (CLOSED_PHASES.has(String(mission.phase || ""))) {
      return mission;
    }
    const elapsedInPhaseMs = Math.max(0, nowMs - toInt(mission.phaseEnteredAtMs, nowMs));
    mission.remainingMs = Math.max(0, phaseTimeoutMs - elapsedInPhaseMs);
    mission.updatedAtMs = nowMs;

    if (mission.phase === PHASE.PLANNING) {
      // A miner whose release did not go through still owns its trip (#330 restart
      // race): follow it again while that trip is under way; once it has closed,
      // count its delivery and let it go before another miner is sent.
      if (!isIceMission(mission) && mission.pendingFlightRelease) return mission; // let go first
      if (!isIceMission(mission) && mission.flightID) {
        const held = minerFleet?.reportMiner?.(mission.flightID, { missionID: mission.missionID, nowMs });
        if (held?.errorMsg === "LIVING_UNIVERSE_NOT_READY") return mission;
        const trip = held?.success === true ? held.data || {} : null;
        if (trip && trip.missionID === mission.missionID && !trip.delivered && !trip.lost &&
            (trip.mining || trip.returning || trip.relocating || trip.oreTripActive)) {
          return setPhase(mission, trip.returning ? PHASE.RETURNING : trip.mining ? PHASE.MINING : PHASE.ASSIGNED, nowMs, null);
        }
        mission.pendingFlightRelease = { flightID: mission.flightID, missionID: mission.missionID, requestedAtMs: nowMs };
        return mission;
      }
      return assignMission(mission, nowMs);
    }

    const report = minerFleet && typeof minerFleet.reportMiner === "function"
      ? minerFleet.reportMiner(mission.flightID, { missionID: mission.missionID, nowMs })
      : null;
    // Missions start ticking before the living universe has loaded its flights.
    if (report?.errorMsg === "LIVING_UNIVERSE_NOT_READY") return mission;
    if (!report || report.success !== true) {
      // The flight is gone -- lost, despawned, or reassigned by something else.
      // The demand outlives it, so replan rather than close.
      return markSystemTried(mission, nowMs, String(report && report.errorMsg || "MINER_LOST"));
    }

    const state = report.data || {};
    const activeIceTrip = isIceMission(mission) && state.iceTripActive === true;
    const activeOreTrip = !isIceMission(mission) && state.oreTripActive === true;
    const pendingCargoUnits = toPositiveInt(state.pendingCargoUnits, 0);
    if (mission.iceClaim && mission.iceClaim.status === "active") {
      mission.iceClaim.remainingUnits = Math.max(
        0,
        mission.requestedUnits - mission.deliveredUnits - pendingCargoUnits,
      );
    }
    recordReportedCargoLoss(mission, state);
    if (state.lost === true) return markSystemTried(mission, nowMs, "MINER_LOST");
    if (state.replan === true) {
      return markSystemTried(
        mission,
        nowMs,
        String(state.blocker || "ICE_TRIP_FAILED"),
      );
    }
    if (state.custodyPending === true) {
      if (mission.phase === PHASE.ASSIGNED || mission.phase === PHASE.MINING) {
        setPhase(mission, PHASE.RETURNING, nowMs, null);
      }
      // Cargo with a durable deposit identity is still physical inventory even
      // when station credit is denied. Keep the mission and field commitment
      // alive until that custody is credited or explicitly declared lost.
      mission.remainingMs = phaseTimeoutMs;
      mission.lastError = String(state.blocker || "ICE_DESTINATION_CREDIT_PENDING");
      return mission;
    }
    // Still on its way to the belt it was sent to. It has not seen that belt
    // yet, so it cannot have found it empty, and the ordinary phase clock is
    // measuring a journey rather than a delay.
    if (state.relocating === true && !activeIceTrip && !activeOreTrip) {
      if (elapsedInPhaseMs >= phaseTimeoutMs * RELOCATION_TIMEOUT_MULTIPLIER) {
        releaseFlight(mission, nowMs);
        return setPhase(mission, PHASE.PLANNING, nowMs, "MINER_NEVER_ARRIVED");
      }
      mission.remainingMs = Math.max(
        0,
        (phaseTimeoutMs * RELOCATION_TIMEOUT_MULTIPLIER) - elapsedInPhaseMs,
      );
      mission.lastError = "MINER_RELOCATING";
      return mission;
    }
    if (state.beltEmpty === true) {
      return markSystemTried(mission, nowMs, "BELT_HAS_NO_DEMANDED_ORE");
    }
    if (mission.phase === PHASE.ASSIGNED && state.mining === true) {
      return setPhase(mission, PHASE.MINING, nowMs, null);
    }
    if (
      (mission.phase === PHASE.ASSIGNED || mission.phase === PHASE.MINING) &&
      state.returning === true
    ) {
      return setPhase(mission, PHASE.RETURNING, nowMs, null);
    }

    const deliveredUnits = toPositiveInt(state.deliveredUnits, 0);
    if (deliveredUnits > 0 && state.deliveryID) {
      mission.deliveryReceipts ||= {};
      if (!mission.deliveryReceipts[state.deliveryID]) {
        mission.deliveryReceipts[state.deliveryID] = deliveredUnits;
        mission.deliveredUnits += deliveredUnits;
        if (mission.iceClaim && mission.iceClaim.status === "active") {
          mission.iceClaim.remainingUnits = Math.max(
            0,
            mission.requestedUnits - mission.deliveredUnits,
          );
        }
      }
    } else if (deliveredUnits > 0) {
      // A legacy carrier may omit a receipt ID. Its number is a cumulative
      // report, so never erase progress already recorded for this mission.
      mission.deliveredUnits = Math.max(mission.deliveredUnits, deliveredUnits);
    }
    if (mission.deliveredUnits >= mission.requestedUnits) {
      closeIceClaim(mission, nowMs, "fulfilled", "request-complete");
      releaseFlight(mission, nowMs);
      return setPhase(mission, PHASE.COMPLETE, nowMs, null);
    }
    // A delivery that did not fill the demand sends the same miner back out
    // rather than closing short. The hold is empty now, so the next trip starts
    // from planning and may well pick a different system.
    if (state.delivered === true) {
      releaseFlight(mission, nowMs);
      return setPhase(mission, PHASE.PLANNING, nowMs, null);
    }

    // Native ice and ore trips own completion after departure.
    // The short phase clock must not cancel their mining or cargo handover;
    // a wing still waiting to launch retains the existing arrival deadline.
    if (activeIceTrip || activeOreTrip) {
      mission.remainingMs = phaseTimeoutMs;
      mission.lastError = state.blocker || null;
    }
    if (mission.remainingMs <= 0) {
      return markSystemTried(mission, nowMs, "PHASE_TIMED_OUT");
    }
    return mission;
  }

  // Advance active flights every pass, but share planning time fairly. A fleet
  // shortage must not turn every timer callback into a cluster-wide route scan.
  function tick(options = {}) {
    const nowMs = toInt(options.nowMs, now());
    const advanced = [];
    const writeFailures = [];
    const planningMissionIDs = Array.isArray(options.planningMissionIDs) ? new Set(options.planningMissionIDs) : null;
    const retryPlanning = Boolean(planningMissionIDs && options.retryPlanning === true);
    const unsettled = listUnsettledMissions();
    const missions = planningMissionIDs ? unsettled.filter(mission => planningMissionIDs.has(mission.missionID)) : unsettled;
    if (pendingReleaseWarnings.size) {
      const pendingFlights = new Set(unsettled.map(mission => mission.pendingFlightRelease?.flightID));
      for (const flightID of pendingReleaseWarnings.keys()) {
        if (!pendingFlights.has(flightID)) pendingReleaseWarnings.delete(flightID);
      }
    }
    syncPlanningSequence(unsettled);
    let planning = missions
      .filter(mission => mission.phase === PHASE.PLANNING)
      .sort(comparePlanningOrder);
    const active = missions.filter(mission => mission.phase !== PHASE.PLANNING);
    for (const stored of active) {
      const durability = finishPendingDurability(stored);
      if (!durability.success) {
        writeFailures.push({ missionID: stored.missionID, errorMsg: durability.errorMsg });
        continue;
      }
      if (stored.pendingFlightRelease) {
        const releaseResult = finishPendingRelease(stored, nowMs);
        if (!releaseResult.success) {
          writeFailures.push({ missionID: stored.missionID, errorMsg: releaseResult.errorMsg });
        } else {
          advanced.push(cloneValue(releaseResult.mission));
        }
        continue;
      }
      if (CLOSED_PHASES.has(String(stored.phase || ""))) {
        continue;
      }
      let mission = stored;
      // An ice save is a synchronous durable flush, so a healthy mission that
      // only had its clock fields refreshed this pass is not rewritten.
      const signature = isIceMission(stored) ? missionSignature(stored) : null;
      try {
        mission = advanceMission(stored, nowMs);
      } catch (error) {
        mission = fail(stored, nowMs, `THREW: ${String(error && error.message || error)}`);
        warn(`${stored.missionID} threw and was failed: ${String(error && error.message || error)}`);
      }
      const unchanged = signature !== null && signature === missionSignature(mission) &&
        !pendingDurableMissionIDs.has(String(mission.missionID || ""));
      const writeResult = unchanged ? { success: true } : persistMission(mission);
      if (!writeResult.success) {
        if (writeResult.pending !== true) warn(`${mission.missionID} could not be written: ${writeResult.errorMsg}`);
        writeFailures.push({ missionID: mission.missionID, errorMsg: writeResult.errorMsg });
        continue;
      }
      if (mission.pendingFlightRelease) {
        const releaseResult = finishPendingRelease(mission, nowMs);
        if (!releaseResult.success) {
          writeFailures.push({ missionID: mission.missionID, errorMsg: releaseResult.errorMsg });
        } else {
          advanced.push(cloneValue(releaseResult.mission));
        }
      } else {
        advanced.push(cloneValue(mission));
      }
    }

    // A failed result write cannot be allowed to reset the queue head silently.
    // Before more planning, persist the queue marker that the failed write was
    // meant to carry. Active flights above still advance while storage recovers.
    const recoveringPlanningOrder = Boolean(pendingPlanningOrder);
    if (pendingPlanningOrder) {
      const stored = typeof store.getMission === "function"
        ? store.getMission(pendingPlanningOrder.missionID)
        : listUnsettledMissions().find(mission =>
          String(mission.missionID) === String(pendingPlanningOrder.missionID)) || null;
      if (!stored || CLOSED_PHASES.has(String(stored.phase || ""))) {
        pendingPlanningOrder = null;
      } else {
        const marker = {
          ...stored,
          planningQueueOrder: pendingPlanningOrder.planningQueueOrder,
        };
        const markerWrite = persistMission(marker);
        if (markerWrite.success) {
          pendingPlanningOrder = null;
        } else {
          if (markerWrite.pending !== true) warn(`${marker.missionID} planning order could not be written: ${markerWrite.errorMsg}`);
          writeFailures.push({ missionID: marker.missionID, errorMsg: markerWrite.errorMsg });
        }
      }
    }
    if (recoveringPlanningOrder && !pendingPlanningOrder) {
      planning = listUnsettledMissions()
        .filter(mission => mission.phase === PHASE.PLANNING && (!planningMissionIDs || planningMissionIDs.has(mission.missionID)))
        .sort(comparePlanningOrder);
    }

    let planningStartedAt = null;
    let planned = 0;
    if (!pendingPlanningOrder) {
      minerFleet?.beginPlanningPass?.();
      try {
        for (const stored of planning) {
          // Pending holds keep their original retry clock, which can be an hour
          // away. Their durability/release still progresses on every owner pass.
          if (pendingDurableMissionIDs.has(String(stored.missionID))) {
            const durability = finishPendingDurability(stored);
            if (!durability.success) {
              writeFailures.push({ missionID: stored.missionID, errorMsg: durability.errorMsg });
              break;
            }
            if (stored.pendingFlightRelease && stored.capsuleerHold) {
              const released = finishPendingRelease(stored, nowMs);
              if (!released.success) writeFailures.push({ missionID: stored.missionID, errorMsg: released.errorMsg });
              else advanced.push(cloneValue(released.mission));
              continue;
            }
          }
          // A red-wait order is not timed out: the 2 h all-red rule ends its wait instead.
          const expired = stored.lastError !== DANGER_WAIT && nowMs - toInt(stored.phaseEnteredAtMs, nowMs) >=
            (isIceMission(stored) ? icePlanningLifetimeMs : orePlanningLifetimeMs);
          if (!expired && !retryPlanning && toInt(stored.nextAssignmentAtMs, 0) > nowMs) continue;
          if (planned >= maxPlanningPerTick ||
              (planningStartedAt !== null && clock() - planningStartedAt >= planningBudgetMs)) break;
          planningStartedAt ??= clock();
          const durability = finishPendingDurability(stored);
          if (!durability.success) {
            writeFailures.push({ missionID: stored.missionID, errorMsg: durability.errorMsg });
            break;
          }
          const planningQueueOrder = nextPlanningOrder();
          const beforeAttempt = cloneValue(stored);
          stored.planningQueueOrder = planningQueueOrder;
          if (retryPlanning) delete stored.nextAssignmentAtMs;
          planned += 1;
          if (stored.pendingFlightRelease) {
            const releaseResult = finishPendingRelease(stored, nowMs);
            if (!releaseResult.success) {
              writeFailures.push({ missionID: stored.missionID, errorMsg: releaseResult.errorMsg });
              break;
            }
            advanced.push(cloneValue(releaseResult.mission));
            continue;
          }
          let mission = stored;
          try {
            mission = advanceMission(stored, nowMs);
          } catch (error) {
            mission = fail(stored, nowMs, `THREW: ${String(error && error.message || error)}`);
            warn(`${stored.missionID} threw and was failed: ${String(error && error.message || error)}`);
          }
          const writeResult = persistMission(mission);
          if (!writeResult.success) {
            if (writeResult.pending !== true) warn(`${mission.missionID} could not be written: ${writeResult.errorMsg}`);
            writeFailures.push({ missionID: mission.missionID, errorMsg: writeResult.errorMsg });
            // A timed-out batch still owns this after-image. Only a real write
            // failure may restore the old row/release its claim; pending retries
            // re-fence the same assignment on the next pass.
            if (writeResult.pending === true) break;
            // assignMission can claim a miner before the mission row is made
            // durable. Undo that claim before restoring the planning row, or a
            // storage failure can strand a busy flight with no saved owner.
            let releasePending = false;
            if (mission.flightID && mission.flightID !== beforeAttempt.flightID) {
              releasePending = !releaseFlightNow(mission, nowMs);
            }
            const marker = { ...beforeAttempt, planningQueueOrder };
            if (releasePending) {
              marker.flightID = mission.flightID;
              marker.pendingFlightRelease = {
                flightID: mission.flightID,
                missionID: mission.missionID,
                requestedAtMs: nowMs,
              };
            }
            const markerWrite = persistMission(marker);
            if (!markerWrite.success) {
              pendingPlanningOrder = { missionID: marker.missionID, planningQueueOrder };
              if (markerWrite.pending !== true) warn(`${marker.missionID} planning order could not be written: ${markerWrite.errorMsg}`);
              writeFailures.push({ missionID: marker.missionID, errorMsg: markerWrite.errorMsg });
            }
            break;
          }
          if (mission.pendingFlightRelease) {
            const releaseResult = finishPendingRelease(mission, nowMs);
            if (!releaseResult.success) {
              writeFailures.push({ missionID: mission.missionID, errorMsg: releaseResult.errorMsg });
              break;
            }
            advanced.push(cloneValue(releaseResult.mission));
          } else {
            advanced.push(cloneValue(mission));
          }
        }
      } finally {
        minerFleet?.endPlanningPass?.();
      }
    }
    if (!planningMissionIDs) store.pruneClosedMissions(CLOSED_PHASES, pendingDurableMissionIDs);
    return {
      nowMs,
      advanced,
      writeFailures,
      planningBlockedByPersistence: Boolean(pendingPlanningOrder),
    };
  }

  // `missionIDs` scopes the report to those rows; the pump only needs the
  // missions its open demands name, not the whole closed history.
  function getStatus(options = {}) {
    const nowMs = toInt(options.nowMs, now());
    const missions = Array.isArray(options.missionIDs) && typeof store.getMission === "function"
      ? options.missionIDs.map(missionID => store.getMission(missionID)).filter(Boolean)
      : store.listMissions();
    const byPhase = {};
    for (const mission of missions) {
      const phase = String(mission.phase || "unknown");
      byPhase[phase] = (byPhase[phase] || 0) + 1;
    }
    return {
      nowMs,
      missionCount: missions.length,
      openCount: missions.filter((mission) => !CLOSED_PHASES.has(String(mission.phase || ""))).length,
      byPhase,
      missions: missions.map(mission => {
        const reported = cloneValue(mission);
        reported.remainingUnits = Math.max(
          0,
          toPositiveInt(mission.requestedUnits, 0) - toPositiveInt(mission.deliveredUnits, 0),
        );
        if (isIceMission(mission) && mission.iceClaim?.status === "active") {
          reported.pendingCargoUnits = Math.max(
            0,
            reported.remainingUnits - toPositiveInt(mission.iceClaim.remainingUnits, 0),
          );
        }
        return reported;
      }),
    };
  }

  function cancelMission(missionID, options = {}) {
    const nowMs = toInt(options.nowMs, now());
    const mission = store.getMission(missionID);
    if (!mission) {
      return { success: false, errorMsg: "MISSION_NOT_FOUND" };
    }
    if (CLOSED_PHASES.has(String(mission.phase || ""))) {
      return { success: true, data: cloneValue(mission) };
    }
    const closed = fail(mission, nowMs, normalizeText(options.reason) || "CANCELLED");
    const writeResult = persistMission(closed);
    if (writeResult.success && closed.pendingFlightRelease) {
      const releaseResult = finishPendingRelease(closed, nowMs);
      if (!releaseResult.success) {
        return releaseResult;
      }
    }
    return writeResult.success
      ? { success: true, data: cloneValue(closed) }
      : writeResult;
  }

  function holdMission(missionID, details = {}) {
    const mission = store.getMission(missionID);
    if (!mission || CLOSED_PHASES.has(String(mission.phase))) return { success: true };
    if (mission.capsuleerHold?.lossID !== details.lossID) {
      mission.capsuleerHold = { lossID: details.lossID, holdUntilMs: Math.max(
        Number(mission.capsuleerHold?.holdUntilMs) || 0, Number(details.holdUntilMs) || 0) };
      mission.nextAssignmentAtMs = Math.max(Number(mission.nextAssignmentAtMs) || 0, mission.capsuleerHold.holdUntilMs);
      if (details.unassign === true) {
        // Persist the hold and release intent together before the fleet-side
        // release. Ore and ice now share this same durability boundary.
        if (mission.flightID) mission.pendingFlightRelease = { flightID: mission.flightID,
          missionID, requestedAtMs: details.nowMs };
        setPhase(mission, PHASE.PLANNING, details.nowMs, "CAPSULEER_TASK_HOLD");
      }
    }
    if (details.deferRelease === true && mission.pendingFlightRelease) {
      mission.pendingFlightRelease.capsuleerReturnLossID = details.lossID;
    }
    const saved = persistMission(mission, { durable: true });
    if (!saved.success) return saved;
    if (mission.pendingFlightRelease && details.deferRelease !== true) return finishPendingRelease(mission, details.nowMs);
    return { success: true, data: cloneValue(mission) };
  }

  function completeCapsuleerReturn(missionID, details) {
    const mission = store.getMission(missionID);
    if (!mission) return { success: true };
    const waiting = mission.pendingFlightRelease?.capsuleerReturnLossID;
    if (waiting && waiting !== details.lossID) return { success: false, errorMsg: "CAPSULEER_RETURN_OWNER_MISMATCH" };
    if (!waiting && mission.capsuleerReturnReceipt?.lossID !== details.lossID) return { success: true };
    if (waiting) {
      // The group has already released its claim at the real base. Calling
      // releaseMiner again could divert its completed cargo-return journey.
      mission.capsuleerReturnReceipt = { lossID: details.lossID, stationID: details.stationID, returnedAtMs: details.nowMs,
        flightID: mission.pendingFlightRelease.flightID };
      mission.flightID = null; delete mission.pendingFlightRelease;
    }
    const saved = persistMission(mission, { durable: true });
    if (!saved.success) return saved;
    return { success: true, data: cloneValue(mission) };
  }

  return {
    PHASE,
    REASONS,
    requestMission,
    cancelMission,
    holdMission,
    completeCapsuleerReturn,
    advanceMission,
    tick,
    resume,
    getStatus,
  };
}

module.exports = {
  PHASE,
  CLOSED_PHASES,
  REASONS,
  DEFAULT_PHASE_TIMEOUT_MS,
  DEFAULT_MAX_TRIED_SYSTEMS,
  DEFAULT_ICE_PLANNING_LIFETIME_MS,
  RELOCATION_TIMEOUT_MULTIPLIER,
  createMiningMissionAuthority,
};
