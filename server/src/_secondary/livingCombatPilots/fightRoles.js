"use strict";

// C4 - fight flying (design sec 5, combat-w2): who does what when a fighter group fights, kept in memory only.
//
//   tackler    the wing's designated tackle-fit hull (livingWingTackler); when it is gone the wing's best tackle-fit hull,
//              never a hull without a point; the last survivor keeps tackling. One per wing.
//   logistics  hulls with remote repair modules: stay at range, rep the friend that is being shot.
//   heavy      battleship class and up: hold range, no orbit.
//   damage     everyone else.
//
// ONE primary per group (a group = the fighters of one side on one grid): the first hostile that points/scrams or kills a
// friend, else the highest-power hostile. It changes only when it dies or leaves the grid, or when a hostile that has not
// yet tackled a friend does it while the primary has not.
//
// Everything is computed once per EVENT (a hull joins, a hostile is first seen, the primary or a tackler is gone), never per
// think: the behaviour loop only asks O(1) questions (roleOf / isTackler / primaryOf / holdFire / propAllowed). State lives in
// this module's Maps keyed by group and hull id - never on a saved flight or actor - and is dropped with the grid.
//
// Pure over injected providers: now(), isAlive(entityID), log(fields) (BASE logPilotState shape).

const LONG_RANGE_METERS = 20_000;     // DEFAULT: 0.75 x weapon range >= 20 km keeps its distance
const HEAVY_MAX_RANGE_METERS = 100_000;
const HEAVY_RANK = 4;                 // battleship class and up (livingHullClass rank)
const MIN_ORBIT_METERS = 500;
const REP_RANGE_FRACTION = 0.7;
const HOLD_RELEASE_MS = 20_000;       // DEFAULT: a target nobody can point for this long no longer holds the guns
const PROP_TOGGLE_MS = 10_000;        // at most one propulsion toggle per hull per this
const MAX_GROUPS = 64;
const MAX_CANDIDATES = 24;
const MAX_PROP_ENTRIES = 512;

const num = (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f);

// hull: { entityID, flightID, mass, rank, speed, tackleFit, designated, repairer }
function pickRoles(hulls) {
  const roles = new Map();
  const tacklerIDs = new Set();
  const byFlight = new Map();
  for (const h of hulls) {
    if (!h.tackleFit) continue;
    const list = byFlight.get(h.flightID) || [];
    list.push(h);
    byFlight.set(h.flightID, list);
  }
  for (const list of byFlight.values()) {
    const designated = list.find(h => h.designated);
    const chosen = designated || list.map((h, i) => ({ h, i })).sort((a, b) => (
      num(a.h.mass) - num(b.h.mass) || num(b.h.speed) - num(a.h.speed) || a.i - b.i))[0].h;
    tacklerIDs.add(chosen.entityID);
  }
  for (const h of hulls) {
    roles.set(h.entityID, tacklerIDs.has(h.entityID) ? "tackler" : h.repairer ? "logistics"
      : num(h.rank) >= HEAVY_RANK ? "heavy" : "damage");
  }
  return { roles, tacklerIDs };
}

// rangeMeters is the fit's engagement distance (0.75 x the shortest reach it will cycle; npcEngagementRange).
function rangePlan({ rangeMeters = 0, repRangeMeters = 0, role = "damage" } = {}) {
  if (role === "logistics") {
    return num(repRangeMeters) > 0 ? { mode: "follow", distanceMeters: Math.round(repRangeMeters * REP_RANGE_FRACTION) } : null;
  }
  const range = num(rangeMeters);
  if (range <= 0) return null;
  if (role === "heavy") return { mode: "follow", distanceMeters: Math.min(HEAVY_MAX_RANGE_METERS, range) };
  if (range >= LONG_RANGE_METERS) return { mode: "follow", distanceMeters: range };
  return { mode: "orbit", distanceMeters: Math.max(MIN_ORBIT_METERS, range) };
}

function createFightRoles(d = {}) {
  const now = typeof d.now === "function" ? d.now : Date.now;
  const isAlive = typeof d.isAlive === "function" ? d.isAlive : () => true;
  const log = typeof d.log === "function" ? d.log : () => {};
  const groups = new Map();        // key -> group
  const index = new Map();         // entityID -> group
  const propAt = new Map();        // entityID -> ms of the last toggle
  const counters = { roles: 0, primary: 0, joins: 0 };
  // combat-w4 (C3): a pirate camp names its own tackler / reserve / shooters per engage (pirateGangs); entityID -> role.
  const campRoles = new Map();

  const systemOf = key => Number(String(key).split(":")[0]) || 0;

  function say(g, entityID, flightID, to, reason, target) {
    try {
      log({ flightID, entityID, systemID: g.systemID, from: "engage", to, reason, involved: true,
        extra: { target: target || 0 } });
    } catch (_) { /* logging only */ }
  }

  function ensure(key) {
    let g = groups.get(key);
    if (!g) {
      if (groups.size >= MAX_GROUPS) sweep();
      g = { key, systemID: systemOf(key), members: new Map(), roles: new Map(), tacklerIDs: new Set(),
        rolesDirty: false, primaryID: 0, primaryDirty: false, candidates: new Map(), tackled: [],
        shotBy: new Map(), lastAttacker: new Map(), pointOn: new Map(), holdSince: new Map(), logged: new Map() };
      groups.set(key, g);
    }
    return g;
  }

  function remove(g) {
    for (const id of g.members.keys()) { index.delete(id); propAt.delete(id); campRoles.delete(id); }
    groups.delete(g.key);
  }

  function sweep() {
    for (const g of [...groups.values()]) {
      if (![...g.members.keys()].some(id => isAlive(id, g.systemID))) remove(g);
    }
  }

  function pruneDead(g) {
    let pruned = false;
    for (const [id, m] of [...g.members]) {
      if (isAlive(id, g.systemID)) continue;
      pruned = true;
      g.members.delete(id); index.delete(id); propAt.delete(id); g.logged.delete(id);
      const killer = g.lastAttacker.get(id);
      if (killer && !g.tackled.includes(killer)) g.tackled.push(killer);   // a kill counts as tackling a friend
      g.lastAttacker.delete(id); g.shotBy.delete(id);
      for (const set of g.pointOn.values()) set.delete(id);
      void m;
    }
    return pruned;
  }

  function recomputeRoles(g) {
    g.rolesDirty = false;
    counters.roles += 1;
    pruneDead(g);
    const infos = [...g.members.values()].map(m => m.info);
    const { roles, tacklerIDs } = pickRoles(infos);
    // A camp's named roles replace the per-wing pick for its hulls: one tackler points, the reserve holds back, the rest shoot.
    for (const info of infos) {
      const named = campRoles.get(info.entityID);
      if (!named) continue;
      tacklerIDs.delete(info.entityID);
      if (named === "tackler") { tacklerIDs.add(info.entityID); roles.set(info.entityID, "tackler"); }
      else if (named === "reserve") roles.set(info.entityID, "reserve");
      else roles.set(info.entityID, info.repairer ? "logistics" : num(info.rank) >= HEAVY_RANK ? "heavy" : "damage");
    }
    g.roles = roles; g.tacklerIDs = tacklerIDs;
    for (const [id, set] of g.pointOn) { for (const t of [...set]) if (!tacklerIDs.has(t)) set.delete(t); if (!set.size) g.pointOn.delete(id); }
  }

  // The [LivingPilot] lines are written when a hull that is really FIGHTING first uses its role / the group's primary (the
  // behaviour loop calls announce), not when the roles are computed: a group that is leaving, or only has one of its hulls
  // shot, writes nothing, and the pilot log's per-flight line budget is left to the lines that matter.
  function announce(entityID) {
    const g = index.get(num(entityID));
    if (!g) return;
    check(g);
    const id = num(entityID);
    const role = g.roles.get(id);
    const shown = role === "tackler" ? "tackle" : role === "logistics" ? "logi" : null;
    if (shown && g.logged.get(id) !== shown) {
      g.logged.set(id, shown);
      say(g, id, g.members.get(id).info.flightID, shown, role, g.primaryID);
    }
    if (g.primaryID && g.primaryLogged !== g.primaryID) {
      g.primaryLogged = g.primaryID;
      say(g, id, g.members.get(id).info.flightID, "primary", g.primaryWhy, g.primaryID);
    }
  }

  function computePrimary(g) {
    g.primaryDirty = false;
    counters.primary += 1;
    pruneDead(g);
    if (g.rolesDirty) recomputeRoles(g);
    g.tackled = g.tackled.filter(id => isAlive(id, g.systemID));
    for (const id of [...g.candidates.keys()]) if (!isAlive(id, g.systemID)) g.candidates.delete(id);
    const cur = g.primaryID;
    let next = 0, why = "power";
    if (cur && isAlive(cur, g.systemID) && (g.tackled.includes(cur) || g.tackled.length === 0)) next = cur;
    else if (g.tackled.length) { next = g.tackled[0]; why = "tackles-friend"; }
    else {
      let best = -1;
      for (const [id, power] of g.candidates) {
        if (power > best || (power === best && id < next)) { best = power; next = id; }
      }
    }
    if (next !== cur) {
      g.primaryID = next;
      g.primaryWhy = g.tackled.includes(next) ? "tackles-friend" : why;
      g.holdSince.clear();
    }
  }

  // The cheap per-ask validity check: only the primary and the tacklers can have gone stale.
  function check(g) {
    if (!g.rolesDirty) for (const id of g.tacklerIDs) if (!isAlive(id, g.systemID)) { g.rolesDirty = true; break; }
    if (!g.primaryDirty && g.primaryID && !isAlive(g.primaryID, g.systemID)) g.primaryDirty = true;
    if (g.rolesDirty) recomputeRoles(g);
    if (g.primaryDirty) computePrimary(g);
  }

  function join(key, entity, info) {
    const id = num(entity && entity.itemID, num(info && info.entityID));
    const known = index.get(id);
    if (known && known.key === key) { check(known); return known.roles.get(id) || null; }
    if (known) { known.members.delete(id); known.rolesDirty = true; }
    const g = ensure(key);
    counters.joins += 1;
    g.members.set(id, { entity, info: { ...info, entityID: id } });
    index.set(id, g);
    recomputeRoles(g);
    return g.roles.get(id) || null;
  }

  const groupOfID = id => index.get(num(id)) || null;
  const roleOf = id => { const g = groupOfID(id); if (!g) return null; check(g); return g.roles.get(num(id)) || null; };
  const isTackler = id => roleOf(id) === "tackler";
  const primaryOf = key => { const g = groups.get(key); if (!g) return 0; check(g); return g.primaryID; };
  const keyOf = id => groupOfID(id)?.key || null;

  function noteCandidate(key, hostileID, power = 1) {
    const g = groups.get(key);
    const id = num(hostileID);
    if (!g || !id || g.candidates.has(id)) return;
    if (g.candidates.size >= MAX_CANDIDATES) g.candidates.delete(g.candidates.keys().next().value);
    g.candidates.set(id, num(power, 1));
    if (!g.primaryID) g.primaryDirty = true;
  }

  function noteHit(key, { friendID, attackerID, tackles = false, power = 1 }) {
    const g = groups.get(key);
    const friend = num(friendID), attacker = num(attackerID);
    if (!g || !friend || !attacker) return;
    g.lastAttacker.set(friend, attacker);
    let set = g.shotBy.get(friend);
    if (!set) g.shotBy.set(friend, set = new Set());
    set.add(attacker);
    noteCandidate(key, attacker, power);
    if (tackles && !g.tackled.includes(attacker)) {
      g.tackled.push(attacker);
      if (!g.tackled.includes(g.primaryID)) g.primaryDirty = true;
    }
  }

  const hasTackled = (key, id) => Boolean(groups.get(key)?.tackled.includes(num(id)));

  function notePoint(key, tacklerID, targetID, held) {
    const g = groups.get(key);
    if (!g) return;
    const target = num(targetID);
    let set = g.pointOn.get(target);
    if (held) { if (!set) g.pointOn.set(target, set = new Set()); set.add(num(tacklerID)); }
    else if (set) { set.delete(num(tacklerID)); if (!set.size) g.pointOn.delete(target); }
  }

  // Damage and heavy hulls keep their guns off until a group tackler holds a point on the target. Open at once when the target
  // shoots this hull, when the group has no live tackle-fit hull, or after HOLD_RELEASE_MS without a point (cannot be pointed).
  function holdFire(key, entityID, targetID, nowMs = now()) {
    const g = groups.get(key);
    if (!g) return false;
    check(g);
    const role = g.roles.get(num(entityID));
    if (role !== "damage" && role !== "heavy") return false;
    if (g.tacklerIDs.size === 0) return false;
    const target = num(targetID);
    if (g.shotBy.get(num(entityID))?.has(target)) return false;
    if (g.pointOn.get(target)?.size) { g.holdSince.delete(target); return false; }
    const since = g.holdSince.get(target);
    if (since === undefined) { g.holdSince.set(target, nowMs); return true; }
    return nowMs - since <= HOLD_RELEASE_MS;
  }

  // The friend that was shot last and is still here (logistics follow it).
  function shotFriend(key) {
    const g = groups.get(key);
    if (!g) return 0;
    let last = 0;
    for (const id of g.lastAttacker.keys()) if (g.members.has(id) && isAlive(id, g.systemID)) last = id;
    return last;
  }

  function propAllowed(entityID, nowMs = now()) {
    const at = propAt.get(num(entityID));
    return at === undefined || nowMs - at >= PROP_TOGGLE_MS;
  }
  function propToggled(entityID, nowMs = now()) {
    if (propAt.size >= MAX_PROP_ENTRIES) propAt.delete(propAt.keys().next().value);
    propAt.set(num(entityID), nowMs);
  }

  // Name (or, with role null, clear) a hull's camp role; the group re-picks its roles on the next ask.
  function setCampRole(entityID, role) {
    const id = num(entityID);
    if (role) campRoles.set(id, role); else campRoles.delete(id);
    const g = index.get(id);
    if (g) g.rolesDirty = true;
  }
  const isReserve = id => roleOf(id) === "reserve";
  const campRoleOf = id => campRoles.get(num(id)) || null;

  // A live hunt takes this hull out of C4; remaining mates re-pick roles on their next query.
  function leave(entityID) {
    const id = num(entityID);
    const g = index.get(id);
    propAt.delete(id); campRoles.delete(id);
    if (!g) return;
    g.members.delete(id); index.delete(id); g.logged.delete(id);
    g.lastAttacker.delete(id); g.shotBy.delete(id);
    for (const set of g.pointOn.values()) set.delete(id);
    g.rolesDirty = true;
    if (!g.members.size) remove(g);
  }

  function dropSystem(systemID) {
    for (const g of [...groups.values()]) if (g.systemID === num(systemID)) remove(g);
  }
  function reset() { for (const g of [...groups.values()]) remove(g); propAt.clear(); campRoles.clear(); }

  return { join, roleOf, isTackler, isReserve, setCampRole, campRoleOf, campRoleCount: () => campRoles.size, primaryOf, keyOf, announce, noteCandidate, noteHit, hasTackled, notePoint, holdFire, shotFriend,
    propAllowed, propToggled, leave, dropSystem, reset, counters,
    size: () => groups.size, memberCount: () => index.size, propCount: () => propAt.size };
}

// The process-wide instance the behaviour loop reads (like calls.js); the engine wires isAlive/log through configure().
const state = { isAlive: () => true, log: () => {}, now: Date.now };
const fightRoles = createFightRoles({ isAlive: (id, systemID) => state.isAlive(id, systemID), log: f => state.log(f), now: () => state.now() });
function configure(deps = {}) {
  if (typeof deps.isAlive === "function") state.isAlive = deps.isAlive;
  if (typeof deps.log === "function") state.log = deps.log;
  if (typeof deps.now === "function") state.now = deps.now;
}

module.exports = { createFightRoles, pickRoles, rangePlan, fightRoles, configure,
  LONG_RANGE_METERS, HEAVY_MAX_RANGE_METERS, HEAVY_RANK, HOLD_RELEASE_MS, PROP_TOGGLE_MS };
