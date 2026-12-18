"use strict";

// The worker escape ladder for flights on a mission journey (LU Industry Pilot Logic I2.7, removes
// R4): mining expeditions, ice and gas trips, salvage, ship fetch and the standby / holding stage.
// livingMissionJourney.tickJourney calls handle() before anything else moves the flight; guard and
// combat journeys never reach it.
//
// The journey itself is never rewritten: ownerID, kind, status, destination, home and the flight's
// missionID stay as they are, so the expedition owner keeps seeing "its" miner (reportMiner stays
// true), its 3 h limit keeps running, and the trip is credited once by the settle path it already
// has. What this file adds is memory only: the episode (who is the attacker, where it hides, whether
// it is docked) lives in a Map here and in the worker side maps, never on the saved flight. A
// restart forgets it; recover() then resumes the journey from its saved stage.
//
// Ladder (same as livingFlightEscape): 1 just jumped in -> back through the arrival gate (a scram
// does not stop it); 2 beside the gate it flies to -> jump on; 3 at a station -> dock; 4 warp to a
// station (else a celestial); 5 a Warp Disruptor -> burn straight away first; 6 scrambled -> stay.

const WORKER_KINDS = new Set(["mining_expedition", "mining_continuation", "known_space_ice",
  "known_space_gas", "salvage", "ship_fetch", "mining"]);
const DOCK_RANGE_METERS = 10_000;
const JUMP_BACK_REACH_METERS = 15_000;
const HIDE_RECHECK_MS = 5_000;

const distance = (a, b) => Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0), (a?.z || 0) - (b?.z || 0));
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

const MOVEMENT_LEASE_MS = 6_000;   // as livingFlightEscape: longer than its slowest recheck
function createMissionEscape(d) {
  const w = d.worker, h = d.helpers;
  const episodes = new Map();   // flightID -> { startedAtMs, attackerIDs, target, stage, docked, ... }

  const isWorkerJourney = (flight, j) => Boolean(j) && WORKER_KINDS.has(j.kind);

  // Avoided system (10 min after a jump back / jump on): hold where it is until it ends. The way
  // home wins: a returning journey is never held.
  function avoidHold(flight, j, now) {
    const avoid = w.avoiding(flight.flightID, now);
    if (!avoid || j.status === "returning" || j.stage === "transit" || j.stage === "holding") return false;
    if (j.cursor >= j.systemIDs.length - 1 || j.systemIDs[j.cursor + 1] !== avoid.systemID) return false;
    flight.nextTransitionAtMs = avoid.untilMs;
    if (j.stage === "waiting") j.readyAtMs = Math.max(Number(j.readyAtMs) || 0, avoid.untilMs);
    flight.lastTransitionReason = "waiting-for-avoided-gate";
    return "quiet";
  }

  function pilot(flight, ship, to, reason, extra, from) {
    d.pilot?.({ flightID: flight.flightID, entityID: ship?.itemID || 0, systemID: flight.currentSystemID,
      from: from || flight.phase, to, reason, extra, scope: "involved" });
  }

  // Docked in refuge: hulls are gone, the journey waits (stage "waiting"). Released by the
  // player-left-system event or its own wake >= 60 s; at once if the order is cancelled or going home.
  function sheltered(runtime, flight, j, ep, now) {
    const releaseNow = j.pending || j.status === "returning" || j.status === "returned";
    const present = ep.attackerIDs.length
      ? h.attackersPresent(runtime, ep.systemID, ep.attackerIDs).length > 0
      : now - ep.dockedAtMs < h.WARNING_HOLD_MS;
    if (releaseNow || Number(flight.currentSystemID) !== Number(ep.systemID) || !present) {
      episodes.delete(flight.flightID);
      w.dropSheltered(ep.systemID, flight.flightID);
      w.setStep(flight.flightID, null);
      j.readyAtMs = now;
      pilot(flight, { itemID: ep.shipID }, flight.phase, "resume", undefined, "sheltered");
      return false;
    }
    w.noteSheltered(ep.systemID, flight.flightID);
    if (w.step(flight.flightID)?.name !== "shelterWait") {
      w.setStep(flight.flightID, { name: "shelterWait" });
      pilot(flight, { itemID: ep.shipID }, "sheltered", "shelterWait", { src: ep.attackerIDs[0] });
    }
    flight.nextTransitionAtMs = now + h.SHELTER_FALLBACK_MS;
    j.readyAtMs = Math.max(Number(j.readyAtMs) || 0, flight.nextTransitionAtMs);
    return "quiet";
  }

  function dock(runtime, flight, j, ep, ships, station, now) {
    d.beginDock?.(runtime, flight, station.itemID);
    d.prepareReturn?.(flight);
    d.capture(runtime, flight);                 // cargo into the actors' holds, as every journey tick does
    d.cleanup(flight);
    j.origin = { kind: "station", itemID: station.itemID, radius: Number(station.radius) || 0,
      position: copy(station.position) };
    j.stage = "waiting";
    j.readyAtMs = now;
    j.physicalStage = null;
    flight.phase = "mission_waiting";
    flight.nextTransitionAtMs = now + h.SHELTER_FALLBACK_MS;
    Object.assign(ep, { docked: true, dockedAtMs: now, systemID: Number(flight.currentSystemID), shipID: ships[0].itemID });
    h.subscribe();                  // the player-left-system event wakes the flights sheltering there
    w.noteSheltered(ep.systemID, flight.flightID);
    h.note(flight, "dock", "mission-fleeing-docked", station.itemID);
    pilot(flight, ships[0], "docked", "dock", { target: station.itemID });
    return true;
  }

  // The same movement lease as livingFlightEscape (npcEngagementPolicy.flightOwnsMovement): while an episode flies a
  // mission-journey worker (expedition miner, ice/gas, salvage, fetch, holding), the woken hull gets no behaviour-loop
  // movement; cleared at once when the episode ends or the flight docks (LU Logic, 1 Nov 2026).
  const leased = new Set();
  function handle(runtime, flight, now, api) {
    const result = run(runtime, flight, now, api);
    const id = flight.flightID, ep = episodes.get(id);
    if (ep && !ep.docked) {
      const until = h.sceneNow(d.scene(runtime, flight), now) + MOVEMENT_LEASE_MS;
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = until;
      leased.add(id);
    } else if (leased.delete(id)) {
      for (const ship of d.live(runtime, flight)) ship.flightEscapeUntilMs = 0;
    }
    return result;
  }

  function run(runtime, flight, now, api) {
    const j = flight.missionJourney;
    if (!isWorkerJourney(flight, j)) return false;
    const id = flight.flightID;
    let ep = episodes.get(id);
    if (ep && ep.docked) return sheltered(runtime, flight, j, ep, now);
    if (!flight.materialized) { if (ep) episodes.delete(id); return avoidHold(flight, j, now); }
    const ships = d.live(runtime, flight);
    if (!ships.length) return false;
    const asked = w.take(id);
    let lastShot = 0, aggressor = 0;
    for (const ship of ships) {
      const controller = d.controller(ship.itemID);
      const at = Number(controller?.lastAggressedAtMs) || 0;
      if (at > lastShot) { lastShot = at; aggressor = Number(controller.lastAggressorID) || 0; }
    }
    const scene = d.scene(runtime, flight);
    const shot = lastShot > 0 && h.sceneNow(scene, now) - lastShot < h.SHOT_GRACE_MS;
    if (!ep && !shot && !asked) return avoidHold(flight, j, now);
    if (!scene) return false;
    if (!ep) {
      ep = { startedAtMs: now, attackerIDs: [], target: null, stage: null, handledShotAtMs: 0 };
      episodes.set(id, ep);
      const supportID = flight.family === "miner" ? d.supportShipID?.(flight) : 0;
      if (supportID) {
        const srcID = Number(asked?.srcID) || aggressor || 0;
        const characterID = Number(scene.getEntityByID?.(srcID)?.session?.characterID) || 0;
        pilot(flight, { itemID: supportID }, "escaping", "orcaLeaveCall", characterID ? { src: characterID } : undefined);
      }
    }
    if (asked) {
      w.warn(id, now);
      if (asked.srcID && !ep.attackerIDs.includes(asked.srcID)) ep.attackerIDs.push(asked.srcID);
    }
    if (aggressor && shot && !ep.attackerIDs.includes(aggressor)) ep.attackerIDs = [...ep.attackerIDs, aggressor].slice(-h.MAX_ATTACKERS);
    if (shot && aggressor && w.helpCall(flight, ships[0], scene.getEntityByID?.(aggressor) || null, now, ep.startedAtMs)) {
      pilot(flight, ships[0], flight.phase, "helpCall", { src: aggressor });
    }
    const warnedAt = w.lastWarn(id);
    const gone = !shot && h.attackersPresent(runtime, flight.currentSystemID, ep.attackerIDs).length === 0 &&
      (ep.attackerIDs.length > 0 || !warnedAt || now - warnedAt >= h.WARNING_HOLD_MS);
    if (gone) {
      episodes.delete(id);
      w.setStep(id, null);
      if (ep.moved) {
        // It left its leg to hide: fly the leg again from where it is.
        j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
        j.stage = "waiting"; j.readyAtMs = now; flight.phase = "mission_waiting";
      }
      j.physicalStage = null;
      pilot(flight, ships[0], flight.phase, "resume", undefined, "escaping");
      return true;
    }
    const lead = ships[0];

    // 1. just through a gate and still beside it: back the way it came (a scram does not stop it)
    const arrival = d.gateArrival?.(flight);
    if (arrival?.gateID && j.cursor > 0) {
      const gate = d.sceneAnchor(scene, arrival.gateID), travel = d.gateTravel?.();
      if (gate?.position && travel && ships.every(s => distance(s.position, gate.position) <= (Number(gate.radius) || 0) + JUMP_BACK_REACH_METERS)) {
        if (w.step(id)?.name !== "jumpBack") {
          w.setStep(id, { name: "jumpBack" });
          h.note(flight, "jump-back", "mission-fleeing-jump-back", arrival.gateID);
          pilot(flight, lead, "escaping", "jumpBack", { target: arrival.gateID });
        }
        if (arrival.cloakUntilMs > now) for (const s of ships) travel.breakCloak({ scene, entityID: s.itemID, nowMs: now });
        if (travel.burnToGate({ scene, entityIDs: ships.map(s => s.itemID), gate }).arrived) {
          const fromSystemID = Number(flight.currentSystemID);
          episodes.delete(id); w.setStep(id, null);
          // On the way home nothing is avoided: home wins (no livelock against the return leg).
          if (j.status !== "returning") {
            w.noteAvoid(id, arrival.gateID, fromSystemID, now);
            pilot(flight, lead, "avoiding", "avoidGate", { target: arrival.gateID });
          }
          if (api.stepBack(flight, runtime, now)) return true;
        }
        flight.nextTransitionAtMs = now + 1000;
        return "quiet";
      }
    }

    // 2. beside the gate it flies to: jump on
    const gateTarget = j.stage === "travel" && j.cursor < j.systemIDs.length - 1 ? api.targetAnchor(flight) : null;
    if (gateTarget?.kind === "stargate" && d.nearTarget(runtime, flight, gateTarget) && d.landed(runtime, flight)) {
      const fromSystemID = Number(flight.currentSystemID);
      episodes.delete(id);
      h.note(flight, "jump", "mission-fleeing-gate-jump", gateTarget.itemID);
      pilot(flight, lead, "jumped", "jump", { target: gateTarget.itemID });
      if (j.status !== "returning") w.noteAvoid(id, gateTarget.itemID, fromSystemID, now);
      if (api.jumpOn(flight, runtime, now)) return true;
    }

    // 3. at a station: dock
    const stations = h.stations(scene, null, flight, lead, flight.homeStationID || 0);
    const here = d.landed(runtime, flight) && stations.find(s => ships.every(ship =>
      distance(ship.position, s.position) <= (Number(s.radius) || 0) + DOCK_RANGE_METERS));
    if (here) return dock(runtime, flight, j, ep, ships, here, now);

    // 6. scrambled away from a gate or station: stay
    const point = w.pointOf(scene, ships);
    if (point.kind === "scram") {
      if (w.step(id)?.name !== "stay") { w.setStep(id, { name: "stay" }); pilot(flight, lead, "pinned", "stay"); }
      flight.nextTransitionAtMs = now + 1000;
      return "quiet";
    }
    if (w.step(id)?.name === "stay") w.setStep(id, null);

    // 5. a Warp Disruptor only: burn straight away from the pointer first
    if (point.kind === "disruptor") {
      const pointer = w.nearestPointer(point, lead);
      if (pointer) {
        if (w.step(id)?.name !== "burnOut") {
          w.setStep(id, { name: "burnOut" });
          h.note(flight, "burn-out", "mission-fleeing-burn-out", pointer.source.id);
          pilot(flight, lead, "burning", "burnOut", { target: pointer.source.id });
        }
        const dest = w.burnOutPoint(lead, pointer);
        for (const ship of ships) d.burnAway?.(runtime, flight, scene, ship, dest);
        j.physicalStage = "fleeing"; ep.moved = true;
        flight.nextTransitionAtMs = now + 1000;
        return "quiet";
      }
      w.setStep(id, null);
    }

    // 4. warp to a station (else a celestial); dock there, or hide and wait
    if (ep.target && ep.stage === "aligning") {
      if (d.tickWarp(runtime, flight, now)) ep.stage = "warping";
      flight.nextTransitionAtMs = now + 1000;
      return "quiet";
    }
    if (ep.target && ep.stage === "warping") {
      if (!d.landed(runtime, flight)) { flight.nextTransitionAtMs = now + 1000; return "quiet"; }
      ep.stage = "arrived";
      flight.phase = `mission_${j.stage}`;
    }
    if (ep.target && ep.stage === "arrived") {
      if (ep.target.kind === "station") {
        const station = stations.find(s => Number(s.itemID) === ep.target.id);
        if (station) return dock(runtime, flight, j, ep, ships, station, now);
      }
      if (shot && lastShot > ep.handledShotAtMs) { ep.target = null; ep.stage = null; }
      else { flight.nextTransitionAtMs = now + HIDE_RECHECK_MS; return "quiet"; }
    }
    if (!d.landed(runtime, flight)) { flight.nextTransitionAtMs = now + 1000; return "quiet"; }
    let anchor = stations[0] || null, kind = "station";
    if (!anchor) { anchor = h.celestial(scene, { flightID: id, fleeCelestials: ep.celestials }, lead, now); kind = "celestial"; }
    if (!anchor) { flight.nextTransitionAtMs = now + 1000; return "quiet"; }
    const target = d.normalizeAnchor ? d.normalizeAnchor(anchor) : anchor;
    if (!d.warp(runtime, flight, target, now)) { flight.nextTransitionAtMs = now + 1000; return "quiet"; }
    if (kind === "celestial") ep.celestials = [...(ep.celestials || []), { itemID: Number(anchor.itemID), atMs: now }].slice(-8);
    Object.assign(ep, { target: { id: Number(anchor.itemID), kind }, stage: "aligning", moved: true, handledShotAtMs: lastShot });
    j.physicalStage = "fleeing";
    h.note(flight, `warp-${kind}`, "mission-fleeing-to-" + kind, anchor.itemID);
    pilot(flight, lead, "warping", "warp", { target: anchor.itemID });
    return true;
  }

  return { handle, episodes, avoidHold };
}

module.exports = { createMissionEscape, WORKER_KINDS };
