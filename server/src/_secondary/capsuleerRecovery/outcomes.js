"use strict";
const engine = require("../../modApi");
// consume() returns this (not false) while the pilot record save is only waiting on the worker.
const PENDING = "pending", PENDING_RETRY_MS = 1_000;
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const outcomeKey = (entityID, pilot = {}) => encodeURIComponent(`native:${pilot.worldCreatedAtMs || 0}:${pilot.pilotID || ""}:${pilot.generation || 0}:${Number(entityID)}:${pilot.issueToken || ""}`);
const lifeKey = (pilot = {}) => JSON.stringify([pilot.ownerKind || "livingUniverse", Number(pilot.worldCreatedAtMs) || 0,
  pilot.pilotID || "", pilot.issueToken || "", Number(pilot.generation) || 0]);

// Preparation is fenced before native removal. Confirmation is fenced before
// the controller/cargo cascade, so a crash can replay exact original custody.
function createDestructionOutcomes(d) {
  const killProfile = require("../killProfile");
  const consume = killProfile.wrapOutcomeConsume(d.consume);
  const DeadlineQueue = d.DeadlineQueue || engine.deadlineQueue.DeadlineQueue;
  const queue = new DeadlineQueue(), byEntity = new Map(), pendingByLife = new Map();
  const awaitingFence = new Set();
  let loaded = false, dueVisits = 0, loadedRows = 0, loadVisited = 0;
  const needsCompaction = row => row.phase === "complete" && !row.compactedAtMs && typeof d.canCompact === "function";
  function schedule(row) {
    if (["prepared", "confirmed"].includes(row.phase)) queue.schedule(row.id, row.nextWakeAtMs);
    else if (needsCompaction(row)) queue.schedule(row.id, Math.max(Number(row.compactAfterMs) || 0,
      Number(row.evidence?.wreck?.expiresAtMs) || 0, Number(row.completedAtMs) || 0));
    else queue.remove(row.id);
  }
  function indexEntity(row) {
    const prior = byEntity.get(row.sourceEntityID);
    if (row.compactedAtMs || row.phase === "cancelled") {
      if (prior?.id === row.id) byEntity.delete(row.sourceEntityID);
    } else if (row.sourceEntityID && (!prior || Number(prior.preparedAtMs || 0) <= Number(row.preparedAtMs || 0))) {
      // This index retains addresses and life identity, never frozen inventory.
      const p = row.pilot || {};
      byEntity.set(row.sourceEntityID, { id: row.id, preparedAtMs: row.preparedAtMs,
        pilot: { pilotID: p.pilotID, issueToken: p.issueToken, generation: p.generation } });
    }
  }
  function indexPending(row) {
    const key = lifeKey(row.pilot);
    if (["prepared", "confirmed"].includes(row.phase)) pendingByLife.set(key, row.id);
    else if (pendingByLife.get(key) === row.id) pendingByLife.delete(key);
  }
  function save(row) {
    let saved;
    try { saved = d.storage.put("outcomes", row.id, row, { bounded: true }); }
    catch (error) {
      if (error.pending) {
        // The repository now holds the new phase. Do not expose it or replace
        // it with a blocker based on the previous phase while the worker waits.
        awaitingFence.add(row.id);
        queue.schedule(row.id, row.nextWakeAtMs || 0);
      }
      throw error;
    }
    awaitingFence.delete(row.id);
    indexPending(saved);
    schedule(saved);
    indexEntity(saved);
    return saved;
  }
  function load() {
    if (loaded) return;
    const entries = d.storage.entries ? d.storage.entries("outcomes") : Object.entries(d.storage.list("outcomes"));
    for (const [, row] of entries) {
      loadVisited++;
      if (row.compactedAtMs || d.accept && !d.accept(row)) continue;
      loadedRows++;
      indexPending(row);
      schedule(row);
      indexEntity(row);
    }
    loaded = true;
  }
  function resume(entity) {
    const pilot = d.identify?.(entity) || d.describe(entity);
    load();
    const indexed = byEntity.get(Number(entity.itemID));
    const prior = pilot ? d.storage.get("outcomes", outcomeKey(entity.itemID, pilot)) :
      indexed && indexed.pilot?.pilotID === entity.livingUniverseActorID &&
        indexed.pilot?.issueToken === entity.capsuleerIssueToken &&
        Number(indexed.pilot?.generation || 0) === Number(entity.capsuleerStockGeneration || 0)
        ? d.storage.get("outcomes", indexed.id) : null;
    if (!prior || prior.phase === "cancelled" || d.accept && !d.accept(prior)) return null;
    // Cache-ahead preparation and lost flush replies must fence the canonical
    // intent again before confirmation or any inventory is exposed.
    return save(prior);
  }
  function prepare(entity, evidence, nowMs) {
    const pilot = d.describe(entity);
    if (!pilot) return null;
    const id = outcomeKey(entity.itemID, pilot), prior = d.storage.get("outcomes", id);
    if (prior && prior.phase !== "cancelled") {
      if (prior.pilot?.issueToken !== pilot.issueToken || prior.pilot?.pilotID !== pilot.pilotID) throw Error("CAPSULEER_DESTRUCTION_OWNER_COLLISION");
      // The first write may be visible only in the store's cache. The successful
      // retry must also publish the life index and schedule the frozen intent.
      return save(prior);
    }
    return save({ id, version: 1, phase: "prepared", sourceEntityID: Number(entity.itemID),
      systemID: Number(entity.systemID), pilot: copy(pilot), entity: copy(d.entitySnapshot(entity)),
      evidence: copy(evidence), preparedAtMs: nowMs, nextWakeAtMs: nowMs + 60_000 });
  }
  function confirm(id, removalConfirmed, nowMs) {
    const row = d.storage.get("outcomes", id);
    if (!row || removalConfirmed !== true) throw Error("CAPSULEER_DESTRUCTION_REMOVAL_REQUIRED");
    if (["confirmed", "complete"].includes(row.phase)) return save(row);
    if (d.commitRemoval && d.commitRemoval(copy(row), nowMs) !== true) throw Error("CAPSULEER_NATIVE_CUSTODY_FENCE_PENDING");
    return save({ ...row, phase: "confirmed", removalConfirmed: true, confirmedAtMs: row.confirmedAtMs || nowMs, nextWakeAtMs: nowMs });
  }
  function cancel(id, nowMs) {
    const row = d.storage.get("outcomes", id);
    if (row?.phase === "prepared") save({ ...row, phase: "cancelled", completedAtMs: nowMs });
  }
  function get(entityID, pilot) {
    load();
    const indexed = byEntity.get(Number(entityID));
    if (indexed && awaitingFence.has(indexed.id)) return null;
    const row = indexed && d.storage.get("outcomes", indexed.id);
    if (pilot && (row?.pilot.pilotID !== pilot.actorID || row.pilot.issueToken !== pilot.stockReservationID ||
        Number(row.pilot.generation || 0) !== Number(pilot.stockGeneration || 0))) return null;
    return row && ["confirmed", "complete"].includes(row.phase) ? row : null;
  }
  function pending(pilot) {
    load();
    const id = pendingByLife.get(lifeKey(pilot)), row = id && d.storage.get("outcomes", id);
    if (awaitingFence.has(id)) return row;
    return row && ["prepared", "confirmed"].includes(row.phase) ? row : null;
  }
  function tick(nowMs, { limit = 64, budgetMs = 2, clock = () => performance.now() } = {}) {
    load(); let visited = 0; const started = clock();
    while (visited < limit && (visited === 0 || clock() - started < budgetMs)) {
      const entry = queue.popDue(nowMs); if (!entry) break;
      visited++; dueVisits++;
      let row = d.storage.get("outcomes", entry.key);
      try {
        if (awaitingFence.has(entry.key)) {
          save(row); // Re-index and reschedule only once the write is durable.
          continue;
        }
        if (needsCompaction(row)) {
          if (d.canCompact(copy(row), nowMs) !== true) {
            save({ ...row, compactAfterMs: nowMs + 60_000 }); continue;
          }
          const tombstone = copy(row);
          delete tombstone.entity;
          for (const key of ["wreck", "wreckItems", "cargo", "fittedModules", "killmailItems", "rolledLootEntries"]) delete tombstone.evidence[key];
          delete tombstone.pilot.continuation;
          delete tombstone.compactAfterMs;
          save({ ...tombstone, compactedAtMs: nowMs, nextWakeAtMs: 0 });
          continue;
        }
        if (row.phase === "prepared") {
          // Absence is not enough. An interrupted prepared removal needs the
          // surviving wreck linked to this same intent as well as no old hull.
          if (!d.commitRemoval && !d.recoverProof(row)) {
            save({ ...row, blocker: "CAPSULEER_DESTRUCTION_PROOF_PENDING", nextWakeAtMs: nowMs + 60_000 }); continue;
          }
          row = confirm(row.id, true, nowMs);
        }
        if (row.phase !== "confirmed") continue;
        const taken = consume.call(d, copy(row), nowMs);
        if (taken === PENDING) {
          // b22 A2: a busy persistence worker is a wait, not a fault. The recovery
          // module already parked the refused write for its own retry; look again
          // soon, with no blocker save (a second fenced write) and no warning.
          queue.schedule(entry.key, nowMs + PENDING_RETRY_MS); continue;
        }
        if (taken !== true) throw Error("CAPSULEER_DESTRUCTION_INTAKE_PENDING");
        save({ ...row, phase: "complete", completedAtMs: nowMs, nextWakeAtMs: 0 });
      } catch (error) {
        if (awaitingFence.has(entry.key)) {
          queue.schedule(entry.key, nowMs + PENDING_RETRY_MS);
          if (!error.pending) d.error?.(error);
          continue;
        }
        try { save({ ...row, blocker: error.message, nextWakeAtMs: nowMs + 60_000,
          ...(needsCompaction(row) ? { compactAfterMs: nowMs + 60_000 } : {}) }); }
        catch (failure) { queue.schedule(entry.key, nowMs + 60_000); d.error?.(failure); }
        d.error?.(error);
      }
    }
    return { visited, queued: queue.size };
  }
  return { prepare: killProfile.wrapPhase("luLossRecovery", prepare),
    resume: killProfile.wrapPhase("luLossRecovery", resume),
    confirm: killProfile.wrapPhase("luLossRecovery", confirm), cancel, get, pending, tick, load,
    clear() { loaded = false; queue.clear(); byEntity.clear(); pendingByLife.clear(); awaitingFence.clear(); },
    status: () => ({ dueVisits, queued: queue.size, indexedEntities: byEntity.size, loadedRows, loadVisited }) };
}

module.exports = { createDestructionOutcomes, outcomeKey, PENDING };
