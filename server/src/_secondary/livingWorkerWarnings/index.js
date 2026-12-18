"use strict";

// LU worker warning signs (LU Industry Pilot Logic I1 + I4, owner Ideas 2 + 11).
//
// A worker reacts to danger it SEES, before it is shot. Three signs, each an EVENT (no polling):
//
//   LOCK     a player's lock completes on a worker hull (everywhere)
//            low/null and shuttles/couriers: leave at once; highsec: PREPARE (stop mining/dwelling, turn
//            toward the refuge) and leave only if pressed (<= 30 km, pointed, shot: livingFlightEscape).
//   LANDING  a player lands on the grid of worker flights in low/null: any player not of the
//            worker's faction/militia (owner Q1) sends them away.
//   LOCAL    a known hostile is in local in low/null: that faction's miners in that system leave.
//            hostilesInLocal[systemID] = Map(factionID -> Set(playerID)), computed on enter / attack /
//            flight arrival, dropped when the last player leaves.
//
// "Leave" is `escape(flight, { cause, srcID })` of the escape ladder (livingFlightEscape). A flight that
// carries a mining-support ship (Orca/Porpoise) is asked with cause "orcaCall": the whole mining
// flight leaves, the support ship (longest align) starts its align first in the flight's warp plan.
//
// Also the salvager's site check (I4): a wreck site is not claimed while a fight is on it or a hostile
// player is on its grid.
//
// Cost rules (LU Performance, binding): every handler returns at its first line for anything that is
// not an LU worker hull; memory only (bounded Maps, nothing on the saved flight); one flight visited per
// lock; the flights of ONE system per landing / enter / attack; no timers.

// market_operator and manufacturer fly in hauler-family flights too (ROLE_OPERATING_FAMILY); live E5 on ddc60ea6 got no lock warning.
const WORKER_ROLES = new Set(["hauler", "market_operator", "manufacturer", "miner", "ice_miner", "shuttle", "courier",
  "mining_support", "salvager"]);
const WORKER_FAMILIES = new Set(["hauler", "miner", "convoy", "shuttle", "courier", "salvage", "mining_support", "salvager"]);
const MINER_FAMILIES = new Set(["miner", "mining_support"]);
const ALWAYS_LEAVE_ROLES = new Set(["shuttle", "courier"]);
const ALERT_MS = 60_000;
const SALVAGE_RECHECK_MS = 60_000;
const MAX_TRACKED = 4_000;

function createWorkerWarnings(d = {}) {
  const alerted = new Map();     // flightID -> alertedUntilMs (60 s episode mark; repeats inside it do nothing)
  const lockers = new Map();     // flightID -> Set(source ship itemID) holding a lock (highsec prepare release)
  const local = new Map();       // systemID -> { byFaction: Map(factionID -> Set(characterID)), ships: Map(characterID -> shipID),
                                 //               evaluated: Set(factionID), players: Set(characterID) }
  const deferred = new Map();    // siteID -> recheck-not-before ms (salvage)
  const counters = { handled: 0, ignored: 0, flightVisits: 0, escapes: 0, prepares: 0, repeats: 0, salvageChecks: 0, noob: 0 };
  let detach = [];

  const simNow = () => (typeof d.simNow === "function" ? d.simNow() : Date.now());
  const wallNow = () => (typeof d.wallNow === "function" ? d.wallNow() : Date.now());
  const isLawful = systemID => d.isLawful ? d.isLawful(systemID) === true : false;

  function bound(map) {
    if (map.size <= MAX_TRACKED) return;
    let excess = map.size - MAX_TRACKED;
    for (const key of map.keys()) { map.delete(key); if (--excess <= 0) break; }
  }

  const isWorkerFlight = flight => Boolean(flight && flight.materialized === true && WORKER_FAMILIES.has(flight.family));
  const hasSupport = flight => Boolean(d.supportShipID && d.supportShipID(flight));

  // ---- one warning for one flight --------------------------------------------------------------------
  function log(flight, hull, to, reason, source) {
    if (typeof d.log !== "function") return;
    d.log({ flightID: flight.flightID, entityID: hull?.itemID || flight.leadEntityID || 0,
      systemID: flight.currentSystemID, from: flight.phase, to, reason,
      extra: source && source.characterID ? { src: source.characterID } : undefined, scope: "involved" });
  }

  // `sign`: "lock" | "landing" | "local". `source`: { characterID, shipID }. `prepare`: highsec lock.
  // Returns true when this call acted; a repeat inside the 60 s episode does nothing and logs nothing.
  function warn(flight, sign, source, hull, nowMs, prepare = false) {
    // A noob miner (entry-tier miners, livingUniverseNoobMinersEnabled) reacts to none of the three signs.
    if (d.isNoobFlight && d.isNoobFlight(flight) === true) { counters.noob += 1; return false; }
    const key = String(flight.flightID);
    const until = alerted.get(key);
    if (until !== undefined && until > nowMs) { counters.repeats += 1; return false; }
    alerted.set(key, nowMs + ALERT_MS);
    bound(alerted);
    const request = { cause: sign, srcID: source?.shipID || 0 };
    if (prepare) {
      if (!d.prepare(flight, request, nowMs)) { alerted.delete(key); return false; }
      counters.prepares += 1;
      log(flight, hull, "alerted", sign, source);
      return true;
    }
    if (hasSupport(flight) && MINER_FAMILIES.has(flight.family)) request.cause = "orcaCall";
    if (!d.escape(flight, request, nowMs)) { alerted.delete(key); return false; }
    counters.escapes += 1;
    // to=alerted for every sign: the ladder's own lines (escaping/docked/jumped) follow on the same ship, and the
    // pilot log drops a line whose `to` repeats the ship's last one.
    log(flight, hull, "alerted", sign, source);
    if (flight.family === "salvage" || flight.family === "salvager") log(flight, hull, "aborted", "salvageAbort", source);
    return true;
  }

  // ---- LOCK ---------------------------------------------------------------------------------------------
  function onLock(target, source, nowMs) {
    // Perf point 4: anything that is not an LU worker hull leaves before any work or allocation.
    if (!target || !target.livingUniverseFlightID || !WORKER_ROLES.has(target.npcRole)) { counters.ignored += 1; return; }
    const flight = d.flightByID(target.livingUniverseFlightID);
    if (!isWorkerFlight(flight)) { counters.ignored += 1; return; }
    counters.handled += 1;
    counters.flightVisits += 1;
    const shipID = Number(source && source.itemID) || 0;
    const characterID = Number(source && source.session && source.session.characterID) || 0;
    let set = lockers.get(flight.flightID);
    if (!set) { set = new Set(); lockers.set(flight.flightID, set); bound(lockers); }
    set.add(shipID);
    const prepare = isLawful(flight.currentSystemID) && !ALWAYS_LEAVE_ROLES.has(target.npcRole);
    warn(flight, "lock", { characterID, shipID }, target, simNow(), prepare);
  }

  function onUnlock(target, source) {
    if (!target || !target.livingUniverseFlightID) return;
    const set = lockers.get(target.livingUniverseFlightID);
    if (!set) return;
    set.delete(Number(source && source.itemID) || 0);
    if (set.size > 0) return;
    lockers.delete(target.livingUniverseFlightID);
    const flight = d.flightByID(target.livingUniverseFlightID);
    // Nobody locks it any more: if it only prepared (highsec), it carries on; a flight that left keeps leaving.
    if (flight && d.unprepare && d.unprepare(flight, simNow())) alerted.delete(String(flight.flightID));
  }

  // ---- LANDING (low/null) --------------------------------------------------------------------------------
  function onLanded(ship, systemID, nowMs) {
    if (!ship || !ship.session || isLawful(systemID)) { counters.ignored += 1; return; }
    const now = simNow();
    const source = { characterID: Number(ship.session.characterID) || 0, shipID: Number(ship.itemID) || 0 };
    for (const flight of d.listFlights(systemID)) {
      if (!isWorkerFlight(flight)) continue;
      const hull = d.leadHull(flight);
      if (!hull) continue;
      counters.flightVisits += 1;
      if (!d.onGrid(ship, hull)) continue;
      if (d.isMember(ship, d.factionOf(flight))) continue;
      counters.handled += 1;
      warn(flight, "landing", source, hull, now);
    }
  }

  // ---- LOCAL (low/null miners) ---------------------------------------------------------------------------
  function entryOf(systemID, create) {
    let entry = local.get(systemID);
    if (!entry && create) {
      entry = { byFaction: new Map(), ships: new Map(), evaluated: new Set(), players: new Set() };
      local.set(systemID, entry);
    }
    return entry || null;
  }

  function judge(entry, characterID, factionID, nowMs) {
    const hostile = d.isHostile(characterID, factionID, wallNow()) === true;
    let set = entry.byFaction.get(factionID);
    if (hostile) {
      if (!set) { set = new Set(); entry.byFaction.set(factionID, set); }
      set.add(characterID);
    } else if (set) {
      set.delete(characterID);
      if (set.size === 0) entry.byFaction.delete(factionID);
    }
    return hostile;
  }

  // The miner flights of this system by faction: one pass over the system's flights.
  function minersByFaction(systemID) {
    const byFaction = new Map();
    for (const flight of d.listFlights(systemID)) {
      if (!isWorkerFlight(flight) || !MINER_FAMILIES.has(flight.family)) continue;
      const factionID = d.factionOf(flight);
      if (!factionID) continue;
      const list = byFaction.get(factionID);
      if (list) list.push(flight); else byFaction.set(factionID, [flight]);
    }
    return byFaction;
  }

  // A player is in `systemID` and is judged against `factionID`'s miners (`miners`) there.
  function hostileMeets(entry, characterID, factionID, miners, nowMs) {
    entry.evaluated.add(factionID);
    if (!judge(entry, characterID, factionID, nowMs)) return;
    const source = { characterID, shipID: entry.ships.get(characterID) || 0 };
    for (const flight of miners) {
      counters.handled += 1;
      warn(flight, "local", source, d.leadHull(flight), nowMs);
    }
  }

  function onEntered(ship, systemID, _fromGateID, nowMs) {
    if (!ship || !ship.session || isLawful(systemID)) { counters.ignored += 1; return; }
    const now = simNow();
    const characterID = Number(ship.session.characterID) || 0;
    if (!characterID) return;
    const entry = entryOf(systemID, true);
    entry.players.add(characterID);
    entry.ships.set(characterID, Number(ship.itemID) || 0);
    for (const [factionID, miners] of minersByFaction(systemID)) hostileMeets(entry, characterID, factionID, miners, now);
  }

  function onLeft(ship, systemID) {
    const entry = local.get(Number(systemID));
    if (!entry) return;
    const characterID = Number(ship && ship.session && ship.session.characterID) || 0;
    if (characterID) {
      entry.players.delete(characterID);
      entry.ships.delete(characterID);
      for (const [factionID, set] of entry.byFaction) {
        set.delete(characterID);
        if (set.size === 0) entry.byFaction.delete(factionID);
      }
    }
    if (entry.players.size === 0) local.delete(Number(systemID));   // Perf point 5: dropped with the last player
  }

  // The attack feed (calls.onAttack): a player attacked this faction here -> hostility just started.
  function onAttack(event) {
    if (!event || event.source === "npc" || event.source === "virtual" || !event.attackerCharacterID) return;
    const systemID = Number(event.systemID), entry = local.get(systemID);
    if (!entry || isLawful(systemID)) return;
    const characterID = Number(event.attackerCharacterID);
    if (!entry.players.has(characterID)) return;
    const factionID = Number(event.factionID);
    hostileMeets(entry, characterID, factionID, minersByFaction(systemID).get(factionID) || [], simNow());
  }

  // A worker flight materialised in a system where hostiles of its faction already sit.
  function onFlightArrived(event) {
    const flight = event && event.flight, systemID = Number(event && event.systemID);
    if (!flight || !isWorkerFlight(flight) || !MINER_FAMILIES.has(flight.family)) return;
    const entry = local.get(systemID);
    if (!entry || isLawful(systemID)) return;
    const factionID = d.factionOf(flight);
    if (!factionID) return;
    const now = simNow();
    if (!entry.evaluated.has(factionID)) {
      entry.evaluated.add(factionID);
      for (const characterID of entry.players) judge(entry, characterID, factionID, now);
    } else {
      // Re-read the hostility of the ones on record (the 15-minute window may have ended).
      const set = entry.byFaction.get(factionID);
      if (set) for (const characterID of [...set]) judge(entry, characterID, factionID, now);
    }
    const set = entry.byFaction.get(factionID);
    if (!set || set.size === 0) return;
    const characterID = set.values().next().value;
    counters.handled += 1;
    warn(flight, "local", { characterID, shipID: entry.ships.get(characterID) || 0 }, d.leadHull(flight), now);
  }

  const hostilesInLocal = systemID => {
    const entry = local.get(Number(systemID));
    return entry ? entry.byFaction : null;
  };

  // ---- SALVAGER: the claim check (I4) -----------------------------------------------------------------------
  // { site, destination: { systemID, position }, factionID } -> null (claim) | { reason } (defer).
  // A site is not claimed while a fight is on it or a hostile player is on its grid. Read once at the
  // claim; the site's own next claim attempt is the recheck, at most once per SALVAGE_RECHECK_MS.
  function salvageGate({ site, destination, factionID, nowMs }) {
    const now = Number.isFinite(nowMs) ? nowMs : simNow();
    const key = String(site && site.siteID);
    const holdUntil = deferred.get(key);
    if (holdUntil !== undefined && holdUntil > now) return { reason: "salvageDeferred", cached: true };
    counters.salvageChecks += 1;
    let reason = null;
    if (d.activeFight && d.activeFight(site) === true) reason = "fight";
    else if (destination && d.hostileOnGrid && d.hostileOnGrid(destination.systemID, destination.position, factionID) === true) {
      reason = "hostile";
    }
    if (!reason) { deferred.delete(key); return null; }
    deferred.set(key, now + SALVAGE_RECHECK_MS);
    bound(deferred);
    return { reason: "salvageDeferred", why: reason };
  }

  // A salvager that is on the wreck grid and sees danger leaves (landing/lock already cover a player;
  // this covers a fight starting at the wreck).
  function logSalvage(flight, reason, source) {
    log(flight, d.leadHull ? d.leadHull(flight) : null, "deferred", reason, source);
  }

  // ---- wiring -------------------------------------------------------------------------------------------------
  function attach() {
    if (detach.length) return;
    detach.push(d.on("npcTargeted", onLock));
    detach.push(d.on("npcUntargeted", onUnlock));
    detach.push(d.on("playerLandedOnGrid", onLanded));
    detach.push(d.on("playerEnteredSystem", onEntered));
    detach.push(d.on("playerLeftSystem", onLeft));
    if (d.onAttack) detach.push(d.onAttack(onAttack));
    if (d.onFlightArrived) detach.push(d.onFlightArrived(onFlightArrived));
    // A wing that materializes in place (mission journey restore) arrives nowhere: same handler.
    if (d.onFlightMaterialized) detach.push(d.onFlightMaterialized(onFlightArrived));
  }

  function shutdown() {
    for (const off of detach.splice(0)) { try { if (typeof off === "function") off(); } catch (_) { /* already gone */ } }
    alerted.clear(); lockers.clear(); local.clear(); deferred.clear();
  }

  return {
    attach, shutdown, onLock, onUnlock, onLanded, onEntered, onLeft, onAttack, onFlightArrived,
    salvageGate, logSalvage, hostilesInLocal, counters,
    isAlerted: (flightID, nowMs = simNow()) => (alerted.get(String(flightID)) || 0) > nowMs,
    sizes: () => ({ alerted: alerted.size, lockers: lockers.size, local: local.size, deferred: deferred.size }),
  };
}

module.exports = { createWorkerWarnings, WORKER_ROLES, WORKER_FAMILIES, ALERT_MS, SALVAGE_RECHECK_MS };
