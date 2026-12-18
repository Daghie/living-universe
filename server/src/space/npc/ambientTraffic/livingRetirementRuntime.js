"use strict";

// Allocation retirement: the state machine that takes a retiring flight's issued
// equipment back into the corporation stock ledger, or records its loss, before the
// outgoing pilots are released and their replacements activate.
//
// Moved out of livingUniverseRuntime.js unchanged. Everything it needs from the
// runtime is passed in explicitly; the runtime keeps owning the world state, and
// this reads and replaces it only through `getState` and `setState`.
//
// WHAT IT OWNS
//
//   * the durability fences, one set per boundary, so a stage never acts on a
//     record the store has not yet confirmed (plan, route, settlement, replacement
//     identity, replacement activation);
//   * the index of retirements that still have work, so a tick visits those rows
//     and not the audit history;
//   * progressRetirements, the once-per-pass walk, and resolveRetirement, the
//     operator's explicit outcome for a flight that cannot settle by itself.
//
// A crash between any two stages leaves a state the next pass resumes from: the
// ledger commits before the record that claims it, so a replay is idempotent.

const employerRosterMigration = require("./livingEmployerRosterMigration");
const { simNow } = require("./livingSimClock");
const { getSyncWaitMs } = require("../../../_secondary/persistenceSyncBudget");

function createRetirementRuntime({
  getState, setState,
  markRetirementDirty, markRetirementRemoved, markFlightDirty, markFullRewrite, markMetaDirty,
  persistState, settleDeferredMigrationFlush, pollDeferredMigrationFlush, livingStateStore, log,
  deploymentSupply, getCorporationStockLedger, isCorporationStockEnabled, getLivingEconomyRuntime,
  worldData, routeDefinitionsByID, PHASE, toPositiveInt, getBerthStationID, getPopulationTarget,
  assignFreightRoute, allocationRetirementBlockers, collectEncounterFlightIDs,
  retirementSettlementComplete, buildConflictVictimDescriptor, recordShipDestruction,
  reconcilePopulationPlan, logLadderOutcome, registerDynamicFreightRoute,
  ensureManufacturerActorIdentities, ensureCorporationStockGenesis,
  rebuildFlightSchedule, syncPilotPresence, getCapsuleers,
}) {
  const durableRetirementPlanIDs = new Set();
  const durableRetirementSettlementIDs = new Set();
  const durableRetirementRouteIDs = new Set();
  const durableReplacementIdentityIDs = new Set();
  const durableReplacementActivationIDs = new Set();
  const activeRetirementIDs = new Set();
  // operationID -> { staged, returned }: returns committed in the ledger cache
  // whose queued stock fence has not reached the journal yet.
  const stagedReturns = new Map();
  const retirementProgressMetrics = {
    passes: 0,
    activeRowsVisited: 0,
    lastActiveRowsVisited: 0,
    lastCompletedAtMs: 0,
  };

  function rebuildActiveRetirementIndex() {
    activeRetirementIDs.clear();
    for (const record of Object.values(getState() && getState().retirements || {})) {
      if (!record || ["replacement_activated", "replacement_not_required"].includes(
        String(record.state || ""),
      ) && durableReplacementActivationIDs.has(String(record.operationID || ""))) continue;
      activeRetirementIDs.add(String(record.operationID || ""));
    }
  }

  function trackedRetirements() {
    return [...activeRetirementIDs]
      .map(operationID => getState() && getState().retirements &&
        getState().retirements[operationID])
      .filter(Boolean);
  }

  // Completed retirements are an audit trail, not working state, and every
  // population reconcile deep-copies the lot and the census clones it again. Keep
  // the newest few; drop the rest through the store's own removal channel.
  const RETAINED_COMPLETED_RETIREMENTS = 200;
  const RETIREMENT_PRUNE_INTERVAL_MS = 60_000;
  let lastRetirementPruneAtMs = 0;

  function pruneCompletedRetirements(nowMs, { force = false } = {}) {
    const rows = getState() && getState().retirements;
    if (!rows || (!force && nowMs - lastRetirementPruneAtMs < RETIREMENT_PRUNE_INTERVAL_MS)) return 0;
    lastRetirementPruneAtMs = nowMs;
    const completed = Object.values(rows).filter(record => record &&
      ["replacement_activated", "replacement_not_required"].includes(String(record.state || "")) &&
      durableReplacementActivationIDs.has(String(record.operationID || "")) &&
      !activeRetirementIDs.has(String(record.operationID || "")));
    if (completed.length <= RETAINED_COMPLETED_RETIREMENTS) return 0;
    // A live flight or pilot still names the operation that created it, and the
    // hold on a replacement flight reads that record: only unreferenced rows go.
    const referenced = new Set();
    for (const holder of [
      ...Object.values(getState().flights || {}),
      ...Object.values(getState().actors || {}),
    ]) {
      if (!holder) continue;
      if (holder.retirementOperationID) referenced.add(String(holder.retirementOperationID));
      if (holder.retirementReplacementOperationID) {
        referenced.add(String(holder.retirementReplacementOperationID));
      }
    }
    const age = record => Math.max(
      toPositiveInt(record.updatedAtMs, 0),
      toPositiveInt(record.outgoingReleasedAtMs, 0),
      toPositiveInt(record.createdAtMs, 0),
    );
    const prunable = completed
      .sort((left, right) => age(right) - age(left) ||
        String(right.operationID).localeCompare(String(left.operationID)))
      .slice(RETAINED_COMPLETED_RETIREMENTS)
      .filter(record => !referenced.has(String(record.operationID)));
    for (const record of prunable) {
      const operationID = String(record.operationID);
      delete rows[operationID];
      durableRetirementPlanIDs.delete(operationID);
      durableRetirementSettlementIDs.delete(operationID);
      durableRetirementRouteIDs.delete(operationID);
      durableReplacementIdentityIDs.delete(operationID);
      durableReplacementActivationIDs.delete(operationID);
      markRetirementRemoved(operationID);
    }
    return prunable.length;
  }

  function rememberDurableRetirementPlans(state = getState()) {
    for (const record of Object.values(state && state.retirements || {})) {
      durableRetirementPlanIDs.add(String(record.operationID || ""));
    }
  }

  function replacementIdentityExists(record, state = getState()) {
    const replacement = record && record.replacement || {};
    const flightIDs = Array.isArray(replacement.flightIDs)
      ? replacement.flightIDs.map(String)
      : [];
    const actorIDs = Array.isArray(replacement.actorIDs)
      ? replacement.actorIDs.map(String)
      : [];
    return flightIDs.length > 0 && actorIDs.length > 0 &&
      flightIDs.every(flightID => state && state.flights && state.flights[flightID]) &&
      actorIDs.every(actorID => state && state.actors && state.actors[actorID]) &&
      !(state && state.flights && state.flights[record.outgoingFlightID]);
  }

  function actualDockedRetirementStationID(flight) {
    if (!flight || String(flight.phase || "") !== PHASE.DOCKED ||
        flight.materialized === true || (flight.entityIDs || []).length > 0) return 0;
    const route = routeDefinitionsByID.get(String(flight.routeID || ""));
    if (!route) return 0;
    const stationID = getBerthStationID(route, flight, flight.currentNodeIndex);
    const station = worldData.getStationByID(stationID);
    const stationSystemID = toPositiveInt(
      station && (station.solarSystemID ?? station.systemID),
      0,
    );
    return stationSystemID === toPositiveInt(flight.currentSystemID, 0)
      ? toPositiveInt(stationID, 0)
      : 0;
  }

  function setRetirementProgress(record, state, blockers, nowMs) {
    const nextBlockers = [...new Set((blockers || []).map(String))];
    if (String(record.state || "") === String(state || "") &&
        JSON.stringify(record.blockers || []) === JSON.stringify(nextBlockers)) {
      return false;
    }
    record.state = state;
    record.blockers = nextBlockers;
    record.updatedAtMs = nowMs;
    markRetirementDirty(record);
    return true;
  }

  // Multi-step custody ports can restore their before-image after a refused
  // checkpoint. Queueing those ports makes the retry dirty its own saved step
  // forever. Keep their synchronous contract; only proven resumable callers opt in.
  // #430: `bounded` is for proven-resumable callers only (they keep their intent and retry next
  // pass, and roll nothing back on a refused checkpoint). Their wait comes from the shared tick
  // budget (#430a, 250 ms); one that runs out is pending: the batch stays queued and commits
  // later, nothing is acknowledged early. Everyone else keeps the 5 s fence.
  // Rollback: EVEJS_LU_BOUNDED_CHECKPOINT=0.
  function fenceOptions(options) {
    return options.bounded === true && process.env.EVEJS_LU_BOUNDED_CHECKPOINT !== "0"
      ? { caller: options.label ? `lu.checkpoint-bounded:${options.label}` : "lu.checkpoint-bounded", syncWaitMs: getSyncWaitMs() }
      // b31 save-fence P4a: a plain caller names its module (label only).
      : { caller: options.label ? `lu.checkpoint:${options.label}` : "lu.checkpoint" };
  }
  function checkpoint(nowMs, options = {}) {
    // A queued checkpoint owns a fresh world's first ("migration") write: no inline 5 s fence (see persistState).
    if (!persistState(nowMs, true, options.queue === true ? { deferMigrationFlush: true } : undefined)) {
      return { success: false, errorMsg: "LIVING_UNIVERSE_RETIREMENT_STAGE_FAILED" };
    }
    const flushed = options.queue === true
      ? livingStateStore.flushDurably({ queue: true, ...fenceOptions(options), caller: "lu.checkpoint-queued" })
      : livingStateStore.flushDurably(fenceOptions(options));
    if (options.queue === true) settleDeferredMigrationFlush?.(nowMs, flushed);
    if (flushed && flushed.success === true) return flushed;
    // A queued checkpoint already owns its staged rows. Rewriting the whole
    // population on every wait would turn a disk delay into repeated O(world) work.
    if (flushed?.pending === true) return flushed;
    // #272 b20 / b22 A2: a failed flush, busy or not, leaves the rows it could
    // not write dirty in the store (dirty-row keys are released only after the
    // journal INSERT succeeds) and the next flush lands them. A whole-population
    // rewrite of every actor on the tick is never needed to retry a fence.
    // One line per pass, not one per site: the soak counts this text.
    if (warnedPass !== retirementProgressMetrics.passes) {
      warnedPass = retirementProgressMetrics.passes;
      log.warn(
        "[LivingUniverse] Retirement durability fence failed: " +
          `${flushed && flushed.errorMsg || "LIVING_UNIVERSE_RETIREMENT_FLUSH_FAILED"}` +
          (flushed?.busy === true ? " (busy, retried next pass)" : ""),
      );
    }
    return flushed || { success: false, errorMsg: "LIVING_UNIVERSE_RETIREMENT_FLUSH_FAILED" };
  }

  function persistStateDurably(nowMs, options = {}) {
    return checkpoint(nowMs, options).success === true;
  }

  // W5 BT-2' (strict G1-B2 bar: no game-thread fence >= 1 s, start-up included). The start-up's durable fences ('startup'
  // label: population, returns-fence, persist) used to wait on the game thread for the whole npcRuntimeState batch (a re-planned
  // world: 2,568 rows / 5.8 MB, 3.8-7 s) and re-ran the whole-population rewrite on every refused attempt. Here the first call
  // stages the rows and hands the batch to the persistence worker (queued checkpoint, the waitForTableFlush completion is
  // kicked by it) and answers false = pending: the caller throws its LIVING_UNIVERSE_STARTUP_*_PENDING and the start-up retries
  // (livingBootStart's retry loop before logins; the next pass after). A retry does NOTHING until the journal epoch has moved
  // past the staged rows (the worker acknowledged the batch = committed), then one ordinary fence finds nothing owed (ms).
  // No markFullRewrite on a retry. Same durability: a kill before the acknowledgement leaves the start-up undone and the next
  // start replays it. Boot is NOT faster: the game thread just stops blocking.
  // Rollback: EVEJS_LU_STARTUP_FENCE_QUEUE=0 (the synchronous fence as before); a store without the journal epoch keeps it too.
  let startupFenceWait = null;
  // S-1 counters (REPORT): queued re-stages after an acknowledgement, those still owed rows, bound hits, synchronous calls after the bound.
  const startupFenceStats = { restages: 0, restagesPending: 0, boundHits: 0, syncCalls: 0 };
  function startupFenceRestages() {
    const value = Number(process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES);
    return process.env.EVEJS_LU_STARTUP_FENCE_RESTAGES !== undefined && Number.isInteger(value) && value >= 0 ? value : 3;
  }
  function startupFenceQueued() {
    return process.env.EVEJS_LU_STARTUP_FENCE_QUEUE !== "0" && typeof livingStateStore.journalEpoch === "function";
  }
  function persistStartupDurably(nowMs, { label = "startup", fullRewrite = false } = {}) {
    if (!startupFenceQueued()) {
      if (fullRewrite) markFullRewrite();
      return persistStateDurably(nowMs, { label });
    }
    if (startupFenceWait) {
      pollDeferredMigrationFlush?.(nowMs);   // the worker may refuse the first save while the epoch has not moved
      const epoch = livingStateStore.journalEpoch();
      if (!(Number.isFinite(epoch) && epoch > startupFenceWait.epoch)) return false;
      // W5 S-1 (R32 sec 11): the start-up kept adding rows while the worker held the first batch, so the fence after the
      // acknowledgement is not always 'nothing owed' (a 1,202 ms game-thread fence at boot on r89). Re-stage a QUEUED checkpoint
      // instead of the synchronous one, at most STARTUP_FENCE_RESTAGES times per fence; only then today's synchronous fence.
      // Rollback: EVEJS_LU_STARTUP_FENCE_RESTAGES=0 = the synchronous fence right after the acknowledgement (as on r90).
      const rounds = startupFenceWait.rounds || 0;
      if (rounds >= startupFenceRestages()) {
        startupFenceWait = null;
        if (rounds > 0) {
          startupFenceStats.boundHits += 1;
          log.info(`[LivingUniverse] Start-up fence '${label}': ${rounds} queued re-stage round(s) still owed rows; the synchronous fence runs (bound hit ${startupFenceStats.boundHits}).`);
        }
        startupFenceStats.syncCalls += 1;
        return persistStateDurably(nowMs, { label });
      }
      const restaged = checkpoint(nowMs, { queue: true, label });
      startupFenceStats.restages += 1;
      if (restaged.success === true) {
        startupFenceWait = null;
        if (rounds > 0) log.info(`[LivingUniverse] Start-up fence '${label}': durable after ${rounds + 1} queued re-stage(s).`);
        return true;
      }
      startupFenceStats.restagesPending += 1;
      startupFenceWait = restaged.pending === true && Number.isFinite(restaged.epoch)
        ? { epoch: restaged.epoch, rounds: rounds + 1 }
        : null;
      return false;
    }
    if (fullRewrite) markFullRewrite();
    const flushed = checkpoint(nowMs, { queue: true, label });
    if (flushed.success === true) return true;
    if (flushed.pending === true && Number.isFinite(flushed.epoch)) startupFenceWait = { epoch: flushed.epoch };
    return false;
  }

  // #272 b20: the retirement steps' own fences (SPEC-b20-272-retirement-fence).
  // At most one per pass. A resumable step stages a queued checkpoint; while the
  // worker holds its batch the step returns and the pass cadence retries it --
  // nothing irreversible happens before `commit` records what became durable,
  // which runs at once, or on a later pass when the journal epoch has moved past
  // the staged rows (livingUniverseState.flushDurably / journalEpoch). A pending
  // fence holds the slot, so no later step re-stages or reconciles behind it.
  let warnedPass = -1;
  let fencePass = -1;
  let stagedFence = null;
  function stagedFenceWaiting() {
    if (!stagedFence) return false;
    const epoch = livingStateStore.journalEpoch?.();
    if (!(Number.isFinite(epoch) && epoch > stagedFence.epoch)) return true;
    const { commit } = stagedFence;
    stagedFence = null;
    commit();
    return false;
  }
  function fenceSlotFree() {
    return !stagedFenceWaiting() && fencePass !== retirementProgressMetrics.passes;
  }
  // RESUMABLE: true = durable now (commit ran); false = not yet, retry next pass.
  // Without a journal epoch the same step retries on a bounded refusal.
  function fenceResumable(nowMs, commit) {
    if (!fenceSlotFree()) return false;
    fencePass = retirementProgressMetrics.passes;
    const queue = typeof livingStateStore.journalEpoch === "function";
    const flushed = checkpoint(nowMs, { queue, bounded: true, label: "retirement.step" });
    if (flushed.success === true) {
      commit();
      return true;
    }
    if (queue && flushed.pending === true && Number.isFinite(flushed.epoch)) {
      stagedFence = { epoch: flushed.epoch, commit };
    }
    return false;
  }
  // Reconciliation has already replaced the outgoing rows. On a pending save
  // the next pass fences the missing plan or identity before issuing a fit,
  // without reconciling, rebuilding the schedule or despawning a second time.
  function fenceSync(nowMs) {
    fencePass = retirementProgressMetrics.passes;
    return persistStateDurably(nowMs, { bounded: true, label: "retirement.reconcile" });
  }

  function routeRetiringFlightToBase(flight, record, stationID, nowMs) {
    const sourceStationID = actualDockedRetirementStationID(flight);
    if (!sourceStationID) {
      setRetirementProgress(record, "custody_settlement_pending",
        ["actual-berth-unresolved"], nowMs);
      return false;
    }
    if (sourceStationID === stationID) return true;
    const source = worldData.getStationByID(sourceStationID);
    const destination = worldData.getStationByID(stationID);
    const sourceSystemID = toPositiveInt(source && (source.solarSystemID ?? source.systemID), 0);
    const destinationSystemID = toPositiveInt(
      destination && (destination.solarSystemID ?? destination.systemID),
      0,
    );
    if (!source || !destination || !sourceSystemID || !destinationSystemID) {
      setRetirementProgress(record, "custody_settlement_pending",
        ["return-base-route-unresolved"], nowMs);
      return false;
    }
    const routePlanner = require("./livingEconomyRoutePlanner");
    const spec = routePlanner.buildRouteSpec(
      { stationID: sourceStationID, systemID: sourceSystemID },
      { stationID, systemID: destinationSystemID },
      toPositiveInt(flight.homeFactionID, 0),
    );
    if (!spec || !assignFreightRoute(flight, spec, nowMs)) {
      setRetirementProgress(record, "custody_settlement_pending",
        ["return-base-route-assignment-refused"], nowMs);
      return false;
    }
    record.returnStationID = stationID;
    record.returnRouteID = String(spec.routeID || "");
    record.returnRouteCommittedAtMs = nowMs;
    setRetirementProgress(record, "returning_to_base", [], nowMs);
    markFlightDirty(flight);
    // The caller makes the route durable, once for every route committed in the pass.
    return true;
  }

  // The stock ledger when its fences can be queued (stageFences), else null.
  function stockStagingLedger() {
    try {
      const ledger = isCorporationStockEnabled() ? getCorporationStockLedger() : null;
      return ledger && typeof ledger.stageFences === "function" &&
        typeof ledger.isStockStagedDurable === "function" ? ledger : null;
    } catch (error) {
      return null;
    }
  }

  function withStockLedgerBatch(run) {
    let pool = null;
    try {
      pool = isCorporationStockEnabled() ? getCorporationStockLedger().factionResources : null;
    } catch (error) {
      pool = null;
    }
    return pool && typeof pool.transaction === "function" ? pool.transaction(run) : run();
  }

  // The ledger settles a loss before the record that holds the equipment is saved.
  // A crash between the two leaves the issue `lost` and the record `held`, which
  // nothing could return. The ledger is the authority: record the loss it holds.
  function adoptLedgerConfirmedLosses(record, rows) {
    let adopted = false;
    for (const row of rows || []) {
      if (!row || row.success !== true || row.status !== "confirmed_lost") continue;
      const held = Array.isArray(record.heldEquipment) ? record.heldEquipment : (record.heldEquipment = []);
      const index = held.findIndex(entry => String(entry && entry.actorID || "") === String(row.actorID));
      if (index >= 0 && held[index].status === "confirmed_lost") continue;
      const next = {
        actorID: String(row.actorID || ""),
        corporationID: toPositiveInt(row.corporationID, 0),
        shipTypeID: toPositiveInt(row.shipTypeID, 0),
        token: String(row.token || ""),
        issueStationID: toPositiveInt(row.issueStationID ?? row.stationID, 0),
        issuedItems: row.issuedItems || [],
        survivingItems: [],
        missingItems: row.missingItems || row.issuedItems || [],
        status: "confirmed_lost",
        lossReceipt: row.receipt || null,
      };
      if (index >= 0) held[index] = next; else held.push(next);
      adopted = true;
    }
    if (adopted) markRetirementDirty(record);
    return adopted;
  }

  function finalizeReplacementActivation(record, nowMs) {
    const before = JSON.stringify(record);
    const replacement = record.replacement || {};
    if (replacement.status === "not_required") {
      setRetirementProgress(record, "replacement_not_required", [], nowMs);
      if (JSON.stringify(record) !== before) markRetirementDirty(record);
      return;
    }
    const actors = (replacement.actorIDs || [])
      .map(actorID => getState().actors && getState().actors[actorID])
      .filter(Boolean);
    const flights = (replacement.flightIDs || [])
      .map(flightID => getState().flights && getState().flights[flightID])
      .filter(Boolean);
    const supplyDemandIDs = [...new Set([
      ...(replacement.supplyDemandIDs || []),
      ...actors.flatMap(actor => actor.replacementDemandIDs || []),
      ...flights.flatMap(flight => flight.replacementDemandIDs || []),
    ].map(String).filter(Boolean))];
    record.replacement.supplyDemandIDs = supplyDemandIDs;
    // With the corporation stock ledger off nothing draws, so no pilot will ever be
    // issued a fit: the replacement identity is the whole activation.
    if (actors.length > 0 && (!isCorporationStockEnabled() || actors.every(actor =>
      actor.stockDrawn === true && actor.stockReservationID))) {
      record.replacement.status = "activated";
      record.replacement.activatedAtMs = nowMs;
      setRetirementProgress(record, "replacement_activated", [], nowMs);
      if (JSON.stringify(record) !== before) markRetirementDirty(record);
      return;
    }
    record.replacement.status = supplyDemandIDs.length > 0
      ? "demand_pending"
      : "grounded_stock_shortage";
    setRetirementProgress(record,
      supplyDemandIDs.length > 0 ? "replacement_demand_pending" : "grounded_stock_shortage",
      supplyDemandIDs.length > 0
        ? supplyDemandIDs.map(demandID => `replacement-demand:${demandID}`)
        : ["complete-fit-unavailable"],
      nowMs);
    if (JSON.stringify(record) !== before) markRetirementDirty(record);
  }

  function refreshRetirementMigrationStatus(nowMs) {
    const migration = getState() && getState().populationMigration;
    if (!migration || Object.values(getState().retirements || {}).some(record =>
      !["replacement_activated", "replacement_not_required"].includes(
        String(record && record.state || ""),
      ))) return false;
    if ((migration.pendingFlightKeys || []).length > 0 ||
        (migration.grandfatheredBusyFlightIDs || []).length > 0 ||
        (migration.pendingRetirementFlights || []).length > 0 ||
        (getState().pendingStockReturns || []).length > 0) return false;
    if (migration.employerRosterMigration) {
      migration.employerRosterMigration = employerRosterMigration.receipt(getState(), nowMs);
      migration.redistributionStatus = migration.employerRosterMigration.status;
      if (migration.employerRosterMigration.status !== "complete") {
        migration.status = "pending";
        markMetaDirty();
        return false;
      }
    }
    const next = migration.allocationPolicyMismatch === true
      ? "pending_review"
      : "complete";
    if (String(migration.status || "") === next) return false;
    migration.status = next;
    migration.lastReconciledAtMs = nowMs;
    markMetaDirty();
    return true;
  }

  function releaseSettledRetirements(nowMs) {
    const rosterRetryAtMs = Number(getState().populationMigration?.employerRosterMigration?.nextRetryAtMs) || 0;
    if (rosterRetryAtMs > nowMs) return false;
    // Resize at restart (design 2.3 B): a shrink record is released by the next server start, never by a runtime
    // reconcile (a full re-plan, state rewrite and schedule rebuild mid-game). Its settled flight waits docked.
    const outgoing = trackedRetirements().filter(record => record.releaseAt !== "restart" &&
      getState().flights && getState().flights[record.outgoingFlightID]);
    const releasable = outgoing.filter(retirementSettlementComplete);
    if (!releasable.length) return false;
    if (outgoing.some(record => !retirementSettlementComplete(record))) return false;
    const unfenced = releasable.filter(record =>
      !durableRetirementSettlementIDs.has(record.operationID));
    if (unfenced.length > 0) {
      if (!fenceSlotFree()) return false;
      for (const record of unfenced) markRetirementDirty(record);
      const operationIDs = unfenced.map(record => record.operationID);
      if (!fenceResumable(nowMs, () => {
        for (const operationID of operationIDs) durableRetirementSettlementIDs.add(operationID);
      })) return false;
      // Deliberate pass boundary: the durable completion receipt must be
      // observable on its own before reconciliation removes the outgoing rows.
      return true;
    }

    // The release below reconciles, rebuilds the schedule and despawns before
    // its synchronous fences: start it only with the pass's fence slot free.
    if (!fenceSlotFree()) return false;
    const reconciled = reconcilePopulationPlan(getState(), getPopulationTarget(), nowMs);
    logLadderOutcome(reconciled.ladderPlanned, reconciled.ladderAdopted, { quiet: true });
    if (reconciled.retiredFlights <= 0) {
      if (reconciled.state.populationMigration?.employerRosterMigration?.nextRetryAtMs) {
        // Preserve a failed target-plan receipt without dropping outgoing custody
        // or retrying the whole population plan on every simulation tick.
        setState(reconciled.state);
        markMetaDirty();
        // RESUMABLE: nothing waits on this receipt, and the retry time it records
        // keeps the next pass from reconciling again (rosterRetryAtMs above).
        fenceResumable(nowMs, () => {});
        return true;
      }
      return false;
    }
    setState(reconciled.state);
    rebuildActiveRetirementIndex();
    for (const flight of Object.values(getState().flights || {})) {
      if (flight && flight.dynamicRouteSpec) registerDynamicFreightRoute(flight.dynamicRouteSpec);
    }
    ensureManufacturerActorIdentities(getState());
    markFullRewrite();
    rebuildFlightSchedule(nowMs, "retirement-release");
    syncPilotPresence({ full: true });
    // This is the activation gate: the outgoing receipt and the replacement
    // identity are both durable before a single replacement fit is reserved.
    if (!fenceSync(nowMs)) return true;
    rememberDurableRetirementPlans();
    for (const record of trackedRetirements()) {
      if (replacementIdentityExists(record)) {
        durableReplacementIdentityIDs.add(record.operationID);
      }
    }
    const stock = ensureCorporationStockGenesis(getState(), nowMs);
    for (const record of Object.values(getState().retirements || {})) {
      if (["replacement_demand_pending", "grounded_stock_shortage"].includes(
        String(record.state || ""),
      )) finalizeReplacementActivation(record, nowMs);
    }
    if (stock.issued > 0) markMetaDirty();
    refreshRetirementMigrationStatus(nowMs);
    // A pending activation is picked up by unfencedActivations, never redrawn.
    const activationDurable = persistStateDurably(nowMs, { bounded: true, label: "retirement.activate" });
    if (activationDurable) {
      for (const record of Object.values(getState().retirements || {})) {
        if (["replacement_activated", "replacement_not_required"].includes(
          String(record.state || ""),
        )) {
          durableReplacementActivationIDs.add(record.operationID);
          activeRetirementIDs.delete(record.operationID);
        }
      }
    }
    return true;
  }

  function resumeDeferredPopulationReconciliation(nowMs) {
    const migration = getState() && getState().populationMigration || {};
    const rosterRetryDue = employerRosterMigration.retryDue(migration, nowMs);
    // A shrink record waits for the next start and holds nothing here (design 2.3 B).
    const holdingRetirement = [...activeRetirementIDs].some(operationID =>
      getState().retirements?.[operationID]?.releaseAt !== "restart");
    if (holdingRetirement || (!rosterRetryDue &&
        !(migration.grandfatheredBusyFlightIDs || []).some(flightID => {
          const flight = getState().flights && getState().flights[flightID];
          const operationID = String(flight && flight.retirementReplacementOperationID || "");
          return operationID && durableReplacementActivationIDs.has(operationID);
        }))) return false;
    if (!fenceSlotFree()) return false;
    const reconciled = reconcilePopulationPlan(getState(), getPopulationTarget(), nowMs);
    logLadderOutcome(reconciled.ladderPlanned, reconciled.ladderAdopted, { quiet: true });
    setState(reconciled.state);
    rebuildActiveRetirementIndex();
    for (const flight of Object.values(getState().flights || {})) {
      if (flight && flight.dynamicRouteSpec) registerDynamicFreightRoute(flight.dynamicRouteSpec);
    }
    ensureManufacturerActorIdentities(getState());
    markFullRewrite();
    rebuildFlightSchedule(nowMs, "retirement-reconcile-resume");
    syncPilotPresence({ full: true });
    if (fenceSync(nowMs)) rememberDurableRetirementPlans();
    return true;
  }

  function progressRetirements(nowMs = simNow()) {
    if (!getState()) return { visited: 0, progressed: 0 };
    retirementProgressMetrics.passes += 1;
    retirementProgressMetrics.lastActiveRowsVisited = 0;
    // A staged fence whose rows are now in the journal records what it made durable.
    stagedFenceWaiting();
    // A staged return whose record settled another way (resolveRetirement), left
    // the active index or was pruned has nothing left to wait for.
    for (const operationID of stagedReturns.keys()) {
      const record = getState().retirements && getState().retirements[operationID];
      if (!record || !activeRetirementIDs.has(operationID) || record.equipmentSettledAtMs > 0) {
        stagedReturns.delete(operationID);
      }
    }
    pruneCompletedRetirements(nowMs);
    const unfencedPlans = trackedRetirements().filter(record =>
      !durableRetirementPlanIDs.has(record.operationID));
    if (unfencedPlans.length > 0) {
      if (!fenceSlotFree()) return { visited: 0, progressed: 0, planFence: true, pending: true };
      // The operation row and the actor/flight markers are one plan. Rewriting
      // the whole state here prevents a partial row write from authorizing a
      // route, ledger return or loss settlement.
      markFullRewrite();
      const planIDs = Object.values(getState().retirements || {})
        .map(record => String(record && record.operationID || ""));
      fenceResumable(nowMs, () => {
        for (const operationID of planIDs) durableRetirementPlanIDs.add(operationID);
      });
      return { visited: 0, progressed: 0, planFence: true };
    }
    const unfencedActivations = trackedRetirements().filter(record =>
      ["replacement_activated", "replacement_not_required"].includes(
        String(record.state || ""),
      ) && !durableReplacementActivationIDs.has(record.operationID));
    if (unfencedActivations.length > 0) {
      if (!fenceSlotFree()) return { visited: 0, progressed: 0, activationFence: true, pending: true };
      for (const record of unfencedActivations) markRetirementDirty(record);
      refreshRetirementMigrationStatus(nowMs);
      const operationIDs = unfencedActivations.map(record => record.operationID);
      fenceResumable(nowMs, () => {
        for (const operationID of operationIDs) {
          durableReplacementActivationIDs.add(operationID);
          activeRetirementIDs.delete(operationID);
        }
      });
      return { visited: 0, progressed: 0, activationFence: true };
    }
    if (releaseSettledRetirements(nowMs)) {
      return { visited: 0, progressed: 1, released: true };
    }
    const activationPending = trackedRetirements().filter(record =>
      ["replacement_demand_pending", "grounded_stock_shortage"].includes(
        String(record && record.state || ""),
      ) && !(getState().flights && getState().flights[record.outgoingFlightID]));
    if (activationPending.length > 0) {
      const unfencedIdentities = activationPending.filter(record =>
        replacementIdentityExists(record) &&
        !durableReplacementIdentityIDs.has(record.operationID));
      if (unfencedIdentities.length > 0) {
        if (fenceSlotFree()) {
          for (const record of unfencedIdentities) markRetirementDirty(record);
          const operationIDs = unfencedIdentities.map(record => record.operationID);
          fenceResumable(nowMs, () => {
            for (const operationID of operationIDs) durableReplacementIdentityIDs.add(operationID);
          });
        }
        // Preserve a distinct crash boundary between replacement identity and
        // the first stock reservation/issue attempt.
        return { visited: 0, progressed: 0, replacementIdentityFence: true };
      }
      const neverAttempted = activationPending.some(record =>
        (record.replacement && record.replacement.actorIDs || [])
          .map(actorID => getState().actors && getState().actors[actorID])
          .filter(Boolean)
          .some(actor => !actor.stockReservationID &&
            toPositiveInt(actor.awaitingStockShipTypeID, 0) <= 0));
      // Draws and activation only with this pass's fence slot free; a pending or
      // spent slot leaves them for a later pass, untouched.
      if (fenceSlotFree()) {
        if (neverAttempted) ensureCorporationStockGenesis(getState(), nowMs);
        for (const record of activationPending) finalizeReplacementActivation(record, nowMs);
        refreshRetirementMigrationStatus(nowMs);
        // A pending fence is re-fenced by unfencedActivations above, never re-drawn.
        const operationIDs = activationPending.filter(record =>
          ["replacement_activated", "replacement_not_required"].includes(record.state))
          .map(record => record.operationID);
        fenceResumable(nowMs, () => {
          for (const operationID of operationIDs) {
            durableReplacementActivationIDs.add(operationID);
            activeRetirementIDs.delete(operationID);
          }
        });
      }
    }
    if (resumeDeferredPopulationReconciliation(nowMs)) {
      return { visited: 0, progressed: 1, reconciliationResumed: true };
    }
    const active = trackedRetirements().filter(record =>
      !retirementSettlementComplete(record) &&
      getState().flights && getState().flights[record.outgoingFlightID]);
    // Most ticks have nothing active: building the encounter index is for the ones that do.
    const encounterFlightIDs = active.length > 0
      ? new Set(Object.values(getState().encounters || {}).flatMap(collectEncounterFlightIDs))
      : null;
    // Records that settled or committed a route this pass share one durable flush
    // after the loop, instead of a flush each.
    const settled = [];
    const routed = [];
    let progressed = 0;
    for (const record of active) {
      retirementProgressMetrics.activeRowsVisited += 1;
      retirementProgressMetrics.lastActiveRowsVisited += 1;
      const flight = getState().flights[record.outgoingFlightID];
      const actors = (record.outgoingActorIDs || [])
        .map(actorID => getState().actors && getState().actors[actorID]);
      if (!flight || actors.some(actor => !actor)) {
        setRetirementProgress(record, "custody_settlement_pending",
          ["actor-custody-incomplete"], nowMs);
        continue;
      }
      // The original loss keeps its demands after a clone boards a new fit.
      const hasRetirementLoss = (record.heldEquipment || []).some(row => row.status === "confirmed_lost") ||
        (record.outgoingActorIDs || []).some(actorID => record.capsuleerLosses?.[actorID]);
      if (hasRetirementLoss &&
          Array.isArray(flight.replacementDemandIDs) && flight.replacementDemandIDs.length > 0) {
        record.replacement ||= { status: "pending", flightIDs: [], actorIDs: [], supplyDemandIDs: [] };
        record.replacement.supplyDemandIDs = [...new Set([
          ...(record.replacement.supplyDemandIDs || []),
          ...flight.replacementDemandIDs,
        ].map(String).filter(Boolean))];
        flight.replacementDemandIDs = [];
        markFlightDirty(flight);
        markRetirementDirty(record);
      }
      const blockers = allocationRetirementBlockers(flight, getState(), encounterFlightIDs);
      const isWorkBlocker = blocker =>
        !["flight-not-docked", "flight-materialized"].includes(blocker) &&
        !(
          (record.heldEquipment || []).some(row => row.status === "confirmed_lost") &&
          String(blocker).startsWith("replacement-demand:")
        );
      let workBlockers = blockers.filter(isWorkBlocker);
      // A loss that reached the ledger but not this record leaves its replacement
      // demand looking like work. The ledger is the authority: adopt the loss.
      if (workBlockers.some(blocker => String(blocker).startsWith("replacement-demand:")) &&
          adoptLedgerConfirmedLosses(record, actors.filter(actor => actor.stockReservationID &&
            !["confirmed_lost", "returned", "none"].includes(
              (record.heldEquipment || []).find(row => row.actorID === actor.actorID)?.status,
            )).map(actor => deploymentSupply.describeReturn(actor)))) {
        workBlockers = blockers.filter(isWorkBlocker);
      }
      if (workBlockers.length > 0) {
        setRetirementProgress(record, "retirement_pending_busy", blockers, nowMs);
        continue;
      }
      if (blockers.length > 0) {
        setRetirementProgress(record, "returning_to_base", blockers, nowMs);
        // A route whose durable commit failed is committed again, or the flight
        // stays held for ever waiting on a fence nothing retries.
        if (record.returnRouteID && !durableRetirementRouteIDs.has(record.operationID)) {
          routed.push(record);
        }
        continue;
      }
      const recordedHeld = new Map((record.heldEquipment || [])
        .map(row => [String(row && row.actorID || ""), row]));
      const held = actors.map(actor => {
        const previous = recordedHeld.get(String(actor.actorID || ""));
        if (previous && previous.status === "confirmed_lost") {
          return {
            success: true,
            actorID: previous.actorID,
            corporationID: previous.corporationID,
            shipTypeID: previous.shipTypeID,
            token: previous.token,
            stationID: previous.issueStationID,
            issuedItems: previous.issuedItems || [],
            survivingItems: [],
            missingItems: previous.missingItems || previous.issuedItems || [],
            status: "confirmed_lost",
            receipt: previous.lossReceipt || null,
          };
        }
        if (previous && previous.status === "none" &&
            actor.stockDrawn !== true && !actor.stockReservationID) {
          return {
            success: true,
            actorID: String(actor.actorID || ""),
            corporationID: toPositiveInt(actor.corporationID, 0),
            shipTypeID: toPositiveInt(actor.shipTypeID, 0),
            token: "",
            stationID: 0,
            issuedItems: [],
            survivingItems: [],
            missingItems: [],
            status: "none",
            receipt: null,
          };
        }
        return deploymentSupply.describeReturn(actor);
      });
      const failed = held.find(row => !row.success);
      if (failed) {
        setRetirementProgress(record, "custody_settlement_pending",
          [failed.errorMsg || "issued-package-unresolved"], nowMs);
        continue;
      }
      adoptLedgerConfirmedLosses(record, held);
      const intactHeld = held.filter(row =>
        !["confirmed_lost", "none"].includes(row.status));
      const returnStations = [...new Set(intactHeld.map(row => row.stationID).filter(id => id > 0))];
      if (intactHeld.length === 0) {
        record.equipmentSettledAtMs = nowMs;
        setRetirementProgress(record,
          held.some(row => row.status === "confirmed_lost")
            ? "confirmed_lost"
            : "equipment_returned",
          [],
          nowMs);
        settled.push(record);
        progressed += 1;
        continue;
      }
      if (returnStations.length !== 1) {
        setRetirementProgress(record, "custody_settlement_pending",
          ["whole-flight-return-base-mismatch"], nowMs);
        continue;
      }
      const returnStationID = returnStations[0];
      if (actualDockedRetirementStationID(flight) !== returnStationID) {
        // IPL M1: a committed route waits docked for its fence (the departure
        // gate reads durableRetirementRouteIDs); a retry re-fences it, never
        // assigns a second route.
        if (record.returnRouteID && String(record.state || "") === "returning_to_base" &&
            !durableRetirementRouteIDs.has(record.operationID)) {
          routed.push(record);
          continue;
        }
        if (routeRetiringFlightToBase(flight, record, returnStationID, nowMs)) routed.push(record);
        continue;
      }

      // The whole flight's returns are one ledger transaction, so they cost one
      // fence rather than one per pilot, and a failure leaves none of them half done.
      let returned = [];
      let returnError = "";
      // #272 b20: that fence is queued (ledger.stageFences). The record does not
      // move until the stock rows are in the journal: the ledger stays ahead of
      // the record that claims it, and a crash in between replays the returns
      // by token. Kept in memory only, like the freight jobs' staged steps.
      const stagedReturn = stagedReturns.get(record.operationID);
      if (stagedReturn) {
        if (!stockStagingLedger()?.isStockStagedDurable(stagedReturn.staged)) continue;
        stagedReturns.delete(record.operationID);
        returned = stagedReturn.returned;
      } else try {
        const stock = stockStagingLedger();
        const runReturns = () => withStockLedgerBatch(() => {
          for (const actor of actors) {
            if (["confirmed_lost", "none"].includes(
              recordedHeld.get(String(actor.actorID || ""))?.status,
            )) {
              returned.push(held.find(row => row.actorID === actor.actorID));
              continue;
            }
            const result = deploymentSupply.returnHeldFit(actor, record, nowMs);
            if (!result.success) {
              throw Object.assign(new Error(result.errorMsg || "DEPLOYMENT_RETURN_FAILED"),
                { retirementReturnFailed: true, ...(result.pending === true ? { pending: true } : {}) });
            }
            returned.push(result);
          }
        });
        const staged = stock ? stock.stageFences(runReturns).staged : (runReturns(), null);
        if (staged && staged.pending === true) {
          stagedReturns.set(record.operationID, { staged, returned });
          continue;
        }
      } catch (error) {
        returnError = error && error.message || "DEPLOYMENT_RETURN_FAILED";
        returned = [];
        if ((!error || error.retirementReturnFailed !== true) && !(error && error.pending === true)) {
          log.warn(`[LivingUniverse] Retirement return ${record.operationID} failed: ${returnError}`);
        }
      }
      record.heldEquipment = held.map((row, index) => {
        const result = returned[index] || row;
        return {
          actorID: row.actorID,
          corporationID: row.corporationID,
          shipTypeID: row.shipTypeID,
          token: row.token,
          issueStationID: row.stationID,
          issuedItems: row.issuedItems,
          survivingItems: row.survivingItems,
          missingItems: row.missingItems,
          status: result.status === "confirmed_lost"
            ? "confirmed_lost"
            : result.status === "returned" ? "returned" : "held",
          ...(result.status === "confirmed_lost"
            ? { lossReceipt: result.receipt || null }
            : { returnReceipt: result.receipt || null }),
        };
      });
      if (returnError) {
        setRetirementProgress(record, "custody_settlement_pending",
          [returnError], nowMs);
        continue;
      }
      record.returnStationID = returnStationID;
      record.equipmentSettledAtMs = nowMs;
      setRetirementProgress(record,
        returned.some(row => row.status === "confirmed_lost")
          ? "confirmed_lost"
          : "equipment_returned",
        [],
        nowMs);
      settled.push(record);
      progressed += 1;
    }
    if (settled.length > 0 || routed.length > 0) {
      // The ledger writes above are already committed; this is the one state flush
      // that makes their records durable, so a crash before it replays the returns
      // idempotently rather than losing them.
      const unique = rows => [...new Map(rows.map(row => [row.operationID, row])).values()];
      for (const record of [...unique(settled), ...unique(routed)]) markRetirementDirty(record);
      // A settlement left unfenced here is fenced by releaseSettledRetirements; a
      // route by the guard above. Neither step runs twice.
      const routedIDs = unique(routed).map(record => record.operationID);
      const settledIDs = unique(settled).map(record => record.operationID);
      if (fenceResumable(nowMs, () => {
        for (const operationID of routedIDs) durableRetirementRouteIDs.add(operationID);
        for (const operationID of settledIDs) durableRetirementSettlementIDs.add(operationID);
        if (settledIDs.length > 0) retirementProgressMetrics.lastCompletedAtMs = nowMs;
      })) progressed += routedIDs.length;
    }
    return {
      visited: retirementProgressMetrics.lastActiveRowsVisited,
      progressed,
    };
  }

  function resolveRetirement(operationID, resolution = {}, nowMs = simNow()) {
    if (!getState()) return { success: false, errorMsg: "LIVING_UNIVERSE_NOT_READY" };
    const record = getState().retirements &&
      getState().retirements[String(operationID || "")];
    if (!record) return { success: false, errorMsg: "RETIREMENT_NOT_FOUND" };
    if (!durableRetirementPlanIDs.has(record.operationID)) {
      markFullRewrite();
      if (!persistStateDurably(nowMs)) {
        return { success: false, errorMsg: "RETIREMENT_PLAN_NOT_DURABLE" };
      }
      rememberDurableRetirementPlans();
    }
    const outcome = String(resolution.outcome || "");
    if (outcome === "recovered") {
      const progress = progressRetirements(nowMs);
      return {
        success: true,
        data: { progress, retirement: JSON.parse(JSON.stringify(record)) },
      };
    }
    if (outcome !== "confirmed_lost") {
      return { success: false, errorMsg: "RETIREMENT_RESOLUTION_REQUIRED" };
    }
    const reason = String(resolution.reason || "").trim();
    const evidenceID = String(resolution.evidenceID || "").trim();
    const actorIDs = [...new Set(
      (Array.isArray(resolution.actorIDs) ? resolution.actorIDs : [])
        .map(String)
        .filter(actorID => record.outgoingActorIDs.includes(actorID)),
    )];
    if (!reason || !evidenceID || actorIDs.length === 0) {
      return { success: false, errorMsg: "CONFIRMED_LOSS_EVIDENCE_REQUIRED" };
    }
    const actors = actorIDs.map(actorID => getState().actors[actorID]).filter(Boolean);
    if (actors.length !== actorIDs.length) {
      return { success: false, errorMsg: "CONFIRMED_LOSS_ACTOR_MISSING" };
    }
    const victims = actors.map(actor => buildConflictVictimDescriptor(actor, {
      targetSystemID: getState().flights[record.outgoingFlightID]?.currentSystemID,
    }));
    for (const actor of actors) {
      const held = (record.heldEquipment || []).find(row => row.actorID === actor.actorID);
      const lossID = `retirement-loss:${record.operationID}:${evidenceID}:${actor.actorID}`;
      if (held && held.status === "confirmed_lost" || record.capsuleerLosses?.[actor.actorID]?.lossID === lossID) continue;
      recordShipDestruction(actor, "physical", {
        nowMs, lossID,
        systemID: getState().flights[record.outgoingFlightID]?.currentSystemID,
        encounterID: `retirement-loss:${record.operationID}`,
      });
    }
    const demandIDs = getCapsuleers?.() ? getState().flights[record.outgoingFlightID]?.replacementDemandIDs || []
      : getLivingEconomyRuntime().registerReplacementLoss({
      encounterID: `retirement-loss:${record.operationID}`,
      victims,
      nowMs,
    });
    record.replacement ||= { status: "pending", flightIDs: [], actorIDs: [], supplyDemandIDs: [] };
    record.replacement.supplyDemandIDs = [...new Set([
      ...(record.replacement.supplyDemandIDs || []),
      ...(demandIDs || []),
    ].map(String).filter(Boolean))];
    record.lossReason = reason;
    record.lossEvidenceID = evidenceID;
    record.lossConfirmedAtMs = nowMs;
    if (!actors.some(actor => actor.capsuleerRecovery) && (record.heldEquipment || []).every(row =>
      ["returned", "confirmed_lost", "none"].includes(String(row.status || "")))) {
      record.equipmentSettledAtMs = nowMs;
      record.state = "confirmed_lost";
      record.blockers = [];
    }
    record.updatedAtMs = nowMs;
    markRetirementDirty(record);
    const durable = persistStateDurably(nowMs);
    if (durable && retirementSettlementComplete(record)) {
      durableRetirementSettlementIDs.add(record.operationID);
    }
    return {
      success: durable,
      errorMsg: durable ? undefined : "RETIREMENT_RESOLUTION_NOT_DURABLE",
      data: { retirement: JSON.parse(JSON.stringify(record)), demandIDs: [...(demandIDs || [])] },
    };
  }

  // Resize at restart, shrink half (design 2.3 A). During a server start, before any player is in space, an idle shrink
  // flight docked at the station its fits were issued from hands them back to the corporation stock ledger here, so it
  // leaves in the same start. The boot reconcile calls this only for a shrink record with no blocker at all. Order of
  // writes as in progressRetirements: the ledger commits first (inside withBootStockFences, one flush for the whole
  // start), the state that records the settlement is written after it by the start's own durable write. A crash in
  // between replays: describeReturn reads the issue as returned, so nothing is credited twice. Anything unusual
  // (no ledger answer, a lost or mismatched package, not at the issue station) settles nothing here: the record then
  // goes through the runtime stages and the flight leaves at a later start.
  function settleShrinkAtBoot(flight, record, state, nowMs) {
    const actors = (record.outgoingActorIDs || []).map(actorID => state && state.actors && state.actors[actorID]);
    if (!actors.length || actors.some(actor => !actor)) return false;
    let held;
    try {
      held = actors.map(actor => (actor.stockDrawn !== true && !actor.stockReservationID)
        ? { success: true, actorID: String(actor.actorID || ""), corporationID: toPositiveInt(actor.corporationID, 0),
          shipTypeID: toPositiveInt(actor.shipTypeID, 0), token: "", stationID: 0, issuedItems: [], survivingItems: [],
          missingItems: [], status: "none", receipt: null }
        : isCorporationStockEnabled() ? deploymentSupply.describeReturn(actor)
          : { success: false, errorMsg: "CORPORATION_STOCK_DISABLED" });
    } catch (error) {
      return false;
    }
    if (held.some(row => !row || !row.success)) return false;
    const intact = held.filter(row => !["confirmed_lost", "none"].includes(row.status));
    const stations = [...new Set(intact.map(row => toPositiveInt(row.stationID, 0)).filter(id => id > 0))];
    if (intact.length > 0 && (stations.length !== 1 || actualDockedRetirementStationID(flight) !== stations[0])) return false;
    const returned = [];
    try {
      withStockLedgerBatch(() => {
        actors.forEach((actor, index) => {
          if (["confirmed_lost", "none", "returned"].includes(held[index].status)) {
            returned.push(held[index]);
            return;
          }
          const result = deploymentSupply.returnHeldFit(actor, record, nowMs);
          if (!result.success) throw Object.assign(new Error(result.errorMsg || "DEPLOYMENT_RETURN_FAILED"),
            result.pending === true ? { pending: true } : {});
          returned.push(result);
        });
      });
    } catch (error) {
      if (!(error && error.pending === true)) {
        log.warn(`[LivingUniverse] Shrink return ${record.operationID} at start failed: ${error && error.message || error}`);
      }
      return false;
    }
    record.heldEquipment = held.map((row, index) => ({
      actorID: row.actorID,
      corporationID: row.corporationID,
      shipTypeID: row.shipTypeID,
      token: row.token,
      issueStationID: row.stationID,
      issuedItems: row.issuedItems,
      survivingItems: row.survivingItems,
      missingItems: row.missingItems,
      status: returned[index].status === "confirmed_lost" ? "confirmed_lost"
        : returned[index].status === "none" ? "none" : "returned",
      ...(returned[index].status === "confirmed_lost"
        ? { lossReceipt: returned[index].receipt || null }
        : { returnReceipt: returned[index].receipt || null }),
    }));
    if (stations[0]) record.returnStationID = stations[0];
    record.equipmentSettledAtMs = nowMs;
    record.state = returned.some(row => row.status === "confirmed_lost") ? "confirmed_lost" : "equipment_returned";
    record.blockers = [];
    record.updatedAtMs = nowMs;
    record.settledAtStart = true;
    return true;
  }
  // The boot reconcile's ledger returns share one stock flush (the ledger's deferFences, as boot's pending hull returns
  // do). Returns { value, fenced }: fenced false when that one flush failed after the reconcile ran.
  function withBootStockFences(run) {
    let ledger = null;
    try {
      ledger = isCorporationStockEnabled() ? getCorporationStockLedger() : null;
    } catch (error) {
      ledger = null;
    }
    if (!ledger || typeof ledger.deferFences !== "function") return { value: run(), fenced: true };
    let value;
    let ran = false;
    try {
      ledger.deferFences(() => {
        value = run();
        ran = true;
      });
    } catch (error) {
      if (!ran) throw error;
      log.warn(`[LivingUniverse] Shrink returns at start: stock fence failed (${error && error.message || error}); ` +
        "the pilots leave at a later start.");
      return { value, fenced: false };
    }
    return { value, fenced: true };
  }

  return {
    settleShrinkAtBoot,
    withBootStockFences,
    durableRetirementPlanIDs,
    durableRetirementSettlementIDs,
    durableRetirementRouteIDs,
    durableReplacementIdentityIDs,
    durableReplacementActivationIDs,
    activeRetirementIDs,
    retirementProgressMetrics,
    rebuildActiveRetirementIndex,
    trackedRetirements,
    rememberDurableRetirementPlans,
    replacementIdentityExists,
    persistStateDurably,
    persistStartupDurably,
    // W5 BT-2': true while a start-up fence waits for the worker's acknowledgement (a wait, not a refusal).
    startupFenceWaiting: () => startupFenceWait !== null,
    startupFenceStats: () => ({ ...startupFenceStats }),
    // #430: the full fence result (success / pending), for callers that must tell a wait from a failure.
    checkpointDurably: checkpoint,
    progressRetirements,
    resolveRetirement,
  };
}

// #272 b20 commit 3: the per-tick budget for the ports LUR lends its synchronous
// checkpoint to (SPEC-b20-272-retirement-fence: LU Perf FINAL ruling, IPL A1-A5,
// K1, K2).
//
// Key = (port, flight): the flight the port marked before its checkpoint, a
// flight-less pilot by its actorID. No budgeted port changes a pilot's flight,
// so a step keeps one key across its checkpoints (K1) and a two-checkpoint step
// finishes once it holds the pass. Per pass at most TWO non-exempt chains:
//   1. the token: the first key to ask while it is free;
//   2. one ticket: a port refused earlier holds a ticket; the oldest ACTIVE
//      ticket passes on its port's next checkpoint even when the token is taken.
//      A ticket is active while its port asked within activeWindowMs (10 s of
//      sim time): a port that went quiet (a tackler refit until its next docked
//      hold, an ended fetch, a lost wing) keeps its place but blocks nobody,
//      and is active again the moment it asks (IPL 18cdfc64, LU Mining a4095334).
// Any other checkpoint returns false and flushes nothing -- the port's own
// refused path, retried on a later pass -- and gives its port a ticket. Tickets
// are port names in FIFO order (bounded by the number of ports), never dropped,
// and reserve nothing: while the oldest ticket's port is away (a mining wing
// retries after 15 s) everyone else still takes the token first-come (K2).
// Exempt checkpoints and anything outside a pass (startup, admin, events) are
// never refused and take nothing. No queueing, no timers. Refusals are quiet:
// one aggregated line per 10 s at most, with per-port counts.
function createCheckpointBudget({ persist, log, logEveryMs = 10_000, activeWindowMs = 10_000 }) {
  let active = false;
  // L5: true from beginTick to endTick. A spread pass suspends `active` between
  // its slices (the rest of the server runs there, "outside a pass") and resumes
  // it; the token and ticket holders stay the pass's own across the gap.
  let begun = false;
  let exemptDepth = 0;
  let holder = null;      // the token's key this pass
  let ticketHolder = null; // the redeemed ticket's key this pass
  let lastNowMs = 0;
  let lastLogAtMs = -Infinity;
  const tickets = [];      // port names, oldest first
  const lastFlight = new Map();
  const refusedAtTick = new Map();
  const lastAskMs = new Map(); // port -> sim time of its last budgeted checkpoint
  let tick = 0;
  // Per port: sync (budgeted), exempt and refused checkpoints since the last
  // line, and in total, so a soak can name what dominates a burst.
  let windowCounts = new Map();
  let windowRedeemed = 0;
  const totalCounts = new Map();
  function count(port, field) {
    for (const table of [windowCounts, totalCounts]) {
      const row = table.get(port) || { sync: 0, exempt: 0, refused: 0 };
      row[field] += 1;
      table.set(port, row);
    }
  }

  function beginTick(nowMs) {
    tick += 1;
    if (Number.isFinite(nowMs)) lastNowMs = nowMs;
    holder = null;
    ticketHolder = null;
    active = true;
    begun = true;
  }

  function suspend() {
    active = false;
  }

  function resume() {
    if (begun) active = true;
  }

  function endTick() {
    active = false;
    begun = false;
    holder = null;
    ticketHolder = null;
    const refused = [...windowCounts.values()].reduce((sum, row) => sum + row.refused, 0);
    if (refused === 0 || lastNowMs - lastLogAtMs < logEveryMs) return;
    lastLogAtMs = lastNowMs;
    const synced = [...windowCounts].flatMap(([port, row]) => [
      ...(row.exempt > 0 ? [`${port}(exempt)=${row.exempt}`] : []),
      ...(row.sync > 0 ? [`${port}=${row.sync}`] : []),
    ]);
    log?.info?.(`[LivingUniverse] checkpoint budget: ${refused} port checkpoint(s) deferred, ` +
      `${windowRedeemed} ticket(s) redeemed, ${tickets.length} port(s) waiting; sync ${synced.join(" ") || "none"}`);
    windowCounts = new Map();
    windowRedeemed = 0;
  }

  // The flight a port is working on: its last mark before the checkpoint.
  function note(port, flightID) {
    lastFlight.set(String(port), String(flightID || ""));
  }

  // options.exempt: a port that is never refused (a refusal there is unsafe),
  // counted so the budget line still shows its share.
  function checkpoint(port, nowMs, options = {}) {
    const name = String(port);
    if (Number.isFinite(nowMs)) lastNowMs = Math.max(lastNowMs, nowMs);
    if (!active || exemptDepth > 0 || options.exempt === true) {
      if (active) count(name, "exempt");
      return persist(nowMs, name);
    }
    const key = `${name}|${lastFlight.get(name) || ""}`;
    const askedAtMs = Number.isFinite(nowMs) ? nowMs : lastNowMs;
    lastAskMs.set(name, askedAtMs);
    let pass = holder === key || ticketHolder === key;
    if (!pass && ticketHolder === null && oldestActiveTicket(askedAtMs) === name) {
      tickets.splice(tickets.indexOf(name), 1);
      ticketHolder = key;
      windowRedeemed += 1;
      pass = true;
    } else if (!pass && holder === null) {
      holder = key;
      pass = true;
    }
    if (pass) {
      count(name, "sync");
      return persist(nowMs, name);
    }
    count(name, "refused");
    refusedAtTick.set(name, tick);
    if (!tickets.includes(name)) tickets.push(name);
    return false;
  }

  function oldestActiveTicket(nowMs) {
    return tickets.find(port => (lastAskMs.get(port) ?? -Infinity) >= nowMs - activeWindowMs) || null;
  }

  function exempt(run) {
    exemptDepth += 1;
    try {
      return run();
    } finally {
      exemptDepth -= 1;
    }
  }

  return {
    beginTick,
    endTick,
    suspend,
    resume,
    note,
    checkpoint,
    exempt,
    // True when this port's last checkpoint this pass was the budget's refusal,
    // so its own 'pending' warn can stay quiet (IPL A5).
    isBudgetRefusal: port => active && refusedAtTick.get(String(port)) === tick,
    ticketCount: () => tickets.length,
    counts: () => Object.fromEntries([...totalCounts].map(([port, row]) => [port, { ...row }])),
  };
}

module.exports = { createRetirementRuntime, createCheckpointBudget };
