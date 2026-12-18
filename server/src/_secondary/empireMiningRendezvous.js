"use strict";

const CLOSED = new Set(["complete", "lost", "cancelled"]);
const SEARCH_WORK_PER_PASS = 512;
const MAX_SEARCH_ORIGINS = 64;

// Reverse breadth-first searches find the nearest supplied escort without a
// route calculation per wing. Derived trees belong to this runtime/world,
// retain at most 64 origins, and reset when the static graph changes. Only the
// selected path is copied. Every timestamp shares 512 node/edge visits across
// request claims and replacement searches; an unfinished search defers work.
function createEscortSearch(d) {
  const searches = new Map();
  let graph = null, passAt = null, remaining = 0;
  function selector(rows, factionFor, supplied, now, typeID) {
    if (passAt !== now) { passAt = now; remaining = SEARCH_WORK_PER_PASS; }
    const byFaction = new Map();
    for (const flight of rows) {
      if (!d.ready(flight, now)) continue;
      const factionID = factionFor(flight);
      if (!byFaction.has(factionID)) byFaction.set(factionID, new Map());
      const origins = byFaction.get(factionID);
      if (!origins.has(flight.currentSystemID)) origins.set(flight.currentSystemID, []);
      origins.get(flight.currentSystemID).push(flight);
    }
    return function select(miner, factionID) {
      const origins = byFaction.get(factionID);
      if (!origins?.size) return { reason: "NO_AVAILABLE_ESCORT" };
      const atOrigin = id => (origins.get(id) || []).filter(f => d.ready(f, now) && supplied(f))
        .sort((a, b) => String(a.flightID).localeCompare(String(b.flightID)))[0];
      const local = atOrigin(miner.currentSystemID);
      if (local) return { escort: local, systemIDs: [miner.currentSystemID] };
      const currentGraph = d.graph?.();
      if (!currentGraph) return { reason: "NO_REACHABLE_SUPPLIED_ESCORT" };
      if (graph !== currentGraph) { graph = currentGraph; searches.clear(); }
      const key = `${factionID}:${miner.currentSystemID}:${d.mode?.(typeID) || 0}`;
      let search = searches.get(key);
      if (!search) {
        if (searches.size >= MAX_SEARCH_ORIGINS) searches.delete(searches.keys().next().value);
        search = { queue: [miner.currentSystemID], cursor: 0, edge: 0, opened: false,
          found: new Map([[miner.currentSystemID, { parent: null, jumps: 0 }]]) };
        searches.set(key, search);
      }
      function chosen(escort) {
        const systemIDs = [];
        for (let id = escort.currentSystemID; id != null; id = search.found.get(id).parent) systemIDs.push(id);
        return { escort, systemIDs };
      }
      let best = null;
      for (const [id] of origins) {
        const distance = search.found.get(id)?.jumps;
        if (distance == null || best && distance > best.jumps) continue;
        const escort = atOrigin(id);
        if (escort && (!best || distance < best.jumps ||
            String(escort.flightID).localeCompare(String(best.escort.flightID)) < 0)) best = { escort, jumps: distance };
      }
      // A BFS frontier cannot hide a closer origin than one already discovered.
      if (best) return chosen(best.escort);
      while (search.cursor < search.queue.length && remaining > 0) {
        const id = search.queue[search.cursor], edges = graph.get(id) || [];
        if (!search.opened) { remaining--; search.opened = true; d.visit?.("node", id); }
        while (search.edge < edges.length && remaining > 0) {
          const next = edges[search.edge++]; remaining--; d.visit?.("edge", next);
          if (search.found.has(next) || !d.allowed(factionID, next, typeID)) continue;
          search.found.set(next, { parent: id, jumps: search.found.get(id).jumps + 1 });
          search.queue.push(next);
          const escort = atOrigin(next);
          if (escort) return chosen(escort);
        }
        if (search.edge === edges.length) { search.cursor++; search.edge = 0; search.opened = false; }
      }
      return { reason: search.cursor < search.queue.length ? "ESCORT_ROUTE_SEARCH_PENDING" : "NO_REACHABLE_SUPPLIED_ESCORT" };
    };
  }
  return { selector };
}

const meetingInProgress = flight => Boolean(flight?.family === "miner" && flight.lowsecExpedition?.empireRequest &&
  ["rendezvous", "forming"].includes(flight.lowsecExpedition.status));
const waitingForEscort = flight => Boolean(flight?.family === "miner" && flight.lowsecExpedition?.empireRequest &&
  flight.lowsecExpedition.status === "rendezvous" && !flight.missionJourney);
const standby = flight => Boolean(flight?.lowsecExpedition?.empireRequest &&
  flight.lowsecExpedition.status === "complete" && flight.missionJourney?.kind === "security_standby" &&
  flight.missionJourney.ownerID === flight.lowsecExpedition.ownerID && flight.missionJourney.status === "arrived" &&
  !flight.missionJourney.pending);
const recoverLinkedVIP = (escort, miner) => !escort?.lowsecExpedition?.empireRequest ||
  Boolean(miner?.lowsecExpedition?.empireRequest && miner.lowsecExpedition.ownerID === escort.lowsecExpedition.ownerID &&
  miner.lowsecExpedition.escortFlightID === escort.flightID &&
  !CLOSED.has(miner.lowsecExpedition.status) && !meetingInProgress(miner));

function releaseSupersededEscort(flight) {
  const op = flight.lowsecExpedition, journey = flight.missionJourney;
  if (!op?.empireRequest || flight.family === "miner" || !journey || journey.ownerID === op.ownerID ||
      journey.ownerID === op.rendezvousHandoffOwnerID) return false;
  // Older saves can retain a revived trip beside a later traffic escort.
  // The later journey owns those ships; retire only the obsolete trip row.
  op.status = "cancelled";
  op.returnReason = "EXPEDITION_JOURNEY_REASSIGNED";
  return true;
}

// Only a selected wing needs this join. Two recorded simple paths contain at
// most twice the world's systems; no world graph or other escort is searched.
function recordedRoute(paths, source, target) {
  if (source === target) return [source];
  const graph = new Map();
  for (const path of paths.filter(Boolean)) for (let i = 1; i < path.length; i++) {
    for (const [a, b] of [[path[i - 1], path[i]], [path[i], path[i - 1]]]) {
      if (!graph.has(a)) graph.set(a, new Set());
      graph.get(a).add(b);
    }
  }
  const queue = [source], parents = new Map([[source, null]]);
  for (let i = 0; i < queue.length && !parents.has(target); i++) for (const next of graph.get(queue[i]) || []) {
    if (!parents.has(next)) { parents.set(next, queue[i]); queue.push(next); }
  }
  if (!parents.has(target)) return null;
  const path = [];
  for (let id = target; id != null; id = parents.get(id)) path.push(id);
  return path.reverse();
}

function route(op, source, target) {
  if (op.escortHomebound) return recordedRoute([op.rendezvousSystemIDs, op.escortHomeSystemIDs], source, target);
  // Entering the meeting system starts form-up while the escort may still be
  // settling its final gate transit. Keep that road until both wings arrive.
  const systems = ["rendezvous", "forming"].includes(op.status) ? op.rendezvousSystemIDs : op.systemIDs;
  if (!systems) return null;
  const a = systems.indexOf(source), b = systems.indexOf(target);
  if (a < 0 || b < 0) return null;
  return a <= b ? systems.slice(a, b + 1) : systems.slice(b, a + 1).reverse();
}

// The miner's saved operation reserves it while it remains docked. Once the
// escort enters that system, the miner travels to the same saved gate. Handoff
// then retains each wing's original home and hull/cargo custody, as in pirates.
function createRendezvous(d) {
  function assignEscort(miner, selection, now) {
    const op = miner.lowsecExpedition, escort = selection.escort;
    const previous = escort.lowsecExpedition, held = standby(escort), journey = escort.missionJourney;
    const homeSystemID = held ? journey.home.systemID : selection.systemIDs[0];
    const homePath = recordedRoute([selection.systemIDs, held && previous.escortHomeSystemIDs], op.meeting.systemID, homeSystemID);
    if (!homePath) return { success: false, errorMsg: "ESCORT_RECORDED_HOME_ROUTE_UNAVAILABLE" };
    op.escortFlightID = escort.flightID;
    escort.lowsecExpedition = { ...op, homeStationID: held ? journey.home.anchorID : escort.operationalBaseStationID,
      site: { ...op.site }, rendezvousSystemIDs: [...selection.systemIDs], escortHomeSystemIDs: homePath };
    if (held) escort.lowsecExpedition.rendezvousHandoffOwnerID = journey.ownerID;
    const spec = { ownerID: op.ownerID, kind: "mining_escort", destination: op.meeting, preserveHome: held };
    const result = held ? d.journeys.handoff(escort.flightID, journey.ownerID, spec, now)
      : d.journeys.assign(escort.flightID, spec, now);
    delete escort.lowsecExpedition.rendezvousHandoffOwnerID;
    if (!result.success) {
      if (held) escort.lowsecExpedition = previous;
      else { escort.lowsecExpedition.status = "cancelled"; escort.lowsecExpedition.returnReason = result.errorMsg; }
      d.mark(escort); return result;
    }
    delete op.lastError;
    d.mark(miner); d.mark(escort);
    return result;
  }
  function start(miner, selection, op, now) {
    const meeting = d.meetingPoint?.(miner, op.systemIDs);
    if (!meeting) return { success: false, errorMsg: "EXPEDITION_MEETING_POINT_UNAVAILABLE" };
    Object.assign(op, { status: "rendezvous", empireRequest: true, meeting });
    miner.lowsecExpedition = op;
    const result = assignEscort(miner, selection, now);
    if (!result.success) d.abort(miner, now, result.errorMsg);
    else d.mark(miner);
    return result;
  }
  function tick(miner, select, now) {
    const op = miner.lowsecExpedition;
    if (!op?.empireRequest || !["rendezvous", "forming"].includes(op.status)) return false;
    let escort = d.state().flights[op.escortFlightID];
    const cover = escort?.lowsecExpedition, held = escort?.missionJourney;
    if (cover?.ownerID === op.ownerID && cover.rendezvousHandoffOwnerID &&
        held?.ownerID === cover.rendezvousHandoffOwnerID && held.kind === "security_standby") {
      // A checkpoint inside capture can retain the old standby owner. Resume
      // that saved transfer, or restore the free standby before releasing its
      // waiting miner. Never borrow ships from an unrelated journey.
      const previousOwnerID = cover.rendezvousHandoffOwnerID;
      const result = d.journeys.handoff(escort.flightID, previousOwnerID,
        { ownerID: op.ownerID, kind: "mining_escort", destination: op.meeting, preserveHome: true }, now);
      delete cover.rendezvousHandoffOwnerID;
      if (!result.success) {
        cover.escortHomeSystemIDs = recordedRoute([cover.rendezvousSystemIDs, cover.escortHomeSystemIDs],
          escort.currentSystemID, held.home.systemID);
        Object.assign(cover, { ownerID: previousOwnerID, status: "complete", systemIDs: [escort.currentSystemID],
          minerHomeStationID: held.destination.anchorID });
        delete cover.minerFlightID;
        d.mark(escort); d.abort(miner, now, result.errorMsg); return true;
      }
      d.mark(escort);
    } else if (cover?.ownerID === op.ownerID && cover.rendezvousHandoffOwnerID && held?.ownerID === op.ownerID) {
      delete cover.rendezvousHandoffOwnerID; d.mark(escort);
    }
    const lost = !escort || escort.lowsecExpedition?.ownerID !== op.ownerID ||
      CLOSED.has(escort.lowsecExpedition?.status) ||
      escort.missionJourney && escort.missionJourney.ownerID !== op.ownerID ||
      escort.missionJourney?.casualties?.length > 0 &&
        escort.missionJourney.casualties.length >= escort.actorIDs.length ||
      !escort.missionJourney && escort.lastMissionJourney?.ownerID === op.ownerID && escort.lastMissionJourney.status === "lost";
    if (lost) {
      if (op.status === "forming") {
        // Arrival in the system starts form-up, not the trip. If its escort
        // dies before both reach the common point, redock the miner through
        // its existing journey while calling another escort.
        op.status = "rendezvous"; op.meetingReturn = true;
        const result = d.journeys.returnHome(miner.flightID, op.ownerID, now);
        if (!result.success) { d.abort(miner, now, result.errorMsg); return true; }
        d.mark(miner);
      }
      if (escort?.lowsecExpedition?.ownerID === op.ownerID) {
        escort.lowsecExpedition.status = "lost"; d.mark(escort);
      }
      const selection = select(miner, op.factionID, op.typeID);
      if (!selection.escort) {
        op.lastError = selection.reason;
        if (selection.reason !== "ESCORT_ROUTE_SEARCH_PENDING") d.abort(miner, now, selection.reason);
        else d.mark(miner);
        return true;
      }
      const result = assignEscort(miner, selection, now);
      if (!result.success) { d.abort(miner, now, result.errorMsg); return true; }
      escort = selection.escort;
    }
    if (!escort.missionJourney) {
      // A saved pairing without a journey is an interrupted claim, never a
      // reason to hold its miner forever. Reconcile through ordinary release.
      d.abort(miner, now, "MEETING_ESCORT_JOURNEY_UNAVAILABLE"); return true;
    }
    if (op.meetingReturn) {
      if (miner.missionJourney) return true;
      if (miner.lastMissionJourney?.ownerID === op.ownerID && miner.lastMissionJourney.status === "lost") {
        d.abort(miner, now, "MEETING_MINER_LOST"); return true;
      }
      delete op.meetingReturn; d.mark(miner);
    }
    if (op.status === "rendezvous" && escort.currentSystemID === op.meeting.systemID) {
      op.status = "forming";
      const result = d.journeys.assign(miner.flightID, { ownerID: op.ownerID, kind: "mining_expedition",
        destination: op.meeting }, now);
      if (!result.success) { op.status = "rendezvous"; op.lastError = result.errorMsg; }
      else escort.lowsecExpedition.status = "forming";
      d.mark(miner); d.mark(escort);
    }
    if (op.status !== "forming" || miner.missionJourney?.status !== "arrived" ||
        escort.missionJourney?.status !== "arrived") return true;
    if (miner.currentSystemID !== op.meeting.systemID || escort.currentSystemID !== op.meeting.systemID ||
        miner.missionJourney.destination.anchorID !== op.meeting.anchorID ||
        escort.missionJourney.destination.anchorID !== op.meeting.anchorID) {
      d.abort(miner, now, "EXPEDITION_MEETING_MISMATCH"); return true;
    }
    const spec = { ownerID: op.ownerID, kind: "mining_escort", preserveHome: true,
      destination: { systemID: op.site.systemID, anchorID: op.site.anchorID } };
    op.status = "outbound"; escort.lowsecExpedition.status = "outbound";
    const covered = d.journeys.handoff(escort.flightID, op.ownerID, spec, now);
    const moved = covered.success && d.journeys.handoff(miner.flightID, op.ownerID,
      { ...spec, kind: "mining_expedition" }, now).success;
    if (!moved) d.abort(miner, now, "EXPEDITION_MEETING_HANDOFF_FAILED");
    else { op.tripStartedAtMs = now; escort.lowsecExpedition.tripStartedAtMs = now; }
    d.mark(miner); d.mark(escort);
    return true;
  }
  function followRecovery(miner, now) {
    const op = miner.lowsecExpedition, escort = d.state().flights[op?.escortFlightID];
    if (!op?.empireRequest || op.tripStartedAtMs == null || !escort || escort.lowsecExpedition?.ownerID !== op.ownerID ||
        CLOSED.has(escort.lowsecExpedition.status)) return false;
    const recovering = Boolean(miner.capsuleerGroupRecovery), cover = escort.lowsecExpedition;
    if (!recovering && !cover.followingRecovery) return false;
    const vip = miner.missionJourney, guard = escort.missionJourney;
    const destination = vip?.pending?.destination || vip?.destination;
    if (!destination || guard?.ownerID !== op.ownerID) return false;
    d.defend?.(miner, escort, now);
    const current = guard.pending?.destination || guard.destination;
    if (current.systemID !== destination.systemID || current.anchorID !== destination.anchorID) {
      if (d.escortMayDepart?.(miner, escort) === false) return true;
      const result = d.journeys.divert(escort.flightID, op.ownerID, destination, now);
      if (!result.success) { cover.lastError = result.errorMsg; d.mark(escort); return true; }
    }
    if (!recovering && vip.status === "arrived" && !vip.pending && guard.status === "arrived" && !guard.pending) {
      delete cover.followingRecovery; d.mark(escort); return false;
    }
    if (!cover.followingRecovery) { cover.followingRecovery = true; d.mark(escort); }
    return true;
  }
  function finishEscort(escort, now) {
    const op = escort.lowsecExpedition, j = escort.missionJourney;
    if (!op?.empireRequest || op.tripStartedAtMs == null || !op.rendezvousSystemIDs ||
        j?.ownerID !== op.ownerID || j.status !== "arrived" || j.pending ||
        escort.currentSystemID !== op.systemIDs[0] || j.destination.anchorID !== op.minerHomeStationID) return false;
    const result = d.journeys.handoff(escort.flightID, op.ownerID, { ownerID: op.ownerID,
      kind: "security_standby", destination: j.destination, preserveHome: true }, now);
    if (!result.success) { op.lastError = result.errorMsg; d.mark(escort); return false; }
    op.status = "complete"; delete op.followingRecovery;
    d.stopDefending?.(op.ownerID); d.mark(escort);
    return true;
  }
  return { start, tick, followRecovery, finishEscort };
}

module.exports = { createEscortSearch, createRendezvous, route, waitingForEscort, meetingInProgress, standby, recoverLinkedVIP, releaseSupersededEscort,
  SEARCH_WORK_PER_PASS, MAX_SEARCH_ORIGINS, authority: {
    id: "empire_mining_request", ownsFlight: flight => Boolean(flight?.lowsecExpedition?.empireRequest &&
      !CLOSED.has(flight.lowsecExpedition.status)), routable: false,
    holdDeparture(flight, now) {
      if (!waitingForEscort(flight)) return false;
      flight.nextTransitionAtMs = now + 15000;
      flight.lastTransitionReason = "waiting-for-mining-escort";
      return true;
    },
  } };
