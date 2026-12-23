"use strict";

const engine = require("../../modApi");
const { rekeyRecovery } = require("./identity");
const { createRecoveryDiagnostics } = require("./diagnostics");
const { COMPLETED_RETENTION_MS, PRUNE_EVERY_MS, PRUNE_BATCH, prunable } = require("./retention");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const HOUR_MS = 60 * 60_000;
const RETRY_MS = 60_000;
// A busy persistence worker clears in seconds; do not park a pilot for a minute.
const PENDING_RETRY_MS = 1_000;
// ... but one that stays pending this many retries in a row (~1 min) is no longer a busy
// worker: report it once, naming what is pending (#615 hid 38 h behind 'blocker=none').
const PENDING_STREAK_REPORT = 60;
const STALL_AUDIT_MS = 60_000;
const BOARDING_PHASES = new Set(["settling", "migrating", "home", "boarding"]);
const RELEASE_ROLES = new Set(["miner", "mining_support", "ice_miner", "salvager", "shuttle", "courier", "market_operator"]);

function continuationPolicy(pilot, context = {}) {
  if (context.extraction === true || RELEASE_ROLES.has(pilot.role)) return "hold_task";
  if (pilot.role === "hauler") return "next_job";
  if (pilot.role === "manufacturer") return "workplace";
  return "rejoin";
}

// Ports own stock, work and ships. This owner keeps their replay fences and
// deadlines, never credits stock, extracts resources or manufactures cargo.
function createCapsuleerRecovery(d) {
  const DeadlineQueue = d.DeadlineQueue || engine.deadlineQueue.DeadlineQueue;
  const awaitingFence = new Map();
  const pilots = new Map(), holds = new Map(), byOwner = new Map(), bySystem = new Map();
  const queue = new DeadlineQueue();
  const diagnostics = createRecoveryDiagnostics({ queue, summary: d.summary, clock: d.diagnosticClock,
    phaseForKey: key => key.startsWith("retry:") ? "retry" : key.startsWith("hold:") ? "hold"
      : pilots.get(key.slice("pilot:".length))?.phase });
  const activePilots = new Set(), overdueStalls = new Set();
  let nextStallAuditAtMs = 0, nextPruneAtMs = 0, prunedHolds = 0;
  let retryObservedAtMs;
  // Option (b), FIND-capsuleer-checkpoints-per-pass s6+s8: with a fence port, a
  // loss batch or a rejoin makes no save of its own. Its effects are already
  // marked dirty; the row stays settling/rejoining until a later successful
  // persist staged them (staged().count moved past the row's count) and the
  // journal took a batch after that persist (epoch() > its mark). The token is
  // in memory only: a reload or a cleared state replays the step, which is
  // idempotent by lossID / capsuleerRejoinedLossID, and takes a fresh token.
  // Past capMs() one synchronous fence.flush() runs instead (counted).
  const fenced = new Map();
  const emptyFenceWindow = () => ({ waits: 0, waitMs: 0, waitMsMax: 0, fallbacks: 0, fallbackFailures: 0 });
  let fenceWindow = emptyFenceWindow(), fenceWindowStartedAtMs;
  const fenceTotals = { waits: 0, fallbacks: 0 };
  // The cap fallback runs at most once per pass (R14 MUST 1): a landed one makes
  // every row opened before it durable; a failed one restarts every row's cap.
  let fallbackFlushes = 0, fallbackTriedAtMs = null, fallbackFailedAtMs = -Infinity;
  function fenceOpen(row, nowMs) {
    fenced.set(row.id, { lossID: row.lossID, phase: row.phase, count: d.fence.staged().count, mark: null,
      openedAtMs: nowMs, capFromMs: nowMs, flushes: fallbackFlushes });
    queue.schedule(`pilot:${row.id}`, nowMs + PENDING_RETRY_MS);
  }
  function fenceWaiting(row) {
    const entry = fenced.get(row.id);
    if (!entry) return false;
    if (entry.lossID === row.lossID && entry.phase === row.phase) return true;
    // A newer loss replaced the row while an older step waited: that wait is over.
    fenced.delete(row.id);
    return false;
  }
  // True once the row's effects are durable: it may advance. False: it was rescheduled.
  function fenceDurable(row, nowMs) {
    const entry = fenced.get(row.id), staged = d.fence.staged();
    // The mark of a persist that ran after the effects; fixed once taken, so
    // faster later persists cannot keep moving the wait (DS3 guard, R9 note).
    if (entry.mark === null && staged.count > entry.count && Number.isFinite(staged.mark)) entry.mark = staged.mark;
    const epoch = d.fence.epoch();
    let ready = entry.mark !== null && Number.isFinite(epoch) && epoch > entry.mark ||
      fallbackFlushes > entry.flushes;
    // A failed fallback restarts the cap of every row already waiting.
    if (fallbackFailedAtMs > entry.capFromMs) entry.capFromMs = fallbackFailedAtMs;
    if (!ready && nowMs - entry.capFromMs >= d.fence.capMs() && fallbackTriedAtMs !== nowMs) {
      // R8 MUST 3: never wait for ever on persists that stopped (holds, a stuck worker).
      fallbackTriedAtMs = nowMs;
      if (d.fence.flush(nowMs) === true) {
        fallbackFlushes++; ready = true; fenceWindow.fallbacks++; fenceTotals.fallbacks++;
      } else {
        fallbackFailedAtMs = nowMs; entry.capFromMs = nowMs; fenceWindow.fallbackFailures++;
      }
    }
    if (!ready) { queue.schedule(`pilot:${row.id}`, nowMs + PENDING_RETRY_MS); return false; }
    fenced.delete(row.id);
    const waitedMs = Math.max(0, nowMs - entry.openedAtMs);
    fenceWindow.waits++; fenceTotals.waits++;
    fenceWindow.waitMs += waitedMs; fenceWindow.waitMsMax = Math.max(fenceWindow.waitMsMax, waitedMs);
    return true;
  }
  function fenceSummary(nowMs) {
    if (!d.fence || !d.fenceSummary) return;
    fenceWindowStartedAtMs ??= nowMs;
    if (nowMs - fenceWindowStartedAtMs < 60_000) return;
    const measured = fenceWindow, windowMs = nowMs - fenceWindowStartedAtMs;
    fenceWindow = emptyFenceWindow(); fenceWindowStartedAtMs = nowMs;
    if (measured.waits || measured.fallbacks || measured.fallbackFailures || fenced.size) {
      d.fenceSummary({ ...measured, windowMs, pending: fenced.size,
        waitMsAvg: measured.waits ? measured.waitMs / measured.waits : 0 });
    }
  }
  const saveFailures = new WeakMap(), pendingCalls = new Map(), pendingPilots = new Map();
  // Diagnostic history belongs to an active recovery, never to completed pilots.
  // Keep all seen reasons: A -> B -> A must not report A twice.
  const reportedBlockers = new Map();
  const pendingCheckpoints = new Map();
  const reportKey = row => JSON.stringify([row.ownerPilotID || row.id, row.lossID]);
  function clearReports(row) {
    const key = reportKey(row);
    reportedBlockers.delete(key); overdueStalls.delete(key);
  }
  function reportError(error, source, nowMs) {
    const row = saveFailures.get(error) || source, key = reportKey(row);
    let history = reportedBlockers.get(key);
    if (!history) {
      history = new Set();
      // Preserve the existing quiet restart of a saved boarding wait.
      if (row.phase === "boarding" && row.blocker) history.add(row.blocker);
      reportedBlockers.set(key, history);
    }
    if (history.has(error.message)) return;
    history.add(error.message);
    d.error?.(error, row, retryObservedAtMs ?? nowMs ?? d.now?.() ?? Date.now());
  }
  // Pending (busy-worker) retries per queue key since its last success or landed fence;
  // cleared by either, so it only holds keys that are still being retried.
  const pendingStreaks = new Map();
  function notePending(key, error, row, nowMs) {
    const streak = (pendingStreaks.get(key) || 0) + 1;
    pendingStreaks.set(key, streak);
    if (streak === PENDING_STREAK_REPORT) {
      reportError(Error(`CAPSULEER_SAVE_STILL_PENDING:${key}:${error.message}`), row, nowMs);
    }
  }
  const retryableSave = error => /^(SQLITE_|PERSISTENCE_OWNER_)/.test(error.code || "") ||
    /^CAPSULEER_(RECORD_(WRITE|FLUSH)_FAILED|STORE_UNAVAILABLE)$/.test(error.message || "");
  // A hold's reports outlive it only while its pilot is still recovering that same loss.
  function clearReportsUnlessPilotOnLoss(collection, row) {
    const activePilot = collection === "holds" && pilots.get(byOwner.get(row.ownerPilotID));
    if (!activePilot || activePilot.phase === "complete" || activePilot.lossID !== row.lossID) clearReports(row);
  }
  function persist(collection, id, row) {
    try {
      const saved = d.storage.put(collection, id, row, { pending: true });
      awaitingFence.delete(`${collection}:${id}`);
      // Direct completed replays also come through here, without save().
      if (row.phase === "complete") clearReportsUnlessPilotOnLoss(collection, row);
      return saved;
    }
    catch (error) {
      const failure = error instanceof Error ? error : Error(String(error));
      saveFailures.set(failure, row);
      // The row is in the store's cache, only its fence is pending: keep it so the
      // retry fences that same row instead of recomputing and rewriting it.
      if (failure.pending === true && (collection === "pilots" || collection === "holds")) {
        awaitingFence.set(`${collection}:${id}`, row);
      }
      throw failure;
    }
  }
  // Retry of a refused write (b22 A2): fence the row put() already cached, then
  // adopt it as the committed row. Throws the same pending error while the worker
  // has not acknowledged it; the caller waits and looks again.
  function settleAwaiting(collection, id) {
    const key = `${collection}:${id}`, held = awaitingFence.get(key);
    if (!held) return;
    d.storage.fence?.();
    awaitingFence.delete(key);
    // The fence this key was waiting on landed: the next pending wait starts a new count.
    pendingStreaks.delete(`${collection === "pilots" ? "pilot" : "hold"}:${id}`);
    const adopted = adopt(collection, held);
    // The projection the refused transition would have published.
    if (collection === "pilots") publish(adopted);
  }
  // A save remains a hard fence inside a transition. At the public boundary
  // retain the operation for a later bounded pass instead of crashing the tick.
  // Callers sit on per-flight paths; build no retry key while nothing is pending.
  function guarded(name, id, action, fallback, nowMs) {
    if (pendingCalls.size && pendingCalls.has(`retry:${name}:${id}`)) return fallback();
    if (["lose", "restore", "adopt", "wake"].includes(name) && pendingCheckpoints.has(`pilots:${id}`)) return fallback();
    try { return action(); }
    catch (error) {
      if (!saveFailures.has(error) || !retryableSave(error)) throw error;
      const key = `retry:${name}:${id}`, pilot = name !== "hold";
      pendingCalls.set(key, { action, id, pilot });
      if (pilot) pendingPilots.set(id, (pendingPilots.get(id) || 0) + 1);
      queue.schedule(key, 0);
      // A busy worker is a wait, not a fault: the retry above carries it.
      if (error.pending !== true) reportError(error, pilots.get(id) || holds.get(id) || { id }, nowMs);
      return fallback();
    }
  }
  let loaded = false, systemCursor = null, pilotCursor = null, observedSystem = 0;
  const work = { loadedRows: 0, dueVisits: 0, pilotReads: 0, writes: 0, observedVisits: 0 };
  const keyFor = pilot => d.key(pilot);
  function index(row, previous) {
    if (row.phase === "complete" || row.phase === "rekeyed") activePilots.delete(row.id);
    else activePilots.add(row.id);
    if (previous?.phase !== "complete") {
      const set = bySystem.get(previous?.currentSystemID);
      set?.delete(row.id);
      if (set?.size === 0) bySystem.delete(previous.currentSystemID);
    }
    if (row.phase === "rekeyed") {
      queue.remove(`pilot:${row.id}`);
      if (byOwner.get(row.ownerPilotID) === row.id) byOwner.delete(row.ownerPilotID);
      return;
    }
    const prior = pilots.get(byOwner.get(row.ownerPilotID));
    if (!prior || prior.identityRekey?.targetID === row.id || !row.identityRekey?.targetID ||
        row.identityRekey.targetID === row.id) byOwner.set(row.ownerPilotID, row.id);
    if (row.phase === "travelling" && row.mover?.missionJourney?.stage !== "transit") {
      if (!bySystem.has(row.currentSystemID)) bySystem.set(row.currentSystemID, new Set());
      bySystem.get(row.currentSystemID).add(row.id);
    }
    if (row.phase !== "complete") {
      queue.schedule(`pilot:${row.id}`, row.nextWakeAtMs);
    } else queue.remove(`pilot:${row.id}`);
  }
  function save(collection, row) {
    return adopt(collection, row, persist(collection, row.id, row));
  }
  function adopt(collection, row, saved = row) {
    work.writes++;
    const previous = (collection === "pilots" ? pilots : holds).get(row.id);
    if (previous && previous.lossID !== saved.lossID) clearReportsUnlessPilotOnLoss(collection, previous);
    if (collection === "pilots") {
      index(saved, previous); pilots.set(row.id, saved);
    }
    else {
      holds.set(row.id, saved);
      if (saved.phase === "complete") queue.remove(`hold:${saved.id}`);
      else queue.schedule(`hold:${saved.id}`, saved.nextWakeAtMs);
    }
    return saved;
  }
  function load() {
    if (loaded) return;
    for (const collection of ["pilots", "holds"]) {
      const entries = d.storage.entries ? d.storage.entries(collection) : Object.entries(d.storage.list(collection));
      for (const [id, row] of entries) {
        if (!row || row.id !== id || row.version !== 1) throw Error("CAPSULEER_RECORD_INVALID");
        if (d.accept && !d.accept(collection, row)) continue;
        work.loadedRows++;
        if (collection === "pilots") { if (row.phase !== "rekeyed") { index(row); pilots.set(id, row); } }
        else {
          holds.set(id, row);
          if (row.phase !== "complete") queue.schedule(`hold:${id}`, row.nextWakeAtMs);
        }
      }
    }
    loaded = true;
  }
  function pilotFor(row) {
    work.pilotReads++;
    const pilot = d.pilot(row.ownerPilotID, row);
    if (pilot) return pilot;
    const original = d.identityPilot?.(row.ownerPilotID);
    return original && d.canRekey?.(original, row) ? original : null;
  }
  function publish(row) {
    const pilot = pilotFor(row);
    if (pilot) d.project(pilot, copy(row));
  }
  function get(pilot) {
    load();
    const id = keyFor(pilot);
    let row = pilots.get(id) || pilots.get(byOwner.get(pilot.actorID || pilot.pilotID));
    if (!row) return null;
    if (row.id !== id) {
      if (!d.canRekey?.(pilot, row)) return null;
      const oldID = row.id;
      row = rekeyRecovery({ storage: d.storage, save, source: row, targetID: id, nowMs: d.now?.() || row.lostAtMs });
      pilots.delete(oldID);
    } else if (row.identityRekey && row.identityRekey.phase !== "complete") {
      const source = { ...row, id: row.identityRekey.sourceID };
      row = rekeyRecovery({ storage: d.storage, save, source, targetID: id, nowMs: d.now?.() || row.lostAtMs });
      pilots.delete(source.id);
    }
    return copy(row);
  }
  // C-P1: completed holds (task released long ago) are deleted after the
  // retention. Held/applying holds and any hold with a pending fence stay.
  function pruneHolds(nowMs) {
    if (typeof d.storage?.remove !== "function") return 0;
    // A hold still named by a recovering pilot (same owner + loss, or its task) is
    // replay protection for that pilot's settle/migrate retries: never prune it.
    const live = new Set();
    for (const p of pilots.values()) {
      if (p.phase === "complete" || p.phase === "rekeyed") continue;
      live.add(JSON.stringify([p.ownerPilotID, p.lossID]));
      if (p.continuation?.taskID) live.add(`task:${d.taskKey ? d.taskKey(p.continuation.taskID) : encodeURIComponent(p.continuation.taskID)}`);
    }
    // One fence per pass: delete the batch from the cache, fence once. A pending
    // fence keeps the rows in memory; the next pass deletes them again (already
    // gone from the cache is tolerated) and fences.
    const batch = [];
    for (const [id, row] of holds) {
      if (batch.length >= PRUNE_BATCH) break;
      if (awaitingFence.has(`holds:${id}`) || pendingCheckpoints.has(`holds:${id}`) ||
          !prunable(row, nowMs, d.retentionMs ?? COMPLETED_RETENTION_MS)) continue;
      if (live.has(JSON.stringify([row.ownerPilotID, row.lossID])) || live.has(`task:${id}`)) continue;
      try { if (d.storage.remove("holds", id, { deferFence: true }) !== true) break; }
      catch { break; }
      batch.push(id);
    }
    if (!batch.length) return 0;
    try { d.storage.fence?.(); }
    catch { return 0; }
    for (const id of batch) { holds.delete(id); queue.remove(`hold:${id}`); }
    prunedHolds += batch.length;
    return batch.length;
  }
  function active(pilot) { const row = get(pilot); return Boolean(row && row.phase !== "complete"); }
  function hold(taskID, details, nowMs) {
    load();
    if (!taskID) return null;
    const id = d.taskKey ? d.taskKey(taskID) : encodeURIComponent(taskID);
    // #615: a hold write refused by a busy worker is already in the store cache.
    // Fence and adopt that row (as lose() does) instead of writing over it.
    const awaiting = awaitingFence.has(`holds:${id}`);
    if (awaiting) settleAwaiting("holds", id);
    const prior = holds.get(id);
    // Replaying a loss must not restart its hour or release the task twice.
    // An earlier loss settling late is already covered by a newer hold, whose
    // hour ends later; re-applying it would only unassign the task again.
    // #615: a loss at the same time (pilots lost together on one task) is
    // covered too. Rewriting it made each pilot re-apply the hold over the
    // other's every pass, so neither left "settling".
    if (prior?.lossID === details.lossID || prior && Number(prior.startedAtMs) >= nowMs) {
      if (!awaiting) persist("holds", id, prior);
      return copy(prior);
    }
    const row = save("holds", { id, version: 1, taskID, ...copy(details), phase: "applying",
      startedAtMs: nowMs, holdUntilMs: Math.max(nowMs + HOUR_MS, Number(prior?.holdUntilMs) || 0), nextWakeAtMs: nowMs });
    advanceHold(row, nowMs);
    return copy(holds.get(id));
  }
  function isHeld(taskID) {
    load();
    const id = d.taskKey ? d.taskKey(taskID) : encodeURIComponent(taskID || "");
    return holds.has(id) && holds.get(id).phase !== "complete";
  }
  function advanceHold(source, nowMs) {
    settleAwaiting("holds", source.id);
    source = holds.get(source.id) || source;
    let row = copy(source);
    if (row.phase === "applying") {
      if (d.holdWork(copy(row), nowMs) !== true) throw Error("CAPSULEER_TASK_HOLD_PENDING");
      row = save("holds", { ...row, phase: "held", nextWakeAtMs: row.holdUntilMs });
    }
    if (row.phase === "held" && nowMs >= row.holdUntilMs) {
      if (d.releaseWork(copy(row), nowMs) !== true) throw Error("CAPSULEER_TASK_RELEASE_PENDING");
      save("holds", { ...row, phase: "complete", completedAtMs: nowMs, nextWakeAtMs: 0 });
    }
  }
  function lose(pilot, context) {
    load();
    if (context.confirmed !== true || !context.lossID) throw Error("CAPSULEER_CONFIRMED_LOSS_REQUIRED");
    const id = keyFor(pilot);
    if (awaitingFence.get(`pilots:${id}`)?.lossID === String(context.lossID)) {
      // This loss's first row is already in the store cache with its fence pending
      // (the refused write this call is retrying): fence it again, never rewrite it.
      settleAwaiting("pilots", id);
      return { success: true, replayed: true, row: copy(pilots.get(id)) };
    }
    const prior = get(pilot);
    if (prior?.lossID === context.lossID) {
      // Re-fence even a completed cached row after an interrupted write. A row whose
      // fence is merely pending is fenced again, not written again.
      if (awaitingFence.has(`pilots:${id}`)) settleAwaiting("pilots", id);
      else persist("pilots", id, prior);
      publish(prior);
      return { success: true, replayed: true, row: copy(prior) };
    }
    const generation = Number(context.generation ?? pilot.stockGeneration) || 0;
    if (prior && !prior.migrated && generation <= prior.lostGeneration) {
      return { success: false, errorMsg: "CAPSULEER_STALE_HULL_LOSS" };
    }
    if (prior && context.issueToken && prior.lostIssueToken === context.issueToken) {
      return { success: false, errorMsg: "CAPSULEER_STALE_HULL_LOSS" };
    }
    if (prior?.phase !== "complete" && prior?.phase !== undefined &&
        (!context.issueToken || prior.boardedIssueToken !== context.issueToken)) {
      return { success: false, errorMsg: "CAPSULEER_RECOVERY_ALREADY_OWNED" };
    }
    const nowMs = context.nowMs, home = d.home(pilot, context);
    const row = save("pilots", {
      id, version: 1, ownerPilotID: pilot.actorID || pilot.pilotID, ownerKind: context.ownerKind || "livingUniverse",
      lossID: String(context.lossID), lossSource: context.source, lostEntityID: Number(context.entityID) || 0,
      lostIssueToken: String(context.issueToken || ""), lostCorporationID: Number(pilot.corporationID) || 0,
      lostShipTypeID: Number(pilot.shipTypeID) || 0, lostGeneration: generation,
      lossesBefore: Math.max(0, Number(context.lossesBefore ?? pilot.losses) || 0),
      replacementsBefore: Math.max(0, Number(context.replacementsBefore ?? pilot.replacementCount) || 0),
      homeStationID: Number(home?.stationID) || 0, homeSystemID: Number(home?.systemID) || 0,
      currentSystemID: Number(home?.systemID) || 0, currentStationID: Number(home?.stationID) || 0,
      policy: d.continuationPolicy?.(pilot, context) || continuationPolicy(pilot, context), continuation: copy(context.continuation || {}),
      lostAtMs: nowMs, readyAtMs: nowMs + Math.max(0, Number(d.preparationMs()) || 0),
      phase: "settling", nextWakeAtMs: nowMs, blocker: home ? null : "CAPSULEER_HOME_UNRESOLVED",
    });
    // Identity survives even if custody settlement needs another pass.
    publish(row);
    try { advancePilot(row, nowMs); }
    catch (error) { defer("pilots", row.id, error, nowMs); }
    return { success: true, row: copy(pilots.get(id)) };
  }
  function defer(collection, id, error, nowMs, queuedAtMs = retryObservedAtMs ?? nowMs) {
    if (error.pending === true && !error.completion) {
      // A busy persistence worker (b22 A2): the row is unchanged, so write no
      // blocker (that would be a second fenced save) and report nothing; look again soon.
      const key = `${collection === "pilots" ? "pilot" : "hold"}:${id}`;
      queue.schedule(key, nowMs + PENDING_RETRY_MS);
      notePending(key, error, (collection === "pilots" ? pilots : holds).get(id) || { id }, nowMs);
      return;
    }
    if (error.pending === true && error.completion) {
      // The previous durable recovery row still owns this transition. Writing a
      // blocker here would synchronously reconcile the very batch we are waiting
      // for. Resume only after its acknowledgment, without repeating loss effects.
      const source = (collection === "pilots" ? pilots : holds).get(id);
      const key = `${collection}:${id}`;
      if (pendingCheckpoints.has(key)) return;
      const token = { queuedAtMs, slowReported: false };
      pendingCheckpoints.set(key, token);
      queue.remove(`${collection === "pilots" ? "pilot" : "hold"}:${id}`);
      error.completion.then(() => {
        if (pendingCheckpoints.get(key) !== token) return;
        pendingCheckpoints.delete(key);
        const row = (collection === "pilots" ? pilots : holds).get(id);
        if (!row || row.lossID !== source?.lossID || row.phase === "complete") return;
        if (collection === "pilots" && row.phase === "settling") committedLosses.add(id);
        queue.schedule(`${collection === "pilots" ? "pilot" : "hold"}:${id}`, nowMs);
      });
      return;
    }
    const row = copy((collection === "pilots" ? pilots : holds).get(id));
    if (!row || row.phase === "complete") return;
    try {
      // A blocked pilot is noted durably, so its later end is logged even after a restart.
      const saved = save(collection, { ...row, blocker: error.message, ...(collection === "pilots" ? { reported: true } : {}),
        nextWakeAtMs: nowMs + RETRY_MS });
      if (collection === "pilots") publish(saved);
    }
    catch (persistError) {
      // No unpublished transition may escape. Retry the last committed row;
      // stock/work ports must adopt their original durable receipt on replay.
      // A blocker save whose fence answers pending is already in the store cache:
      // the store queue flushes it, so parking at RETRY_MS is a wait, not a loss
      // (a 1 s retry here rewrote the same blocker ~once per second per pilot).
      queue.schedule(`${collection === "pilots" ? "pilot" : "hold"}:${id}`, nowMs + RETRY_MS);
      // A busy worker is a wait; the original error below is still reported.
      if (persistError.pending !== true) reportError(persistError, row, nowMs);
    }
    reportError(error, row, nowMs);
  }
  function advancePilot(source, nowMs) {
    if (pendingCheckpoints.has(`pilots:${source.id}`)) return;
    settleAwaiting("pilots", source.id);
    source = pilots.get(source.id) || source;
    let row = copy(source), pilot = pilotFor(row);
    if (!pilot) throw Error("CAPSULEER_PILOT_IDENTITY_MISSING");
    if (row.id !== keyFor(pilot) || row.identityRekey && row.identityRekey.phase !== "complete") row = get(pilot);
    if (!row.homeStationID || !row.homeSystemID) throw Error("CAPSULEER_HOME_UNRESOLVED");
    if (row.phase === "migrating") {
      if (row.policy === "hold_task" && row.continuation.taskID) {
        hold(row.continuation.taskID, { ...row.continuation, lossID: row.lossID,
          ownerPilotID: row.ownerPilotID, migrated: true }, row.lostAtMs);
      }
      if (d.migrateWork && d.migrateWork(pilot, copy(row), nowMs) !== true) throw Error("CAPSULEER_MIGRATION_CHECKPOINT_PENDING");
      row = save("pilots", { ...row, phase: "home", blocker: null, nextWakeAtMs: nowMs });
      publish(row);
    }
    if (row.phase === "settling" && lossBatch?.get(row.id)?.lossID === row.lossID) return;
    if (row.phase === "settling" && fenceWaiting(row)) {
      // The batch's effects ride a later persist; continue as after a landed shared save.
      if (!fenceDurable(row, nowMs)) return;
      committedLosses.add(row.id);
    }
    if (row.phase === "settling") {
      // A batch member reaches here again only after its shared save succeeded.
      if (!committedLosses.has(row.id)) {
        if (d.settleLoss(pilot, copy(row), nowMs) !== true) throw Error("CAPSULEER_LOSS_SETTLEMENT_PENDING");
        if (row.policy === "hold_task" && row.continuation.taskID) {
          hold(row.continuation.taskID, { ...row.continuation, lossID: row.lossID, ownerPilotID: row.ownerPilotID }, row.lostAtMs);
        }
        const shared = lossBatch !== null;
        if (d.afterLoss(pilot, copy(row), nowMs, shared ? { deferCheckpoint: true } : undefined) !== true) {
          throw Error("CAPSULEER_LOSS_EFFECTS_PENDING");
        }
        if (shared) {
          // The commit saves the row onward and schedules it again.
          lossBatch.set(row.id, { lossID: row.lossID, nowMs, observedAtMs: retryObservedAtMs });
          queue.remove(`pilot:${row.id}`);
          return;
        }
      }
      row = save("pilots", { ...row, phase: "home", lossSettled: true, blocker: null,
        nextWakeAtMs: Math.max(nowMs, row.readyAtMs) });
      committedLosses.delete(row.id);
      publish(row);
    }
    if (row.phase === "home" && nowMs >= row.readyAtMs) {
      row = save("pilots", { ...row, phase: "boarding", blocker: null, nextWakeAtMs: nowMs });
    } else if (row.phase === "home" && Number(row.readyAtMs) > nowMs) {
      // An early visit popped the only deadline; keep boarding at preparation's end.
      queue.schedule(`pilot:${row.id}`, row.readyAtMs);
    }
    if (row.phase === "boarding") {
      const boarded = d.board(pilot, copy(row), nowMs);
      if (!boarded?.success || !boarded.issueToken) throw Error(boarded?.errorMsg || "CAPSULEER_WAITING_FOR_FINITE_FIT");
      const wasBlocked = row.blocker || reportedBlockers.has(reportKey(row)) || overdueStalls.has(reportKey(row));
      row = save("pilots", { ...row, phase: "travelling", boardedIssueToken: boarded.issueToken,
        boardedShipTypeID: boarded.shipTypeID, mover: copy(boarded.mover || null),
        currentStationID: row.homeStationID, currentSystemID: row.homeSystemID,
        blocker: null, nextWakeAtMs: nowMs, ...(wasBlocked ? { reported: true } : {}) });
      publish(row);
      if (wasBlocked) d.boarded?.(pilot, copy(row), retryObservedAtMs ?? nowMs);
      overdueStalls.delete(reportKey(row));
    }
    if (row.phase === "travelling") {
      const result = d.travel(pilot, row, nowMs);
      if (!result?.success) throw Error(result?.errorMsg || "CAPSULEER_RETURN_ROUTE_UNAVAILABLE");
      row = save("pilots", { ...row, phase: result.arrived ? "rejoining" : "travelling",
        blocker: null, nextWakeAtMs: Number(result.nextWakeAtMs) || nowMs + 1000 });
      publish(row);
    }
    if (row.phase === "rejoining") {
      let rejoined, durableRejoin = false;
      if (fenceWaiting(row)) {
        if (!fenceDurable(row, nowMs)) return;
        rejoined = true; durableRejoin = true;
      } else rejoined = d.rejoin(pilot, copy(row), nowMs);
      if (rejoined?.fenced === true && d.fence) {
        // Effects applied and marked dirty; the row completes once they are durable.
        fenceOpen(row, nowMs);
        return;
      }
      if (rejoined?.targetMoved === true) {
        // The rendezvous left while the handoff waited. Travel diverts the
        // same mover and journey; only an unmoved target keeps retrying here.
        row = save("pilots", { ...row, phase: "travelling", blocker: null, nextWakeAtMs: nowMs });
        publish(row);
        return;
      }
      if (rejoined !== true) throw Error("CAPSULEER_REJOIN_PENDING");
      // Completion clears this boot's report history, so read it first.
      const noted = row.reported === true || Boolean(row.blocker) ||
        reportedBlockers.has(reportKey(row)) || overdueStalls.has(reportKey(row));
      row = save("pilots", { ...row, phase: "complete", completedAtMs: nowMs, mover: null,
        nextWakeAtMs: 0, blocker: null });
      publish(row);
      // b30 fence: rejoin() woke the waiting group when it applied the effects, while this row was still
      // 'rejoining' (not crew yet), so that group may have gone back to sleep until its cancel time. Wake it
      // again now that the pilot is crew.
      if (durableRejoin) d.rejoinDurable?.(pilot, copy(row), nowMs);
      // One closing line for every pilot that was warned about: a run can show each case ending.
      if (noted) d.done?.(pilot, copy(row), retryObservedAtMs ?? nowMs);
    }
  }
  // Losses booked in one pass share one durable save of the pilots' effects.
  // Each row is fenced in "settling" first and leaves it only after that save
  // succeeds; a failed save leaves the whole batch settling for the ordinary
  // retry. Replay is idempotent: stock settles by lossID, the pilot's counters
  // by capsuleerLastLossID. Without a commitLosses port every loss saves alone.
  let lossBatch = null;
  const committedLosses = new Set();
  function openLosses() {
    if (lossBatch || typeof d.commitLosses !== "function") return false;
    lossBatch = new Map();
    return true;
  }
  function closeLosses(opened, nowMs, measure = commit => commit()) {
    if (!opened) return 0;
    const batch = lossBatch;
    lossBatch = null;
    return batch.size ? measure(() => commitLosses(batch, nowMs)) : 0;
  }
  function batchLosses(nowMs, action) {
    const opened = openLosses();
    try { return action(); }
    finally { closeLosses(opened, nowMs); }
  }
  // Returns how many rows left "settling" on the shared save.
  function commitLosses(batch, nowMs) {
    let committed = false, failure = null, advanced = 0;
    if (d.fence) {
      // Option (b): no save here. Each row waits for a later persist of its effects.
      for (const [id, entry] of batch) {
        const row = pilots.get(id);
        if (row && row.phase === "settling" && row.lossID === entry.lossID) fenceOpen(row, nowMs);
      }
      return 0;
    }
    const observing = retryObservedAtMs;
    try { committed = d.commitLosses(nowMs) === true; }
    catch (error) { failure = error instanceof Error ? error : Error(String(error)); }
    for (const [id, entry] of batch) {
      const row = pilots.get(id);
      if (!row || row.phase !== "settling" || row.lossID !== entry.lossID) continue;
      // Each row resumes with its own intent time and diagnostic observation.
      retryObservedAtMs = entry.observedAtMs;
      try {
        if (!committed) { defer("pilots", id, failure || Error("CAPSULEER_LOSS_EFFECTS_PENDING"), entry.nowMs, nowMs); continue; }
        committedLosses.add(id);
        advancePilot(row, entry.nowMs);
        advanced++;
      }
      catch (error) { defer("pilots", id, error, entry.nowMs); }
      finally { committedLosses.delete(id); retryObservedAtMs = observing; }
    }
    return advanced;
  }
  function auditStalls(nowMs, observed) {
    if ((!d.stalled && !d.checkpointAckSlow) || nowMs < nextStallAuditAtMs) return;
    nextStallAuditAtMs = nowMs + STALL_AUDIT_MS;
    // Completed history and the pilot roster are never walked. This index is
    // rebuilt once on load and maintained by the existing recovery writes.
    for (const id of activePilots) {
      const row = pilots.get(id), readyAtMs = Number(row?.readyAtMs);
      const checkpoint = pendingCheckpoints.get(`pilots:${id}`);
      if (checkpoint) {
        // This row is owned by its exact save, not missing from the deadline
        // queue. Its wait starts at handoff, not the frozen loss/retry time.
        const waitedMs = Math.max(0, nowMs - checkpoint.queuedAtMs);
        if (!checkpoint.slowReported && waitedMs > STALL_AUDIT_MS) {
          checkpoint.slowReported = true;
          d.checkpointAckSlow?.(row, waitedMs);
        }
        continue;
      }
      // Waiting on the worker's acknowledgment of its own cached row is not a stall.
      if (awaitingFence.has(`pilots:${id}`)) continue;
      // Nor is waiting for a persist to carry its effects (bounded by the fence cap).
      if (fenced.has(id)) continue;
      if (!d.stalled || !row || !BOARDING_PHASES.has(row.phase) || !Number.isFinite(readyAtMs) ||
          nowMs - readyAtMs <= STALL_AUDIT_MS) continue;
      const key = reportKey(row);
      if (overdueStalls.has(key)) continue;
      overdueStalls.add(key);
      const queueKey = `pilot:${id}`, entry = queue.get(queueKey);
      d.stalled({ id, ownerPilotID: row.ownerPilotID, lossID: row.lossID, phase: row.phase,
        blocker: row.blocker, homeStationID: row.homeStationID, readyAtMs,
        nextWakeAtMs: row.nextWakeAtMs, lostCorporationID: row.lostCorporationID },
      { queueKey, queued: entry !== null, dueAtMs: entry?.dueAtMs, homeObserved: observed(row.homeSystemID) === true }, nowMs);
    }
  }
  function tick(nowMs, { limit = 64, budgetMs = 8, observedSystemIDs = [], isObserved, clock = () => performance.now() } = {}) {
    load();
    if (nowMs >= nextPruneAtMs) { nextPruneAtMs = nowMs + PRUNE_EVERY_MS; pruneHolds(nowMs); }
    // Only movers in observed systems are woken. Home clones require neither
    // scene polling nor materialization. The heap replaces entries by key.
    const observed = isObserved || (id => observedSystemIDs.includes(id));
    let systemReads = 0, pilotReads = 0;
    while (systemReads < limit && pilotReads < limit) {
      if (!pilotCursor) {
        systemCursor ||= bySystem.entries();
        const entry = systemCursor.next();
        if (entry.done) { systemCursor = null; break; }
        systemReads++; observedSystem = entry.value[0];
        if (!observed(observedSystem)) continue;
        pilotCursor = entry.value[1].values();
      }
      const entry = pilotCursor.next();
      if (entry.done) { pilotCursor = null; continue; }
      pilotReads++;
      if (!observed(observedSystem)) { pilotCursor = null; continue; }
      const row = pilots.get(entry.value);
      if (row?.phase === "travelling" && row.currentSystemID === observedSystem && row.mover?.missionJourney?.stage !== "transit") {
        work.observedVisits++; queue.schedule(`pilot:${row.id}`, Math.min(row.nextWakeAtMs, nowMs));
      }
    }
    let visited = 0, committed = 0;
    const started = clock();
    const more = () => visited < limit && (visited === 0 || clock() - started < budgetMs);
    // A pilot whose shared save let it move on is visited again in this pass
    // when it is already due, as it was when each loss saved on its own.
    do {
      const opened = openLosses();
      try {
        while (more()) {
          const next = queue.popDue(nowMs);
          if (!next) break;
          visited++; work.dueVisits++;
          diagnostics.beginVisit();
          try {
            if (next.key.startsWith("retry:")) {
              const pending = pendingCalls.get(next.key);
              if (!pending) continue;
              // The operation keeps its frozen intent time; only diagnostics use
              // the current observation time while that old intent is replayed.
              retryObservedAtMs = nowMs;
              try {
                pending.action(); pendingCalls.delete(next.key); pendingStreaks.delete(next.key);
                if (pending.pilot) {
                  const remaining = pendingPilots.get(pending.id) - 1;
                  if (remaining) pendingPilots.set(pending.id, remaining);
                  else pendingPilots.delete(pending.id);
                }
              }
              catch (error) {
                queue.schedule(next.key, nowMs + (error.pending === true ? PENDING_RETRY_MS : RETRY_MS));
                const source = pilots.get(pending.id) || holds.get(pending.id) || { id: pending.id };
                if (error.pending !== true) reportError(error, source, nowMs);
                else notePending(next.key, error, source, nowMs);
              }
              finally { retryObservedAtMs = undefined; }
              continue;
            }
            const prefix = next.key.startsWith("pilot:") ? "pilots" : "holds";
            const id = next.key.slice(next.key.indexOf(":") + 1);
            const row = (prefix === "pilots" ? pilots : holds).get(id);
            if (!row || row.phase === "complete") { pendingStreaks.delete(next.key); continue; }
            try {
              if (prefix === "pilots") advancePilot(row, nowMs); else advanceHold(row, nowMs);
              pendingStreaks.delete(next.key);
            }
            catch (error) { defer(prefix, id, error, nowMs); }
          } finally { diagnostics.endVisit(); }
        }
      } finally { committed = closeLosses(opened, nowMs, diagnostics.measureShared); }
    } while (committed > 0 && more());
    // Observe after ordinary work so a pilot boarding on this pass stays quiet.
    auditStalls(nowMs, observed);
    diagnostics.endPass(nowMs, visited);
    fenceSummary(nowMs);
    return { visited, queued: queue.size };
  }
  function restore(pilot) {
    let row = get(pilot);
    if (row && row.phase !== "complete" && d.recover) {
      d.recover(pilot, row);
      row = save("pilots", row);
    }
    if (row && row.phase !== "complete") { publish(row); return true; }
    return false;
  }
  function adoptGrounded(pilot, context) {
    load();
    const id = keyFor(pilot);
    if (get(pilot)) { restore(pilot); return get(pilot); }
    const home = d.home(pilot, context), nowMs = context.nowMs;
    const row = save("pilots", { id, version: 1, ownerKind: d.ownerKind || "livingUniverse", ownerPilotID: pilot.actorID,
      lossID: `migration:${id}:${Number(pilot.stockGeneration) || 0}`, lostAtMs: nowMs, readyAtMs: nowMs,
      homeStationID: Number(home?.stationID) || 0, homeSystemID: Number(home?.systemID) || 0,
      currentSystemID: Number(home?.systemID) || 0, currentStationID: Number(home?.stationID) || 0,
      lostGeneration: Math.max(0, Number(pilot.stockGeneration) || 0), migrated: true, lossSettled: true,
      policy: d.continuationPolicy?.(pilot, context) || continuationPolicy(pilot, context), continuation: copy(context.continuation || {}),
      phase: context.holdTask === true ? "migrating" : "home", nextWakeAtMs: nowMs,
      blocker: home ? null : "CAPSULEER_HOME_UNRESOLVED" });
    publish(row);
    return copy(row);
  }
  function wake(pilot, nowMs) {
    const row = get(pilot);
    // A clone at home cannot board before preparation ends; other phases wake now.
    if (row && row.phase !== "complete") {
      queue.schedule(`pilot:${row.id}`, row.phase === "home" ? Math.max(nowMs, Number(row.readyAtMs) || 0) : nowMs);
    }
  }
  function clear() {
    pilots.clear(); holds.clear(); byOwner.clear(); bySystem.clear(); queue.clear();
    awaitingFence.clear(); pendingStreaks.clear(); pendingCalls.clear(); pendingPilots.clear(); pendingCheckpoints.clear(); committedLosses.clear();
    fenced.clear(); fenceWindow = emptyFenceWindow(); fenceWindowStartedAtMs = undefined;
    reportedBlockers.clear();
    activePilots.clear(); overdueStalls.clear(); nextStallAuditAtMs = 0;
    retryObservedAtMs = undefined;
    diagnostics.clear();
    loaded = false; systemCursor = null; pilotCursor = null; nextPruneAtMs = 0;
  }
  const previous = pilot => copy(pilots.get(keyFor(pilot)) || pilots.get(byOwner.get(pilot.actorID || pilot.pilotID)) || null);
  const pendingPilot = pilot => pendingPilots.has(keyFor(pilot)) || pendingCheckpoints.has(`pilots:${keyFor(pilot)}`);
  return { load, tick, clear, pruneHolds, batchLosses, measureCheckpoint: diagnostics.measureCheckpoint,
    lose: (pilot, context) => guarded("lose", keyFor(pilot), () => lose(pilot, context),
      () => ({ success: false, errorMsg: "CAPSULEER_RECORD_SAVE_PENDING" }), context.nowMs),
    get: pilot => guarded("get", keyFor(pilot), () => get(pilot), () => previous(pilot)),
    active: pilot => pendingPilot(pilot) || guarded("active", keyFor(pilot), () => active(pilot), () => true),
    restore: pilot => pendingPilot(pilot) || guarded("restore", keyFor(pilot), () => restore(pilot), () => true),
    adoptGrounded: (pilot, context) => guarded("adopt", keyFor(pilot), () => adoptGrounded(pilot, context), () => null, context.nowMs),
    hold: (taskID, details, nowMs) => guarded("hold", taskID, () => hold(taskID, details, nowMs), () => null, nowMs),
    isHeld: taskID => (pendingCalls.size > 0 && pendingCalls.has(`retry:hold:${taskID}`)) || isHeld(taskID),
    wake: (pilot, nowMs) => guarded("wake", keyFor(pilot), () => wake(pilot, nowMs), () => null, nowMs),
    forOwner: id => { load(); return copy(pilots.get(byOwner.get(id)) || null); },
    status: () => ({ ...work, queued: queue.size, pilots: pilots.size, holds: holds.size, prunedHolds,
      fence: { pending: fenced.size, ...fenceTotals } }) };
}

module.exports = { createCapsuleerRecovery, continuationPolicy, HOUR_MS };
