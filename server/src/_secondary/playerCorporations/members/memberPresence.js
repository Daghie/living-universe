"use strict";

// Member presence follows online hours (member schedules S-4).
//
// An offline member leaves Local and corp chat and shows offline in the corp
// Members list, like a real logoff; it comes back on logon. A member on a
// break stays shown online (AFK). A member still busy past its session end
// (it holds something in the member ledger or an op hold in the simulation)
// stays shown online until it is free, then goes offline.
//
// Presence reaches core through the member service's directory publish, which
// asks resolve(characterID) for the member's visibility; resolve also records
// what was shown, so a publish from anywhere else never leaves this module
// believing something different.
//
// Nothing scans members. Each tracked member sits in one DeadlineQueue entry
// keyed by its id and due at schedule.nextChange; when it falls due the member
// is re-evaluated and, only if its visibility changed, added to a batch. The
// timer wakes COALESCE_MS after the head is due so logons that fall close
// together go out as one publish, and a busy member whose hold ends
// (release(characterID), from the ledger's release listener) is flushed within
// RELEASE_FLUSH_MS together with whoever else was released then (an op ending
// frees all its attendees at once). One publish(characterIDs) call per batch.
//
//   createMemberPresence({ schedule, DeadlineQueue, isBusy, publish, now, setTimer, clearTimer, log })
//   resolve(characterID, atMs)   -> boolean, visible now (records it as shown)
//   peek(characterID, atMs)      -> the same answer, recording nothing (for a window that only displays it)
//   track(characterID) / untrack(characterID)
//   start(characterIDs)          -> arms the queue for everyone once
//   release(characterID)         -> a hold ended: re-check soon
//   tick(atMs)                   -> process what is due and pending (the timer calls it)
//   stats()

const COALESCE_MS = 60 * 1000;
const RELEASE_FLUSH_MS = 2000;
const FALLBACK_RECHECK_MS = 6 * 3600 * 1000; // schedule knows no next change
const BUSY_RECHECK_MS = 10 * 60 * 1000; // offline by schedule but kept shown by a hold
const MAX_TIMER_MS = 2 ** 31 - 1;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createMemberPresence(deps = {}) {
  const schedule = deps.schedule || null;
  const DeadlineQueue = deps.DeadlineQueue;
  if (typeof DeadlineQueue !== "function") throw new TypeError("createMemberPresence requires DeadlineQueue");
  const isBusy = typeof deps.isBusy === "function" ? deps.isBusy : () => false;
  const publish = typeof deps.publish === "function" ? deps.publish : () => {};
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const setTimer = typeof deps.setTimer === "function" ? deps.setTimer : (fn, ms) => {
    const handle = setTimeout(require("../../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.memberPresence", fn), Math.min(MAX_TIMER_MS, Math.max(0, ms)));
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  };
  const clearTimer = typeof deps.clearTimer === "function" ? deps.clearTimer : (handle) => clearTimeout(handle);

  const queue = new DeadlineQueue();
  const tracked = new Set();
  const shown = new Map(); // characterID -> boolean last published or resolved
  const pending = new Set(); // released, to be re-checked at pendingDueMs
  let pendingDueMs = Infinity;
  let timer = null;
  let timerDueMs = null;
  let publishes = 0;
  let published = 0;

  const active = () => Boolean(schedule && typeof schedule.stateAt === "function" &&
    (typeof schedule.enabled !== "function" || schedule.enabled() !== false));

  function busy(characterID) {
    try {
      return isBusy(characterID) === true;
    } catch (error) {
      if (log) log.warn(`[presence] member=${characterID} busy check failed: ${error.message}`);
      return false;
    }
  }

  // Whether the member shows online at atMs. Never throws; no schedule means yes.
  function visibleAt(characterID, atMs) {
    if (!active()) return true;
    try {
      const state = schedule.stateAt(characterID, atMs);
      if (!state || state.online !== false) return true;
    } catch (error) {
      if (log) log.warn(`[presence] member=${characterID} schedule failed: ${error.message}`);
      return true;
    }
    return busy(characterID);
  }

  function resolve(characterID, atMs = now()) {
    const id = toPositiveInt(characterID, 0);
    if (!id) return true;
    const visible = visibleAt(id, atMs);
    if (tracked.has(id)) shown.set(id, visible);
    return visible;
  }

  // Resolve without recording: a read that publishes nothing must not make this module
  // believe the directory already shows the change (the next tick would then see no
  // difference and never publish it).
  function peek(characterID, atMs = now()) {
    const id = toPositiveInt(characterID, 0);
    return id ? visibleAt(id, atMs) : true;
  }

  function nextDue(id, atMs) {
    let next = null;
    try {
      if (active()) {
        // Only a logon or a session end changes what is shown; a break's edges do not.
        const state = schedule.stateAt(id, atMs);
        // Held past the session end: the ledger's release normally wakes it, but a
        // hold that only the simulation knows about gives no such signal, so look again.
        if (state && state.online === false && busy(id)) return atMs + BUSY_RECHECK_MS;
        next = state && state.online !== false ? state.sessionEndsAtMs : state && state.nextLogonAtMs;
        if (!(Number(next) > atMs)) next = schedule.nextChange(id, atMs);
      }
    } catch (error) {
      if (log) log.warn(`[presence] member=${id} next deadline failed: ${error.message}`);
    }
    return Number.isFinite(Number(next)) && next > atMs ? Number(next) : atMs + FALLBACK_RECHECK_MS;
  }

  function arm(atMs) {
    const head = queue.peek();
    const wanted = Math.min(head ? head.dueAtMs + COALESCE_MS : Infinity, pendingDueMs);
    if (!Number.isFinite(wanted)) {
      if (timer !== null) clearTimer(timer);
      timer = null;
      timerDueMs = null;
      return;
    }
    if (timer !== null && timerDueMs === wanted) return;
    if (timer !== null) clearTimer(timer);
    timerDueMs = wanted;
    timer = setTimer(() => {
      timer = null;
      timerDueMs = null;
      tick(now());
    }, Math.max(0, wanted - atMs));
  }

  function track(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id || tracked.has(id)) return;
    tracked.add(id);
    if (!active()) return;
    const at = now();
    queue.schedule(String(id), nextDue(id, at));
    // Published as visible unless resolve saw otherwise; check it soon.
    if (!shown.has(id)) shown.set(id, true);
    pending.add(id);
    pendingDueMs = Math.min(pendingDueMs, at + RELEASE_FLUSH_MS);
    arm(at);
  }

  function untrack(characterID) {
    const id = toPositiveInt(characterID, 0);
    tracked.delete(id);
    shown.delete(id);
    pending.delete(id);
    queue.remove(String(id));
  }

  // Restart: the directory was just published from the schedule for everyone
  // (resolve), so only the queue needs arming; nothing is pushed.
  function start(characterIDs = []) {
    const at = now();
    for (const value of characterIDs) {
      const id = toPositiveInt(value, 0);
      if (!id) continue;
      tracked.add(id);
      if (!shown.has(id)) shown.set(id, visibleAt(id, at));
      if (active()) queue.schedule(String(id), nextDue(id, at));
    }
    arm(at);
  }

  function release(characterID) {
    const id = toPositiveInt(characterID, 0);
    if (!id || !tracked.has(id) || !active()) return;
    pending.add(id);
    const at = now();
    pendingDueMs = Math.min(pendingDueMs, at + RELEASE_FLUSH_MS);
    arm(at);
  }

  // After the simulation exists: whoever was published offline is checked again
  // against its holds, which were not all known at the first publish.
  function recheckOffline() {
    for (const [id, visible] of shown) if (visible === false) release(id);
  }

  function tick(atMs = now()) {
    const changed = [];
    const changedSet = new Set();
    const check = (id) => {
      if (!tracked.has(id)) return;
      const visible = visibleAt(id, atMs);
      if (shown.get(id) !== visible) {
        shown.set(id, visible);
        changed.push(id);
        changedSet.add(id);
      }
    };
    for (let due = queue.popDue(atMs - COALESCE_MS); due; due = queue.popDue(atMs - COALESCE_MS)) {
      const id = toPositiveInt(due.key, 0);
      if (!id || !tracked.has(id)) continue;
      check(id);
      queue.schedule(String(id), nextDue(id, atMs));
    }
    if (atMs >= pendingDueMs) {
      const ids = [...pending];
      pending.clear();
      pendingDueMs = Infinity;
      for (const id of ids) {
        if (!tracked.has(id) || changedSet.has(id)) continue;
        check(id);
        if (shown.get(id) === true) queue.schedule(String(id), nextDue(id, atMs));
      }
    }
    arm(atMs);
    if (changed.length > 0) {
      publishes += 1;
      published += changed.length;
      try {
        publish(changed);
      } catch (error) {
        if (log) log.warn(`[presence] publish of ${changed.length} members failed: ${error.message}`);
      }
    }
    return changed;
  }

  function stop() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    timerDueMs = null;
  }

  return Object.freeze({
    resolve,
    peek,
    track,
    untrack,
    start,
    release,
    recheckOffline,
    tick,
    stop,
    isShown: (characterID) => shown.get(toPositiveInt(characterID, 0)),
    stats: () => ({ tracked: tracked.size, queued: queue.size, pending: pending.size, publishes, published }),
  });
}

module.exports = { COALESCE_MS, RELEASE_FLUSH_MS, createMemberPresence };
