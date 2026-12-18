"use strict";

// The C1 brain (design sec 2): one small record per (grid, faction) group, kept in memory only.
//
//   hit(...)        the first hit on a group is assessed at once; later hits only refresh the record
//                   (a fight is not re-judged shot by shot).
//   landing(...)    something landed on the grid (an LU flight, a player, a friendly wing): engaged
//                   groups are re-assessed, at most once per COALESCE_MS per group; the rest of a burst
//                   collapses into ONE trailing assess.
//                   F1c (owner F1, 3 Nov 2026): a FIGHTING group that is being worn down re-judges too -- a hit
//                   reads the group's own power at most once per REJUDGE_MS, and when it is at least 25 % below the
//                   own power of the last verdict the group is re-assessed (coalesced, trigger "damage"). Fight ->
//                   leave only; a leaving group is never sent back to fight by this path.
//   startCheck(...) a pirate group about to pick a NEW player target asks whether it is strong enough.
//   dropGrid(...)   the grid emptied or its scene went away: nothing stays behind.
//
// The engine knows the scene; this module knows only the verdict. Deps (all injected):
//   snapshot({ systemID, factionID, aggressors, mode, anchorEntityID })  -> { own: [hull], hostile: [hull] }
//                  (anchorEntityID: a hull of the group on the grid where the fight is; the snapshot is that grid only)
//   apply({ systemID, factionID, kind, previous, verdict, own, hostile, n, trigger, snapshot })
//   assessor  (groupAssess instance), now(), schedule(ms, fn) -> cancel()
// A group record is never written onto a saved flight or actor object.

const QUIET_MS = 60_000;      // no hit for this long = the fight is over; the next hit starts a new one
const COALESCE_MS = 1_000;    // at most one re-assess per group per this
const SWEEP_AT = 32;
const SWEEP_AGE_MS = 10 * 60_000;
const MAX_AGGRESSORS = 16;
const START_KEYS = 32;        // cached start answers per group (one per target asked about)
const REJUDGE_MS = 10_000;    // F1c: a fighting group reads its own power at most once per this
const WORN_SHARE = 0.75;      // F1c: re-judge once own power is at or below this share of the last verdict's

function createCombatPilots(d) {
  const groups = new Map();        // "system:faction" -> record
  const keysBySystem = new Map();  // system -> Set of keys
  const counters = { assess: 0, apply: 0, worn: 0 };
  const now = typeof d.now === "function" ? d.now : Date.now;
  const schedule = d.schedule || ((ms, fn) => {
    const timer = setTimeout(fn, ms);
    if (typeof timer.unref === "function") timer.unref();
    return () => clearTimeout(timer);
  });

  function warn(message) {
    try { d.log?.warn?.(message); } catch (_) { /* logging only */ }
  }

  const keyOf = (systemID, factionID) => `${systemID}:${factionID}`;

  function ensure(systemID, factionID) {
    const key = keyOf(systemID, factionID);
    let g = groups.get(key);
    if (!g) {
      g = { key, systemID, factionID, verdict: null, own: 0, hostile: 0, n: 0, lastAssessAtMs: -Infinity,
        lastHitAtMs: 0, aggressors: [], cancel: null, starts: new Map(), startLogged: new Map(), anchorID: 0 };
      groups.set(key, g);
      let keys = keysBySystem.get(systemID);
      if (!keys) keysBySystem.set(systemID, keys = new Set());
      keys.add(key);
    }
    return g;
  }

  function remove(g) {
    if (g.cancel) { g.cancel(); g.cancel = null; }
    groups.delete(g.key);
    const keys = keysBySystem.get(g.systemID);
    if (keys) { keys.delete(g.key); if (!keys.size) keysBySystem.delete(g.systemID); }
  }

  function sweep(nowMs) {
    if (groups.size < SWEEP_AT) return;
    for (const g of [...groups.values()]) {
      if (nowMs - Math.max(g.lastHitAtMs, g.lastAssessAtMs) > SWEEP_AGE_MS) remove(g);
    }
  }

  function run(g, nowMs, trigger) {
    let snapshot;
    try { snapshot = d.snapshot({ systemID: g.systemID, factionID: g.factionID, aggressors: g.aggressors, mode: "fight", anchorEntityID: g.anchorID }); }
    catch (error) { warn(`[CombatPilots] snapshot failed system=${g.systemID}: ${error && error.message}`); return null; }
    if (!snapshot || !snapshot.own || snapshot.own.length === 0) { remove(g); return null; }
    counters.assess += 1;
    const result = d.assessor.assess(snapshot);
    g.lastAssessAtMs = nowMs;
    g.hullIDs = new Set(snapshot.own.map(hull => hull.entityID));
    // The anchor must stay a hull that is still there (the hit hull may have died): all own hulls are on the grid, any will do.
    if (!g.hullIDs.has(g.anchorID)) g.anchorID = snapshot.own[0].entityID || 0;
    g.hullObjects = new WeakSet(snapshot.own.map(hull => hull.entity).filter(Boolean));
    const previous = g.verdict;
    g.verdict = result.verdict;
    // F1c baseline (memory only): the own power this verdict saw; "another 25 %" counts from here.
    g.ownAtVerdict = Number(result.own) || 0;
    g.lastJudgedAtMs = nowMs;
    g.own = result.own; g.hostile = result.hostile; g.n = result.n;
    if (previous !== result.verdict) {
      counters.apply += 1;
      try {
        d.apply({ systemID: g.systemID, factionID: g.factionID, kind: "fight", previous, verdict: result.verdict,
          own: result.own, hostile: result.hostile, n: result.n, trigger, snapshot, nowMs });
      } catch (error) { warn(`[CombatPilots] apply failed system=${g.systemID}: ${error && error.message}`); }
    }
    return result;
  }

  // A hull of faction F in `systemID` was hit. `aggressor` identifies who (any stable key: character id).
  function hit({ systemID, factionID, aggressor = null, hullID = 0, hullObject = null, nowMs = now() }) {
    if (!systemID || !factionID) return null;
    sweep(nowMs);
    const g = ensure(systemID, factionID);
    if (g.verdict !== null && nowMs - g.lastHitAtMs > QUIET_MS) {
      // The earlier fight is over: this is a new one (R1: it must be judged and woken again).
      if (g.cancel) { g.cancel(); g.cancel = null; }
      g.verdict = null; g.aggressors = [];
    }
    // A hull the last assessment did not know is a different group (hulls came and went): judge it afresh.
    // (An id can be reused by a new hull, so the hull object itself is checked as well.)
    if (g.verdict !== null && ((hullID && g.hullIDs && !g.hullIDs.has(hullID)) ||
        (hullObject && g.hullObjects && !g.hullObjects.has(hullObject)))) {
      if (g.cancel) { g.cancel(); g.cancel = null; }
      g.verdict = null;
    }
    g.lastHitAtMs = nowMs;
    if (hullID) g.anchorID = hullID;
    const isNew = aggressor !== null && aggressor !== undefined && !g.aggressors.includes(aggressor);
    if (isNew) {
      g.aggressors.push(aggressor);
      if (g.aggressors.length > MAX_AGGRESSORS) g.aggressors.shift();
      g.starts.clear();               // a new aggressor changes who is hostile: the cached start answers are out of date
    }
    if (g.verdict === null) {
      run(g, nowMs, "hit");
    } else if (isNew) {
      coalesced(g, nowMs, "new-aggressor");
    } else if (g.verdict === "fight") {
      worn(g, nowMs);
    }
    return g.verdict;
  }

  // F1c: the same attacker grinding a fighting group down. A hit inside REJUDGE_MS of the last judgement costs one compare; after
  // it, one own-power read (snapshot + assess, no apply), and only a 25 % drop since the last verdict asks for the real re-judge.
  function worn(g, nowMs) {
    if (nowMs - (Number(g.lastJudgedAtMs) || 0) < REJUDGE_MS) return;
    g.lastJudgedAtMs = nowMs;
    if (g.cancel || !(g.ownAtVerdict > 0)) return;   // a trailing assess already waits / nothing to compare against
    let snapshot;
    try { snapshot = d.snapshot({ systemID: g.systemID, factionID: g.factionID, aggressors: g.aggressors, mode: "fight", anchorEntityID: g.anchorID }); }
    catch (error) { warn(`[CombatPilots] snapshot failed system=${g.systemID}: ${error && error.message}`); return; }
    if (!snapshot || !snapshot.own || snapshot.own.length === 0) return;
    counters.assess += 1; counters.worn += 1;
    const own = Number(d.assessor.assess(snapshot).own) || 0;
    if (own <= WORN_SHARE * g.ownAtVerdict) coalesced(g, nowMs, "damage");
  }

  function coalesced(g, nowMs, trigger) {
    const wait = g.lastAssessAtMs + COALESCE_MS - nowMs;
    if (wait <= 0) { run(g, nowMs, trigger); return; }
    if (g.cancel) return;               // one trailing assess already waits
    g.cancel = schedule(wait, () => {
      g.cancel = null;
      if (groups.get(g.key) !== g || g.verdict === null) return;
      run(g, now(), trigger);
    });
  }

  // Something landed on (or decloaked on) this grid: every engaged group there re-thinks.
  function landing(systemID, nowMs = now()) {
    const keys = keysBySystem.get(systemID);
    if (!keys) return 0;
    let n = 0;
    for (const key of [...keys]) {
      const g = groups.get(key);
      if (!g) continue;
      g.starts.clear(); g.startLogged.clear();   // a pirate group's cached start verdicts are out of date
      if (g.verdict === null) continue;
      if (nowMs - g.lastHitAtMs > QUIET_MS) { remove(g); continue; }
      coalesced(g, nowMs, "landing");
      n += 1;
    }
    return n;
  }

  // Pirates: before a predator group takes a NEW player target. Returns true to start. The answer is
  // kept for COALESCE_MS, so a gang looking at several players on one tick asks once.
  // `extraHostile`: players the caller knows are on the grid now (the ship that just arrived); a check that carries one never
  // reads the coalesced answer made for another set of players.
  function startCheck({ systemID, factionID, anchorEntityID = 0, gridKey = "", nowMs = now(), extraHostile = null }) {
    if (!systemID || !factionID) return true;
    const g = ensure(systemID, factionID);
    const extra = extraHostile && extraHostile.length ? extraHostile : null;
    // (the coalesced answer is kept per set of extra players: a gang asking about several targets each tick asks once per target)
    const key = `${gridKey}|${extra ? extra.map(p => p.characterID).sort().join(",") : ""}`;
    const cached = g.starts.get(key);
    if (cached && nowMs - cached.atMs < COALESCE_MS) return cached.allow;
    let snapshot;
    try { snapshot = d.snapshot({ systemID, factionID, aggressors: g.aggressors, mode: "start", anchorEntityID, extraHostile: extra }); }
    catch (error) { warn(`[CombatPilots] snapshot failed system=${systemID}: ${error && error.message}`); return true; }
    // b20 start check (SPEC-start-check-real-attackers-20261103): the engine's start snapshot counts only the hulls that will
    // really attack and says so (filtered). Filtered to nobody is a HOLD, cached and logged like any answer -- never an allow,
    // and the group record (the faction's fight elsewhere in the system) is kept. An unfiltered empty snapshot is as before.
    if (!snapshot || !snapshot.own || (snapshot.own.length === 0 && snapshot.filtered !== true)) { remove(g); return true; }
    counters.assess += 1;
    const result = d.assessor.assess(snapshot);
    const allow = snapshot.own.length > 0 && result.verdict === "fight";
    // "changed" is judged per target: a line is written only when THAT target's answer changes (a mixed grid does not flip-flop the log).
    const changed = g.startLogged.get(key) !== allow;
    if (changed) {
      if (g.startLogged.size >= START_KEYS && !g.startLogged.has(key)) g.startLogged.delete(g.startLogged.keys().next().value);
      g.startLogged.set(key, allow);
    }
    // At most START_KEYS answers per group (one per target asked about), each kept COALESCE_MS: <= 1 assess per (group, target) per window.
    for (const [k, v] of g.starts) if (nowMs - v.atMs >= COALESCE_MS) g.starts.delete(k);
    if (g.starts.size >= START_KEYS) g.starts.delete(g.starts.keys().next().value);
    g.starts.set(key, { atMs: nowMs, allow });
    g.lastAssessAtMs = nowMs;
    if (changed) {      // (a changed answer is written down once: allow or hold)
      try {
        d.apply({ systemID, factionID, kind: "start", previous: null, verdict: allow ? "start" : "hold",
          own: result.own, hostile: result.hostile, n: result.n, trigger: "start", snapshot, nowMs });
      } catch (error) { warn(`[CombatPilots] apply failed system=${systemID}: ${error && error.message}`); }
    }
    return allow;
  }

  function isAggressor(systemID, factionID, aggressor) {
    const g = groups.get(keyOf(systemID, factionID));
    return Boolean(g) && g.aggressors.includes(aggressor);
  }

  function verdictOf(systemID, factionID) {
    return groups.get(keyOf(systemID, factionID))?.verdict ?? null;
  }

  function dropGrid(systemID) {
    const keys = keysBySystem.get(systemID);
    if (!keys) return;
    for (const key of [...keys]) { const g = groups.get(key); if (g) remove(g); }
  }

  function reset() {
    for (const g of [...groups.values()]) remove(g);
  }

  return { hit, landing, startCheck, verdictOf, isAggressor, dropGrid, reset,
    size: () => groups.size, systems: () => keysBySystem.size, counters,
    _testing: { QUIET_MS, COALESCE_MS } };
}

module.exports = { createCombatPilots, QUIET_MS, COALESCE_MS };
