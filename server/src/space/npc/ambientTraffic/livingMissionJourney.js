"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const custody = require(path.join(__dirname, "livingFlightAssignments"));
const { createMiningStationDock } = require("../../../_secondary/miningStationDock");
const { dockSecurityRecovery, recovering: securityRecovery } = require("../../../_secondary/securityStandbyRecovery");
const { isMiningReturn } = require("../../../_secondary/miningReturnWork");
const { wakeEntityIDs } = require("../npcThinkWake");

function canResumeRetiringIceCargo(flight, operation, retirement, durable) {
  if (durable !== true || !flight || !operation || !retirement) return false;
  const actorIDs = new Set(retirement.outgoingActorIDs || []);
  return retirement.operationID === flight.retirementOperationID &&
    retirement.outgoingFlightID === flight.flightID &&
    retirement.state === "retirement_pending_busy" &&
    !retirement.equipmentSettledAtMs && !retirement.outgoingReleasedAtMs &&
    Number(operation.startedAtMs) > 0 &&
    Number(retirement.createdAtMs) >= Number(operation.startedAtMs) &&
    operation.status === "recovery" && (flight.knownSpaceIceExpedition || flight.gasExpedition) === operation &&
    Array.isArray(flight.actorIDs) && flight.actorIDs.length > 0 &&
    flight.actorIDs.every(actorID => actorIDs.has(actorID));
}

// A reservation lasts until the flight reaches its original duty again. Its
// corridor cursor stays untouched while this separate, persisted cursor owns it.
// Same bound as the ordinary warp deadline (WARP_TIMEOUT_MS in livingUniverseRuntime). A journey flight never
// reaches that runtime's tickPhysical, so its own 'warping' stage carries the bound (#358).
const JOURNEY_WARP_TIMEOUT_MS = 120_000;
// b26 (owner 16 Nov): an outbound journey waits this long before it asks again when its next system
// or its destination is a live Incursion system and no allowed detour exists (owner 3A).
const INCURSION_RECHECK_MS = 5 * 60_000;
// Help-call wings (callManager PREFIX): they still go to the player in need (owner 2A).
// Not exempt: capsuleer_return / crew_recovery journeys (not "returning"): their assign is refused
// like any other and the b25 capsuleer-return fallback takes over.
const HELP_CALL_OWNER = "protection:call:";
const FLIGHT_ONLY = Object.freeze({ actors: false });   // markFlightDirty option (T3d): the flight row, not its pilots

function createMissionJourneys(d) {
  const dockMiningArrival = createMiningStationDock(d);
  // When each journey's current warp began. Not saved: a reload recovers the stage (recover() clears it), so the
  // saved journey record stays byte-identical to before.
  const warpStartedAtMs = new WeakMap();
  const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const fail = errorMsg => ({ success: false, errorMsg });
  const active = flight => Boolean(flight && flight.missionJourney);
  // b26 Incursion avoidance: the danger map's blocked systems (_secondary/livingIncursionAvoid).
  // One Set lookup per system; an empty set (switch off, no Incursion) changes nothing.
  let dangerMapModule = null;
  const dangerMap = d.dangerMap ||
    (() => (dangerMapModule || (dangerMapModule = require("../../../_secondary/livingDangerMap"))).shared());
  const blocked = systemID => dangerMap().isBlocked(systemID);
  const exemptFromIncursion = (ownerID, returning) => returning === true || String(ownerID || "").startsWith(HELP_CALL_OWNER);
  // C32: set when the pirate rule (and only it) refused the path asked last, so a way HOME that has no legal road can be
  // told apart from "no road at all". Read right after plan(); never saved.
  let pirateRefusal = false;
  function checkedPath(systems, source, target, flight, kind) {
    if (!Array.isArray(systems) || systems[0] !== source || systems.at(-1) !== target) return null;
    // C32 (owner 21 Dec): ONE validator for every journey path of every engine: a pirate-faction flight never gets a
    // high-sec system in its path (no exit prefix). Refused at assign/redirect, so nothing is reserved on a refusal.
    if (d.pirateGuard && d.pirateGuard(flight, systems, kind)) {
      pirateRefusal = true;
      d.pirateNote?.("path", flight, systems[0], kind);
      return null;
    }
    if (d.validatePath && !d.validatePath(flight, systems, kind)) return null;
    for (let i = 1; i < systems.length; i++) {
      if (!d.getGate(systems[i - 1], systems[i]) || !d.getGate(systems[i], systems[i - 1])) return null;
    }
    return [...systems];
  }
  function pathTo(source, target, flight, kind = flight?.missionJourney?.kind, avoid = null) {
    const systems = source === target ? [source] : d.getPath(source, target, flight, kind);
    const normal = checkedPath(systems, source, target, flight, kind);
    if (!normal || !avoid) return normal;
    // Not into an Incursion; not through one when an allowed way around exists (origin allowed: a
    // pilot inside leaves). No allowed way = null, the caller's "route unavailable" (wait).
    if (blocked(target)) return null;
    if (!normal.slice(1, -1).some(blocked)) return normal;
    const neighbors = d.marketTopology && d.marketTopology.getNeighborSystemIDs;
    if (typeof neighbors !== "function") return null;
    // One search from the danger map's shared budget (50 a second); over it = unavailable now, asked again.
    if (!dangerMap().takeSearch()) return null;
    // C32: a pirate's way round is searched only through systems it may enter, else the shortest one may cross high-sec.
    const legal = d.pirateFlight?.(flight) ? list => [...list || []].filter(next => !d.pirateGuard?.(flight, [next], kind)) : list => list;
    const around = dangerMap().pathAvoidingRed({ factionID: 0, from: source, to: target,
      neighbors: systemID => legal(neighbors.call(d.marketTopology, systemID)) });
    return around.length >= 2 ? checkedPath(around, source, target, flight, kind) : null;
  }
  function destination(spec, flight) {
    const systemID = Number(spec && spec.systemID);
    const anchor = d.getAnchor(systemID, spec && spec.anchorID, flight);
    return anchor && anchor.position ? { systemID, anchorID: anchor.itemID } : null;
  }
  // T3d v3: options { actors: false } saves the flight row only; d.sync has already marked each pilot whose system or
  // state changed (the end-of-tick call below: travel stages and the holding re-arm change flight fields only).
  function changed(flight, now, options = undefined) {
    d.sync(flight);
    d.mark(flight, options);
    d.schedule(flight, now);
  }
  // ownerID / returning decide the Incursion exemption: a help call and a way home are never held.
  function plan(flight, target, kind, ownerID = flight?.missionJourney?.ownerID, returning = false) {
    pirateRefusal = false;
    const dest = destination(target, flight);
    const avoid = dangerMap().blockedCount() > 0 && !exemptFromIncursion(ownerID, returning);
    const systems = dest && pathTo(Number(flight.currentSystemID), dest.systemID, flight, kind, avoid);
    // C32 r1-1: the production pathFor offers a pirate NO road when none is legal, so the guard never sees one. A pirate
    // flight with no legal road to the target counts as refused by the pirate rule too (data move home, never a strand).
    if (!systems && dest && d.pirateFlight && d.pirateFlight(flight) && d.pirateRoute &&
        !d.pirateRoute(Number(flight.currentSystemID), Number(dest.systemID))) pirateRefusal = true;
    return systems ? { destination: dest, systemIDs: systems } : null;
  }
  // An outbound journey about to start its next leg toward a live Incursion system takes an allowed
  // way around, else waits here (re-checked every INCURSION_RECHECK_MS). Never a help call or a
  // journey home. Returns true when the flight is held.
  function incursionHold(flight, now) {
    const j = flight.missionJourney;
    if (!j || j.status !== "outbound" || exemptFromIncursion(j.ownerID, false) || j.pending) return false;
    const next = j.systemIDs?.[(Number(j.cursor) || 0) + 1];
    if (!next || !blocked(next) && !blocked(j.destination?.systemID)) return false;
    const replanned = plan(flight, j.destination, j.kind, j.ownerID, false);
    if (replanned && !blocked(replanned.systemIDs[1])) {
      Object.assign(j, replanned, { cursor: 0, revision: j.revision + 1 });
      return false;
    }
    flight.lastTransitionReason = "waiting-for-incursion";
    flight.nextTransitionAtMs = now + INCURSION_RECHECK_MS;
    return true;
  }
  function assign(flightID, spec, now = simNow(), recoveringIceCargo = false, crewRecovery = false) {
    const flight = d.getFlight(flightID);
    if (!flight || !spec || !String(spec.ownerID || "").trim()) return fail("JOURNEY_INVALID_ASSIGNMENT");
    if (!Array.isArray(flight.actorIDs) || !flight.actorIDs.length) return fail("JOURNEY_NO_PILOTS");
    if (d.returnPending?.(flight)) return fail("CAPSULEER_SAFE_RETURN_PENDING");
    const operation = flight.knownSpaceIceExpedition || flight.gasExpedition;
    const miningKind = operation?.resourceFamily === "gas" ? "known_space_gas" : "known_space_ice";
    const ownsCrewRecovery = crewRecovery && spec.kind === "crew_recovery" &&
      flight.capsuleerGroupRecovery?.id === String(spec.ownerID) &&
      (!flight.retirementOperationID || d.canRecoverRetiringCrew?.(flight) === true);
    const previousMiningSettled = !flight.miningManifest ||
      ["credited", "delivered", "empty"].includes(flight.miningManifest.depositStatus);
    const ownsInitialIceClaim = !recoveringIceCargo && operation?.status === "outbound" &&
      operation.ownerID === String(spec.ownerID) && spec.kind === miningKind &&
      (miningKind === "known_space_gas" || String(flight.missionID || "") === operation.ownerID ||
        require("../../../_secondary/miningMissions/pirateIceTrip").ownsPirateIceTrip(flight, operation)) && previousMiningSettled &&
      !flight.encounterID && !flight.missionJourney && !flight.freightJobID &&
      !flight.dutyRelocation && !flight.retirementOperationID &&
      !(flight.replacementDemandIDs || []).length &&
      Number(spec.destination?.systemID) === Number(operation.systemID) &&
      Number(spec.destination?.anchorID) === Number(operation.site?.anchorID);
    const ownsResearchCollection = spec.kind === "manufacturer_research" &&
      flight.manufacturerTrip?.id === String(spec.ownerID) && flight.manufacturerTrip.status === "planned" &&
      spec.actorIDs?.length === 1 && spec.actorIDs[0] === flight.manufacturerTrip.actorID &&
      flight.actorIDs.includes(spec.actorIDs[0]) && !flight.missionJourney && !flight.encounterID &&
      !flight.freightJobID && !flight.missionID && !flight.dutyRelocation && !flight.retirementOperationID &&
      !flight.knownSpaceIceExpedition && !flight.gasExpedition && !(flight.replacementDemandIDs || []).length &&
      Number(spec.destination?.systemID) === Number(flight.manufacturerTrip.sourceSystemID) &&
      Number(spec.destination?.anchorID) === Number(flight.manufacturerTrip.sourceStationID);
    const ownsReturnedCargo = recoveringIceCargo && operation?.status === "recovery" &&
      operation.ownerID === String(spec.ownerID) && spec.kind === miningKind &&
      Number(spec.recoveryUnits) > 0 && Number(spec.recoveryUnits) === Number(operation.minedUnits) &&
      Boolean(flight.miningManifest) &&
      !operation.depositID && !operation.deliveryID &&
      flight.lastMissionJourney?.ownerID === operation.ownerID &&
      flight.lastMissionJourney.status === "returned" && !flight.missionJourney &&
      !flight.encounterID && (!flight.missionID || String(flight.missionID) === operation.ownerID) &&
      !flight.freightJobID &&
      !flight.dutyRelocation &&
      (!flight.retirementOperationID || d.canResumeIceCargo?.(flight, operation) === true) &&
      !(flight.replacementDemandIDs || []).length &&
      Number(spec.destination?.systemID) === Number(operation.destinationSystemID) &&
      Number(spec.destination?.anchorID) === Number(operation.destinationStationID);
    const ownsMiningContinuation = d.canContinueMining?.(flight, spec) === true;
    if ((!custody.unreserved(flight) && !ownsReturnedCargo && !ownsInitialIceClaim && !ownsCrewRecovery && !ownsResearchCollection && !ownsMiningContinuation) ||
        (crewRecovery && !ownsCrewRecovery) ||
        (recoveringIceCargo && !ownsReturnedCargo) || d.pinned(d.getSpaceRuntime(), flight, now)) {
      return fail("FLIGHT_RESERVED");
    }
    const route = d.getRoute(flight.routeID);
    const homeIndex = route && route.systemIDs.indexOf(Number(flight.currentSystemID));
    if (!ownsCrewRecovery && (homeIndex == null || homeIndex < 0)) return fail("JOURNEY_HOME_NOT_ON_ROUTE");
    const homeAnchor = ownsCrewRecovery
      ? d.liveOrigin(d.getSpaceRuntime(), flight) || d.getHomeAnchor(flight, route, Math.max(0, homeIndex || 0))
      : d.getHomeAnchor(flight, route, homeIndex);
    const itinerary = plan(flight, spec.destination, spec.kind, spec.ownerID);
    if (!homeAnchor || !itinerary) return fail("JOURNEY_ROUTE_UNAVAILABLE");
    const journey = {
      ownerID: String(spec.ownerID), kind: String(spec.kind || "reinforcement"),
      ...itinerary, cursor: 0, status: "outbound", stage: "waiting",
      readyAtMs: Math.max(now + Math.max(0, Number(spec.delayMs) || 0),
        flight.phase === "virtual_transit" ? Number(flight.nextTransitionAtMs) || now : now),
      startedAtMs: now, revision: 1, casualties: [], bookedCasualties: [], hulls: {},
      home: { systemID: Number(flight.currentSystemID), anchorID: homeAnchor.itemID,
        nodeIndex: homeIndex, direction: flight.direction,
        phase: homeAnchor.kind === "station" || homeAnchor.stationID ? "docked" : flight.phase },
      origin: copy(d.getOrigin(flight, route, homeIndex)),
    };
    if (ownsResearchCollection) journey.actorIDs = [...spec.actorIDs];
    if (recoveringIceCargo) {
      // Recovery transports the same surviving crew. Settling a dead pilot's
      // issued token does not issue a new ship for this existing cargo trip.
      journey.casualties = Object.keys(operation.equipmentLossSettlements || {});
      journey.bookedCasualties = journey.casualties.filter(actorID =>
        operation.equipmentLossSettlements[actorID].status === "complete");
    }
    journey.hulls = copy(flight.journeyHullState || {});
    delete flight.journeyHullState;
    flight.missionJourney = journey;
    d.capture(d.getSpaceRuntime(), flight);
    d.detachRoaming(flight, now);
    flight.phase = "mission_waiting";
    flight.virtualTravel = null;
    flight.nextTransitionAtMs = journey.readyAtMs;
    if (spec.holdPosition === true && flight.materialized &&
        itinerary.destination.systemID === Number(flight.currentSystemID) && d.landed(d.getSpaceRuntime(), flight)) {
      journey.holdingOrigin = copy(journey.origin);
      Object.assign(journey, { status: "arrived", stage: "holding", arrivedAtMs: now });
      flight.phase = "mission_holding";
      flight.nextTransitionAtMs = now + 60000;
    }
    // #507: a hull in a settled fight re-thinks only every 3-4.25 s (event-driven NPC thinks, port 261115.2); wake it so
    // it stops shooting and leaves on the same tick. One-off per order; parked/paused hulls stay as they are.
    wakeEntityIDs(flight.entityIDs);
    changed(flight, now);
    return { success: true, journey: copy(journey) };
  }
  function handoff(flightID, ownerID, spec, now = simNow()) {
    const flight = d.getFlight(flightID), previous = flight?.missionJourney;
    if (!custody.canHandoff(flight, ownerID) || !custody.unreserved(flight, { handoffOwnerID: ownerID }) ||
        d.pinned(d.getSpaceRuntime(), flight, now)) {
      return fail("JOURNEY_HANDOFF_NOT_READY");
    }
    if (spec.preserveHome === true) {
      const itinerary = plan(flight, spec.destination, spec.kind, spec.ownerID);
      if (!itinerary || !String(spec.ownerID || "").trim()) return fail("JOURNEY_ROUTE_UNAVAILABLE");
      const holding = itinerary.destination.systemID === Number(flight.currentSystemID) &&
        (itinerary.destination.anchorID === previous.destination.anchorID ||
        (spec.holdPosition === true && flight.materialized && d.landed(d.getSpaceRuntime(), flight)));
      d.capture(d.getSpaceRuntime(), flight);
      previous.origin = copy(d.liveOrigin(d.getSpaceRuntime(), flight) ||
        d.getAnchor(flight.currentSystemID, previous.destination.anchorID) || previous.origin);
      if (holding) previous.holdingOrigin = copy(previous.origin);
      else delete previous.holdingOrigin;
      Object.assign(previous, itinerary, { ownerID: String(spec.ownerID), kind: String(spec.kind),
        cursor: 0, status: holding ? "arrived" : "outbound", stage: holding ? "holding" : "waiting",
        readyAtMs: now, startedAtMs: now, revision: previous.revision + 1 });
      flight.nextTransitionAtMs = now;
      flight.phase = holding ? "mission_holding" : "mission_waiting";
      changed(flight, now);
      return { success: true, journey: copy(previous) };
    }
    // Synchronous ownership transfer at the actual arrival location. A failed
    // replacement order leaves the previous owner in charge of its ships.
    d.capture(d.getSpaceRuntime(), flight);
    const savedHulls = flight.journeyHullState;
    flight.journeyHullState = previous.hulls;
    flight.missionJourney = null;
    const result = assign(flightID, spec, now);
    if (!result.success) {
      flight.missionJourney = previous;
      flight.journeyHullState = savedHulls;
    } else {
      flight.missionJourney.casualties = copy(previous.casualties || []);
      flight.missionJourney.bookedCasualties = copy(previous.bookedCasualties || []);
    }
    return result;
  }
  function redirect(flightID, ownerID, target, now = simNow(), returning = false) {
    const flight = d.getFlight(flightID), j = flight && flight.missionJourney;
    if (!custody.owned(flight, ownerID)) return fail("JOURNEY_NOT_OWNED");
    const next = plan(flight, target, j.kind, j.ownerID, returning);
    if (!next) {
      // C32 r1-1: a pirate whose way home has no legal road (it stands in high-sec, or in low-sec reached only through
      // it) is not stranded: the return is ordered as a pending DATA MOVE home (tickJourney finishes it while virtual,
      // or holds it while a player watches). The owner releases custody on the normal 'returned' path.
      if (!(returning && pirateRefusal && Number(target?.systemID) > 0)) return fail("JOURNEY_ROUTE_UNAVAILABLE");
      d.prepareReturn?.(flight, now); // same return preparation as the flown way home (a miner drops its fleet / return work)
      j.pending = { destination: { systemID: Number(target.systemID), anchorID: target.anchorID }, returning: true, dataMove: true };
      d.endTravelLease?.(d.getSpaceRuntime(), flight);
      flight.nextTransitionAtMs = Math.min(flight.nextTransitionAtMs, now + 1000);
      wakeEntityIDs(flight.entityIDs);
      changed(flight, now);
      return { success: true };
    }
    const order = j.pending || { destination: j.destination, returning: j.status === "returning" };
    if (order.returning === returning && order.destination.systemID === next.destination.systemID &&
        order.destination.anchorID === next.destination.anchorID) return { success: true };
    if (returning) d.prepareReturn?.(flight, now);
    // Finish an issued warp or a gate transit before adopting the new route.
    // A tackle can hold this pending order indefinitely without deleting ships.
    j.pending = { destination: next.destination, returning };
    // The old leg is over; the next tick renews the lease if it flies on (a warp in progress keeps its flags).
    d.endTravelLease?.(d.getSpaceRuntime(), flight);
    flight.nextTransitionAtMs = Math.min(flight.nextTransitionAtMs, now + 1000);
    wakeEntityIDs(flight.entityIDs); // #507: a changed order (incl. return home) acts on the next tick
    changed(flight, now);
    return { success: true };
  }
  function returnHome(flightID, ownerID, now = simNow()) {
    const f = d.getFlight(flightID);
    return redirect(flightID, ownerID, f && f.missionJourney && f.missionJourney.home, now, true);
  }
  function targetAnchor(flight) {
    const j = flight.missionJourney;
    if (j.cursor < j.systemIDs.length - 1) return d.getGate(flight.currentSystemID, j.systemIDs[j.cursor + 1]);
    const anchor = d.getAnchor(flight.currentSystemID, j.destination.anchorID, flight);
    return d.resolveArrivalAnchor?.(flight, anchor) || anchor;
  }
  // combat-w3 (guard speed, owner 29 Oct): a help-call wing crosses a system with NO player in it three times as fast as the
  // clock says (8 jumps ~4 min instead of ~11); in a system with a player it flies at real speed.
  const CALL_OWNER = "protection:call:";
  // b26 help-call true speed (livingHelpCallTrueSpeedEnabled, on by default; an absent key reads off): with the switch on every wing flies at the clock's
  // real speed, seen or unseen (SPEC-b23-A6 C1); off = the x3 above, byte for byte.
  const callSpeed = flight => d.callTrueSpeed?.() !== true &&
    String(flight.missionJourney?.ownerID || "").startsWith(CALL_OWNER) &&
    !d.observed(d.getSpaceRuntime(), flight.currentSystemID) ? 3 : 1;
  // #269 H2: how long the mover will take from here, by its OWN clocks: every remaining jump costs one transit and
  // the legs (one per system, this one included) each cost the leg estimate. stepMs is one jump's worth, used to
  // judge whether the flight is still progressing. null when the flight is not on a planned route.
  // G3/G4 (rally batch 2b): the REAL route time. One leg per system, gate in -> gate out (the last one ends at the
  // destination anchor), each priced by the hull's own estimate, plus one transit per jump. `origin` is where the first
  // system's leg starts; `ids` are the systems still to fly (the current one first). null when an anchor does not resolve.
  function routeMs(flight, origin, ids, finalAnchor, speed) {
    const transitMs = d.transitMs() / speed;
    let total = 0, from = origin;
    for (let i = 0; i < ids.length; i++) {
      const last = i === ids.length - 1;
      const to = last ? finalAnchor : d.getGate(ids[i], ids[i + 1]);
      if (!from || !to) return null;
      total += Math.max(1000, d.estimate(flight, from, to) / speed);
      if (!last) { total += transitMs; from = d.getGate(ids[i + 1], ids[i]); }
    }
    return total;
  }
  function timing(flight) {
    const j = flight && flight.missionJourney, target = j && targetAnchor(flight);
    if (!j || !target || !Array.isArray(j.systemIDs)) return null;
    const at = Number(j.cursor) || 0;
    const jumps = Math.max(0, j.systemIDs.length - 1 - at);
    const speed = callSpeed(flight);
    const legMs = Math.max(1000, d.estimate(flight, j.origin, target) / speed);
    const transitMs = d.transitMs() / speed;
    const last = d.getAnchor(j.systemIDs[j.systemIDs.length - 1], j.destination.anchorID, flight);
    const rest = jumps > 0 ? routeMs(flight, j.origin, j.systemIDs.slice(at), last && (d.resolveArrivalAnchor?.(flight, last) || last), speed) : null;
    // A route whose later anchors do not resolve falls back to the old "current leg for every system" figure.
    return { jumps, etaMs: rest === null ? (jumps * transitMs) + ((jumps + 1) * legMs) : rest, stepMs: transitMs + legMs };
  }
  // G4: the time of the planned route from where the flight stands now, before any journey exists (nothing is booked).
  // { jumps, etaMs } or null when there is no route / no start anchor. Docked flights start at their route-end station.
  // `from` ({ fromSystemID, fromStationID }, optional): price from that station instead of where the flight stands
  // (the rally ETA of a pilot still on its home/offload leg is priced from its home berth).
  function plannedTiming(flight, spec, from) {
    if (!flight || !spec) return null;
    const dest = destination(spec, flight);
    const fromSystemID = from && Number(from.fromSystemID) > 0 ? Number(from.fromSystemID) : 0;
    const ids = dest && pathTo(fromSystemID || Number(flight.currentSystemID), dest.systemID, flight, "corp_op");
    if (!ids) return null;
    let origin = null;
    if (fromSystemID) {
      origin = Number(from.fromStationID) > 0 ? d.getAnchor(fromSystemID, Number(from.fromStationID), flight) : null;
      if (!origin) return null;
    } else if (flight.missionJourney && flight.missionJourney.origin) origin = flight.missionJourney.origin;
    else {
      const route = d.getRoute(flight.routeID);
      if (route && Array.isArray(route.systemIDs)) {
        const homeIndex = route.systemIDs.indexOf(Number(flight.currentSystemID));
        origin = d.getOrigin(flight, route, homeIndex >= 0 ? homeIndex : 0);
      } else {
        // A routeless mover (never flown): d.getOrigin reads route.edges and would throw. Start from where the
        // flight really is (its live position / docked anchor); nothing there = no price, never a crash.
        origin = d.liveOrigin ? d.liveOrigin(d.getSpaceRuntime(), flight) : null;
        // A DOCKED mover has no live entity (the real liveOrigin is null): start from the station it is docked at.
        if (!origin && flight.stationID) origin = d.getAnchor(flight.currentSystemID, flight.stationID, flight);
      }
      if (!origin) return null;
    }
    const anchor = d.getAnchor(dest.systemID, dest.anchorID, flight);
    const etaMs = routeMs(flight, origin, ids, anchor && (d.resolveArrivalAnchor?.(flight, anchor) || anchor), 1);
    return etaMs === null ? null : { jumps: ids.length - 1, etaMs };
  }
  function beginLeg(flight, now) {
    const j = flight.missionJourney, target = targetAnchor(flight);
    if (!target) { flight.lastError = "JOURNEY_ANCHOR_MISSING"; flight.nextTransitionAtMs = now + 10000; return; }
    j.stage = "travel";
    j.legStartedAtMs = now;
    j.legDurationMs = Math.max(1000, d.estimate(flight, j.origin, target) / callSpeed(flight));
    j.dueAtMs = now + j.legDurationMs;
    j.physicalStage = null;
    flight.phase = "mission_travel";
    flight.nextTransitionAtMs = j.dueAtMs;
  }
  // C32 r1-1: the journey ends 'returned' without flying the road: same fields as the normal return in completeLeg, the
  // flight is set at the journey's home first. Custody is the owner's, released as on any return (lastMissionJourney).
  function finishHomeByData(runtime, flight, j, now) {
    d.pirateNote?.("exit-home", flight, j.home.systemID, j.kind);
    d.capture(runtime, flight);
    d.cleanup(flight);
    flight.currentSystemID = j.home.systemID;
    flight.currentNodeIndex = j.home.nodeIndex;
    flight.direction = j.home.direction;
    flight.phase = j.home.phase === "docked" ? "docked" : "gate_arrival";
    flight.virtualTravel = null;
    flight.lastMissionJourney = { ownerID: j.ownerID, status: "returned", arrivedAtMs: now,
      casualties: [...j.casualties], bookedCasualties: [...(j.bookedCasualties || [])] };
    flight.journeyHullState = j.hulls;
    flight.missionJourney = null;
    d.resume(flight, now, j);
    changed(flight, now);
  }
  const noLegalRoad = (flight, systemID) => Boolean(d.pirateFlight?.(flight) && d.pirateRoute &&
    !d.pirateRoute(Number(flight.currentSystemID), Number(systemID)));
  // C32: a held wing, a recovering pilot and a ship fetch never tick a journey they cannot be given, so their owner asks
  // here whether they are moved by data: a pirate with NO legal road (that refusal only) and nothing tickJourney holds a
  // wing for. A materialized one is watched while a player is in its system; in an empty one the owner's cleanup takes
  // its hulls off the grid. `road` is for a mover that flies only that saved road (a ship fetch): the road is judged.
  function goHomeByData(flight, systemID, now, road = null) {
    const j = flight.missionJourney, runtime = d.getSpaceRuntime();
    if (!(road ? d.pirateGuard?.(flight, road) : noLegalRoad(flight, systemID)) ||
        d.returnPending?.(flight) || custody.tripHeld(flight) || j?.stage === "transit" && now < j.dueAtMs ||
        flight.materialized && (d.observed(runtime, flight.currentSystemID) || d.pinned(runtime, flight, now))) return false;
    d.pirateNote?.("exit-home", flight, systemID, j?.kind);
    return true;
  }
  function completeLeg(flight, runtime, now) {
    const j = flight.missionJourney;
    if (j.cursor < j.systemIDs.length - 1) {
      const source = flight.currentSystemID;
      if (flight.materialized) d.departure?.(runtime, flight,
        d.getGate(source, j.systemIDs[j.cursor + 1]), now);
      d.capture(runtime, flight);
      d.cleanup(flight);
      j.cursor++;
      flight.currentSystemID = j.systemIDs[j.cursor];
      j.origin = copy(d.getGate(flight.currentSystemID, source));
      j.stage = "transit";
      j.physicalStage = null;
      j.dueAtMs = now + d.transitMs() / callSpeed(flight);
      flight.phase = "mission_transit";
      flight.nextTransitionAtMs = j.dueAtMs;
      // Jumping into a system a player is in: the wing is on the grid at once, off the gate and
      // cloaked, and carries on after the cloak (BASE presence).
      if (d.jumpIn && d.observed(runtime, flight.currentSystemID) && d.jumpIn(runtime, flight, j.origin, now)) {
        j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
        j.stage = "waiting";
        j.readyAtMs = now + (d.jumpInCloakMs || 3000);
        flight.phase = "mission_waiting";
        flight.nextTransitionAtMs = j.readyAtMs;
      }
    } else {
      // #275 loads only after station arrival. An unobserved crossing has
      // reached that station, so its subsequent visible return starts there,
      // rather than rematerializing at the previous ingress gate.
      if (flight.manufacturerTrip && j.kind === "manufacturer_research" && !flight.materialized) j.origin = copy(targetAnchor(flight));
      // The wing warped here from where it spawned. The combat leash measures from the controller's home point, so
      // without a new one a wing shot after it arrives is "beyond leash" and walks home instead of fighting.
      if (flight.materialized) d.rehome?.(runtime, flight);
      // Landed: the loop has the hulls at once, a called wing fights on its own arrival.
      if (flight.materialized) d.endTravelLease?.(runtime, flight);
      j.status = j.status === "returning" ? "returned" : "arrived";
      j.arrivedAtMs = now;
      j.stage = "holding";
      j.physicalStage = null;
      flight.phase = "mission_holding";
      flight.nextTransitionAtMs = now + 60000;
      if (j.status === "arrived" && flight.family === "miner") dockMiningArrival(runtime, flight, targetAnchor(flight));
      if (j.status === "arrived" && securityRecovery(flight)) dockSecurityRecovery(d, runtime, flight, targetAnchor(flight));
      // combat-w3: a help-call wing engages the moment it lands, without waiting for any other wing.
      if (j.status === "arrived") d.onSettled?.(flight);
      if (j.status === "returned") {
        d.capture(runtime, flight);
        d.cleanup(flight);
        flight.currentNodeIndex = j.home.nodeIndex;
        flight.direction = j.home.direction;
        flight.phase = j.home.phase === "docked" ? "docked" : "gate_arrival";
        flight.virtualTravel = null;
        flight.lastMissionJourney = { ownerID: j.ownerID, status: "returned", arrivedAtMs: now,
          casualties: [...j.casualties], bookedCasualties: [...(j.bookedCasualties || [])] };
        // Surviving hull condition outlives the reservation and its return.
        flight.journeyHullState = j.hulls;
        flight.missionJourney = null;
        d.resume(flight, now, j);
      }
    }
  }
  // A worker journey that was shot or warned leaves by the escape ladder (livingMissionEscape) before
  // anything else moves it; it never calls this for guard / combat journeys.
  function jumpOn(flight, runtime, now) {
    const j = flight.missionJourney;
    if (!j || j.stage !== "travel" || j.cursor >= j.systemIDs.length - 1) return false;
    completeLeg(flight, runtime, now);
    changed(flight, now);
    return true;
  }
  // Back through the gate it just came in by: one step back on the SAME saved path, so the journey
  // (owner, kind, status, destination, home) is untouched and simply flies the leg again later.
  function stepBack(flight, runtime, now) {
    const j = flight.missionJourney;
    if (!j || j.cursor <= 0) return false;
    const source = flight.currentSystemID;
    const gate = d.getGate(source, j.systemIDs[j.cursor - 1]);
    if (!gate) return false;
    if (flight.materialized) d.departure?.(runtime, flight, gate, now);
    d.capture(runtime, flight);
    d.cleanup(flight);
    j.cursor--;
    flight.currentSystemID = j.systemIDs[j.cursor];
    j.origin = copy(d.getGate(flight.currentSystemID, source));
    j.stage = "transit";
    j.physicalStage = null;
    j.dueAtMs = now + d.transitMs();
    flight.phase = "mission_transit";
    flight.nextTransitionAtMs = j.dueAtMs;
    if (d.jumpIn && d.observed(runtime, flight.currentSystemID) && d.jumpIn(runtime, flight, j.origin, now)) {
      j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
      j.stage = "waiting";
      j.readyAtMs = now + (d.jumpInCloakMs || 3000);
      flight.phase = "mission_waiting";
      flight.nextTransitionAtMs = j.readyAtMs;
    }
    changed(flight, now);
    return true;
  }
  function runEscape(runtime, flight, now) {
    const escaping = d.escape ? d.escape(runtime, flight, now, { jumpOn, stepBack, targetAnchor }) : false;
    if (escaping) {
      // "quiet": only the flight's own wake moved, nothing saved changed.
      if (escaping === "quiet") d.schedule(flight, now); else changed(flight, now);
      return true;
    }
    return false;
  }
  // A leg whose 'aligning' or 'warping' stage ran past the ordinary warp bound (never landed, or the warp order was
  // refused for ever): fly the leg again from where the hulls actually are (the same fallback as an emptied system):
  // hulls off the grid, then respawned on the leg's own clock while observed, or finished virtually.
  function warpTimedOut(runtime, flight, j, now) {
    if (!warpStartedAtMs.has(j)) warpStartedAtMs.set(j, now);
    if (now - warpStartedAtMs.get(j) < JOURNEY_WARP_TIMEOUT_MS) return;
    warpStartedAtMs.delete(j);
    j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
    d.cleanup(flight);
    beginLeg(flight, now);
  }
  function tickJourney(runtime, flight, now) {
    const j = flight.missionJourney;
    if (!j) return false;
    // T3d v3: a quiet pass (virtual before and after, same leg and stage) saves the flight row only, below.
    const quietFrom = flight.materialized ? null : { stage: j.stage, status: j.status, cursor: j.cursor, revision: j.revision };
    if (d.returnPending?.(flight)) {
      // PUB6: keep the visit queued (as the held-trip path below does); a popped visit that is not rescheduled is lost for good.
      flight.nextTransitionAtMs = now + 1000; d.schedule(flight, now); return true;
    }
    // b22 #285 T2 / #269 H3: a work trip in an encounter it does not own is HELD where it stands: no next leg, no
    // warp, no dock, no escape out of the system. Derived from encounterID, so a restart keeps it and a vanished
    // encounter releases it (the conflict tick clears encounterID). Hull losses are still booked.
    if (custody.tripHeld(flight)) {
      // While the fight is ACTIVE the escape ladder stays available (a trip under real fire may still get out);
      // while it is only STAGING nothing may take the trip out of the system.
      if (d.encounterActive?.(flight) && runEscape(runtime, flight, now)) return true;
      if (flight.materialized) { d.recordLosses(runtime, flight, now); d.capture(runtime, flight); }
      warpStartedAtMs.delete(j);   // time held does not count toward the warp bound (#358)
      flight.nextTransitionAtMs = now + 1000;
      d.schedule(flight, now);
      return true;
    }
    if (runEscape(runtime, flight, now)) return true;
    if (flight.materialized) {
      d.recordLosses(runtime, flight, now);
      d.capture(runtime, flight);
      if (isMiningReturn(flight) && d.holdForCombat
          ? d.holdForCombat(runtime, flight, now) : d.pinned(runtime, flight, now)) {
        // b20 fight-wing-range: completeLeg's rehome sits below this return, so a leg that lands under fire rehomes here
        // (each hull sent on the leg's warp, once, on the grid); a hull of an arrived (holding) journey was rehomed on arrival.
        if (j.stage !== "holding") d.rehomeFightHulls?.(runtime, flight, now);
        warpStartedAtMs.delete(j);   // time held by a fight does not count toward the warp bound (#358)
        d.endTravelLease?.(runtime, flight);
        flight.nextTransitionAtMs = now + 1000;
        changed(flight, now);
        return true;
      }
    }
    // Past the pin: the flight is flying these hulls (npcEngagementPolicy.flightOwnsMovement).
    if (flight.materialized && j.stage !== "holding") d.travelLease?.(runtime, flight, now);
    if (j.casualties.length >= (flight.manufacturerTrip && j.actorIDs || flight.actorIDs).length) {
      d.cleanup(flight);
      flight.lastMissionJourney = { ownerID: j.ownerID, status: "lost", endedAtMs: now,
        casualties: [...j.casualties], bookedCasualties: [...(j.bookedCasualties || [])] };
      flight.missionJourney = null;
      // There are no survivors to move. The ordinary replacement ledger
      // owns the pilots and the next hull issue at their original base.
      flight.currentSystemID = j.home.systemID;
      flight.currentNodeIndex = j.home.nodeIndex;
      flight.direction = j.home.direction;
      flight.phase = "docked";
      flight.encounterID = null;
      d.resume(flight, now, j);
      changed(flight, now);
      return true;
    }
    // The saved transit deadline cannot be cut short by cancellation.
    if (j.stage === "transit" && now < j.dueAtMs) {
      flight.nextTransitionAtMs = j.dueAtMs;
      changed(flight, now);
      return true;
    }
    if (j.pending && (!flight.materialized || d.landed(runtime, flight))) {
      const next = plan(flight, j.pending.destination, j.kind, j.ownerID, j.pending.returning === true);
      if (next) {
        j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
        Object.assign(j, next, { cursor: 0, status: j.pending.returning ? "returning" : "outbound",
          stage: "waiting", readyAtMs: now, physicalStage: null, revision: j.revision + 1 });
        delete j.pending;
        delete j.holdingOrigin;
      } else if (j.pending.returning === true && pirateRefusal) {
        // C32 r1-1: nobody sees it -> home by data move (virtual only; a materialized one holds until unwatched).
        if (!flight.materialized) { finishHomeByData(runtime, flight, j, now); return true; }
        flight.lastError = "C32_PIRATE_HOLD_WATCHED";
      } else {
        flight.lastError = "JOURNEY_DIVERSION_ROUTE_UNAVAILABLE";
      }
    }
    if (j.stage === "waiting" && flight.materialized && !d.landed(runtime, flight)) {
      flight.nextTransitionAtMs = now + 1000;
      changed(flight, now);
      return true;
    }
    const legDue = (j.stage === "waiting" && now >= j.readyAtMs) || (j.stage === "transit" && now >= j.dueAtMs);
    if (legDue && incursionHold(flight, now)) { changed(flight, now); return true; }
    if (legDue) beginLeg(flight, now);
    if (j.stage === "travel") {
      const observed = d.observed(runtime, flight.currentSystemID);
      if (!observed && flight.materialized) {
        j.origin = copy(d.liveOrigin(runtime, flight) || j.origin);
        d.cleanup(flight);
        // Recompute the remaining crossing from the last actual position.
        beginLeg(flight, now);
      }
      if (observed && !flight.materialized) {
        // Retrying a full physical budget holds this leg rather than skipping an
        // observed gate. Rematerialization begins at the saved ingress/origin.
        // Where the leg's own clock says the wing is, not where the leg began: a player who
        // arrives mid-warp finds it in warp (BASE presence).
        const at = d.progressOrigin
          ? d.progressOrigin(runtime, flight, j.origin, targetAnchor(flight), j.legStartedAtMs, j.legDurationMs, now)
          : j.origin;
        if (!d.spawn(runtime, flight, at || j.origin)) {
          flight.nextTransitionAtMs = now + 1000;
          changed(flight, now);
          return true;
        }
        // Spawned on the line mid-warp: it is already travelling, not aligning from a standstill.
        if (at && at.midWarp === true && d.warpIngress && d.warpIngress(runtime, flight, targetAnchor(flight), now)) {
          j.physicalStage = "warping";
          warpStartedAtMs.set(j, now);
        }
      }
      if (flight.materialized) {
        if (!j.physicalStage) {
          if (d.nearTarget(runtime, flight, targetAnchor(flight))) {
            j.physicalStage = "dwell";
            j.dwellUntilMs = now + 5000;
          } else if (d.approach(runtime, flight, targetAnchor(flight))) {
            j.physicalStage = "approaching";
          } else if (d.warp(runtime, flight, targetAnchor(flight), now)) {
            j.physicalStage = "aligning";
            warpStartedAtMs.set(j, now);
          }
        } else if (j.physicalStage === "aligning") {
          if (d.tickWarp(runtime, flight, now)) { j.physicalStage = "warping"; warpStartedAtMs.set(j, now); }
          else warpTimedOut(runtime, flight, j, now);   // a refused warp order keeps this stage for ever otherwise
        } else if (j.physicalStage === "warping" && d.landed(runtime, flight)) {
          j.physicalStage = null;
          warpStartedAtMs.delete(j);
        } else if (j.physicalStage === "warping") {
          warpTimedOut(runtime, flight, j, now);
        } else if (j.physicalStage === "approaching") {
          if (d.nearTarget(runtime, flight, targetAnchor(flight))) {
            j.physicalStage = "dwell";
            j.dwellUntilMs = now + 5000;
          } else d.approach(runtime, flight, targetAnchor(flight));
        } else if (j.physicalStage === "dwell") {
          if (!d.nearTarget(runtime, flight, targetAnchor(flight)) || !d.landed(runtime, flight)) {
            j.physicalStage = null;
          } else if (now >= j.dwellUntilMs) completeLeg(flight, runtime, now);
        }
        // Keep the one-second physical cadence; a past deadline would be popped first forever.
        flight.nextTransitionAtMs = Math.max(now, Math.min(flight.nextTransitionAtMs, now + 1000));
      } else if (now >= j.dueAtMs) completeLeg(flight, runtime, now);
    } else if (j.stage === "holding") {
      flight.nextTransitionAtMs = now + 60000;
      if (securityRecovery(flight) && dockSecurityRecovery(d, runtime, flight, targetAnchor(flight))) {
        changed(flight, now); return true;
      }
      if (flight.family === "miner" && dockMiningArrival(runtime, flight, targetAnchor(flight))) {
        changed(flight, now); return true;
      }
      if (d.observed(runtime, flight.currentSystemID) && !flight.materialized) {
        if (!d.spawn(runtime, flight, j.holdingOrigin || targetAnchor(flight))) flight.nextTransitionAtMs = now + 1000;
        else if (j.status === "arrived") d.onSettled?.(flight);
      } else if (!d.observed(runtime, flight.currentSystemID) && flight.materialized) {
        d.cleanup(flight);
      }
    }
    // A quiet pass changes flight fields only (holding re-arm, a leg still flying). Any other pass (a leg begun or
    // completed, a spawn, capture or cleanup, a stage change, a materialised wing) keeps the whole-crew mark.
    const quiet = quietFrom && !flight.materialized && flight.missionJourney === j && j.stage === quietFrom.stage &&
      j.status === quietFrom.status && j.cursor === quietFrom.cursor && j.revision === quietFrom.revision;
    changed(flight, now, quiet ? FLIGHT_ONLY : undefined);
    return true;
  }
  function recover(flight, now) {
    const j = flight.missionJourney;
    if (!j) return false;
    if (j.physicalStage) {
      j.origin = copy(j.lastPosition || j.origin);
      j.physicalStage = null;
      j.stage = "waiting";
      j.readyAtMs = now;
    }
    flight.phase = `mission_${j.stage}`;
    if (j.stage === "holding" && securityRecovery(flight)) dockSecurityRecovery(d, d.getSpaceRuntime(), flight, targetAnchor(flight));
    if (flight.family === "miner" && j.stage === "holding") dockMiningArrival(d.getSpaceRuntime(), flight, targetAnchor(flight));
    return true;
  }
  function tick(runtime, flight, now) {
    try {
      return tickJourney(runtime, flight, now);
    } catch (error) {
      flight.lastError = `MISSION_JOURNEY:${error.message}`;
      flight.nextTransitionAtMs = now + 10000;
      changed(flight, now);
      d.onError?.(flight, error);
      return true;
    }
  }
  function resumeIceCargo(flightID, spec, now = simNow()) {
    return assign(flightID, spec, now, true);
  }
  function tickEscape(runtime, flight, now) {
    try {
      if (!flight.missionJourney || d.returnPending?.(flight) || custody.tripHeld(flight) && !d.encounterActive?.(flight)) return false;
      return runEscape(runtime, flight, now);
    } catch (error) {
      flight.lastError = `MISSION_JOURNEY:${error.message}`;
      flight.nextTransitionAtMs = now + 10000;
      changed(flight, now);
      d.onError?.(flight, error);
      return true;
    }
  }
  return { active, assign, resumeIceCargo, timing, plannedTiming,
    recoverCrew: (flightID, spec, now) => assign(flightID, spec, now, false, true),
    // C32: the legal low/null road for a pirate pilot (hunts and scouts judge candidates on it, with no flight).
    // A flight of another faction, or a world with no pirate rule wired, keeps the plain road of pathTo.
    piratePathTo: (source, target, flight) => {
      if (!d.pirateRoute || (flight && d.pirateFlight && !d.pirateFlight(flight))) return pathTo(source, target);
      if (Number(source) === Number(target)) return [Number(source)];
      const road = d.pirateRoute(Number(source), Number(target));
      return road ? checkedPath([...road], Number(source), Number(target), undefined, undefined) : null;
    },
    handoff, divert: redirect, cancel: returnHome, returnHome, tick, tickEscape, recover, pathTo, jumpOn, stepBack,
    incursionHold, goHomeByData, noLegalRoad };
}

// What the shared runtime needs to know about a flight on a mission journey, in
// the vocabulary of livingFlightAuthority. A mission journey borrows an ambient
// flight for the length of a sortie, so it stays in the population plan and
// keeps drawing from deployment supply -- but nothing may retask it while the
// reservation holds, and it flies its legs physically, so it feels bubbles and
// needs the observed tick that an idle ambient flight does not.
const missionAuthority = Object.freeze({
  id: "mission_journey",
  ownsFlight: (flight) => Boolean(flight && flight.missionJourney),
  routable: false,
  assignmentLabel: (flight) => `mission_${flight.missionJourney.status}`,
  needsObservedTick: (flight) => ["travel", "holding"].includes(flight.missionJourney.stage),
  respectsWarpDisruption: () => true,
  // A sortie still in transit runs its own drones and hostility posture. Once it
  // has arrived, the conflict runtime has the flight and this sync would aim it
  // at a player.
  keepsCombatSync: (flight) => flight.missionJourney.status !== "arrived",
});

module.exports = { createMissionJourneys, missionAuthority, canResumeRetiringIceCargo };
