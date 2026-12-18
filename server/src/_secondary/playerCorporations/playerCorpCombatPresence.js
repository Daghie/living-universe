"use strict";

// b34 corp combat in view, slice 1: a corp member who is ratting (or flying a
// combat mission window) is drawn as a real hull at a combat site while a
// player is in the system its window is in.
//
// Nothing here is the window. A window settles after it ran (playerCorpSimulation
// settleDue), so the system shown is predicted: the system of the member's last
// closed ratting window. Bounty, loot, loss, ammo, tax and the mission stay the
// virtual window result and are never written here: the hull is a picture. A
// restart, a leave or a return only redraws it (one hull per member). A hull
// destroyed on grid (a wreck where it flew, as op hulls) is not drawn again in
// that window and is reported through onHullLost: the simulation marks the
// killed window lost, and its own settle books the loss once (73c). Removed
// without a wreck: nothing is reported.
//
// Shape follows playerCorpHaulPresence / playerCorpIdlePresence: a poll that
// costs a Map lookup per pilot while nobody watches, the physical budget, a
// retry wait. The pilot list is read once per REFRESH_MS.

const { wreckOf } = require("./salvage/memberWrecks");

const POLL_MS = 5 * 1000;
const REFRESH_MS = 60 * 1000;
const RETRY_MS = 10 * 1000;
const MAX_HULLS = 25;
const OPERATOR_KIND = "player_corp_combat_view";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// deps: listRatters() -> [{ characterID, corporationID, name, shipTypeID, systemID, serial, mission? }],
//   drawnElsewhere(characterID) -> bool (another presence draws the member),
//   stillRatting(characterID) -> bool (row not held, on an op or pending),
//   getScene(systemID) -> { sessions: Map } | null (never loads one),
//   siteFor(systemID, characterID) -> { position, kind } | null,
//   hulls: { spawn(request) -> entityID|0, warpOff(entityID), remove(systemID, entityID), exists(systemID, entityID) },
//   enabled(), now(), maxHulls, physicalBudget { reserve, release }?, setRepeating?, clearRepeating?, log?
function createCombatPresence(deps = {}) {
  for (const name of ["listRatters", "stillRatting", "getScene", "siteFor", "hulls"]) {
    if (!deps[name]) throw new TypeError(`createCombatPresence requires ${name}`);
  }
  const { listRatters, stillRatting, getScene, siteFor, hulls } = deps;
  const enabledFn = typeof deps.enabled === "function" ? deps.enabled : () => true;
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const maxHulls = Math.max(1, toPositiveInt(deps.maxHulls, MAX_HULLS));
  const budget = deps.physicalBudget || null;
  const setRepeating = deps.setRepeating || ((fn, ms) => {
    const handle = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("playerCorp.playerCorpCombatPresence", fn), ms);
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  });
  const clearRepeating = deps.clearRepeating || ((handle) => clearInterval(handle));
  const log = deps.log || null;
  // (characterID) -> whether another presence (idle mining, haul) draws the member now: one hull per member.
  const drawnElsewhere = typeof deps.drawnElsewhere === "function" ? deps.drawnElsewhere : () => false;
  // (characterID, systemID) -> sheltering from danger in THAT system right
  // now (playerCorpDanger): its hull is not drawn again there until the hold
  // lifts, and its disappearance is a hold, not a lost window. In any other
  // system the member is a normal picture (hidden only where it fled from).
  const held = typeof deps.held === "function" ? deps.held : () => false;
  // (systemID): the danger watch (playerCorpDanger.pollSystem) for the systems
  // this presence draws, run in this same 5 s poll (no timer of its own).
  const dangerPoll = typeof deps.dangerPoll === "function" ? deps.dangerPoll : null;
  // ({ characterID, corporationID, systemID, serial, shipTypeID, entityID,
  //    scene, wreck }) -> void: the drawn hull was destroyed on grid (73c). The
  // simulation marks the next window lost and its own settle books the one
  // loss; this poll only reports it, once per hull, and never throws.
  const onHullLost = typeof deps.onHullLost === "function" ? deps.onHullLost : null;

  // characterID -> { entityID, systemID, serial, shipTypeID, corporationID, reservationID, leaving }
  const live = new Map();
  // `${characterID}:${systemID}:${serial}`: hulls lost on grid (not drawn again in that window).
  const lostWindows = new Set();
  // `${characterID}:${systemID}` -> next try (ms) after a refused spawn.
  const retryAt = new Map();
  let candidates = [];
  let refreshedAtMs = -Infinity;
  let handle = null;
  let reservationSerial = 0;

  function observed(systemID) {
    const scene = getScene(systemID);
    return Boolean(scene && scene.sessions instanceof Map && scene.sessions.size > 0);
  }

  function release(entry) {
    if (budget && entry.reservationID && typeof budget.release === "function") {
      try { budget.release(entry.reservationID); } catch (_) { /* the budget expires its own */ }
    }
  }

  function drop(characterID) {
    const entry = live.get(characterID);
    if (!entry) return;
    live.delete(characterID);
    try {
      hulls.remove(entry.systemID, entry.entityID);
    } catch (error) {
      if (log) log.warn(`[CombatPresence] remove ${entry.entityID} failed: ${error.message}`);
    }
    release(entry);
  }

  function refresh(nowMs) {
    if (nowMs - refreshedAtMs < REFRESH_MS) return;
    refreshedAtMs = nowMs;
    const seen = new Set();
    const found = [];
    for (const entry of listRatters() || []) {
      const characterID = toPositiveInt(entry && entry.characterID, 0);
      // A combat mission window is flown at the agent's site, not at this system's anomaly: not drawn.
      if (entry && entry.mission) continue;
      if (!characterID || seen.has(characterID) || !toPositiveInt(entry.systemID, 0) || !toPositiveInt(entry.shipTypeID, 0)) continue;
      seen.add(characterID);
      found.push({ ...entry, characterID });
    }
    candidates = found;
  }

  function spawn(entry, nowMs) {
    const retryKey = `${entry.characterID}:${entry.systemID}`;
    if (lostWindows.has(`${retryKey}:${entry.serial}`)) return;
    if ((retryAt.get(retryKey) || 0) > nowMs) return;
    if (live.size >= maxHulls) return;
    if (drawnElsewhere(entry.characterID)) return;
    const site = siteFor(entry.systemID, entry.characterID);
    if (!site || !site.position) return;
    let reservationID = null;
    if (budget) {
      reservationID = `${OPERATOR_KIND}:${entry.characterID}:${(reservationSerial += 1)}`;
      const reserved = budget.reserve({
        reservationID, ownerKind: OPERATOR_KIND, ownerID: String(entry.characterID), systemID: entry.systemID, shipCount: 1, nowMs,
      });
      if (!reserved || reserved.success !== true) {
        retryAt.set(retryKey, nowMs + RETRY_MS);
        return;
      }
    }
    const entityID = toPositiveInt(hulls.spawn({
      systemID: entry.systemID,
      scene: getScene(entry.systemID),
      characterID: entry.characterID,
      corporationID: toPositiveInt(entry.corporationID, 0),
      hullTypeID: toPositiveInt(entry.shipTypeID, 0),
      name: entry.name || String(entry.characterID),
      key: String(entry.characterID),
      position: site.position,
      siteKind: site.kind || null,
    }), 0);
    if (!entityID) {
      retryAt.set(retryKey, nowMs + RETRY_MS);
      if (reservationID && budget && typeof budget.release === "function") budget.release(reservationID);
      return;
    }
    retryAt.delete(retryKey);
    live.set(entry.characterID, { entityID, systemID: entry.systemID, serial: entry.serial, reservationID, leaving: false,
      shipTypeID: toPositiveInt(entry.shipTypeID, 0), corporationID: toPositiveInt(entry.corporationID, 0) });
  }

  // The hull leaves because danger warned it (playerCorpDanger): warp it off
  // and stop tracking it. That is a shelter, not a lost window, so it is drawn
  // again if the member still rats in a watched system after the hold lifts.
  function shelter(characterID) {
    const id = toPositiveInt(characterID, 0);
    const entry = live.get(id);
    if (!entry) return false;
    live.delete(id);
    try { hulls.warpOff(entry.entityID); } catch (error) { if (log) log.warn(`[CombatPresence] warpOff ${entry.entityID} failed: ${error.message}`); }
    if (budget && entry.reservationID && typeof budget.release === "function") {
      try { budget.release(entry.reservationID); } catch (_) { /* the budget expires its own */ }
    }
    return true;
  }

  // The one report of a lost hull: a wreck of that entity was seen (op rule).
  function reportLost(characterID, entry) {
    let scene = null;
    try { scene = getScene(entry.systemID); } catch (_) { scene = null; }
    const wreck = wreckOf(scene, entry.entityID);
    if (!wreck) return;
    try {
      onHullLost({ characterID, corporationID: entry.corporationID, systemID: entry.systemID,
        serial: entry.serial, shipTypeID: entry.shipTypeID, entityID: entry.entityID, scene, wreck });
    } catch (error) {
      if (log) log.warn(`[CombatPresence] lost hull ${entry.entityID} not reported: ${error.message}`);
    }
  }

  function poll() {
    const nowMs = now();
    if (!enabledFn()) {
      for (const characterID of [...live.keys()]) drop(characterID);
      return;
    }
    refresh(nowMs);
    const wanted = new Map(); // characterID -> candidate in a watched system, still ratting
    for (const entry of candidates) {
      if (!observed(entry.systemID) || !stillRatting(entry.characterID)) continue;
      wanted.set(entry.characterID, entry);
    }
    // The danger watch of every system this presence draws: a shot or a lock
    // asks the hull to leave here, before the hull loops below.
    if (dangerPoll) {
      const watching = new Set();
      for (const entry of live.values()) watching.add(entry.systemID);
      for (const entry of wanted.values()) watching.add(entry.systemID);
      for (const systemID of watching) { try { dangerPoll(systemID); } catch (_) { /* the poll's own checks */ } }
    }
    for (const [characterID, entry] of [...live]) {
      const want = wanted.get(characterID);
      if (held(characterID, entry.systemID)) {
        shelter(characterID);
        continue;
      }
      if (!observed(entry.systemID) || !stillRatting(characterID)) {
        drop(characterID);
        continue;
      }
      let present = true;
      try { present = hulls.exists(entry.systemID, entry.entityID); } catch (_) { present = false; }
      // The member flies the hull across a re-presentation too.
      if (present && typeof hulls.keepPilot === "function") hulls.keepPilot(entry.systemID, entry.entityID, characterID);
      if (!present) {
        // Destroyed (or gone) on grid: not drawn again in this window. A wreck
        // where it flew means it was killed: report it so the simulation's own
        // window settle books the one loss (73c). Without a wreck, nothing.
        lostWindows.add(`${characterID}:${entry.systemID}:${entry.serial}`);
        live.delete(characterID);
        release(entry);
        if (onHullLost) reportLost(characterID, entry);
        continue;
      }
      if (!want || want.systemID !== entry.systemID) {
        // The window moved on while somebody watches: leaves as a ship leaves.
        if (!entry.leaving) {
          entry.leaving = true;
          try { hulls.warpOff(entry.entityID); } catch (error) { if (log) log.warn(`[CombatPresence] warpOff ${entry.entityID} failed: ${error.message}`); }
        } else {
          drop(characterID);
        }
      }
    }
    for (const [characterID, entry] of wanted) {
      if (live.has(characterID) || held(characterID, entry.systemID)) continue;
      spawn(entry, nowMs);
    }
    if (lostWindows.size > 500) lostWindows.clear();
    if (retryAt.size > 500) retryAt.clear();
  }

  function start() {
    if (handle) return;
    handle = setRepeating(poll, POLL_MS);
  }

  function stop() {
    if (handle) clearRepeating(handle);
    handle = null;
    for (const characterID of [...live.keys()]) drop(characterID);
  }

  return Object.freeze({
    isLive: (characterID) => live.has(toPositiveInt(characterID, 0)),
    liveCount: () => live.size,
    shelter,
    poll,
    start,
    stop,
  });
}

module.exports = { MAX_HULLS, OPERATOR_KIND, POLL_MS, REFRESH_MS, RETRY_MS, createCombatPresence };
