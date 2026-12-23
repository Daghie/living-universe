"use strict";

const engine = require("../../modApi");
const { HOUR_MS } = require("./index");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const { COMPLETED_RETENTION_MS, PRUNE_EVERY_MS, PRUNE_BATCH, prunable } = require("./retention");
const SUMMARY_MS = 60_000;

// A fit at some other location is not crew. Ports supply the pilots actually
// accompanying this group, and the original job's crew/cover requirements.
function hasRequiredCrew(requirements, pilots) {
  const roles = new Map();
  for (const pilot of pilots) if (!pilot.capsuleerRecovery && !pilot.capsuleerDetached &&
      !pilot.pendingIceDestruction && pilot.stockDrawn === true) {
    roles.set(pilot.role, (roles.get(pilot.role) || 0) + 1);
  }
  return Object.entries(requirements).every(([role, count]) => (roles.get(role) || 0) >= count);
}

function createGroupRecovery(d) {
  const DeadlineQueue = d.DeadlineQueue || engine.deadlineQueue.DeadlineQueue;
  const rows = new Map(), queue = new DeadlineQueue();
  const awaitingFence = new Map();
  let loaded = false, dueVisits = 0, nextSummaryAtMs = 0, nextPruneAtMs = 0, pruned = 0;
  // Diagnostics only: the reasons each active group already reported, and the
  // groups whose last visit refused. Neither changes a retry or a phase.
  const reported = new Map(), blocked = new Map();
  function report(error, row, id, nowMs) {
    const phase = row?.phase || "unknown", reason = error.reason || error.message;
    blocked.set(id, { phase, reason });
    const lifecycle = `${row?.lossID}:${row?.startedAtMs}`;
    let history = reported.get(id);
    if (history?.lifecycle !== lifecycle) reported.set(id, history = { lifecycle, reasons: new Set() });
    const seen = `${phase}:${reason}`;
    if (history.reasons.has(seen)) return;
    history.reasons.add(seen);
    d.error?.(error, { id, flightID: row?.flightID, phase, reason }, nowMs);
  }
  // direct: the caller has no retry path (casualty), so it keeps the plain
  // synchronous fence and its throw/return contract; only tick saves go bounded.
  function save(row, direct = false) {
    let saved;
    try { saved = d.storage.put("groups", row.id, row, direct ? undefined : { bounded: true }); }
    catch (error) {
      if (error.pending) {
        awaitingFence.set(row.id, copy(row));
        queue.schedule(row.id, 0);
      }
      throw error;
    }
    awaitingFence.delete(row.id);
    rows.set(row.id, saved);
    if (saved.phase === "complete") { queue.remove(saved.id); reported.delete(saved.id); blocked.delete(saved.id); }
    else queue.schedule(saved.id, saved.nextWakeAtMs);
    return saved;
  }
  function load() {
    if (loaded) return;
    for (const row of Object.values(d.storage.list("groups"))) {
      if (d.accept && !d.accept(row)) continue;
      if (row.version !== 1) throw Error("CAPSULEER_GROUP_RECORD_INVALID");
      rows.set(row.id, row);
      if (row.phase !== "complete") queue.schedule(row.id, row.nextWakeAtMs);
    }
    loaded = true;
  }
  function casualty(flight, loss, nowMs) {
    load();
    const id = d.key(flight);
    if (awaitingFence.has(id)) {
      const saved = save(awaitingFence.get(id), true);
      d.project(flight, saved);
    }
    const prior = rows.get(id);
    if (prior && prior.phase !== "complete") return copy(prior);
    const requirements = d.requirements(flight);
    if (hasRequiredCrew(requirements, d.crew(flight))) return null;
    // One record owns the original job even when several pilots die together.
    const row = save({ id, version: 1, flightID: flight.flightID, lossID: loss.lossID,
      requirements, task: copy(d.task(flight, loss)), home: copy(d.home(flight)),
      phase: "fallback", startedAtMs: nowMs, nextWakeAtMs: nowMs }, true);
    d.project(flight, row);
    return copy(row);
  }
  function advance(source, nowMs) {
    let row = copy(source), flight = d.flight(row.flightID);
    if (!flight) throw Error("CAPSULEER_GROUP_IDENTITY_MISSING");
    if (row.phase === "fallback") {
      if (!row.station) {
        const station = d.fallback(flight, 5);
        if (station) row = save({ ...row, station: copy(station) });
        else {
          // No legal station in reach: nobody can reinforce a wing here. Same end as the hour running out (IPL + LU Mining, 3 Nov).
          row = save({ ...row, phase: "cancelling", blocker: null, cancelledAtMs: nowMs, nextWakeAtMs: nowMs });
          d.project(flight, row);
          d.fallbackLimit?.(flight, row, nowMs);
        }
      }
      if (row.phase === "fallback") {
        const result = d.travel(flight, row.station, row, nowMs);
        // A saved refuge the wing can no longer be ordered to is dropped; the next visit asks fallback() again.
        if (!result?.success && d.refugeLost?.(flight, row.station, result)) {
          row = save({ ...row, station: null, nextWakeAtMs: nowMs + 1000 });
          return d.project(flight, row);
        }
        if (!result?.success) throw Error(result?.errorMsg || "CAPSULEER_FALLBACK_PENDING");
        if (!result.arrived) return save({ ...row, nextWakeAtMs: result.nextWakeAtMs || nowMs + 1000 });
        if (d.dock(flight, row.station, row, nowMs) !== true) throw Error("CAPSULEER_FALLBACK_DOCK_PENDING");
        row = save({ ...row, phase: "waiting", dockedAtMs: nowMs,
          cancelAtMs: nowMs + HOUR_MS, nextWakeAtMs: nowMs + HOUR_MS });
        d.project(flight, row);
      }
    }
    if (row.phase === "waiting") {
      if (hasRequiredCrew(row.requirements, d.crew(flight))) {
        row = save({ ...row, phase: "resuming", resumeDeadlineAtMs: nowMs + HOUR_MS, nextWakeAtMs: nowMs });
      } else if (nowMs >= row.cancelAtMs) {
        // Persist cancellation intent before releasing escorts or moving goods.
        row = save({ ...row, phase: "cancelling", cancelledAtMs: row.cancelAtMs, nextWakeAtMs: nowMs });
      } else return save({ ...row, nextWakeAtMs: row.cancelAtMs });
    }
    if (row.phase === "resuming") {
      // Rows saved before the limit existed get a full hour from this visit.
      if (!row.resumeDeadlineAtMs) row = save({ ...row, resumeDeadlineAtMs: nowMs + HOUR_MS });
      let result, failure;
      try { result = d.resume(flight, row, nowMs); } catch (error) { failure = error; }
      if (result === true) {
        row = save({ ...row, phase: "complete", outcome: "reinforced", completedAtMs: nowMs, nextWakeAtMs: 0 });
        d.project(flight, row);
      } else {
        const reason = d.resumeRefusal?.(flight);
        if (nowMs >= row.resumeDeadlineAtMs) {
          // Persist cancellation intent before releasing escorts or moving goods.
          row = save({ ...row, phase: "cancelling", cancelledAtMs: nowMs, nextWakeAtMs: nowMs });
          d.resumeLimit?.(flight, row, reason || failure?.message, nowMs);
        } else if (result?.waiting) {
          // A normal step of the trip back to the route, not a refusal.
          return save({ ...row, blocker: null, nextWakeAtMs: Math.min(row.resumeDeadlineAtMs,
            Math.max(nowMs + 1000, result.nextWakeAtMs || 0)) });
        } else throw failure || Object.assign(Error("CAPSULEER_GROUP_RESUME_PENDING"), reason ? { reason } : {});
      }
    }
    if (row.phase === "cancelling") {
      if (d.cancel(flight, row, nowMs) !== true) throw Error("CAPSULEER_GROUP_CANCEL_PENDING");
      row = save({ ...row, phase: "returning", nextWakeAtMs: nowMs });
      d.project(flight, row);
    }
    if (row.phase === "returning") {
      const result = d.returnHome(flight, row, nowMs);
      if (!result?.success) throw Error(result?.errorMsg || "CAPSULEER_GROUP_RETURN_PENDING");
      if (!result.arrived) return save({ ...row, nextWakeAtMs: result.nextWakeAtMs || nowMs + 1000 });
      if (d.finish(flight, row, nowMs) !== true) throw Error("CAPSULEER_GROUP_RETURN_SETTLEMENT_PENDING");
      row = save({ ...row, phase: "complete", outcome: "cancelled", completedAtMs: nowMs, nextWakeAtMs: 0 });
      d.project(flight, row);
    }
  }
  // Completed groups only; a group still in any other phase owns custody work.
  function prune(nowMs) {
    if (typeof d.storage.remove !== "function") return 0;
    // One fence per pass (see holds): delete the batch from the cache, fence once.
    const batch = [];
    for (const [id, row] of rows) {
      if (batch.length >= PRUNE_BATCH) break;
      if (awaitingFence.has(id) || !prunable(row, nowMs, d.retentionMs ?? COMPLETED_RETENTION_MS)) continue;
      try { if (d.storage.remove("groups", id, { deferFence: true }) !== true) break; }
      catch { break; }
      batch.push(id);
    }
    if (!batch.length) return 0;
    try { d.storage.fence?.(); }
    catch { return 0; }
    for (const id of batch) { rows.delete(id); reported.delete(id); blocked.delete(id); queue.remove(id); }
    pruned += batch.length;
    return batch.length;
  }
  function tick(nowMs, { limit = 32, budgetMs = 4, clock = () => performance.now() } = {}) {
    load(); let visited = 0; const start = clock();
    if (nowMs >= nextPruneAtMs) { nextPruneAtMs = nowMs + PRUNE_EVERY_MS; prune(nowMs); }
    while (visited < limit && (visited === 0 || clock() - start < budgetMs)) {
      const next = queue.popDue(nowMs); if (!next) break;
      visited++; dueVisits++;
      try {
        // A pending arrival or return has already run its side effects. Retry
        // that exact phase before projecting it, never the previous action.
        const staged = awaitingFence.get(next.key);
        if (staged) {
          const flight = d.flight(staged.flightID);
          if (!flight) throw Error("CAPSULEER_GROUP_IDENTITY_MISSING");
          d.project(flight, save(staged));
        } else advance(rows.get(next.key), nowMs);
        blocked.delete(next.key);
      }
      catch (error) {
        if (awaitingFence.has(next.key)) {
          queue.schedule(next.key, nowMs + 1000);
          if (!error.pending) report(error, rows.get(next.key), next.key, nowMs);
          continue;
        }
        try { save({ ...rows.get(next.key), blocker: error.message, nextWakeAtMs: nowMs + 60_000 }); }
        catch (failure) { queue.schedule(next.key, nowMs + 60_000); report(failure, rows.get(next.key), next.key, nowMs); }
        report(error, rows.get(next.key), next.key, nowMs);
      }
    }
    if (d.summary && nowMs >= nextSummaryAtMs) {
      nextSummaryAtMs = nowMs + SUMMARY_MS;
      if (blocked.size) {
        const counts = new Map();
        for (const { phase, reason } of blocked.values()) counts.set(`${phase}:${reason}`, (counts.get(`${phase}:${reason}`) || 0) + 1);
        d.summary({ windowMs: SUMMARY_MS, blocked: blocked.size, reasons: [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)) }, nowMs);
      }
    }
    return { visited, queued: queue.size };
  }
  function wake(flight, nowMs) {
    load(); const row = rows.get(d.key(flight));
    if (row && row.phase !== "complete") queue.schedule(row.id, nowMs);
  }
  return { load, casualty, tick, wake, prune,
    isBlocked: flight => { load(); return blocked.has(d.key(flight)); },
    get: flight => { load(); return copy(rows.get(d.key(flight)) || null); },
    clear() { rows.clear(); queue.clear(); awaitingFence.clear(); reported.clear(); blocked.clear(); nextSummaryAtMs = 0; nextPruneAtMs = 0; loaded = false; },
    status: () => ({ dueVisits, pruned, rows: rows.size, queued: queue.size }) };
}

module.exports = { createGroupRecovery, hasRequiredCrew };
