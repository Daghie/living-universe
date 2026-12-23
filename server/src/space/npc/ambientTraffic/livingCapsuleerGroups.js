"use strict";
const { createGroupRecovery } = require("../../../_secondary/capsuleerRecovery/groups");
const { taskFor } = require("./livingCapsuleerRecovery");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));

function requirements(flight, actors) {
  if (flight.requiredCrew) return copy(flight.requiredCrew);
  const roles = new Set(actors.map(a => a.role)), result = {};
  const primary = ["hauler", "miner", "ice_miner", "salvager", "manufacturer", "shuttle", "courier", "market_operator"]
    .find(role => roles.has(role));
  if (primary) result[primary] = 1;
  else if (roles.has("pirate")) result.pirate = 1;
  else if (roles.has("police")) result.police = 1;
  else if (roles.has("escort")) result.escort = 1;
  else if (roles.size) result[actors[0].role] = 1;
  if (roles.has("mining_support") && flight.requiredMiningSupport === true) result.mining_support = 1;
  if (flight.family === "miner" && flight.lowsecExpedition?.escortFlightID) result.escort = 1;
  if (roles.has("escort") && (flight.riskBand !== "highsec" || flight.lowsecExpedition || flight.knownSpaceIceExpedition)) result.escort = 1;
  return result;
}

function createLivingCapsuleerGroups(d) {
  let groups;
  const namespace = d.namespace || "LU";
  const receiptKey = row => `${row.id}:${row.lossID}:${row.startedAtMs}`;
  // Diagnostics only: which resume step refused. Return values are unchanged.
  const refusals = new WeakMap();
  const refuse = (flight, reason) => { refusals.set(flight, reason); return false; };
  function checkpointed(flight, now) {
    const result = d.checkpoint(now);
    if (result !== true) refusals.set(flight, "checkpoint_failed");
    return result;
  }
  const logField = value => String(value ?? "unknown").replace(/[\r\n\u2028\u2029]+/g, " ").slice(0, 240);
  function home(flight) {
    const station = d.world.getStationByID(flight.homeStationID);
    if (station) return { stationID: Number(flight.homeStationID), systemID: Number(station.solarSystemID || station.systemID) };
    const homes = new Map(d.actors(flight).map(actor => d.pilotHome?.(actor)).filter(Boolean)
      .map(base => [base.stationID, base]));
    return homes.size === 1 ? copy(homes.values().next().value) : null;
  }
  function destination(row) {
    const stationID = Number(row.task.originStationID || row.home?.stationID);
    const station = d.world.getStationByID(stationID);
    return station && { stationID, systemID: Number(station.solarSystemID || station.systemID) };
  }
  function travel(flight, station, row, now) {
    if (!d.crew(flight).some(actor => !actor.flightID || actor.flightID === flight.flightID)) return { success: true, arrived: true };
    const target = { systemID: station.systemID, anchorID: station.stationID };
    if (!flight.missionJourney) {
      const result = d.journeys.recoverCrew(flight.flightID, { ownerID: row.id, kind: "crew_recovery", destination: target }, now);
      if (!result.success) return result;
    } else {
      const result = d.journeys.divert(flight.flightID, flight.missionJourney.ownerID, target, now);
      if (!result.success) return result;
    }
    d.journeys.tick(d.runtime(), flight, now);
    const arrived = flight.missionJourney?.status === "arrived" && !flight.missionJourney.pending;
    return { success: true, arrived, nextWakeAtMs: flight.nextTransitionAtMs };
  }
  groups = createGroupRecovery({ storage: d.storage,
    key: flight => encodeURIComponent(`${namespace}:${d.state().createdAtMs}:${flight.flightID}`),
    accept: row => row.id.startsWith(encodeURIComponent(`${namespace}:${d.state().createdAtMs}:`)),
    flight: id => d.state().flights[id], crew: d.crew,
    requirements: flight => requirements(flight, d.actors(flight)),
    home,
    task: (flight, loss) => ({ taskID: loss.continuation?.taskID || taskFor(flight), journey: copy(flight.missionJourney),
      routeID: flight.routeID, phase: flight.phase, nodeIndex: flight.currentNodeIndex, direction: flight.direction,
      missionID: loss.continuation?.missionID || flight.missionID, freightJobID: loss.continuation?.freightJobID || flight.freightJobID,
      originStationID: d.freightOrigin(flight), lossSystemID: flight.currentSystemID }),
    project(flight, row) {
      if (row.phase === "complete") delete flight.capsuleerGroupRecovery;
      else flight.capsuleerGroupRecovery = { id: row.id, phase: row.phase, station: copy(row.station),
        cancelAtMs: row.cancelAtMs, taskID: row.task.taskID };
      d.mark(flight);
    },
    fallback(flight, maxJumps) {
      if (!d.crew(flight).some(actor => !actor.flightID || actor.flightID === flight.flightID)) return home(flight);
      // Search only this casualty's finite neighbourhood, once. Route permission
      // and the faction's docking rights are checked before choosing a station;
      // no nearest-station teleport. The employer's own nearest base wins over
      // a nearer station the faction is only allowed to use.
      const allowed = stationID => !d.dockAllowed || d.dockAllowed(flight, stationID) === true;
      const bases = d.employerBases?.(flight) || new Set();
      const seen = new Set([flight.currentSystemID]), queue = [[flight.currentSystemID, 0]];
      let usable = null;
      for (let i = 0; i < queue.length && i < 2048; i++) {
        const [systemID, depth] = queue[i];
        const stations = d.world.getStationsForSystem(systemID).map(station => Number(station.stationID || station.itemID))
          .filter(stationID => (!usable || bases.has(stationID)) && allowed(stationID));
        if (stations.length && d.journeys.pathTo(flight.currentSystemID, systemID, flight)) {
          const base = stations.find(stationID => bases.has(stationID));
          if (base) return { stationID: base, systemID };
          usable ||= { stationID: stations[0], systemID };
        }
        if (depth >= maxJumps) continue;
        for (const gate of d.world.getStargatesForSystem(systemID)) {
          const next = Number(gate.destinationSolarSystemID);
          if (next && !seen.has(next)) { seen.add(next); queue.push([next, depth + 1]); }
        }
      }
      return usable;
    }, travel,
    // C32: a refuge 1.0.1 saved may have no legal road any more.
    refugeLost: (flight, station, result) => result?.errorMsg === "JOURNEY_ROUTE_UNAVAILABLE" &&
      d.journeys.noLegalRoad(flight, station.systemID),
    dock(flight, station, _row, now) {
      d.cleanup(flight); flight.phase = "docked";
      flight.currentSystemID = station.systemID; flight.nextTransitionAtMs = now + 3600000;
      d.sync(flight); d.mark(flight); return d.checkpoint(now);
    },
    resume(flight, row, now) {
      refusals.delete(flight);
      if (flight.capsuleerGroupResumedID === receiptKey(row)) return checkpointed(flight, now);
      if (row.task.journey) {
        const original = row.task.journey, ownerID = String(original.ownerID);
        const j = flight.missionJourney;
        if (ownerID.endsWith(":small:")) {
          // b22 B5 item 4 (C4): a SMALL hunt or help-call journey never resumes after a restart: its budget lease is memory only
          // and is gone. Retire it home instead of re-issuing the saved order as a native one. An owner-id string test, nothing more.
          if (j) d.journeys.returnHome(flight.flightID, j.ownerID, now);
        } else if (!j) {
          // No journey flew the fallback leg: re-issue the original owner's order.
          const result = d.journeys.assign(flight.flightID, { ownerID, kind: original.kind,
            destination: original.destination }, now);
          if (!result.success) return refuse(flight, `assign_failed:${result.errorMsg}`);
        } else {
          const result = d.journeys.divert(flight.flightID, j.ownerID, original.destination, now);
          if (!result.success) return refuse(flight, `divert_failed:${result.errorMsg}`);
          if (j.ownerID !== ownerID) {
            // The fallback leg was this record's own order. Hand the journey back
            // so the task owner (salvage, expedition, ice) recognises its flight.
            Object.assign(j, { ownerID, kind: String(original.kind), home: copy(original.home || j.home) });
          }
        }
      } else {
        const route = d.route(row.task.routeID);
        if (!route) return refuse(flight, "route_missing");
        let node = route.systemIDs.indexOf(flight.currentSystemID);
        if (node < 0) {
          // An off-route refuge still requires gates back to the original duty.
          const systemID = route.systemIDs[row.task.nodeIndex];
          const anchor = d.world.getStationsForSystem(systemID)[0] || d.world.getStargatesForSystem(systemID)[0];
          if (!anchor) return refuse(flight, "anchor_missing");
          const result = travel(flight, { systemID, stationID: Number(anchor.stationID || anchor.itemID) }, row, now);
          if (!result.success) return refuse(flight, `travel_failed:${result.errorMsg}`);
          if (!result.arrived) {
            refusals.set(flight, "travel_not_arrived");
            return { waiting: true, nextWakeAtMs: result.nextWakeAtMs };
          }
          node = row.task.nodeIndex;
        }
        flight.journeyHullState = flight.missionJourney?.hulls;
        flight.missionJourney = null; flight.routeID = row.task.routeID; flight.currentNodeIndex = node;
        flight.direction = row.task.direction; flight.phase = "docked"; flight.nextTransitionAtMs = now + 1000;
      }
      flight.capsuleerGroupResumedID = receiptKey(row);
      d.mark(flight); return checkpointed(flight, now);
    },
    resumeRefusal: flight => refusals.get(flight),
    fallbackLimit(flight, row) {
      d.log?.info?.(`[CapsuleerGroups] event=no_fallback_station group=${logField(row.id)} flightID=${logField(flight.flightID)}` +
        " reason=CAPSULEER_NO_STATION_WITHIN_FIVE_JUMPS cancelled=1");
    },
    resumeLimit(flight, row, reason, now) {
      d.log?.info?.(`[CapsuleerGroups] event=resume_limit group=${logField(row.id)} flightID=${logField(flight.flightID)}` +
        ` reason=${logField(reason)} cancelled=1`);
    },
    cancel: (flight, row, now) => d.cancelTask(flight, row, now),
    returnHome(flight, row, now) {
      // finish() already ran (its receipt is on the wing) and only the saved row lagged: no new order home.
      if (flight.capsuleerGroupFinishedID === receiptKey(row)) return { success: true, arrived: true };
      const station = destination(row);
      if (!station) return { success: false, errorMsg: "CAPSULEER_GROUP_RETURN_STATION_UNRESOLVED" };
      const result = travel(flight, station, row, now);
      // C32: a pirate wing with no legal road home would be refused every minute for ever; finish() puts it home by data.
      if (result.errorMsg === "JOURNEY_ROUTE_UNAVAILABLE" && d.journeys.goHomeByData(flight, station.systemID, now))
        return { success: true, arrived: true };
      return result;
    },
    finish(flight, row, now) {
      if (flight.capsuleerGroupFinishedID === receiptKey(row)) return d.checkpoint(now);
      const station = destination(row); if (!station) return false;
      d.cleanup(flight);
      flight.phase = "docked"; flight.currentSystemID = station.systemID;
      if (d.finishTask(flight, row, station, now) !== true) return false;
      // A wing put home without ever getting a journey keeps the hull state its surviving crew carries, no other.
      if (flight.missionJourney) flight.journeyHullState = flight.missionJourney.hulls;
      else {
        const crew = new Set(d.crew(flight).map(actor => actor.actorID));
        const kept = Object.entries(flight.journeyHullState || {}).filter(([actorID]) => crew.has(actorID));
        flight.journeyHullState = kept.length ? Object.fromEntries(kept) : undefined;
      }
      flight.missionJourney = null;
      flight.phase = "docked"; flight.currentSystemID = station.systemID;
      const route = d.route(flight.routeID), node = route?.systemIDs.indexOf(station.systemID);
      if (node >= 0) flight.currentNodeIndex = node;
      flight.capsuleerGroupFinishedID = receiptKey(row);
      flight.nextTransitionAtMs = now + 1000; d.sync(flight); d.mark(flight);
      return d.checkpoint(now);
    },
    error(error, context) {
      if (!d.log?.warn) { d.error?.(error, context); return; }
      d.log.warn(`[CapsuleerGroups] ${logField(error.message)}` + (context ? ` group=${logField(context.id)}` +
        ` flightID=${logField(context.flightID)} phase=${logField(context.phase)} reason=${logField(context.reason)}` : ""));
    },
    summary: d.log?.info ? stats => {
      const shown = stats.reasons.slice(0, 16), other = stats.reasons.slice(16).reduce((n, [, count]) => n + count, 0);
      d.log.info(`[CapsuleerGroups] event=blocked windowMs=${stats.windowMs} blocked=${stats.blocked}` +
        shown.map(([reason, count]) => ` ${logField(reason)}=${count}`).join("") + (other ? ` other=${other}` : ""));
    } : undefined,
  });
  return groups;
}

module.exports = { createLivingCapsuleerGroups, requirements };
