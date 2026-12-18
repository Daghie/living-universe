"use strict";

const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const engine = require("../../modApi");

// The hull remains issued to its pilot. Only its native projection disappears;
// cargo changes custody once, before removal is permitted. A frozen intent owns
// every retry, including a process dying between the stock and population fences.
function createSafeReturns(d) {
  const DeadlineQueue = d.DeadlineQueue || engine.deadlineQueue.DeadlineQueue;
  let active = new Map(), pilots = new Map(), issues = new Map(), due = new DeadlineQueue();
  let loadedEpoch = null;
  const issueKey = row => `${row.corporationID}:${row.issueToken || row.stockReservationID}`;
  function index(map, key, id) { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(id); }
  function track(row, next = 0) {
    active.set(row.id, row);
    index(pilots, row.actorID, row.id); index(issues, issueKey(row), row.id);
    due.schedule(row.id, next);
  }
  function release(row) {
    active.delete(row.id); due.remove(row.id);
    for (const [map, key] of [[pilots, row.actorID], [issues, issueKey(row)]]) {
      const ids = map.get(key); ids?.delete(row.id); if (!ids?.size) map.delete(key);
    }
  }
  function load() {
    const epoch = d.epoch();
    if (epoch == null || epoch === loadedEpoch) return;
    // Publish one complete index. A failed read (including an iterator failing
    // halfway through) must stay visible and retry before any departure query.
    const nextActive = new Map(), nextPilots = new Map(), nextIssues = new Map(), nextDue = new DeadlineQueue();
    const entries = d.storage.entries ? d.storage.entries("returns") : Object.entries(d.storage.list("returns"));
    for (const [, row] of entries) if (row.worldCreatedAtMs === epoch && row.phase !== "complete") {
      const saved = copy(row);
      nextActive.set(saved.id, saved);
      index(nextPilots, saved.actorID, saved.id); index(nextIssues, issueKey(saved), saved.id);
      nextDue.schedule(saved.id, 0);
    }
    active = nextActive; pilots = nextPilots; issues = nextIssues; due = nextDue;
    loadedEpoch = epoch;
  }
  function blocked(actor) {
    load();
    return Boolean(actor && (pilots.has(actor.actorID) || issues.has(issueKey(actor))));
  }
  function key(actor, entity) {
    const base = `safe-return:${d.epoch()}:${actor.actorID}:${actor.stockGeneration || 0}:${Number(entity.itemID || entity.entityID)}`;
    // Transient native IDs start again on each boot, while a safely returning
    // pilot keeps the same issue token and generation. The persisted projection
    // identity distinguishes a new sortie from a retry of the previous hull.
    return encodeURIComponent(entity.capsuleerProjectionID ? `${base}:${entity.capsuleerProjectionID}` : base);
  }
  function lookup(entity) {
    load();
    const actor = d.actor(entity);
    if (!actor) return null;
    const id = key(actor, entity);
    // The active intent already owns the frozen hull if its first write was
    // refused. Incoming combat must see the same hold as boarding/departure.
    return copy(active.get(id) || d.storage.get("returns", id));
  }
  function advance(row) {
    if (row.phase === "complete") {
      // A failed completion flush can leave a tombstone only in the cache.
      if (active.has(row.id)) { d.storage.put("returns", row.id, row, { bounded: true }); release(row); }
      return { success: true, replayed: true, id: row.id };
    }
    track(row);
    d.quiesce?.(row);
    d.storage.put("returns", row.id, row, { bounded: true });
    const loss = d.reconcileLoss?.(row);
    // A confirmed removed hull can reconcile an obsolete intent before loss
    // intake resumes at startup. Other pending combat still excludes return.
    if (!loss && d.pending(row)) return { success: false, errorMsg: "CAPSULEER_NATIVE_DESTRUCTION_PENDING" };
    if (!loss || loss.acknowledgeCredit) {
      if (d.credit(row) !== true) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_CUSTODY_PENDING" };
    }
    if (!loss) {
      if (d.project(row) !== true) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_PROJECTION_PENDING" };
      if (d.remove?.(row) === false) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_REMOVAL_PENDING" };
      if (d.complete?.(row) === false) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_COMPLETION_PENDING" };
    }
    const tombstone = { id: row.id, phase: "complete", worldCreatedAtMs: row.worldCreatedAtMs,
      actorID: row.actorID, entityID: row.entityID, projectionID: row.projectionID, issueToken: row.issueToken,
      corporationID: row.corporationID, generation: row.generation,
      stationID: row.stationID, systemID: row.systemID, atMs: row.atMs,
      ...(loss ? { resolution: "combat-loss", lossID: loss.id } : {}) };
    // The pilot and issue indexes keep the hold until this completion lands.
    // A retry must fence the tombstone, not replay credit and removal.
    active.set(row.id, tombstone);
    d.storage.put("returns", row.id, tombstone, { bounded: true });
    release(row);
    return { success: true, id: row.id };
  }
  function prepare(entity, options = {}) {
    try {
      load();
      const actor = d.actor(entity);
      if (!actor) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_OWNER_REQUIRED" };
      const entityID = Number(entity.itemID || entity.entityID);
      const id = key(actor, entity);
      const old = copy(active.get(id) || d.storage.get("returns", id));
      if (old) {
        if (old.issueToken !== actor.stockReservationID) throw Error("SAFE_RETURN_PILOT_CUSTODY_CHANGED");
        return advance(old);
      }
      if (blocked(actor)) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_PENDING" };
      if (d.pending({ actorID: actor.actorID, issueToken: actor.stockReservationID,
        generation: actor.stockGeneration })) return { success: false, errorMsg: "CAPSULEER_NATIVE_DESTRUCTION_PENDING" };
      const home = d.home(actor);
      if (!home) return { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_HOME_REQUIRED" };
      const captured = d.capture(actor, entity);
      return advance({ id, phase: "prepared", worldCreatedAtMs: d.epoch(), actorID: actor.actorID,
        entityID, projectionID: entity.capsuleerProjectionID || "", issueToken: actor.stockReservationID,
        generation: Number(actor.stockGeneration) || 0,
        corporationID: actor.corporationID, flightID: actor.flightID,
        stationID: home.stationID, systemID: home.systemID,
        atMs: Number(options.nowMs) || Date.now(), ...copy(captured) });
    } catch (error) { return { success: false, errorMsg: error.message }; }
  }
  function resume() {
    load();
    for (const row of [...active.values()]) {
      const result = advance(copy(row));
      if (!result.success) throw Error(result.errorMsg);
    }
  }
  function tick(nowMs, { limit = 16, budgetMs = 2 } = {}) {
    load();
    const started = performance.now(); let visited = 0, completed = 0;
    while (visited < limit && (!visited || performance.now() - started < budgetMs)) {
      const next = due.popDue(nowMs); if (!next) break;
      const row = active.get(next.key); if (!row) continue;
      visited++;
      try { if (advance(copy(row)).success) completed++; }
      catch (_) { /* The frozen intent remains authoritative for the next owner pass. */ }
      if (active.has(row.id)) due.schedule(row.id, nowMs + 1000);
    }
    return { visited, completed, pending: active.size };
  }
  return { prepare, resume, lookup, blocked, load, tick };
}

module.exports = { createSafeReturns };
