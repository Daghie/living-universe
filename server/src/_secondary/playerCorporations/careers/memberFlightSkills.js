"use strict";

// The skills a combat op hull flies with on grid: its member's own trained
// levels, as the skill map eve.js reads for the hull's passive stats (shield,
// armor, capacitor, speed, lock range), its weapons and its remote repairs
// (entity.skillMap). The hull's profile is authored at all-V so the engine
// accepts the fit; this is what actually flies. Mining hulls are not touched:
// luFleetCore's mining yield ignores entity.skillMap (docs/how-it-works.md).
//
// deps: {
//   getMemberActor(characterID) -> { pilotSkills: [{ typeID, level }] } | null
//   buildSkillMap(pilotSkills) -> Map      (fittedShipProfile.buildSkillMap)
//   fitsOnGrid?(corporationID, shipTypeID, levels: Map) -> { ok } | null
//                                           (corpLadders; the safety guard)
//   now?() -> ms, recheckMs?, log?
// }
//
// apply(entity, { scene, characterID, corporationID, shipTypeID }) is cheap to
// call on every poll: it decides again only when a hull is new, when the
// corp's ladders changed (invalidate(corporationID)), or every recheckMs (60 s) per hull. The
// map is set when a hull spawns and changed only when the member's levels or
// the fit's verdict change; each change refreshes the hull's derived state once
// (scene.refreshShipEntityDerivedState, which keeps shield and armor as the
// fractions they were, so a hull spawns at full and does not jump). A member
// whose own skills do not online the step's whole fit (eve.js does not re-check
// an NPC's CPU and power grid after it spawns) gets the skills the hull was
// authored with back, logged once per member and hull until it passes again.
const RECHECK_MS = 60_000;
const FORGET_AFTER_MS = 10 * 60_000;

// A member's trained levels as a Map typeID -> level (1-5), from its actor's
// pilotSkills; the highest level wins when a skill is listed twice.
function memberLevels(actor) {
  const levels = new Map();
  for (const entry of actor && Array.isArray(actor.pilotSkills) ? actor.pilotSkills : []) {
    const typeID = Math.trunc(Number(entry && entry.typeID) || 0);
    const level = Math.max(0, Math.min(5, Math.trunc(Number(entry && entry.level) || 0)));
    if (typeID > 0 && level > 0) levels.set(typeID, Math.max(levels.get(typeID) || 0, level));
  }
  return levels;
}

function createMemberFlightSkills(deps = {}) {
  const getMemberActor = typeof deps.getMemberActor === "function" ? deps.getMemberActor : () => null;
  const buildSkillMap = typeof deps.buildSkillMap === "function" ? deps.buildSkillMap : null;
  const fitsOnGrid = typeof deps.fitsOnGrid === "function" ? deps.fitsOnGrid : null;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const recheckMs = Number(deps.recheckMs) > 0 ? Number(deps.recheckMs) : RECHECK_MS;
  const log = deps.log || null;
  // entity -> { authored, nextCheckAtMs, corporationID, generation, corpGeneration, onMember }
  const states = new WeakMap();
  // characterID -> { signature, map, seenAtMs }: one map per set of levels.
  const maps = new Map();
  // "characterID:shipTypeID" -> ms it was logged
  const warned = new Map();
  // invalidate() with no corp bumps generation (every hull decides again);
  // invalidate(corporationID) bumps only that corp's entry.
  let generation = 0;
  const corpGenerations = new Map();

  const corpOf = (value) => Math.trunc(Number(value)) || 0;
  const corpGenerationOf = (corporationID) => corpGenerations.get(corporationID) || 0;

  function prune(nowMs) {
    for (const [key, entry] of maps) if (nowMs - entry.seenAtMs > FORGET_AFTER_MS) maps.delete(key);
    for (const [key, at] of warned) if (nowMs - at > FORGET_AFTER_MS) warned.delete(key);
  }

  // The member's skill map for a hull, or null for "keep the authored one":
  // unknown skills, or its own skills do not online the step's fit.
  function skillMapFor({ characterID, corporationID, shipTypeID } = {}) {
    if (!buildSkillMap) return null;
    const nowMs = now();
    const actor = getMemberActor(characterID);
    if (!actor || !Array.isArray(actor.pilotSkills)) return null;
    const levels = memberLevels(actor);
    if (levels.size === 0) return null;
    const warnKey = `${characterID}:${shipTypeID}`;
    const verdict = fitsOnGrid ? fitsOnGrid(corporationID, shipTypeID, levels) : null;
    if (verdict && verdict.ok === false) {
      if (!warned.has(warnKey) && log) {
        log.warn(`[MemberFlightSkills] member ${characterID} flies hull ${shipTypeID} on its authored skills: its own skills do not online the fit (${verdict.reason || "unknown"})`);
      }
      warned.set(warnKey, nowMs);
      return null;
    }
    warned.delete(warnKey);
    const signature = [...levels].sort((a, b) => a[0] - b[0]).map(([typeID, level]) => `${typeID}=${level}`).join(",");
    const cached = maps.get(characterID);
    if (cached && cached.signature === signature) {
      cached.seenAtMs = nowMs;
      return cached.map;
    }
    const map = buildSkillMap([...levels].map(([typeID, level]) => ({ typeID, level })));
    maps.set(characterID, { signature, map, seenAtMs: nowMs });
    return map;
  }

  function refresh(scene, entity) {
    if (!scene || typeof scene.refreshShipEntityDerivedState !== "function") return;
    try {
      scene.refreshShipEntityDerivedState(entity, { broadcast: true });
    } catch (error) {
      if (log) log.warn(`[MemberFlightSkills] derived state refresh failed for ${entity.itemID}: ${error.message}`);
    }
  }

  // Puts the member's skills on a hull entity (or gives back the authored ones);
  // true when the hull flies on the member's.
  function apply(entity, request = {}) {
    if (!entity) return false;
    const nowMs = now();
    let state = states.get(entity);
    if (state && state.generation === generation && state.corpGeneration === corpGenerationOf(state.corporationID) && nowMs < state.nextCheckAtMs) return state.onMember;
    if (!state) {
      state = { authored: entity.skillMap, nextCheckAtMs: 0, corporationID: 0, generation, corpGeneration: 0, onMember: false };
      states.set(entity, state);
    }
    state.nextCheckAtMs = nowMs + recheckMs;
    state.corporationID = corpOf(request.corporationID);
    state.generation = generation;
    state.corpGeneration = corpGenerationOf(state.corporationID);
    prune(nowMs);
    const map = skillMapFor(request);
    state.onMember = Boolean(map);
    const target = map || state.authored;
    if (entity.skillMap !== target) {
      entity.skillMap = target;
      refresh(request.scene, entity);
    }
    return state.onMember;
  }

  // A corp's ladders changed (a plan or fit edit): that corp's hulls decide
  // again on their next poll. With no corp, every hull does.
  function invalidate(corporationID) {
    if (corporationID === undefined || corporationID === null) {
      generation += 1;
      return;
    }
    const corpID = corpOf(corporationID);
    corpGenerations.set(corpID, corpGenerationOf(corpID) + 1);
  }

  return Object.freeze({ apply, invalidate, skillMapFor });
}

module.exports = { createMemberFlightSkills, memberLevels, RECHECK_MS };
