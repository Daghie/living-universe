"use strict";

// b22 A1b (#393): replacement coverage as running totals.
//
// The Monitor's status used to hash all 5,000 actors on every read and, when that
// hash moved or 60 s passed, re-audit every actor on the game thread (~1.6 s on
// the 5k fixture). The audit is a sum of independent per-actor facts, so it is kept
// as counters: an actor's contribution is subtracted and re-added when that actor
// is re-audited, and a read only folds the counters (O(missing item types)).
//
// ONE choke point feeds it: `touch(actorID)`, which the runtime calls from
// markActorDirty (the hook every saved actor change already goes through).
// `advance()` re-audits touched actors under a time budget, called from the tick,
// never from a Monitor read. Until it has caught up the status reports `pending`.
//
// Backstops against a change that skipped the hook: `revalidateAll()` re-queues
// every actor (the runtime calls it every `revalidateMs`), and `verify()` re-audits
// everything with the injected full audit and reports the difference. A different
// actors table (`bind`) empties the totals.

const DEFAULT_BUDGET_MS = 3;

function createCoverageTotals({ auditActor, fold, clock = () => performance.now() }) {
  const entries = new Map(); // actorID -> null (covered) | { hullGap, missing }
  const dirty = new Set();
  const missingByType = new Map();
  let gaps = 0;
  let hullGaps = 0;
  let boundTo = null;
  let revalidatedAtMs = 0;

  function remove(actorID) {
    if (!entries.has(actorID)) return;
    const old = entries.get(actorID);
    entries.delete(actorID);
    if (!old) return;
    gaps -= 1;
    if (old.hullGap) hullGaps -= 1;
    for (const item of old.missing) {
      const row = missingByType.get(item.typeID);
      if (!row) continue;
      row.actors -= 1;
      row.quantity -= item.quantity;
      if (row.actors <= 0) missingByType.delete(item.typeID);
    }
  }

  function add(actorID, gap) {
    entries.set(actorID, gap);
    if (!gap) return;
    gaps += 1;
    if (gap.hullGap) hullGaps += 1;
    for (const item of gap.missing) {
      const row = missingByType.get(item.typeID) || {
        typeID: item.typeID, kind: item.kind, actors: 0, quantity: 0,
      };
      row.actors += 1;
      row.quantity += item.quantity;
      missingByType.set(item.typeID, row);
    }
  }

  function reset() {
    entries.clear();
    dirty.clear();
    missingByType.clear();
    gaps = 0;
    hullGaps = 0;
  }

  // Called with the actors table the totals describe. A new table is a reload or a
  // resize: nothing counted against the old one means anything, so every actor is
  // queued afresh.
  function bind(actors) {
    if (boundTo === actors) return;
    boundTo = actors;
    reset();
    for (const actorID of Object.keys(actors || {})) dirty.add(actorID);
  }

  function touch(actorID) {
    const id = String(actorID || "");
    if (id) dirty.add(id);
  }

  function revalidateAll() {
    for (const actorID of Object.keys(boundTo || {})) dirty.add(actorID);
    for (const actorID of entries.keys()) dirty.add(actorID);
  }

  // Re-audits queued actors until the budget is spent. An id with no actor behind
  // it (removed from the world) leaves the totals.
  function advance(actors, { budgetMs = DEFAULT_BUDGET_MS, full = false } = {}) {
    if (!dirty.size) return 0;
    const startedAt = clock();
    let done = 0;
    for (const actorID of dirty) {
      dirty.delete(actorID);
      remove(actorID);
      const actor = actors && actors[actorID];
      if (actor) add(actorID, auditActor(actor));
      done += 1;
      if (!full && done % 8 === 0 && clock() - startedAt > budgetMs) break;
    }
    return done;
  }

  function status() {
    const result = fold(entries.size, gaps, hullGaps, new Map(
      [...missingByType].map(([typeID, row]) => [typeID, { ...row }]),
    ));
    return { ...result, pendingActors: dirty.size };
  }

  // The drift check: audit every actor from scratch with the same functions and
  // compare with the counters. Returns the differing figures, [] when they agree.
  function verify(actors) {
    const missing = new Map();
    let fullGaps = 0;
    let fullHull = 0;
    let count = 0;
    for (const actorID of Object.keys(actors || {})) {
      count += 1;
      const gap = auditActor(actors[actorID]);
      if (!gap) continue;
      fullGaps += 1;
      if (gap.hullGap) fullHull += 1;
      for (const item of gap.missing) {
        const row = missing.get(item.typeID) || { typeID: item.typeID, kind: item.kind, actors: 0, quantity: 0 };
        row.actors += 1;
        row.quantity += item.quantity;
        missing.set(item.typeID, row);
      }
    }
    const full = fold(count, fullGaps, fullHull, missing);
    const served = status();
    const differences = [];
    for (const key of ["actors", "actorsWithGaps", "actorsWithHullGaps", "missingTypeCount"]) {
      if (served[key] !== full[key]) differences.push({ path: `coverage.${key}`, served: served[key], full: full[key] });
    }
    if (JSON.stringify(served.missing) !== JSON.stringify(full.missing)) {
      differences.push({ path: "coverage.missing", served: served.missing.length, full: full.missing.length });
    }
    return differences;
  }

  return {
    bind,
    touch,
    advance,
    status,
    verify,
    revalidateAll,
    get pending() { return dirty.size; },
    get revalidatedAtMs() { return revalidatedAtMs; },
    set revalidatedAtMs(value) { revalidatedAtMs = value; },
  };
}

module.exports = { createCoverageTotals, DEFAULT_BUDGET_MS };
