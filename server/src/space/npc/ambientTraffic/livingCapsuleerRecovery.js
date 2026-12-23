"use strict";

const { createCapsuleerRecovery, continuationPolicy } = require("../../../_secondary/capsuleerRecovery");
const { createRecoveryStorage } = require("../../../_secondary/capsuleerRecovery/state");
const { createMissionTravel } = require("./livingMissionTravel");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

function taskFor(flight) {
  if (flight?.gasExpedition) return `gas:${flight.gasExpedition.ownerID}`;
  if (flight?.knownSpaceIceExpedition) return `ice:${flight.knownSpaceIceExpedition.ownerID}`;
  if (flight?.lowsecExpedition) return `expedition:${flight.lowsecExpedition.ownerID}`;
  if (flight?.missionID) return `mining:${flight.missionID}`;
  if (flight?.missionJourney?.kind === "salvage") return flight.missionJourney.ownerID;
  if (flight?.salvageManifest) return `salvage:${flight.salvageManifest.jobID}`;
  if (flight?.freightJobID) return `freight:${flight.freightJobID}`;
  return `route:${flight?.routeID}:${flight?.flightID}`;
}

function createLivingCapsuleerRecovery(d) {
  const storage = d.storage || createRecoveryStorage(d.repository, require("../../../gameStore/durableHandoff"));
  const ownerKind = d.ownerKind || "livingUniverse", namespace = d.namespace || "LU";
  let mover = null;
  // Use only the recovery row and one actor lookup; diagnostics never scan the roster.
  const logField = value => String(value ?? "unknown").replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 240);
  function logDetails(pilot, row, phase) {
    return `${logField(pilot?.actorID || row.ownerPilotID || row.id)} faction=${Number(pilot?.factionID) || 0}` +
      ` corporation=${Number(pilot?.corporationID || row.lostCorporationID) || 0} phase=${logField(phase)}`;
  }
  function logWait(row, nowMs) {
    return `home=${Number(row.homeStationID) || 0} waitingMs=${Math.max(0, nowMs - Number(row.readyAtMs ?? nowMs))}`;
  }
  const homeRoute = flight => ({ routeID: flight.routeID, kind: "duty", stationID: flight.homeStationID,
    systemID: flight.homeSystemID, systemIDs: [flight.homeSystemID], dutyAnchorID: flight.homeStationID });
  const travel = createMissionTravel({ ...d.travelPorts,
    getFlight: id => mover?.flightID === id ? mover : null,
    getRoute: () => mover && homeRoute(mover),
    getFlightActors: flight => (flight.actorIDs || []).map(id => d.state().actors[id]).filter(Boolean),
    getMiningCargo: () => [], getEconomy: () => ({ actorCarriesFreight: () => false }),
    mark() {}, schedule() {}, sync() {}, detachRoaming() {}, resume() {},
    recordLosses(runtime, flight) {
      // Native destruction intake owns the exact token. A missing projection
      // without its outcome cannot silently become another death.
      if (flight.entityIDs?.some(id => !d.live(flight).some(entity => entity.itemID === id) && !d.storedHull(id, flight))) {
        throw Error("CAPSULEER_RETURN_HULL_EVIDENCE_PENDING");
      }
    },
  });
  function home(pilot, context = {}) {
    if (context.cloneHome && d.world.getStationByID(context.cloneHome.stationID)) return copy(context.cloneHome);
    const parent = d.state().flights[pilot.flightID];
    let stationID = Number(pilot.homeStationID || parent?.homeStationID);
    let station = d.world.getStationByID(stationID);
    if (!station) {
      // An authored operational base or a single employer base is unambiguous.
      // Multiple candidate bases remain an owner decision, not a nearest pick.
      const bases = require("./livingTerritories").forState(d.state()).corporation(pilot.corporationID)?.bases || [];
      const explicit = Number(parent?.operationalBaseStationID);
      const candidates = [...new Set(bases.map(base => Number(base.stationID)).filter(id => d.world.getStationByID(id)))];
      stationID = candidates.includes(explicit) ? explicit : candidates.length === 1 ? candidates[0] : 0;
      station = d.world.getStationByID(stationID);
    }
    return station ? { stationID, systemID: Number(station.solarSystemID || station.systemID) } : null;
  }
  function continuation(pilot, context = {}) {
    const flight = d.state().flights[pilot.flightID];
    return { ...d.workSnapshot?.(pilot, flight), ownerKind, worldCreatedAtMs: d.state().createdAtMs,
      taskID: taskFor(flight), flightID: pilot.flightID,
      routeID: flight?.routeID, lossSystemID: context.systemID || flight?.currentSystemID,
      lossNodeIndex: flight?.currentNodeIndex, missionID: flight?.missionID || null,
      freightJobID: flight?.freightJobID || null, journeyOwnerID: flight?.missionJourney?.ownerID || null,
      miningFitRole: pilot.miningFits && pilot.miningFitRole || null,
      workplaceStationID: Number(d.workplace(pilot, flight)) || 0 };
  }
  function miningTaskActive(row) {
    const family = row.continuation.miningFitRole;
    const parent = d.state().flights[row.continuation.flightID];
    if (!["ice", "gas"].includes(family) || !parent || taskFor(parent) !== row.continuation.taskID) return false;
    const operation = family === "ice" ? parent.knownSpaceIceExpedition : parent.gasExpedition;
    return Boolean(operation && ["outbound", "mining"].includes(operation.status));
  }
  function destination(pilot, row) {
    const parent = d.state().flights[row.continuation.flightID];
    if (row.policy === "workplace") {
      const station = d.world.getStationByID(row.continuation.workplaceStationID);
      if (!station) return null;
      return { systemID: Number(station.solarSystemID || station.systemID), anchorID: Number(station.stationID || row.continuation.workplaceStationID) };
    }
    if (row.policy === "hold_task" || row.policy === "next_job" || !parent || row.continuation.homeFallback === true ||
        ["ice", "gas"].includes(row.continuation.miningFitRole) && !miningTaskActive(row)) {
      return { systemID: row.homeSystemID, anchorID: row.homeStationID };
    }
    const anchor = d.rendezvous(parent);
    return anchor ? { systemID: parent.currentSystemID, anchorID: Number(anchor.itemID || anchor.stationID || anchor.anchorID),
      position: copy(anchor.position) } : null;
  }
  // b25: an ice/gas casualty may not use its wing's special mining road (the
  // capsuleer return trip has no such permission). Instead of retrying every
  // minute until that trip ends, it goes home and joins the roster's next job,
  // as it already does once the trip is over. Kept on the row, so it survives
  // restarts and travel and rejoin agree.
  function takeHomeFallback(pilot, row, result, now) {
    if (result?.errorMsg !== "JOURNEY_ROUTE_UNAVAILABLE" || row.policy !== "rejoin" ||
        row.continuation.homeFallback === true || !["ice", "gas"].includes(row.continuation.miningFitRole)) return false;
    row.continuation = { ...row.continuation, homeFallback: true };
    // Noted, so the pilot's closing done line follows this one.
    row.reported = true;
    d.log?.info?.(`[CapsuleerRecovery] ${logDetails(pilot, row, row.phase)} event=home_fallback` +
      ` reason=JOURNEY_ROUTE_UNAVAILABLE wing=${logField(row.continuation.flightID)} ${logWait(row, now)}`);
    return true;
  }
  function makeMover(pilot, row) {
    const parent = d.state().flights[pilot.flightID] || {};
    return { flightID: `capsuleer:${row.id}`, capsuleerRecoveryID: row.id, capsuleerParentFlightID: pilot.flightID,
      actorIDs: [pilot.actorID], roleSequence: [pilot.role], family: parent.family || "traffic",
      homeCorporationID: pilot.corporationID, homeFactionID: pilot.factionID,
      homeStationID: row.homeStationID, homeSystemID: row.homeSystemID,
      operationalBaseStationID: row.homeStationID, routeID: `capsuleer-home:${row.id}`,
      currentSystemID: row.homeSystemID, currentNodeIndex: 0, direction: 1, phase: "docked",
      materialized: false, entityIDs: [], nextTransitionAtMs: row.readyAtMs,
      // These fields preserve the original travel authority, not new permissions.
      riskBand: parent.riskBand, routeClass: parent.routeClass, coverageRole: parent.coverageRole,
      pirateRole: parent.pirateRole, rung: parent.rung, tier: parent.tier };
  }
  function project(pilot, row) {
    if (row.phase === "complete") {
      delete pilot.capsuleerRecovery;
    } else {
      pilot.capsuleerRecovery = { id: row.id, phase: row.phase, lossID: row.lossID, blocker: row.blocker,
        homeStationID: row.homeStationID, homeSystemID: row.homeSystemID,
        currentSystemID: row.currentSystemID, currentStationID: row.currentStationID,
        materialized: row.mover?.materialized === true, nextWakeAtMs: row.nextWakeAtMs,
        // Read by LU Monitor's Shortfalls: when the pilot may board, not a retry time.
        lostAtMs: row.lostAtMs, readyAtMs: row.readyAtMs };
      if (pilot.fetch) { d.markActor(pilot); d.presenceDirty(pilot); return; }
      pilot.currentSystemID = row.currentSystemID;
      pilot.state = row.mover?.materialized ? "materialized" : "virtual";
      if (["settling", "migrating", "home", "boarding"].includes(row.phase)) {
        pilot.liveEntityID = 0;
        pilot.stockLocationStationID = row.homeStationID;
      }
    }
    d.markActor(pilot); d.presenceDirty(pilot);
  }
  const recovery = createCapsuleerRecovery({
    storage,
    diagnosticClock: d.diagnosticClock,
    continuationPolicy: (pilot, context) => ["ice", "gas"].includes(context.continuation?.miningFitRole)
      ? "rejoin" : continuationPolicy(pilot, context),
    accept: (collection, row) => collection === "pilots"
      ? row.id.startsWith(encodeURIComponent(`${namespace}:${d.state().createdAtMs}:`))
      : Number(row.worldCreatedAtMs) === Number(d.state().createdAtMs) &&
        (row.ownerKind || "livingUniverse") === ownerKind,
    ownerKind,
    taskKey: taskID => encodeURIComponent(`${namespace}:${d.state().createdAtMs}:${taskID}`),
    key: pilot => encodeURIComponent(`${namespace}:${d.state().createdAtMs}:${pilot.actorID}`),
    identityPilot: id => d.state().actors[id],
    canRekey: (pilot, row) => {
      const prefix = `${namespace}:${d.state().createdAtMs}:${pilot.actorID}:`;
      const decoded = decodeURIComponent(row.id);
      return row.ownerPilotID === pilot.actorID && (row.ownerKind || ownerKind) === ownerKind &&
        decoded.startsWith(prefix) && /^\d+$/.test(decoded.slice(prefix.length));
    },
    pilot: (id, row) => {
      const pilot = d.state().actors[id];
      return pilot && encodeURIComponent(`${namespace}:${d.state().createdAtMs}:${pilot.actorID}`) === row.id ? pilot : null;
    },
    home, preparationMs: d.preparationMs, project,
    // Option (b): loss batches and rejoins ride the runtime's own persists.
    fence: d.fence || null,
    migrateWork: (_pilot, _row, now) => d.checkpoint(now),
    recover(pilot, row) {
      d.recoverProjection?.(pilot, row);
      pilot.liveEntityID = 0;
      if (row.mover) {
        row.mover.materialized = false; row.mover.entityIDs = []; row.mover.leadEntityID = 0;
        travel.journeys.recover(row.mover, row.nextWakeAtMs);
      }
    },
    settleLoss(pilot, row, now) {
      if (row.lostIssueToken) {
        const result = d.ledger().deployments.lose({ corporationID: row.lostCorporationID,
          token: row.lostIssueToken, actorID: pilot.actorID, flightID: pilot.flightID,
          operationID: row.lossID, nowMs: now });
        if (!result?.success) return false;
      }
      // Frozen original custody owns the generation change, even if the stock
      // receipt committed before the population checkpoint was interrupted.
      pilot.stockGeneration = Math.max(Number(pilot.stockGeneration) || 0, row.lostGeneration + 1);
      pilot.stockDrawn = false; pilot.stockReservationID = null;
      pilot.shipCondition = null; pilot.shipEquipment = null; pilot.remainingDroneBay = null;
      pilot.awaitingStockShipTypeID = Number(pilot.primaryShipTypeID || row.lostShipTypeID);
      pilot.awaitingStockSinceMs = row.lostAtMs;
      pilot.stockLocationStationID = row.homeStationID;
      d.markActor(pilot);
      return true;
    },
    // A shared loss batch saves these effects once, through commitLosses.
    afterLoss(pilot, row, now, options) {
      const flight = d.state().flights[pilot.flightID];
      if (pilot.capsuleerLastLossID !== row.lossID) {
        if (!row.continuation.telemetryAlreadyRecorded) d.telemetry(pilot, row.lossSource, { nowMs: row.lostAtMs, systemID: row.continuation.lossSystemID,
          ...row.continuation.telemetry });
        pilot.losses = row.lossesBefore + 1;
        pilot.replacementCount = row.replacementsBefore + 1;
        pilot.capsuleerLastLossID = row.lossID;
        pilot.lastRecordedLossEntityID = row.lostEntityID;
      }
      d.clearLostCargo(pilot, flight, row);
      // The destroyed ship's stored damage and cargo never come back, also for a wing that is on no journey. Only while
      // the row is settling: the pilot has no newer hull yet.
      delete flight?.journeyHullState?.[pilot.actorID];
      if (d.lossWork?.(pilot, flight, row, now) === false) return false;
      if (flight?.missionJourney && !flight.missionJourney.casualties.includes(pilot.actorID)) {
        flight.missionJourney.casualties.push(pilot.actorID);
        delete flight.missionJourney.hulls[pilot.actorID];
      }
      d.casualty?.(flight, row, now);
      d.markActor(pilot); if (flight) d.markFlight(flight);
      return options?.deferCheckpoint === true || d.checkpoint(now);
    },
    // The batch resumes from its durable settling rows after this exact save
    // acknowledges. Other lifecycle/refit/hold checkpoints keep the sync contract.
    commitLosses: now => d.checkpoint(now, { queue: true }),
    board(pilot, row, now) {
      if (!d.stockEnabled()) return { success: false, errorMsg: "CAPSULEER_FINITE_STOCK_DISABLED" };
      if (pilot.pendingIceDestruction) return { success: false, errorMsg: "ICE_DESTRUCTION_RECEIPT_PENDING" };
      if (d.pendingNative?.(pilot)) return { success: false, errorMsg: "CAPSULEER_NATIVE_DESTRUCTION_PENDING" };
      // Owner rule, 3 October 2026: pilots keep their employer. If the record
      // changed anyway, the lost fit already settled with its original issuer
      // (lostCorporationID); the replacement comes from the pilot's employer's
      // finite stock at the frozen home, or the pilot waits for it there.
      const historicalToken = row.continuation.historicalIssueToken;
      if (row.migrated && historicalToken && (pilot.stockReservationID === historicalToken ||
          pilot.capsuleerHistoricalFitReturn?.status === "checkpoint_pending")) {
        const issue = d.ledger().deployments.getIssue(pilot.corporationID, historicalToken, { fence: true });
        if (!issue || issue.actorID !== pilot.actorID) return { success: false, errorMsg: "CAPSULEER_HISTORICAL_ISSUE_REQUIRED" };
        if (Number(issue.stationID) !== row.homeStationID &&
            d.parkHistoricalFit?.(pilot, row, issue, now) !== true) {
          return { success: false, errorMsg: "CAPSULEER_HISTORICAL_FIT_RETURN_PENDING" };
        }
      }
      const fetched = pilot.fetch?.phase === "returning" ? pilot.fetch : pilot.fetchedShip;
      if (pilot.fetch?.phase === "outbound") return { success: false, errorMsg: "CAPSULEER_FETCHING_FINITE_FIT" };
      const fetchedIssue = fetched?.token && pilot.stockDrawn === true && pilot.stockReservationID === fetched.token;
      const result = fetchedIssue ? { success: true, issueToken: fetched.token, shipTypeID: pilot.shipTypeID }
        : d.board(pilot, row.homeStationID, now, row.lossID, row);
      if (!result?.success) return result;
      const issue = d.ledger().deployments.getIssue(pilot.corporationID, result.issueToken, { fence: true });
      if (issue?.status !== "issued" || issue.actorID !== pilot.actorID ||
          Number(issue.stationID) !== Number(fetchedIssue ? fetched.sourceStationID : row.homeStationID)) {
        return { success: false, errorMsg: "CAPSULEER_HOME_ISSUE_RECEIPT_REQUIRED" };
      }
      return { ...result, mover: makeMover(pilot, row) };
    },
    travel(pilot, row, now) {
      if (pilot.fetch) {
        row.currentSystemID = pilot.fetch.mover?.currentSystemID || row.currentSystemID;
        row.currentStationID = 0;
        return { success: true, arrived: false, nextWakeAtMs: now + 1000 };
      }
      mover = row.mover || makeMover(pilot, row);
      let target = destination(pilot, row);
      if (!target) return { success: false, errorMsg: "CAPSULEER_RENDEZVOUS_UNAVAILABLE" };
      const docked = () => {
        mover.capsuleerDestination = { ...target, anchorID: target.anchorID };
        if (mover.currentSystemID !== target.systemID || mover.phase !== "docked" || target.anchorID !== row.homeStationID) return false;
        row.currentSystemID = target.systemID; row.currentStationID = target.anchorID; row.mover = mover;
        return true;
      };
      const head = () => !mover.missionJourney
        ? travel.journeys.assign(mover.flightID, { ownerID: row.id, kind: "capsuleer_return", destination: target }, now)
        : mover.missionJourney.destination.systemID !== target.systemID || mover.missionJourney.destination.anchorID !== target.anchorID
          ? travel.journeys.divert(mover.flightID, row.id, target, now) : { success: true };
      if (docked()) return { success: true, arrived: true };
      let result = head();
      if (!result.success && takeHomeFallback(pilot, row, result, now)) {
        target = destination(pilot, row);
        if (docked()) return { success: true, arrived: true };
        result = head();
      }
      // C32: a pirate pilot 1.0.1 left in high-sec or a dead-end pocket can be ordered nowhere: home by data. The move is
      // saved at once; from home it goes on like any returning pilot, to its wing wherever that is by then, and waits at
      // home while there is no legal road. The same watched/held test as a wing's.
      if (result.errorMsg === "JOURNEY_ROUTE_UNAVAILABLE" && mover.currentSystemID !== row.homeSystemID &&
          travel.journeys.goHomeByData(mover, row.homeSystemID, now)) {
        travel.hulls.capture(d.runtime(), mover); d.cleanup(mover);
        mover.journeyHullState = mover.missionJourney?.hulls; mover.missionJourney = null;
        mover.currentSystemID = row.homeSystemID; mover.currentNodeIndex = 0; mover.phase = "docked";
        row.mover = mover; row.currentSystemID = row.homeSystemID; row.currentStationID = row.homeStationID;
        row.reported = true;
        return { success: true, arrived: false, nextWakeAtMs: now + 1000 };
      }
      if (!result.success) return result;
      travel.journeys.tick(d.runtime(), mover, now);
      if (mover.lastError?.startsWith("MISSION_JOURNEY:")) return { success: false, errorMsg: mover.lastError };
      row.mover = mover; row.currentSystemID = mover.currentSystemID;
      row.currentStationID = mover.missionJourney?.status === "arrived" && d.world.getStationByID(target.anchorID) ? target.anchorID : 0;
      const arrived = mover.missionJourney?.status === "arrived" && !mover.missionJourney.pending;
      // A traveller is visited at most once per pass; a missing deadline keeps the owner's fallback.
      const due = Number(mover.nextTransitionAtMs);
      return { success: true, arrived, nextWakeAtMs: due ? Math.max(now + 1, due) : due };
    },
    rejoin(pilot, row, now) {
      // Replayed (a reload, or a fence that was waiting): only the durability step remains.
      // Marked so a quiet world still persists on its interval rather than waiting to the cap.
      if (pilot.capsuleerRejoinedLossID === row.lossID) {
        if (!d.fence) return d.checkpoint(now);
        d.markActor(pilot);
        return { fenced: true };
      }
      const parent = d.state().flights[row.continuation.flightID];
      const target = destination(pilot, row);
      if (!target) return false;
      if (target.systemID !== row.currentSystemID) return { targetMoved: true };
      if (row.policy === "rejoin" && parent && row.continuation.homeFallback !== true &&
          (!["ice", "gas"].includes(row.continuation.miningFitRole) || miningTaskActive(row))) {
        if (parent.materialized && row.mover?.materialized) {
          if (!d.transferHull(row.mover, parent, pilot, now)) return false;
        } else if (row.mover) {
          d.cleanup(row.mover);
          // A pilot moved home by data and rejoining there keeps its ship's state outside a journey.
          const saved = (row.mover.missionJourney?.hulls || row.mover.journeyHullState)?.[pilot.actorID];
          if (saved) (parent.missionJourney?.hulls || (parent.journeyHullState ||= {}))[pilot.actorID] = copy(saved);
        }
        if (parent.missionJourney) parent.missionJourney.casualties = parent.missionJourney.casualties.filter(id => id !== pilot.actorID);
        if (parent.gasExpedition?.status === "mining" && row.continuation.miningFitRole === "gas") {
          const operation = parent.gasExpedition;
          operation.gasMiningCursor ||= {};
          operation.gasMiningCursor[pilot.actorID] = Math.max(
            Number(operation.gasMiningCursor[pilot.actorID]) || 0, now - operation.miningStartedAtMs);
          operation.gasMiningCycleOrigin ||= {};
          operation.gasMiningCycleOrigin[pilot.actorID] = now - operation.miningStartedAtMs;
        }
        delete pilot.capsuleerDetached;
      } else {
        if (row.mover) d.cleanup(row.mover);
        if (row.policy === "workplace" && parent && row.currentStationID > 0 &&
            Number(d.dockedAt?.(parent)) === row.currentStationID) {
          // Back at its workplace, where its flight is docked: a member again.
          delete pilot.capsuleerDetached;
        } else {
          // A returned casualty at base cannot be projected onto the convoy that
          // is still away. It rejoins the roster's next task at an actual berth.
          pilot.capsuleerDetached = { stationID: row.currentStationID, systemID: row.currentSystemID,
            taskID: row.continuation.taskID, workplace: row.policy === "workplace" };
        }
      }
      pilot.currentSystemID = row.currentSystemID;
      pilot.capsuleerRejoinedLossID = row.lossID;
      d.markActor(pilot); if (parent) d.markFlight(parent);
      d.rejoined?.(parent, now);
      // With a fence the row completes once a later persist carried these marks.
      return d.fence ? { fenced: true } : d.checkpoint(now);
    },
    // b30 fence: the fenced rejoin is durable and the pilot is crew again; wake its wing's group recovery.
    rejoinDurable(pilot, row, now) {
      const parent = d.state().flights[row.continuation?.flightID];
      if (parent) d.rejoined?.(parent, now);
    },
    holdWork: (row, now) => d.holdWork(row, now), releaseWork: (row, now) => d.releaseWork(row, now),
    error(error, row, nowMs) {
      const pilot = d.state().actors[row.ownerPilotID];
      d.log?.warn(`[CapsuleerRecovery] ${logDetails(pilot, row, row.phase)}` +
        ` blocker=${logField(error.message)} ${logWait(row, nowMs)}`);
      d.error?.(error, row, nowMs);
    },
    boarded(pilot, row, nowMs) {
      d.log?.info(`[CapsuleerRecovery] ${logDetails(pilot, row, "boarded")} ${logWait(row, nowMs)}`);
      d.boarded?.(pilot, row, nowMs);
    },
    done(pilot, row, nowMs) {
      const outcome = pilot?.capsuleerDetached ? "home" : "rejoined";
      d.log?.info?.(`[CapsuleerRecovery] ${logDetails(pilot, row, "done")} event=done outcome=${outcome}` +
        `${row.continuation?.homeFallback ? " fallback=home" : ""} ${logWait(row, nowMs)}`);
    },
    checkpointAckSlow(row, waitedMs) {
      d.log?.warn(`[CapsuleerRecovery] CAPSULEER_CHECKPOINT_ACK_SLOW pilot=${row.ownerPilotID} phase=${row.phase} waitedMs=${waitedMs}`);
    },
    stalled(row, queue, nowMs) {
      const pilot = d.state().actors[row.ownerPilotID];
      d.log?.warn(`[CapsuleerRecovery] ${logDetails(pilot, row, row.phase)} event=overdue` +
        ` blocker=${logField(row.blocker || "none")} ${logWait(row, nowMs)} nextWakeAtMs=${Number(row.nextWakeAtMs) || 0}` +
        ` queueKey=${logField(queue.queueKey)} queued=${queue.queued} queueDueAtMs=${queue.dueAtMs ?? "none"}` +
        ` homeObserved=${queue.homeObserved}`);
    },
    summary: d.log?.info ? stats => {
      d.log.info(`[CapsuleerRecovery] event=queue windowMs=${stats.windowMs} passes=${stats.passes} visits=${stats.visits}` +
        ` visitsPerPassAvg=${stats.visitsPerPassAvg.toFixed(2)} visitsPerPassMax=${stats.visitsPerPassMax}` +
        ` visitMsAvg=${stats.visitMsAvg.toFixed(3)} visitMsMax=${stats.visitMsMax.toFixed(3)}` +
        ` checkpointVisits=${stats.checkpointVisits} checkpointVisitsMs=${stats.checkpointVisitsMs.toFixed(3)}` +
        ` checkpointCalls=${stats.checkpointCalls} checkpointMs=${stats.checkpointMs.toFixed(3)} checkpointFailures=${stats.checkpointFailures}` +
        ` queued=${stats.queued} overdue=${stats.overdue} oldestOverdueMs=${stats.oldestOverdueMs}` +
        ` dueTravelling=${stats.due.travelling} dueBoarding=${stats.due.boarding} dueHome=${stats.due.home}` +
        ` dueSettling=${stats.due.settling} dueMigrating=${stats.due.migrating} dueRejoining=${stats.due.rejoining}` +
        ` dueHolds=${stats.due.hold} dueRetries=${stats.due.retry} dueOther=${stats.due.other}`);
    } : undefined,
    fenceSummary: d.log?.info ? stats => {
      d.log.info(`[CapsuleerRecovery] event=fence windowMs=${stats.windowMs} pending=${stats.pending} waits=${stats.waits}` +
        ` waitMsAvg=${stats.waitMsAvg.toFixed(0)} waitMsMax=${stats.waitMsMax} fallbacks=${stats.fallbacks}` +
        ` fallbackFailures=${stats.fallbackFailures}`);
    } : undefined,
  });
  function lose(pilot, source, context = {}) {
    const flight = d.state().flights[pilot.flightID];
    const generation = Number(context.generation ?? pilot.stockGeneration) || 0;
    return recovery.lose(pilot, { ...context, ownerKind, confirmed: true, source, generation,
      lossID: context.lossID || `${namespace}:${d.state().createdAtMs}:${pilot.actorID}:${generation}:${context.entityID || pilot.liveEntityID || context.encounterID}`,
      entityID: context.entityID || pilot.liveEntityID, issueToken: context.issueToken ?? pilot.stockReservationID,
      extraction: Boolean(flight?.gasExpedition || flight?.lowsecExpedition || flight?.knownSpaceIceExpedition),
      continuation: { ...continuation(pilot, context), ...copy(context.continuation || {}), telemetryAlreadyRecorded: context.telemetryAlreadyRecorded === true,
        telemetry: copy(context) } });
  }
  function migrate(now) {
    recovery.load();
    for (const pilot of Object.values(d.state().actors)) {
      if (recovery.restore(pilot)) continue;
      if (pilot.fetch) continue;
      if (d.pendingNative?.(pilot)) continue;
      const parent = d.state().flights[pilot.flightID];
      const recovering = ["dead", "grounded", "recovering"].includes(pilot.state) ||
        ["dead", "grounded", "recovering"].includes(parent?.phase) ||
        Number(pilot.losses) > 0 && (pilot.stockDrawn !== true && Number(pilot.awaitingStockShipTypeID) > 0 ||
          /loss.*replacement/.test(parent?.lastTransitionReason || ""));
      if (pilot.stockDrawn === true && !recovering || pilot.pendingIceDestruction) continue;
      if (Number(pilot.awaitingStockShipTypeID) > 0 || Number(pilot.stockGeneration) > 0 || Number(pilot.losses) > 0) {
        recovery.adoptGrounded(pilot, { nowMs: now, continuation: { ...continuation(pilot),
          historicalIssueToken: pilot.stockReservationID || null, historicalGeneration: Number(pilot.stockGeneration) || 0 },
          holdTask: recovering && Number(pilot.losses) > 0,
          extraction: Boolean(parent?.gasExpedition || parent?.knownSpaceIceExpedition || parent?.lowsecExpedition) });
      }
    }
  }
  return { ...recovery, lose: require("../../../_secondary/killProfile").wrapLoss(lose), migrate, destination, home, taskFor, miningTaskActive,
    snapshot(pilot, context = {}) {
      return { issueToken: pilot.stockReservationID, generation: pilot.stockGeneration,
        entityID: pilot.liveEntityID, cloneHome: home(pilot, context),
        lossesBefore: pilot.losses || 0, replacementsBefore: pilot.replacementCount || 0,
        continuation: continuation(pilot, context) };
    },
    policy: continuationPolicy, storage };
}

module.exports = { createLivingCapsuleerRecovery, taskFor };
