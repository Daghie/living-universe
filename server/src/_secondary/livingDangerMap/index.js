"use strict";

// Danger map (owner Idea 10, Q3/Q4, 29 Oct 2026): every LU faction keeps the systems where one of
// its ships was attacked (by a player or by an LU pirate) as RED for 30 minutes after the last
// attack. Haulers route around red systems, miners pick other sites, and a faction whose every
// allowed mining system stays red for 2 h mines the least-recently-attacked one aligned.
//
// Memory only (lost at restart = fine, Perf Rule 3). The one feed is onAttack(), which LU Combat
// Pilot Logic calls once per attack report. Reds expire lazily on read plus one sweep per minute.
// A system turning red bumps only its own version, so a route cache entry stays valid until a
// system on it turns red; refreshing a red just moves redUntil.
//
// Blocked systems (b26, owner 16 Nov: AI traffic avoids Incursion systems) are red for EVERY
// faction while their source says so, with three differences from an attack red: no "no other way
// = go anyway" (planRoute answers blocked and the caller waits), never a mining pick (not even the
// all-red fallback), and they end only when the source drops them. The source is injected
// (d.blocked = { has(id), version(), ids() }, _secondary/livingIncursionAvoid); one Set lookup per
// check, and its version is part of every route dependency.

const RED_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
const ALL_RED_MINE_MS = 2 * 60 * 60_000;
const SEARCH_WINDOW_MS = 1_000;
const MAX_SEARCHES_PER_WINDOW = 50;
const MAX_SITE_CANDIDATES = 50;
const RED_TURN_LOG_LIMIT_PER_HOUR = 200;
// A trip or mining order refused by a blocked system asks again after this (owner 3A: wait docked
// and re-check every few minutes); a change of the blocked set re-checks at once through the version.
const BLOCKED_RECHECK_MS = 5 * 60_000;

function id(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Gate-jump distances from one home system to every system: ONE breadth-first pass per home
// (index-pointer queue), cached per home and bounded by the number of homes. Read-only for callers;
// adds nothing to marketTopology's pair cache. Used for the nearest-home ordering of mining orders.
function createDistanceIndex({ neighbors, maxHomes = 64 } = {}) {
  const byHome = new Map();
  const stats = { searches: 0 };
  function distancesFrom(homeSystemID) {
    const home = id(homeSystemID);
    if (!home || typeof neighbors !== "function") return null;
    const cached = byHome.get(home);
    if (cached) return cached;
    stats.searches += 1;
    const distance = new Map([[home, 0]]);
    const queue = [home];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor];
      const next = distance.get(current) + 1;
      for (const neighbor of neighbors(current) || []) {
        if (distance.has(neighbor)) continue;
        distance.set(neighbor, next);
        queue.push(neighbor);
      }
    }
    if (byHome.size >= maxHomes) byHome.delete(byHome.keys().next().value);
    byHome.set(home, distance);
    return distance;
  }
  // The injected jumpCount(from, to): undefined when unknown.
  function jumpCount(from, to) {
    const distances = distancesFrom(from);
    return distances ? distances.get(id(to)) : undefined;
  }
  return { distancesFrom, jumpCount, stats, size: () => byHome.size };
}

function createDangerMap(d = {}) {
  const now = typeof d.now === "function" ? d.now : Date.now;
  const logState = typeof d.log === "function" ? d.log : () => false;
  const isPlayerSystem = typeof d.isPlayerSystem === "function" ? d.isPlayerSystem : () => false;
  const redMs = Number(d.redMs) > 0 ? Number(d.redMs) : RED_MS;
  const allRedMineMs = Number(d.allRedMineMs) > 0 ? Number(d.allRedMineMs) : ALL_RED_MINE_MS;
  const maxSearches = Number(d.maxSearchesPerWindow) > 0 ? Number(d.maxSearchesPerWindow) : MAX_SEARCHES_PER_WINDOW;
  let blockedSource = validBlockedSource(d.blocked);
  const isBlocked = (systemID) => Boolean(blockedSource && blockedSource.has(systemID));
  const blockedVersion = () => (blockedSource ? Number(blockedSource.version()) || 0 : 0);
  // faction -> system -> { since, until, lastAttackMs }
  const reds = new Map();
  const versions = new Map();
  const turnLog = { windowStartMs: 0, turns: 0 };
  // blocked*: b26 Incursion answers (Monitor row): detours around a blocked system, trips refused
  // (wait), mining picks refused (wait), flights held at a gate (noteBlockedHold, per hold). Counted
  // per answer, so a cached answer counts once.
  const counters = { redTurns: 0, attacks: 0, searches: 0, searchesCapped: 0, expired: 0,
    blockedDetours: 0, blockedRefusals: 0, blockedMineWaits: 0, blockedHolds: 0 };
  let lastSweepMs = 0;
  let searchWindowStartMs = -Infinity;
  let searchesInWindow = 0;

  const versionKey = (factionID, systemID) => `${factionID}:${systemID}`;

  function sweep(nowMs, force = false) {
    if (!force && nowMs - lastSweepMs < SWEEP_MS) return;
    lastSweepMs = nowMs;
    for (const [factionID, bySystem] of reds) {
      for (const [systemID, row] of bySystem) {
        if (row.until <= nowMs) {
          bySystem.delete(systemID);
          counters.expired += 1;
        }
      }
      if (!bySystem.size) reds.delete(factionID);
    }
  }

  function row(factionID, systemID, nowMs) {
    const bySystem = reds.get(factionID);
    const found = bySystem && bySystem.get(systemID);
    if (!found) return null;
    if (found.until <= nowMs) {
      bySystem.delete(systemID);
      counters.expired += 1;
      if (!bySystem.size) reds.delete(factionID);
      return null;
    }
    return found;
  }

  function isRed(factionID, systemID, nowMs = now()) {
    return isBlocked(id(systemID)) || Boolean(row(id(factionID), id(systemID), nowMs));
  }

  function version(factionID, systemID) {
    return versions.get(versionKey(id(factionID), id(systemID))) || 0;
  }

  function redUntil(factionID, systemID, nowMs = now()) {
    const found = row(id(factionID), id(systemID), nowMs);
    return found ? found.until : 0;
  }

  function lastAttackMs(factionID, systemID, nowMs = now()) {
    const found = row(id(factionID), id(systemID), nowMs);
    return found ? found.lastAttackMs : 0;
  }

  function redSystemIDs(factionID, nowMs = now()) {
    sweep(nowMs);
    const bySystem = reds.get(id(factionID));
    if (!bySystem) return [];
    const out = [];
    for (const [systemID, found] of bySystem) if (found.until > nowMs) out.push(systemID);
    return out;
  }

  // Cheap read for hot callers: no allocation, lazy expiry only through sweep.
  function hasReds(factionID, nowMs = now()) {
    if (blockedSource && blockedSource.size() > 0) return true;
    sweep(nowMs);
    const bySystem = reds.get(id(factionID));
    return Boolean(bySystem && bySystem.size);
  }

  function mayLogRedTurn(systemID, nowMs) {
    if (nowMs - turnLog.windowStartMs >= 3_600_000) {
      turnLog.windowStartMs = nowMs;
      turnLog.turns = 0;
    }
    turnLog.turns += 1;
    // Perf point 3: past ~200 red turns an hour only systems with a player in them are written.
    return turnLog.turns <= RED_TURN_LOG_LIMIT_PER_HOUR || isPlayerSystem(systemID);
  }

  // The one feed. evt = { factionID, systemID, attackerCharacterID|attackerFlightID, callID,
  // source: player|npc|virtual, atMs }. Returns true when the system turned red.
  function onAttack(evt = {}) {
    const factionID = id(evt.factionID);
    const systemID = id(evt.systemID);
    if (!factionID || !systemID) return false;
    const atMs = Number(evt.atMs) > 0 ? Number(evt.atMs) : now();
    counters.attacks += 1;
    sweep(atMs);
    let bySystem = reds.get(factionID);
    if (!bySystem) {
      bySystem = new Map();
      reds.set(factionID, bySystem);
    }
    const current = bySystem.get(systemID);
    if (current && current.until > atMs) {
      current.until = Math.max(current.until, atMs + redMs);
      current.lastAttackMs = Math.max(current.lastAttackMs, atMs);
      return false;
    }
    bySystem.set(systemID, { since: atMs, until: atMs + redMs, lastAttackMs: atMs });
    const key = versionKey(factionID, systemID);
    const turn = (versions.get(key) || 0) + 1;
    versions.set(key, turn);
    counters.redTurns += 1;
    if (mayLogRedTurn(systemID, atMs)) {
      logState({
        scope: "observed",
        flightID: `danger_${factionID}_${systemID}_${turn}`,
        systemID,
        from: "green",
        to: "red",
        reason: "dangerRed",
        extra: { faction: factionID, src: evt.source || "unknown" },
      });
    }
    return true;
  }

  // One BFS budget per window, shared by every caller (Perf point 2).
  function takeSearch(nowMs = now()) {
    if (nowMs - searchWindowStartMs >= SEARCH_WINDOW_MS || nowMs < searchWindowStartMs) {
      searchWindowStartMs = nowMs;
      searchesInWindow = 0;
    }
    if (searchesInWindow >= maxSearches) {
      counters.searchesCapped += 1;
      return false;
    }
    searchesInWindow += 1;
    counters.searches += 1;
    return true;
  }

  // The cache dependency of a route: the versions of the systems it passes through (endpoints are
  // always allowed, so they do not count) and, for a detour, the time the earliest avoided red ends.
  function dependencyFor(factionID, systemIDs, avoidedRedUntilMs = 0) {
    const interior = systemIDs.slice(1, -1).map(id);
    return {
      factionID: id(factionID),
      systems: interior,
      versions: interior.map((systemID) => version(factionID, systemID)),
      expiresAtMs: avoidedRedUntilMs > 0 ? avoidedRedUntilMs : Infinity,
      blockedVersion: blockedVersion(),
    };
  }

  function dependencyValid(dep, nowMs = now()) {
    if (!dep) return true;
    if (nowMs >= dep.expiresAtMs) return false;
    if ((dep.blockedVersion || 0) !== blockedVersion()) return false;
    for (let i = 0; i < dep.systems.length; i += 1) {
      if (version(dep.factionID, dep.systems[i]) !== dep.versions[i]) return false;
    }
    return true;
  }

  // Breadth-first path on the gate graph without the faction's red systems (origin and
  // destination always allowed). Returns the system list, or [] when no other way exists.
  function pathAvoidingRed({ factionID, from, to, neighbors, nowMs = now() }) {
    const source = id(from);
    const target = id(to);
    if (!source || !target || source === target || typeof neighbors !== "function") return [];
    const avoid = new Set(redSystemIDs(factionID, nowMs));
    // Blocked systems stay out of a detour; the endpoints are the caller's to refuse (planRoute).
    if (blockedSource) for (const systemID of blockedSource.ids()) avoid.add(systemID);
    avoid.delete(source);
    avoid.delete(target);
    const previous = new Map([[source, 0]]);
    const queue = [source];
    let cursor = 0;
    while (cursor < queue.length && !previous.has(target)) {
      const current = queue[cursor++];
      for (const next of neighbors(current) || []) {
        if (previous.has(next) || avoid.has(next)) continue;
        previous.set(next, current);
        queue.push(next);
        if (next === target) break;
      }
    }
    if (!previous.has(target)) return [];
    const out = [];
    for (let at = target; at; at = previous.get(at) || 0) {
      out.push(at);
      if (at === source) break;
    }
    return out.reverse();
  }

  // Plan one trip. `systemIDs` is the normal route. Returns
  //   { systemIDs, detoured, avoided: [red systems on the normal route], dependency, capped }
  // Over the BFS cap the normal route comes back with capped:true so the caller does not cache it
  // as a danger-aware answer and asks again at the next gate.
  //
  // blocked:true = do not fly this trip now (its destination is blocked, or a blocked system is on
  // the way and no allowed detour exists); the dependency expires after BLOCKED_RECHECK_MS or when
  // the blocked set changes. The origin may be blocked: a pilot inside leaves by its normal way out.
  // `exempt` (a help call or police run to a player, owner 2A) skips the blocked systems, not the reds.
  function blockedAnswer(faction, normal, avoided, nowMs) {
    counters.blockedRefusals += 1;
    const dependency = dependencyFor(faction, normal, nowMs + BLOCKED_RECHECK_MS);
    return { systemIDs: normal, detoured: false, avoided, dependency, capped: false, noAlternative: true, blocked: true };
  }

  function planRoute({ factionID, systemIDs, neighbors, accepts, exempt = false, nowMs = now() }) {
    const normal = Array.isArray(systemIDs) ? systemIDs : [];
    const faction = id(factionID);
    const checkBlocked = Boolean(blockedSource) && !exempt;
    if (checkBlocked && normal.length >= 2 && isBlocked(id(normal[normal.length - 1]))) {
      return blockedAnswer(faction, normal, [id(normal[normal.length - 1])], nowMs);
    }
    if (!faction || normal.length < 3) {
      return { systemIDs: normal, detoured: false, avoided: [], dependency: dependencyFor(faction, normal), capped: false };
    }
    const avoided = [];
    let blockedOnWay = false;
    for (let i = 1; i < normal.length - 1; i += 1) {
      const systemID = id(normal[i]);
      const blocked = checkBlocked && isBlocked(systemID);
      if (blocked || row(faction, systemID, nowMs)) avoided.push(normal[i]);
      if (blocked) blockedOnWay = true;
    }
    if (!avoided.length) {
      return { systemIDs: normal, detoured: false, avoided, dependency: dependencyFor(faction, normal), capped: false };
    }
    if (!takeSearch(nowMs)) {
      // 1.0.2 PL-07: over the cap a blocked (live Incursion) system on the way is never accepted: wait, re-check later.
      if (blockedOnWay) return blockedAnswer(faction, normal, avoided, nowMs);
      return { systemIDs: normal, detoured: false, avoided, dependency: null, capped: true };
    }
    const around = pathAvoidingRed({ factionID: faction, from: normal[0], to: normal[normal.length - 1], neighbors, nowMs });
    if (around.length < 2 || (typeof accepts === "function" && !accepts(around))) {
      // No other way: go anyway past attack reds; never through a blocked system (owner 3A: wait).
      if (blockedOnWay) return blockedAnswer(faction, normal, avoided, nowMs);
      return { systemIDs: normal, detoured: false, avoided, dependency: dependencyFor(faction, normal), capped: false, noAlternative: true };
    }
    // A blocked system has no redUntil (Infinity): the detour then lives until a red on it or the
    // blocked set changes.
    const earliest = Math.min(...avoided.map((systemID) => redUntil(faction, systemID, nowMs) || Infinity));
    if (blockedOnWay) counters.blockedDetours += 1;
    return {
      systemIDs: around,
      detoured: true,
      avoided,
      dependency: dependencyFor(faction, around, Number.isFinite(earliest) ? earliest : 0),
      capped: false,
    };
  }

  // ── Miners ────────────────────────────────────────────────────────────────
  // The moment every allowed system was red at once: the latest red-span start among them. A system
  // that turned green and red again has a new span, so this resets when any of them turns green.
  function allRedSince(factionID, systemIDs, nowMs = now()) {
    const faction = id(factionID);
    let since = 0;
    for (const systemID of systemIDs) {
      const found = row(faction, id(systemID), nowMs);
      if (!found) return 0;
      since = Math.max(since, found.since);
    }
    return systemIDs.length ? since : 0;
  }

  // Pick a system for a mining order. `candidates` are the legal systems in the caller's own order
  // (nearest home first, as the existing site index returns them); at most MAX_SITE_CANDIDATES are
  // looked at. Result:
  //   { mode: "go", systemID }            first green candidate (the order's own when it is green)
  //   { mode: "wait", untilMs }           every candidate red: wait docked until the next expiry
  //   { mode: "allRedMine", systemID }    all red for 2 h: least-recently-attacked, mine aligned
  function pickMiningSystem({ factionID, candidates, nowMs = now() }) {
    const faction = id(factionID);
    const offered = (Array.isArray(candidates) ? candidates : []).slice(0, MAX_SITE_CANDIDATES).map(id).filter(Boolean);
    if (!faction || !offered.length) return { mode: "none" };
    // Blocked systems are never a pick, not even the all-red fallback. Only blocked ones = wait.
    const list = blockedSource ? offered.filter((systemID) => !isBlocked(systemID)) : offered;
    if (!list.length) {
      counters.blockedMineWaits += 1;
      return { mode: "wait", untilMs: nowMs + BLOCKED_RECHECK_MS, sinceMs: 0, blocked: true };
    }
    let soonest = Infinity;
    for (const systemID of list) {
      const found = row(faction, systemID, nowMs);
      if (!found) return { mode: "go", systemID };
      soonest = Math.min(soonest, found.until);
    }
    const since = allRedSince(faction, list, nowMs);
    if (since > 0 && nowMs - since >= allRedMineMs) {
      let pick = list[0];
      let oldest = Infinity;
      for (const systemID of list) {
        const found = row(faction, systemID, nowMs);
        if (found && found.lastAttackMs < oldest) {
          oldest = found.lastAttackMs;
          pick = systemID;
        }
      }
      return { mode: "allRedMine", systemID: pick, sinceMs: since };
    }
    // Wake at the next expiry, or when the all-red cap is reached if that comes first.
    const capAt = since > 0 ? since + allRedMineMs : Infinity;
    return { mode: "wait", untilMs: Math.max(Math.min(soonest, capAt), nowMs + SWEEP_MS), sinceMs: since };
  }

  function stats() {
    let red = 0;
    for (const bySystem of reds.values()) red += bySystem.size;
    return { ...counters, redSystems: red, factions: reds.size, versionRows: versions.size,
      blockedSystems: blockedSource ? blockedSource.size() : 0 };
  }

  // The one place a blocked source is attached (livingIncursionAvoid server.js); null detaches.
  function setBlockedSource(source) {
    blockedSource = validBlockedSource(source);
    return Boolean(blockedSource);
  }

  return {
    onAttack, isRed, isBlocked: (systemID) => isBlocked(id(systemID)),
    blockedCount: () => (blockedSource ? blockedSource.size() : 0), redUntil, lastAttackMs, version, redSystemIDs, hasReds, sweep,
    takeSearch, dependencyFor, dependencyValid, pathAvoidingRed, planRoute,
    allRedSince, pickMiningSystem, stats, setBlockedSource,
    noteBlockedHold: () => { counters.blockedHolds += 1; },
    _reds: reds,
  };
}

function validBlockedSource(source) {
  return source && typeof source.has === "function" && typeof source.version === "function" &&
    typeof source.ids === "function" && typeof source.size === "function" ? source : null;
}

let sharedMap = null;

// World time: the LU sim clock (livingSimClock.simNow) when the tree has it, so a clock-advanced test
// world and a warp move the red timers with everything else; wall clock otherwise. Resolved once.
let simNow = null;
function worldNow() {
  if (simNow === null) {
    try {
      simNow = require("../../modApi").livingSimClock.simNow;
    } catch (error) {
      if (!error || error.code !== "MODULE_NOT_FOUND") throw error;
      simNow = () => Date.now();
    }
  }
  return simNow();
}
let feedWired = false;

// The ONE wiring point of the feed (server.js calls it): `subscribe` is LU Combat Pilot Logic's
// calls.onAttack.subscribe, handed in so this module imports no combat file.
function wireFeed(subscribe) {
  if (feedWired || typeof subscribe !== "function") return false;
  feedWired = true;
  subscribe((event) => shared().onAttack(event));
  return true;
}

// The map the planner and the mining authority read. Built lazily so the logger and clock are the
// live ones; tests build their own with createDangerMap or replace this one.
function shared() {
  if (!sharedMap) {
    const path = require("path");
    sharedMap = createDangerMap({
      now: worldNow,
      log: (fields) => require(path.join(__dirname, "../livingPilotLog/livingPilotLog")).logPilotState(fields),
    });
  }
  return sharedMap;
}

function setSharedForTests(map) {
  sharedMap = map || null;
  feedWired = false;
}

// The feed LU Combat Pilot Logic calls once per attack report (players, physical LU pirates, virtual
// encounter results): onAttack({ factionID, systemID, attackerCharacterID|attackerFlightID, callID, source, atMs }).
function onAttack(evt) {
  return shared().onAttack(evt);
}

module.exports = {
  wireFeed, createDangerMap, createDistanceIndex, shared, setSharedForTests, onAttack,
  RED_MS, SWEEP_MS, ALL_RED_MINE_MS, MAX_SEARCHES_PER_WINDOW, MAX_SITE_CANDIDATES, RED_TURN_LOG_LIMIT_PER_HOUR,
  BLOCKED_RECHECK_MS,
};
