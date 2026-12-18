"use strict";

// C3, engine side (combat-w4): a pirate camp's roles when a player lands on its grid. Events only - a player landing (BASE
// playerLandedOnGrid) names the camp's tackler (fastest locker vs THAT ship among the gang's tackle-fit hulls) and its reserve
// tackler (held back: no target, no point, no guns); the rest shoot behind the point (w2 holdFireUntilPoint). A camp is one
// roaming-group flight; its roles live in _secondary/livingCombatPilots/pirateGangs and fightRoles (memory), never on the flight.
//
// Deps (injected): gangs (pirateGangs instance), listFlights(systemID), scene(systemID), startAllowed(entity),
//   tackleFit(entity), setRole(entity, role|null), join(scene, entity), log(fields), onPlayerLanded(fn), onPlayerLeft(fn).

const { createPirateGangs, CHASE_JUMP_LIMIT, HUNT_JUMP_LIMIT } = require("../../../_secondary/livingCombatPilots/pirateGangs");

// EveJS 261028.1 deleted destiny/visibility/constants; LU keeps the 250 km bubble radius it used
// as its same-grid reach.
const BUBBLE_RADIUS_METERS = 250_000;

const TACKLER_OFFSET_METERS = 400;     // from the gate's centre
const MAX_BELT_CAMPS = 2;
const TACKLER_MAX_METERS = 1_900;
const TACKLER_SPREAD_METERS = 400;     // each further tackle-fit hull, so the reserve sits beside the tackler (all within 2 km)

function createPirateGangsRuntime(d) {
  const gangs = d.gangs || createPirateGangs();
  const detach = [];
  const reserves = new Map();      // flightID -> { actorID }: the reserve tackler to send after the prey (bounded by the camp limit)
  const chasers = new Map();       // flightID -> chaseID of the detached reserve (BASE facade)
  const counters = { engage: 0, release: 0 };
  const warn = message => { try { d.warn?.(message); } catch (_) { /* logging only */ } };

  const aliveHull = (sc, id) => {
    const e = sc.getEntityByID(id);
    return e && e.destroyed !== true && e.destroying !== true && e.destructionState !== "destroyed" &&
      e.destructionState !== "destroying" ? e : null;
  };

  const isCampFlight = f => Boolean(f && f.roamingGroupID && f.roamingPhase === "camping" && f.materialized === true);

  function infoOf(entity, flight, index) {
    return { entityID: entity.itemID, flightID: flight.flightID, entity, index,
      tackleFit: d.tackleFit(entity), scanRes: Number(entity.scanResolution) || 0,
      speed: Number(entity.maxVelocity) || 0, mass: Number(entity.mass) || 0 };
  }

  function say(flight, entity, systemID, to, reason, target) {
    try {
      d.log({ flightID: flight.flightID, entityID: entity.itemID, systemID, from: "camp", to, reason, involved: true,
        extra: { target: target || 0 } });
    } catch (_) { /* logging only */ }
  }

  function release(campID, sc) {
    const camp = gangs.campOf(campID);
    if (!camp) return;
    for (const info of camp.hulls.values()) d.setRole(info.entity, null);
    gangs.endCamp(campID);
    counters.release += 1;
    void sc;
  }

  // Camp layout (design sec 4): the tackle-fit hulls (tackler candidates and the reserve) sit on the gate, within 2 km of its
  // centre; the shooters stay where spawnAtAnchor put the wing (8 km). Runs once per camp spawn, an event, never per tick.
  function layoutCamp(sc, flight, anchor) {
    if (!sc || !anchor || !anchor.position || typeof sc.teleportDynamicEntityToPoint !== "function") return 0;
    let placed = 0;
    for (const id of flight.entityIDs || []) {
      const entity = aliveHull(sc, id);
      if (!entity || !entity.position || !d.tackleFit(entity)) continue;
      const dx = entity.position.x - anchor.position.x, dy = entity.position.y - anchor.position.y, dz = entity.position.z - anchor.position.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      const meters = Math.min(TACKLER_MAX_METERS, TACKLER_OFFSET_METERS + TACKLER_SPREAD_METERS * placed);   // from the gate's centre
      const position = { x: anchor.position.x + dx / len * meters, y: anchor.position.y + dy / len * meters, z: anchor.position.z + dz / len * meters };
      const moved = sc.teleportDynamicEntityToPoint(entity, position, { direction: { x: -dx / len, y: -dy / len, z: -dz / len } });
      if (!moved || moved.success !== false) placed += 1;
    }
    return placed;
  }

  // ---- belt camps (design sec 4): a camp site chosen from belts where miners work, read when the camp is chosen ---------------
  //
  // d.workedBelts(systemID) -> [beltID] from the runtime's own duty flights in that system (no tracking of its own);
  // d.openSpace(systemID) (low / null), d.permits(flight, systemID) (the faction's own pirate area), d.campingBelts() -> [beltID]
  // that currently host a camp, d.groupFlight(group). At most MAX_BELT_CAMPS belt camps at a time; one camp per belt.
  function beltSite(group, edge) {
    const systemID = Number(edge && edge.fromSystemID) || 0;
    if (!systemID || !d.workedBelts || !d.openSpace(systemID)) return 0;
    const flight = d.groupFlight(group);
    if (!flight || !d.permits(flight, systemID)) return 0;
    const camping = d.campingBelts();
    if (camping.length >= MAX_BELT_CAMPS) return 0;
    const belts = [...new Set(d.workedBelts(systemID))].filter(id => !camping.includes(id)).sort((a, b) => a - b);
    return belts.length ? belts[(Number(group.operationNumber) || 0) % belts.length] : 0;
  }

  // ---- the camp's chase (design sec 4, Q-C3a/b) ---------------------------------------------------------------------------
  //
  // The prey jumped out through a gate the camp saw (the hunter intel's gate report, kept on flight.huntReport as for any hunt).
  // A camp wing follows ONCE NO HULL OF IT HAS A WEAPONS TIMER (a wing that never fired follows at once; a wing that pointed or
  // shot follows when its 60 s are over), at most 3 jumps, only through its own pirate area, never highsec (huntTravel's own
  // gates), then it goes back (huntTravel.stop -> the journey's return home = the camp's system; the camp's time goes on in the
  // kernel). d.follow(flight, report, nowMs) is huntTravel.follow; d.timerFree(flight) reads the hulls' timers on scene time.
  function campChase(flight, nowMs) {
    // The chaser outlives nothing: no report left (expired / cleared) -> it is back with its wing.
    if (!flight.huntReport && chasers.has(flight.flightID)) { d.rejoin?.(chasers.get(flight.flightID), "report-gone"); chasers.delete(flight.flightID); }
    if (!isCampFlight(flight) || flight.missionJourney) return false;
    const report = flight.huntReport;
    if (!report || report.source !== "gate" || Number(report.systemID) !== Number(flight.currentSystemID)) return false;
    // The reserve tackler jumps AFTER THE PREY AT ONCE (it never fired: no timer) and points him on the far side; the wing
    // follows when its timers are over. Named when the prey left (targetGone), launched here with the gate report.
    const waiting = reserves.get(flight.flightID);
    if (waiting && d.detach && !chasers.has(flight.flightID)) {
      reserves.delete(flight.flightID);
      const chase = d.detach(flight, waiting.actorID, report.location && report.location.gateID, nowMs);
      if (chase) chasers.set(flight.flightID, chase.chaseID);
    }
    const to = Number(report.location && report.location.exitSystemID) || 0;
    const verdict = gangs.chaseVerdict({ toSystemID: to, jumps: 1 });
    if (!verdict.allow) { sayFlight(flight, "camp", "return", verdict.reason, 0); return false; }
    if (!d.timerFree(flight)) return false;
    // (the journey detaches the flight from its roaming group, so the camp is noted BEFORE the follow starts)
    gangs.startChase(flight.flightID, nowMs);
    if (!d.follow(flight, report, nowMs)) { gangs.endChase(flight.flightID); return false; }
    sayFlight(flight, "camp", "chase", "prey-jumped", 1);
    return true;
  }

  // A camp's chase, also after a server restart: the journey's saved copy of the detached roaming group says it left a CAMP
  // (journey.roaming.phase === "camping"), so nothing extra has to be saved. Every other pursuit keeps the hunt's 6 jumps.
  const isCampChase = flight => Boolean(flight) && (gangs.isChase(flight.flightID) ||
    (flight.missionJourney && flight.missionJourney.kind === "pirate_pursuit" &&
      flight.missionJourney.roaming && flight.missionJourney.roaming.phase === "camping"));
  const jumpLimit = flight => (isCampChase(flight) ? CHASE_JUMP_LIMIT : HUNT_JUMP_LIMIT);

  function chaseEnded(flight, reason) {
    if (chasers.has(flight.flightID)) { d.rejoin?.(chasers.get(flight.flightID), reason || "chase-ended"); chasers.delete(flight.flightID); }
    if (!isCampChase(flight)) return;
    gangs.endChase(flight.flightID);
    sayFlight(flight, "chase", "return", reason || "chase-ended", 0);
  }

  function sayFlight(flight, from, to, reason, jumps) {
    try {
      d.log({ flightID: flight.flightID, systemID: Number(flight.currentSystemID) || 0, from, to, reason, involved: true,
        extra: { jumps } });
    } catch (_) { /* logging only */ }
  }

  // The camp's SITE is on the landing ship's grid: same bubble (when both have one) and within one bubble radius of the camp's
  // first live hull (the W1-live onGrid rule; a system is not a grid). A missing bubble or position counts as 'together'
  // (test fakes only; every live scene entity has both).
  function onGrid(anchor, other) {
    if (!anchor || !other) return true;
    if (anchor.bubbleID && other.bubbleID && anchor.bubbleID !== other.bubbleID) return false;
    const a = anchor.position, b = other.position;
    if (!a || !b) return true;
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= BUBBLE_RADIUS_METERS;
  }

  // A player landed on `systemID`'s grid (warp ended / jump cloak ended). Visits the camps whose site is on THAT grid only.
  function engage(ship, systemID) {
    const sc = d.scene(Number(systemID));
    if (!sc || !ship) return 0;
    let n = 0;
    for (const flight of d.listFlights(Number(systemID))) {
      if (!isCampFlight(flight)) continue;
      const campID = flight.roamingGroupID;
      const entities = (flight.entityIDs || []).map(id => aliveHull(sc, id)).filter(Boolean);
      if (!entities.length) continue;
      if (!onGrid(entities[0], ship)) continue;   // another grid: this camp is not touched at all
      reserves.delete(flight.flightID);
      const current = gangs.campOf(campID);
      if (current && current.targetID !== 0 && aliveHull(sc, current.targetID)) continue;   // a fight is on: the roles stay
      if (current) release(campID, sc);
      // C1: a camp only takes a fight it can win.
      // (the arriving ship is handed in as a hostile: it need not be in the scene sessions yet, nor on the check's own anchor grid)
      if (d.startAllowed(entities[0], { arriving: ship }) === false) continue;
      const hulls = entities.map((e, i) => infoOf(e, flight, i));
      const roles = gangs.assignCamp(campID, { systemID: Number(systemID), hulls,
        target: { id: ship.itemID, signature: Number(ship.signatureRadius) || 35 } });
      counters.engage += 1;
      n += 1;
      for (const info of hulls) {
        d.setRole(info.entity, gangs.roleOf(info.entityID));
        d.join(sc, info.entity);
      }
      const tackler = hulls.find(h => h.entityID === roles.tacklerID);
      const reserve = hulls.find(h => h.entityID === roles.reserveID);
      if (tackler) say(flight, tackler.entity, systemID, "tackle", "fastest-locker", ship.itemID);
      if (reserve) say(flight, reserve.entity, systemID, "reserve", "hold-back", ship.itemID);
    }
    return n;
  }

  // The target left the grid (jumped, docked, warped, died): the camp holds nothing back any more.
  function targetGone(ship, systemID) {
    d.rejoinEmptied?.(Number(systemID));       // real ships only where a player is: chasers of a system that just emptied go home
    const sc = d.scene(Number(systemID));
    for (const flight of d.listFlights(Number(systemID))) {
      if (!flight.roamingGroupID) continue;
      const camp = gangs.campOf(flight.roamingGroupID);
      if (camp && camp.targetID === ship.itemID) {
        const reserve = camp.reserveID && camp.hulls.get(camp.reserveID);
        const actorID = reserve && reserve.entity && reserve.entity.livingUniverseActorID;
        if (actorID && reserves.size < 64) reserves.set(flight.flightID, { actorID });
        release(flight.roamingGroupID, sc);
      }
    }
  }

  function dropGrid(systemID) {
    for (const flight of d.listFlights(Number(systemID))) if (flight.roamingGroupID) { reserves.delete(flight.flightID); release(flight.roamingGroupID, null); }
  }

  function attach() {
    if (detach.length) return;
    detach.push(d.onPlayerLanded((ship, systemID) => engage(ship, systemID)));
    detach.push(d.onPlayerLeft((ship, systemID) => targetGone(ship, systemID)));
  }

  function shutdown() {
    for (const off of detach.splice(0)) { try { off(); } catch (_) { /* already gone */ } }
    reserves.clear(); chasers.clear();
    for (const id of [...(gangs.ids ? gangs.ids() : [])]) gangs.endCamp(id);
    gangs.reset();
  }

  return { engage, layoutCamp, beltSite, campChase, chaseEnded, jumpLimit, isCampChase, targetGone, dropGrid, attach, shutdown, gangs, counters, warn };
}

module.exports = { createPirateGangsRuntime };
