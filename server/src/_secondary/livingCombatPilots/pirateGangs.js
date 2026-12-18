"use strict";

// C3 - pirate gangs (design sec 4, combat-w4): who points, who holds back, how far a camp chase may go. Memory only.
//
//   assignCamp(campID, { systemID, hulls, target })  on an engage (a player landed on the camp's grid): the tackler is the
//        fastest locker vs THIS target among the gang's tackle-fit hulls; the reserve tackler is the fastest of the other
//        tackle-fit hulls (it never points or shoots while the camp holds, and follows the prey first); everyone else shoots.
//   roleOf(entityID)      'tackler' | 'reserve' | 'shooter' | null
//   hullLost(campID, id)  a dead tackler is replaced by the reserve (then the next tackle-fit hull); a lost reserve is re-picked
//   chaseVerdict(...)     camp chase limits: 3 jumps, inside the faction's own pirate area, never highsec
//   endCamp(campID)       drops everything of the camp
//
// Pure over injected providers (isHighsec(systemID), inArea(systemID)); a camp record is never a field on a saved flight/actor.

const CHASE_JUMP_LIMIT = 3;
const HUNT_JUMP_LIMIT = 6;   // a stalking hunt (pirateHuntCoordinator / huntTravel) keeps its own limit
const MAX_CAMPS = 64;     // the world camp limit is 6; the cap only guards a leak

const num = (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f);

// TQ lock time (seconds): 40000 / (scan resolution x asinh(target signature radius)^2).
function lockTimeSeconds(scanRes, signatureRadius) {
  const sig = Math.max(0, num(signatureRadius));
  const denominator = num(scanRes) * Math.asinh(sig) ** 2;
  return denominator > 0 ? 40000 / denominator : Infinity;
}

// Today's order (fightRoles.pickRoles): lighter first, then faster, then the first in the list.
const todaysOrder = (a, b) => num(a.mass) - num(b.mass) || num(b.speed) - num(a.speed) || num(a.index) - num(b.index);

function pickTackler(candidates, target) {
  const sig = num(target && target.signature, 35);
  return candidates.map(h => ({ h, lock: lockTimeSeconds(h.scanRes, sig) }))
    .sort((a, b) => (a.lock === b.lock ? todaysOrder(a.h, b.h) : a.lock - b.lock))[0]?.h || null;
}

function pickReserve(candidates) {
  return [...candidates].sort((a, b) => num(b.speed) - num(a.speed) || todaysOrder(a, b))[0] || null;
}

// Belt camps (owner 31 Oct 18:01): the belts where LU miners worked in the last 30 min, read from the miners' EXISTING saved
// mining manifests ({ systemID, beltID, startedAtMs, completedAtMs, depositedAtMs }) plus whoever is on duty right now. No tracking
// of its own. flights = the flights indexed in the system; isOnDuty(flight) says a miner is working at this moment.
const WORKED_WINDOW_MS = 30 * 60_000;
// A miner ON DUTY counts by the belt it works - dutyBelt(flight) (its belt reservation, else the duty route's anchor), which a
// miner without a manifest belt still has; a miner that finished counts by its manifest.
function recentlyWorkedBelts(flights, nowMs, { systemID, isOnDuty = () => false, dutyBelt = () => 0, windowMs = WORKED_WINDOW_MS } = {}) {
  const belts = new Set();
  for (const flight of flights || []) {
    if (!flight || flight.family !== "miner") continue;
    if (isOnDuty(flight)) {
      const working = Math.trunc(Number(dutyBelt(flight))) || 0;
      if (working > 0) belts.add(working);
    }
    const manifest = flight.miningManifest;
    const beltID = Math.trunc(Number(manifest && manifest.beltID)) || 0;
    if (!beltID || Number(manifest.systemID) !== Number(systemID)) continue;
    const latest = Math.max(num(manifest.startedAtMs), num(manifest.completedAtMs), num(manifest.depositedAtMs));
    if ((latest > 0 && nowMs - latest <= windowMs) || (isOnDuty(flight) && !belts.has(beltID) && !dutyBelt(flight))) belts.add(beltID);
  }
  return [...belts];
}

// Where LU miners worked lately, in memory only (owner 31 Oct: a miner that worked a belt 20 min ago and has since LEFT still marks it).
// note() is called at the EXISTING mining events (duty start / duty end / virtualise), never per tick; recent() prunes entries older than
// the window on read; the map is capped. Nothing is saved: after a restart it refills from the saved manifests and the miners at work.
const MAX_WORKED = 2048;
function createWorkedBelts({ cap = MAX_WORKED, windowMs = WORKED_WINDOW_MS } = {}) {
  const at = new Map();              // beltID -> { systemID, atMs }
  function note(beltID, systemID, atMs) {
    const id = Math.trunc(Number(beltID)) || 0;
    if (id <= 0) return;
    at.delete(id);                   // re-insert: Map order = oldest first
    at.set(id, { systemID: Number(systemID) || 0, atMs: num(atMs) });
    if (at.size > cap) at.delete(at.keys().next().value);
  }
  function recent(systemID, nowMs) {
    const out = [];
    for (const [id, row] of at) {
      if (nowMs - row.atMs > windowMs) { at.delete(id); continue; }
      if (row.systemID === Number(systemID)) out.push(id);
    }
    return out;
  }
  // Called from inside the ore settle / duty paths, so it must NEVER throw (an exception there would abort an ore credit):
  // everything is guarded, `siteOf(flight)` is the caller's route lookup and may throw or return null.
  function noteFlight(flight, manifest, nowMs, siteOf) {
    try {
      if (!flight || flight.family !== "miner") return;
      const posInt = v => Math.max(0, Math.trunc(Number(v)) || 0);
      let site = null;
      try { site = typeof siteOf === "function" ? siteOf(flight) : null; } catch (_lookup) { site = null; }
      const beltID = posInt(manifest && manifest.beltID) || posInt(flight.miningBeltReservation && flight.miningBeltReservation.beltID) ||
        posInt(site && site.dutyAnchorID);
      if (beltID > 0) note(beltID, posInt(manifest && manifest.systemID) || posInt(site && site.systemID) || posInt(flight.currentSystemID), nowMs);
    } catch (_error) { /* a note that fails is only a missed belt hint */ }
  }
  return { note, noteFlight, recent, size: () => at.size, clear: () => at.clear() };
}

function createPirateGangs(d = {}) {
  const camps = new Map();         // campID -> { systemID, targetID, hulls: Map(entityID -> info), tacklerID, reserveID }
  const index = new Map();         // entityID -> campID
  const chases = new Map();        // flightID -> start ms: camp chases only (a stalking hunt is not here)
  const counters = { assign: 0 };

  function setRoles(c, campID) {
    const fit = [...c.hulls.values()].filter(h => h.tackleFit);
    const tackler = pickTackler(fit, c.target);
    const reserve = tackler ? pickReserve(fit.filter(h => h !== tackler)) : null;
    c.tacklerID = tackler ? tackler.entityID : 0;
    c.reserveID = reserve ? reserve.entityID : 0;
    void campID;
  }

  function drop(campID) {
    const c = camps.get(campID);
    if (!c) return;
    for (const id of c.hulls.keys()) if (index.get(id) === campID) index.delete(id);
    camps.delete(campID);
  }

  function assignCamp(campID, { systemID = 0, hulls = [], target = null } = {}) {
    const targetID = num(target && target.id);
    let c = camps.get(campID);
    const same = c && targetID !== 0 && c.targetID === targetID && c.hulls.size === hulls.length &&
      hulls.every(h => c.hulls.has(h.entityID));
    if (!same) {
      if (!c && camps.size >= MAX_CAMPS) drop(camps.keys().next().value);
      if (c) drop(campID);
      c = { systemID, targetID, target, hulls: new Map(hulls.map(h => [h.entityID, h])), tacklerID: 0, reserveID: 0 };
      camps.set(campID, c);
      for (const h of hulls) index.set(h.entityID, campID);
      counters.assign += 1;
      setRoles(c, campID);
    }
    return { tacklerID: c.tacklerID, reserveID: c.reserveID, systemID: c.systemID };
  }

  function roleOf(entityID) {
    const campID = index.get(num(entityID));
    const c = campID !== undefined && camps.get(campID);
    if (!c) return null;
    const id = num(entityID);
    return id === c.tacklerID ? "tackler" : id === c.reserveID ? "reserve" : "shooter";
  }

  function hullLost(campID, entityID) {
    const c = camps.get(campID);
    if (!c || !c.hulls.delete(num(entityID))) return;
    index.delete(num(entityID));
    if (num(entityID) === c.tacklerID || num(entityID) === c.reserveID) setRoles(c, campID);
  }

  function chaseVerdict({ toSystemID, jumps }) {
    if (num(jumps) > CHASE_JUMP_LIMIT) return { allow: false, reason: "jump-limit" };
    if (typeof d.isHighsec === "function" && d.isHighsec(toSystemID)) return { allow: false, reason: "highsec" };
    if (typeof d.inArea === "function" && !d.inArea(toSystemID)) return { allow: false, reason: "outside-area" };
    return { allow: true, reason: "ok" };
  }

  // A camp's chase: 3 jumps; every other pursuit keeps 6.
  function startChase(flightID, nowMs = 0) {
    if (chases.size >= MAX_CAMPS && !chases.has(flightID)) chases.delete(chases.keys().next().value);
    chases.set(flightID, nowMs);
  }
  const endChase = flightID => chases.delete(flightID);
  const isChase = flightID => chases.has(flightID);
  const chaseJumpLimit = flightID => (chases.has(flightID) ? CHASE_JUMP_LIMIT : HUNT_JUMP_LIMIT);

  return { startChase, endChase, isChase, chaseJumpLimit, chaseCount: () => chases.size, assignCamp, roleOf, hullLost, chaseVerdict, endCamp: drop, campOf: id => camps.get(id) || null, ids: () => [...camps.keys()],
    size: () => camps.size, entityCount: () => index.size, counters,
    reset() { for (const id of [...camps.keys()]) drop(id); chases.clear(); } };
}

module.exports = { createWorkedBelts, MAX_WORKED, recentlyWorkedBelts, WORKED_WINDOW_MS, createPirateGangs, lockTimeSeconds, pickTackler, pickReserve, CHASE_JUMP_LIMIT, HUNT_JUMP_LIMIT };
