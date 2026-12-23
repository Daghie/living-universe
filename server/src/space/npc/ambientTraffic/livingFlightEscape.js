"use strict";

// A worker under fire or warned tries to save itself (owner rules 28 Oct 2026, Idea 3 29 Oct).
// Workers: haulers (convoy haulers too), shuttles and couriers, miners, mining support, salvagers.
//
// Escape ladder, first that applies (livingWorkerEscape keeps the memory-only state):
//   1. just came through a gate and is still near it: jump back (breaks the jump cloak, burns to
//      the gate, jumps to the system it came from). A scram does not stop it, as on TQ;
//   2. at its exit gate: jump through (the flight leaves the system on its route);
//   3. at a station: dock;
//   4. not pointed: warp to a station it may dock at and dock, else a random celestial it has not
//      used in the last ten minutes. Never empty space;
//   5. pointed by a Warp Disruptor only: burn straight away from the pointer until outside its
//      range + 2 km, then 4;
//   6. scrambled away from a gate or station: stay (the combat pin holds it; it never fires back).
// A warp scramble or disruptor stops the warp (4), never the jump or the dock (1-3), as in
// EVE. A hull that fired its own weapons in the last 60 s may not jump or dock until that timer
// ends; promoted haulers and miners run with their guns off, so normally none has one. Docked
// or hiding, it resumes its trip or shift once every attacker has left the system.
//
// This runs in front of the combat pin (livingUniverseRuntime.holdFlightForCombat). The pin is
// unchanged and still holds every other flight, and a hauler or miner that cannot leave: one
// scrambled away from its gate or station never vanishes from under the player.
//
// Other haulers of the same corporation that were NOT shot (owner Q4) wait out the attack
// report where they are (the protection hold), except one already at the gate in the attacked
// system: its way out of the attack is through that gate.

const { createWorkerEscape } = require("./livingWorkerEscape");
const { simNow } = require("./livingSimClock");

const FAMILIES = new Set(["hauler", "miner", "convoy", "shuttle", "courier", "salvage", "mining_support", "salvager"]);
const SHOT_GRACE_MS = 60_000;
const WEAPONS_TIMER_MS = 60_000;
const CELESTIAL_REUSE_MS = 10 * 60_000;
const CELESTIAL_KINDS = new Set(["planet", "moon", "asteroidBelt"]);
const DOCK_RANGE_METERS = 10_000;
const MIN_WARP_METERS = 1_000_000;
const WAIT_MS = 1_000;
const MOVEMENT_LEASE_MS = 6_000;   // longer than the slowest ladder recheck (HIDE_RECHECK_MS, 5 s)
const HIDE_RECHECK_MS = 5_000;
// A sheltered flight is released by the player-left-system event; this is only its own fallback wake.
const SHELTER_FALLBACK_MS = 60_000;
// A warning (lock, landing, local, Orca call) names no attacker that can be seen leaving: the episode
// ends this long after the last warning once nobody it named is left on the grid.
const WARNING_HOLD_MS = 60_000;
const GATE_REACH_METERS = 2_500;
// Highsec lock (I1, owner Q2): a prepared flight leaves when the locker comes this close, points it or shoots it.
const PREPARE_RADIUS_METERS = 30_000;
const PREPARE_TICK_MS = 1_000;
const JUMP_BACK_REACH_METERS = 15_000;
const SPREAD_BURN_METERS = 10_000;
const MAX_ATTACKERS = 16;

const distance = (a, b) => Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));

function createFlightEscape(d) {
  const { PHASE } = d;
  const w = d.worker || createWorkerEscape(d);
  const leasedFlights = new Set();   // flights whose hulls carry the movement lease (cleared at once when the escape ends)
  const loggedAligningStays = new WeakSet(); // diagnostic only, once per escape episode
  // FA-8: visible flights flying to their base station on purpose (territory refusal), flightID -> stationID. Memory only;
  // one is dropped as soon as its flee episode is gone (docked, left the system, destroyed).
  const goingHome = new Map();

  // Attackers still in space in the system, a drone counting as its ship. A capsule cannot
  // attack: neither it nor a drone whose source is now a capsule may keep a worker hiding.
  function attackersPresent(runtime, systemID, ids) {
    const scene = runtime?.scenes?.get(Number(systemID));
    if (!scene || typeof scene.getEntityByID !== "function") return [];
    return (ids || []).filter(id => {
      const entity = scene.getEntityByID(id);
      const shipID = entity && d.sourceShipID ? d.sourceShipID(entity) : 0;
      const ship = shipID ? scene.getEntityByID(shipID) : entity;
      return Boolean(ship && !d.isCapsuleTypeID?.(ship.typeID));
    });
  }

  // A module cycling on a target: the hull has fired, and carries a weapons timer.
  const offensive = entity => entity?.activeModuleEffects instanceof Map &&
    [...entity.activeModuleEffects.values()].some(effect => effect && effect.miningEffect !== true &&
      effect.commandBurstEffect !== true && Number(effect.targetID) > 0);

  // Stations it may dock at, best first (owner answer Q-A, 28 Oct 2026): its own route or
  // berth station, then its own faction's, then any other NPC station; never one of an LU
  // conflict-opponent faction (d.dockRank returns null). Nearest first within a rank.
  function stations(scene, route, flight, lead = null, homeID = null) {
    const home = homeID !== null ? Number(homeID) || 0 : Number(d.homeStationID(route, flight)) || 0;
    return (scene?.staticEntities || []).filter(s => s?.kind === "station")
      .map(s => ({ s, rank: Number(s.itemID) === home ? 0 : d.dockRank(flight, s) }))
      .filter(row => row.rank !== null && row.rank !== undefined)
      .sort((a, b) => a.rank - b.rank ||
        (lead ? distance(a.s.position, lead.position) - distance(b.s.position, lead.position) : 0))
      .map(row => row.s);
  }

  const refugeStation = (scene, route, flight, lead) => stations(scene, route, flight, lead)[0] || null;

  function stationAt(scene, route, flight, ships) {
    return stations(scene, route, flight).find(s => ships.some(ship =>
      distance(ship.position, s.position) <= (Number(s.radius) || 0) + DOCK_RANGE_METERS)) || null;
  }

  function celestial(scene, flight, lead, now) {
    const recent = new Set((flight.fleeCelestials || []).filter(c => now - c.atMs < CELESTIAL_REUSE_MS).map(c => c.itemID));
    const list = (scene?.staticEntities || []).filter(c => CELESTIAL_KINDS.has(c?.kind) && !recent.has(Number(c.itemID)) &&
      distance(c.position, lead.position) > (Number(c.radius) || 0) + MIN_WARP_METERS)
      .sort((a, b) => Number(a.itemID) - Number(b.itemID));
    if (!list.length) return null;
    return list[Math.min(list.length - 1, Math.floor(d.unit(flight.flightID, now) * list.length))];
  }

  // One [LivingFlee] line per decision (28 Oct 2026: the Utopia flee was read off timing alone).
  function note(flight, decision, reason, targetID) {
    d.log?.info?.(`[LivingFlee] flight=${flight.flightID} system=${flight.currentSystemID} decision=${decision} ` +
      `reason=${reason} target=${Number(targetID) || 0}`);
  }

  function wait(flight, now, reason, ms = WAIT_MS) {
    flight.nextTransitionAtMs = now + ms;
    flight.lastTransitionReason = reason;
    d.mark(flight);
    return "done";
  }

  // A wait that only moves the flight's own deadline: no saved row is rewritten for it.
  function pause(flight, now, reason, ms = WAIT_MS) {
    flight.nextTransitionAtMs = now + ms;
    flight.lastTransitionReason = reason;
    return "done";
  }

  // One [LivingPilot] line per ladder decision (FINAL vocabulary, 29 Oct): flight= and ship= always.
  function pilot(flight, ship, to, reason, extra, from = flight.phase) {
    d.pilot?.({ flightID: flight.flightID, entityID: ship?.itemID || flight.leadEntityID || 0,
      systemID: flight.currentSystemID, from, to, reason, extra, scope: "involved" });
  }

  function shelter(runtime, route, flight, now, e, stationID) {
    const attackerIDs = e.attackerIDs;
    const systemID = Number(flight.currentSystemID);
    const lead = d.live(runtime, flight)[0];
    delete flight.flee;
    note(flight, "dock", "fleeing-docked", stationID);
    pilot(flight, lead, "docked", "dock", { target: stationID });
    d.shelter(runtime, route, flight, now, e.resume, stationID);
    if (Number(flight.currentSystemID) === systemID && flight.materialized !== true) {
      subscribe();
      flight.fleeShelter = { systemID, stationID, attackerIDs, sinceMs: now, shipID: Number(lead?.itemID) || 0 };
      w.noteSheltered(systemID, flight.flightID);
    }
    d.mark(flight);
    return "done";
  }

  // The system a flight escaped from is avoided for 10 minutes (the check that honours "home wins"
  // is avoidBlocks, at the next departure or gate).
  // `from`: the state the ship's previous [LivingPilot] line ended in (the phase is still the pre-jump one here).
  function avoidSystem(flight, ships, systemID, gateID, now, from = flight.phase) {
    w.noteAvoid(flight.flightID, gateID, systemID, now);
    pilot(flight, ships[0], "avoiding", "avoidGate", { target: gateID }, from);
  }

  // FA-8 (owner rule): a visible ship whose route the territory check refuses warps to its own base station and
  // docks there, like a player would; it is never parked until it is out of sight. It rides the flee episode's
  // "on the way to a station" branch below (any family, the base station only), so a tackle/scramble still pins it
  // (the combat pin) and its destruction is booked as ever. False = could not start (no such station on the grid, in warp,
  // scrambled, no warp plan): the caller holds the flight in place as before.
  // stationID 0/null = the base is not in this system: the best station in the current system (dockRank, never a conflict opponent).
  function goHome(runtime, route, flight, scene, ships, now, stationID) {
    const anchor = Number(stationID) > 0
      ? (scene?.staticEntities || []).find(s => s?.kind === "station" && Number(s.itemID) === Number(stationID))
      : stations(scene, route, flight, ships[0] || null, 0)[0];
    if (!anchor || !ships.length || !d.landed(runtime, flight) || ships.some(ship => d.scrambled(ship))) return false;
    const finalPhase = route.kind === "duty" ? PHASE.RETURNING_TO_STATION : PHASE.WARPING_ACROSS_SYSTEM;
    const e = flight.flee = { systemID: Number(flight.currentSystemID), startedAtMs: now, handledShotAtMs: 0,
      attackerIDs: [], weaponsAtMs: 0, resume: { phase: flight.phase, finalPhase: flight.warpPlan?.finalPhase || null,
        nextTransitionAtMs: flight.nextTransitionAtMs } };
    if (!d.warp(runtime, route, flight, anchor, finalPhase, now)) { delete flight.flee; return false; }
    Object.assign(e, { targetID: Number(anchor.itemID), targetKind: "station", finalPhase, hiding: false });
    goingHome.set(flight.flightID, Number(anchor.itemID));
    note(flight, "warp-home", "territory-refused-flying-home", anchor.itemID);
    pilot(flight, ships[0], "escaping", "warp", { target: Number(anchor.itemID) });
    d.mark(flight);
    d.wake?.(flight, now);
    return true;
  }

  // True while a flight is on its way home by goHome (the refused-route check lets it run its physical tick).
  function homing(flight) {
    const id = flight && flight.flightID;
    if (!goingHome.has(id)) return false;
    if (flight.materialized === true && flight.flee && Number(flight.flee.targetID) === goingHome.get(id)) return true;
    goingHome.delete(id);
    // A non-worker has no ladder once it is not homing: its flee state would keep the movement lease for ever.
    if (flight.flee && !FAMILIES.has(flight.family)) { delete flight.flee; d.mark(flight); }
    return false;
  }

  // Step 1: it just came through a gate and is still near it. Break the jump cloak, burn to the gate
  // and go back. A scram does not stop this (as on TQ); a weapons timer does.
  function jumpBack(runtime, route, flight, scene, ships, now, e, timer) {
    if (route.kind !== "network") return null;
    const arrival = d.gateArrival?.(flight);
    if (!arrival || !arrival.gateID) return null;
    const gate = d.sceneAnchor?.(scene, arrival.gateID);
    if (!gate || !gate.position) return null;
    const reach = (Number(gate.radius) || 0) + JUMP_BACK_REACH_METERS;
    if (!ships.every(ship => distance(ship.position, gate.position) <= reach)) return null;
    if (timer) return pause(flight, now, "fleeing-weapons-timer");
    const lead = ships[0], travel = d.gateTravel?.();
    if (!travel) return null;
    if (w.step(flight.flightID)?.name !== "jumpBack") {
      w.setStep(flight.flightID, { name: "jumpBack", gateID: arrival.gateID });
      note(flight, "jump-back", "fleeing-jump-back", arrival.gateID);
      pilot(flight, lead, "escaping", "jumpBack", { target: arrival.gateID });
    }
    if (arrival.cloakUntilMs > now) for (const ship of ships) travel.breakCloak({ scene, entityID: ship.itemID, nowMs: now });
    const burn = travel.burnToGate({ scene, entityIDs: ships.map(ship => ship.itemID), gate });
    if (!burn.arrived) return pause(flight, now, "fleeing-jump-back");
    const fromSystemID = Number(flight.currentSystemID);
    w.setStep(flight.flightID, null);
    delete flight.flee;
    avoidSystem(flight, ships, fromSystemID, arrival.gateID, now, "escaping");
    if (d.jumpThrough(runtime, route, flight, arrival.gateID, "fleeing-jump-back", now) === false) {
      w.clearAvoid(flight.flightID);
      return pause(flight, now, "fleeing-jump-back");
    }
    return "done";
  }

  // Step 2: within reach of the gate it leaves by, in any phase (not only the gate dwell). A ship jumps
  // only within jump range of the gate (TQ rule, coordinator 31 Oct): "in" = every hull within
  // GATE_REACH_METERS. A GATE_DWELL wing is judged by its LEAD: the lead in reach and the rest within
  // SPREAD_BURN_METERS is "burn" (the others burn to the gate, then the wing jumps); anything further is
  // "out" (next rung: dock / warp). A gate whose position is unknown keeps a gate dwell "in".
  function exitGateState(runtime, route, flight, scene, ships) {
    if (route.kind !== "network") return "out";
    const gateID = d.gateID?.(route, flight);
    const gate = gateID && d.sceneAnchor?.(scene, gateID);
    if (!gate || !gate.position) return flight.phase === PHASE.GATE_DWELL ? "in" : "out";
    const surface = ship => distance(ship.position, gate.position) - (Number(gate.radius) || 0) - (Number(ship.radius) || 0);
    if (ships.every(ship => surface(ship) <= GATE_REACH_METERS)) return "in";
    if (flight.phase === PHASE.GATE_DWELL && surface(ships[0]) <= GATE_REACH_METERS
      && ships.every(ship => surface(ship) <= SPREAD_BURN_METERS)) return "burn";
    return "out";
  }

  // Step 5: pointed by a Warp Disruptor only. Burn straight away until outside its range + 2 km.
  // Returns "done" while burning, null once clear (the caller goes on to step 4).
  function burnOut(runtime, flight, scene, ships, now, point) {
    const lead = ships[0], pointer = w.nearestPointer(point, lead);
    if (!pointer) { w.setStep(flight.flightID, null); return null; }
    const dest = w.burnOutPoint(lead, pointer);
    if (w.step(flight.flightID)?.name !== "burnOut") {
      w.setStep(flight.flightID, { name: "burnOut" });
      note(flight, "burn-out", "fleeing-burn-out", pointer.source.id);
      pilot(flight, lead, "burning", "burnOut", { target: pointer.source.id });
    }
    for (const ship of ships) d.burnAway?.(runtime, flight, scene, ship, dest);
    return pause(flight, now, "fleeing-burn-out");
  }

  // The mining-support ship (Orca/Porpoise) gives the LEAVE call: the whole mining flight runs this ladder;
  // its warp plan starts the slowest-aligning hull first. One log line per episode.
  function callOrca(flight, scene, asked, aggressor) {
    const supportID = d.supportShipID?.(flight);
    if (!supportID) return;
    const srcID = Number(asked?.srcID) || aggressor || 0;
    const characterID = Number(scene?.getEntityByID?.(srcID)?.session?.characterID) || 0;
    pilot(flight, { itemID: supportID }, "escaping", "orcaLeaveCall", characterID ? { src: characterID } : undefined);
  }

  // Held in the alerted state: still on the grid, not mining, facing the refuge. Returns "done" (holding), an
  // { srcID } when it must leave now, or null when the warning is over and the flight carries on.
  function preparing(runtime, route, flight, scene, ships, now, prep) {
    const lead = ships[0], locker = scene?.getEntityByID?.(prep.srcID);
    if (!d.landed(runtime, flight)) { w.setStep(flight.flightID, null); return null; }
    if ((locker && distance(locker.position, lead.position) <= PREPARE_RADIUS_METERS) || w.pointOf(scene, ships).kind) {
      w.setStep(flight.flightID, null);
      return { srcID: prep.srcID };
    }
    if (!locker && now - (Number(prep.sinceMs) || 0) >= WARNING_HOLD_MS) { w.setStep(flight.flightID, null); return null; }
    if (!prep.aligned) {
      const anchor = refugeStation(scene, route, flight, lead) || celestial(scene, flight, lead, now);
      d.stopWork?.(runtime, route, flight, now);
      if (anchor?.position) for (const ship of ships) d.align?.(runtime, flight, scene, ship, anchor.position);
      w.setStep(flight.flightID, { ...prep, aligned: true });
    }
    return pause(flight, now, "alerted-prepare", PREPARE_TICK_MS);
  }

  function plan(runtime, route, flight, scene, ships, now, e, lastShot) {
    const lead = ships[0];
    let anchor = refugeStation(scene, route, flight, lead), kind = "station";
    if (!anchor) {
      anchor = celestial(scene, flight, lead, now);
      kind = "celestial";
    }
    if (!anchor) return null;
    const finalPhase = route.kind === "duty" ? PHASE.RETURNING_TO_STATION : PHASE.WARPING_ACROSS_SYSTEM;
    if (!d.warp(runtime, route, flight, anchor, finalPhase, now)) return null;
    Object.assign(e, { targetID: Number(anchor.itemID), targetKind: kind, finalPhase, hiding: false, handledShotAtMs: lastShot });
    if (kind === "celestial") {
      flight.fleeCelestials = [...(flight.fleeCelestials || []).filter(c => now - c.atMs < CELESTIAL_REUSE_MS),
        { itemID: Number(anchor.itemID), atMs: now }].slice(-8);
    }
    flight.lastTransitionReason = `fleeing-to-${kind}`;
    note(flight, `warp-${kind}`, flight.lastTransitionReason, anchor.itemID);
    pilot(flight, lead, "escaping", "warp", { target: Number(anchor.itemID) });
    d.mark(flight);
    return "done";
  }

  // Unshot, standing at its gate in a system its corporation reported an attack in, with the
  // next system clear: the way out of the attack is through the gate.
  function leaveAttackedSystem(runtime, route, flight, scene, ships, now) {
    if (flight.phase !== PHASE.GATE_DWELL || !d.landed(runtime, flight) || ships.some(offensive)) return false;
    if (exitGateState(runtime, route, flight, scene, ships) !== "in") return false;
    const reports = d.reports(flight, now);
    const here = Number(flight.currentSystemID), next = Number(route.systemIDs?.[flight.currentNodeIndex + flight.direction]);
    if (!reports.some(r => Number(r.systemID) === here) || reports.some(r => Number(r.systemID) === next)) return false;
    note(flight, "jump", "leaving-attacked-system", d.gateID?.(route, flight));
    d.jump(runtime, route, flight, now, "leaving-attacked-system");
    return true;
  }

  // A controller stamps lastAggressedAtMs on the SCENE clock; `now` is the LU runtime clock. They agree on a
  // live world and differ on a warped or restored one (+40 h), where reading the shot window on `now`
  // made a fresh shot look old. The shot window is read on scene time; no scene clock = `now`.
  function sceneNow(scene, now) {
    const at = scene && typeof scene.getCurrentSimTimeMs === "function" ? Number(scene.getCurrentSimTimeMs()) : NaN;
    return Number.isFinite(at) ? at : now;
  }

  // Returns "done" (the travel machine does nothing more this tick), "free" (run the travel
  // machine without the combat pin: the flight is leaving) or null (not fleeing; the pin and
  // the travel machine decide as before).
  // While the ladder flies a flight (a flee state or a ladder step), its hulls carry a short scene-time lease that tells the
  // NPC behaviour loop to give them no movement of its own (npcEngagementPolicy.flightOwnsMovement): a shot wakes the hull,
  // and its think stopped it every tick, cancelling the escape's align, warp and burn (live E4/E5, 1 Nov 2026).
  // Renewed every pass while it lasts; it simply runs out when the escape ends. Memory only.
  function physical(runtime, route, flight, scene, now) {
    const result = ladder(runtime, route, flight, scene, now);
    if (flight.flee || w.step(flight.flightID)) {
      const until = sceneNow(scene, now) + MOVEMENT_LEASE_MS;
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = until;
      leasedFlights.add(flight.flightID);
    } else if (leasedFlights.delete(flight.flightID)) {
      // The escape ended (resumed, sheltered, called off): the behaviour loop flies the hulls again at once.
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = 0;
    }
    return result;
  }

  function ladder(runtime, route, flight, scene, now) {
    if ((!FAMILIES.has(flight.family) && !goingHome.has(flight.flightID)) || flight.encounterID) return null;
    const ships = d.live(runtime, flight);
    if (!ships.length) return null;
    let asked = w.take(flight.flightID);
    let lastShot = 0, aggressor = 0;
    for (const ship of ships) {
      const controller = d.controller(ship.itemID);
      const at = Number(controller?.lastAggressedAtMs) || 0;
      if (at > lastShot) { lastShot = at; aggressor = Number(controller.lastAggressorID) || 0; }
    }
    let shot = lastShot > 0 && sceneNow(scene, now) - lastShot < SHOT_GRACE_MS;
    // A noob miner (entry-tier miners only, see isNoobMinerFlight) runs only once it has taken damage:
    // a lock, a miss or an activated weapon is not a shot to it.
    if (shot && d.isNoobFlight?.(flight) === true &&
        !ships.some(ship => d.tookDamage?.(ship, sceneNow(scene, now)) === true)) shot = false;
    // Highsec lock: PREPARE (stop mining/dwelling, face the refuge) until pressed; a shot or a plain request ends it.
    const prep = w.step(flight.flightID);
    if (prep && prep.name === "prepare") {
      if (flight.flee || shot || asked) w.setStep(flight.flightID, null);
      else {
        const held = preparing(runtime, route, flight, scene, ships, now, prep);
        if (held === "done") return "done";
        if (held) asked = { cause: "lock", srcID: held.srcID, atMs: now };
      }
    }
    let e = flight.flee;
    if (e && Number(e.systemID) !== Number(flight.currentSystemID)) { delete flight.flee; e = null; d.mark(flight); }
    if (!e) {
      if (!shot && !asked) return leaveAttackedSystem(runtime, route, flight, scene, ships, now) ? "done" : null;
      e = flight.flee = { systemID: Number(flight.currentSystemID), startedAtMs: now, handledShotAtMs: 0,
        attackerIDs: [], weaponsAtMs: 0, resume: { phase: flight.phase,
          finalPhase: flight.warpPlan?.finalPhase || null, nextTransitionAtMs: flight.nextTransitionAtMs } };
      d.mark(flight);
      callOrca(flight, scene, asked, aggressor);
    }
    // A warning (lock, landing, local, Orca call) names its source ship when it knows it.
    if (asked) {
      w.warn(flight.flightID, now);
      if (asked.srcID && !e.attackerIDs.includes(asked.srcID)) e.attackerIDs = [...e.attackerIDs, asked.srcID].slice(-MAX_ATTACKERS);
    }
    if (aggressor && shot && !e.attackerIDs.includes(aggressor)) {
      e.attackerIDs = [...e.attackerIDs, aggressor].slice(-MAX_ATTACKERS); d.mark(flight);
    }
    // The help call always goes out at the first hit, whatever the flight does next (I2.8).
    if (shot && aggressor && w.helpCall(flight, ships[0], scene?.getEntityByID?.(aggressor) || null, now, e.startedAtMs)) {
      pilot(flight, ships[0], flight.phase, "helpCall", { src: aggressor });
    }
    if (ships.some(offensive)) { e.weaponsAtMs = now; d.mark(flight); }
    const timer = now - (Number(e.weaponsAtMs) || 0) < WEAPONS_TIMER_MS;
    const landed = d.landed(runtime, flight);
    const scrambled = ships.some(ship => d.scrambled(ship));
    const warnedAt = w.lastWarn(flight.flightID);
    const gone = !shot && attackersPresent(runtime, flight.currentSystemID, e.attackerIDs).length === 0 &&
      (e.attackerIDs.length > 0 || !warnedAt || now - warnedAt >= WARNING_HOLD_MS);

    // On the way to a station or celestial it chose.
    if (e.targetID && !e.hiding) {
      if (flight.phase === e.finalPhase && landed) {
        if (e.targetKind === "station" && goingHome.has(flight.flightID)) {
          if (timer) return wait(flight, now, "fleeing-weapons-timer"); // a player cannot dock with a weapons timer either
          const stationID = goingHome.get(flight.flightID);
          goingHome.delete(flight.flightID);
          delete flight.flee;
          note(flight, "dock", "territory-refused-docked-home", stationID);
          pilot(flight, ships[0], "docked", "dock", { target: stationID });
          d.dock(runtime, route, flight, now, stationID);
          return "done";
        }
        if (e.targetKind === "station") {
          return timer ? wait(flight, now, "fleeing-weapons-timer") : shelter(runtime, route, flight, now, e, e.targetID);
        }
        e.hiding = true; d.mark(flight);
      } else if (!(scrambled && flight.phase === PHASE.ALIGNING)) {
        // Aligning or in warp: the travel machine issues and lands it.
        return "free";
      } else if (w.pointOf(scene, ships).kind !== "disruptor") {
        // A scram while aligning leaves it to the pin until the scram drops.
        if (!loggedAligningStays.has(e)) {
          loggedAligningStays.add(e);
          pilot(flight, ships[0], "pinned", "stay");
        }
        return null;
      } else {
        // A Warp Disruptor landed while it aligned (live E5 on 974bfb51: the lock warning chose the warp, the point
        // came a second later): the warp cannot start, so it burns out first (rung 5) and plans the warp again (rung 4).
        e.targetID = 0; d.mark(flight);
      }
    }
    if (e.hiding) {
      if (shot && lastShot > (Number(e.handledShotAtMs) || 0)) {
        e.hiding = false; e.targetID = 0; d.mark(flight);
        // A scram holds it; unpointed it flees again; a disruptor goes on down the ladder to the burn (rung 5).
        if (scrambled && w.pointOf(scene, ships).kind !== "disruptor") return null;
        if (!scrambled) return plan(runtime, route, flight, scene, ships, now, e, lastShot) || null;
      } else {
        if (gone) {
          delete flight.flee; d.mark(flight);
          d.resume(runtime, route, flight, scene, e.resume, now);
          return "done";
        }
        return wait(flight, now, "fleeing-hiding", HIDE_RECHECK_MS);
      }
    }
    // The attackers have left: carry on as before.
    if (gone) { w.setStep(flight.flightID, null); delete flight.flee; d.mark(flight); return null; }
    // 1. Just through a gate and still beside it: back the way it came (a scram does not stop it).
    const back = jumpBack(runtime, route, flight, scene, ships, now, e, timer);
    if (back) return back;
    // 2. At the gate it leaves by, in any phase (not only the gate dwell). A scram does not stop a jump.
    const exitState = landed ? exitGateState(runtime, route, flight, scene, ships) : "out";
    if (exitState !== "out") {
      if (timer) return wait(flight, now, "fleeing-weapons-timer");
      const gateID = d.gateID?.(route, flight);
      if (exitState === "burn") {
        // A spread wing: the lead is at the gate, the rest burn in (as the jump-back rung does), then it jumps.
        const travel = d.gateTravel?.(), gate = d.sceneAnchor?.(scene, gateID);
        if (travel && gate && !travel.burnToGate({ scene, entityIDs: ships.map(ship => ship.itemID), gate }).arrived) {
          return pause(flight, now, "fleeing-burn-to-gate");
        }
      }
      delete flight.flee;
      note(flight, "jump", "fleeing-gate-jump", gateID);
      pilot(flight, ships[0], "jumped", "jump", { target: gateID });
      avoidSystem(flight, ships, flight.currentSystemID, gateID, now, "jumped");
      d.jump(runtime, route, flight, now, "fleeing-gate-jump");
      return "done";
    }
    if (flight.phase === PHASE.STATION_DWELL && landed) {
      if (timer) return wait(flight, now, "fleeing-weapons-timer");
      delete flight.flee;
      note(flight, "dock", "fleeing-station-dwell", d.homeStationID(route, flight));
      pilot(flight, ships[0], "docked", "dock", { target: d.homeStationID(route, flight) });
      d.dock(runtime, route, flight, now);
      return "done";
    }
    if (!landed) {
      // Already in warp on its own trip (or a mining fleet's retreat): let it land first.
      return [PHASE.WARPING_TO_GATE, PHASE.WARPING_ACROSS_SYSTEM, PHASE.WARPING_TO_STATION,
        PHASE.WARPING_TO_DUTY, PHASE.RETURNING_TO_STATION].includes(flight.phase) ? "free"
        : wait(flight, now, "fleeing-landing");
    }
    const here = stationAt(scene, route, flight, ships);
    if (here) return timer ? wait(flight, now, "fleeing-weapons-timer") : shelter(runtime, route, flight, now, e, Number(here.itemID));
    // 5 / 6. Pointed: a scrambler holds it where it is (never fires back), a disruptor can be outrun.
    const point = w.pointOf(scene, ships);
    if (!point.kind && w.step(flight.flightID)?.name === "stay") w.setStep(flight.flightID, null);
    if (point.kind === "disruptor") {
      const burning = burnOut(runtime, flight, scene, ships, now, point);
      if (burning) return burning;
    } else if (point.kind === "scram" || scrambled) {
      if (w.step(flight.flightID)?.name !== "stay") {
        w.setStep(flight.flightID, { name: "stay" });
        pilot(flight, ships[0], "pinned", "stay");
      }
      return null;
    }
    if (lastShot <= (Number(e.handledShotAtMs) || 0) && e.targetID) return null;
    return plan(runtime, route, flight, scene, ships, now, e, lastShot);
  }

  // Docked in refuge: no undock and no re-materialization while an attacker is in space in that
  // system. Released by the player-left-system event (release), or by this flight's own wake at
  // the latest SHELTER_FALLBACK_MS later; the trip or the shift then carries on.
  function sheltered(runtime, flight, now) {
    if (flight.flee && flight.materialized !== true) { delete flight.flee; d.mark(flight); }
    const s = flight.fleeShelter;
    if (!s) return false;
    const held = Array.isArray(s.attackerIDs) && s.attackerIDs.length > 0
      ? attackersPresent(runtime, s.systemID, s.attackerIDs).length > 0
      : now - (Number(s.sinceMs) || 0) < WARNING_HOLD_MS;
    if (Number(flight.currentSystemID) !== Number(s.systemID) || !held) {
      delete flight.fleeShelter;
      w.dropSheltered(s.systemID, flight.flightID);
      w.setStep(flight.flightID, null);
      pilot(flight, { itemID: s.shipID }, flight.phase, "resume", undefined, "sheltered");
      d.mark(flight);
      return false;
    }
    subscribe();
    w.noteSheltered(s.systemID, flight.flightID);
    if (w.step(flight.flightID)?.name !== "shelterWait") {
      w.setStep(flight.flightID, { name: "shelterWait" });
      pilot(flight, { itemID: s.shipID }, "sheltered", "shelterWait", { src: s.attackerIDs?.[0] });
    }
    flight.nextTransitionAtMs = Math.max(Number(flight.nextTransitionAtMs) || 0, now + SHELTER_FALLBACK_MS);
    flight.lastTransitionReason = "fleeing-sheltered";
    return true;
  }

  // The player-left-system event wakes the flights sheltering there; subscribed on first need.
  let unsubscribe = null;
  function subscribe() {
    if (unsubscribe || typeof d.onPlayerLeft !== "function") return;
    unsubscribe = d.onPlayerLeft((systemID, nowMs) => release(systemID, nowMs));
  }
  function dispose() {
    leasedFlights.clear();
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
  }

  // A player left `systemID`: wake the flights sheltering there to look again (O(sheltered there)).
  function release(systemID, now) {
    let woke = 0;
    for (const flightID of w.shelteredIn(systemID)) {
      const flight = d.flightByID?.(flightID);
      if (!flight || (!flight.fleeShelter && !flight.missionJourney)) { w.dropSheltered(systemID, flightID); continue; }
      flight.nextTransitionAtMs = now;
      d.wake?.(flight, now);
      woke += 1;
    }
    return woke;
  }

  // The entry the warnings call (I1 lock / landing / local, the Orca leave call): ask a flight to
  // leave. Only a flight that is on a grid has anything to do; the flight's own next tick runs the
  // ladder. cause: "shot" | "lock" | "landing" | "local" | "orcaCall"; srcID: the source ship, if known.
  function escape(flight, { cause = "lock", srcID = 0 } = {}, nowMs = simNow()) {
    if (!flight || flight.materialized !== true || !FAMILIES.has(flight.family)) return false;
    w.request(flight.flightID, cause, srcID, nowMs);
    d.wake?.(flight, nowMs);
    return true;
  }

  // Highsec lock (I1): stop mining/dwelling and face the refuge; leave only if pressed (<= 30 km, pointed, shot).
  // The flight's own next tick does the work. A flight on a mission journey, or already leaving, just leaves.
  function prepare(flight, { cause = "lock", srcID = 0 } = {}, nowMs = simNow()) {
    if (!flight || flight.materialized !== true || !FAMILIES.has(flight.family)) return false;
    if (flight.missionJourney) return escape(flight, { cause, srcID }, nowMs);
    if (flight.flee || w.step(flight.flightID)) return true;
    w.setStep(flight.flightID, { name: "prepare", srcID: Number(srcID) || 0, sinceMs: nowMs, aligned: false });
    d.wake?.(flight, nowMs);
    return true;
  }

  // Nobody locks it any more: a prepared flight carries on. True when it was prepared.
  function unprepare(flight, nowMs = simNow()) {
    if (!flight || w.step(flight.flightID)?.name !== "prepare") return false;
    w.setStep(flight.flightID, null);
    d.wake?.(flight, nowMs);
    return true;
  }

  return { physical, goHome, homing, sheltered, escape, prepare, unprepare, release, dispose, worker: w, burnAway: (...args) => d.burnAway?.(...args), helpers: { subscribe, stations, celestial, attackersPresent, offensive, note, pilot, MAX_ATTACKERS, WARNING_HOLD_MS,
      SHELTER_FALLBACK_MS, WEAPONS_TIMER_MS, SHOT_GRACE_MS, sceneNow }, homeBound: (...args) => d.homeBound?.(...args) === true };
}

module.exports = { createFlightEscape, FAMILIES, CELESTIAL_REUSE_MS, WEAPONS_TIMER_MS,
  WARNING_HOLD_MS, SHOT_GRACE_MS, PREPARE_RADIUS_METERS, MAX_ATTACKERS };
