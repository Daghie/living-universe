"use strict";

const DEFAULT_INTERVAL_MS = 10 * 60_000;
// Summary-time search bounds: kept pickups per faction window, gate searches
// per written summary and listed alternatives per sample.
const MAX_TRIPS = 256, MAX_SEARCHES = 32, MAX_OTHERS = 4;
const reasons = ["protected by factory", "no reachable crew", "value/hold cap", "already claimed", "other"];
const key = row => `${row.factionID}:${row.destinationStation.stationID}:${row.good.typeID}`;
const sourceKey = row => `${key(row)}:${row.sourceStation.stationID}`;
const logText = value => String(value ?? "?").replace(/[\r\n;|]/g, " ").slice(0, 80);
const bump = (map, id, count = 1) => map.set(id, (map.get(id) || 0) + count);
const counts = map => [...map].map(([id, count]) => `${id}=${count}`).join(",") || "none";
function distance(histogram) {
  const rows = [...histogram].sort((a, b) => a[0] - b[0]);
  const total = rows.reduce((n, row) => n + row[1], 0);
  if (!total) return "?/?";
  const middle = index => { let n = 0; for (const [jumps, count] of rows) { n += count; if (n > index) return jumps; } };
  return `${(middle(Math.floor((total - 1) / 2)) + middle(Math.floor(total / 2))) / 2}/${rows.at(-1)[0]}`;
}

let api = null;
const world = () => (api ||= require("../modApi")).worldData;
function defaultStation(stationID) {
  const row = world().getStationByID(stationID);
  return row && { systemID: row.solarSystemID, name: row.stationName };
}
const defaultGates = systemID => world().getStargatesForSystem(systemID)
  .map(gate => Number(gate.destinationSolarSystemID));

// One written summary's gate distances: a breadth-first map from each
// destination system, shared by every pickup and sample in that summary.
function createSummarySearch(station, gates) {
  const systems = new Map(), links = new Map(), maps = new Map();
  function systemOf(stationID) {
    if (!systems.has(stationID)) systems.set(stationID, Number(station(stationID)?.systemID) || 0);
    return systems.get(stationID);
  }
  function from(origin) {
    if (!maps.has(origin)) {
      if (!origin || maps.size >= MAX_SEARCHES) return null;
      const seen = new Map([[origin, 0]]), queue = [origin];
      for (let i = 0; i < queue.length; i++) {
        const system = queue[i];
        if (!links.has(system)) links.set(system, gates(system) || []);
        for (const next of links.get(system)) if (next && !seen.has(next)) { seen.set(next, seen.get(system) + 1); queue.push(next); }
      }
      maps.set(origin, seen);
    }
    return maps.get(origin);
  }
  // Every station of the faction holding enough lendable stock for the load
  // at the round's start, plus the alternatives the planner already checked.
  function compare(trip) {
    const distances = from(systemOf(trip.destination));
    if (!distances) return null;
    const jumps = stationID => distances.get(systemOf(stationID));
    const rows = new Map();
    for (const row of trip.checked) rows.set(row.stationID, { ...row, enough: row.available >= trip.quantity });
    for (const holder of trip.holders || []) {
      if (rows.has(holder.stationID) || holder.stationID === trip.source || holder.stationID === trip.destination) continue;
      if ((trip.factory ? holder.factorySurplus : holder.surplus) >= trip.quantity)
        rows.set(holder.stationID, { stationID: holder.stationID, reason: "not checked", enough: true });
    }
    const list = [...rows.values()].map(row => ({ ...row, jumps: jumps(row.stationID) })).sort((a, b) =>
      (a.jumps ?? Infinity) - (b.jumps ?? Infinity) || (a.reason === "not checked") - (b.reason === "not checked") || a.stationID - b.stationID);
    return { jumps: jumps(trip.source), list, distanceTo: jumps };
  }
  return { compare };
}

// Runtime-owned diagnostics only: one histogram and bounded pickup references
// per faction per online window. Round indexes die with the synchronous
// planning pass. Gate distances are searched only while a summary is written.
// No world records, stock writes, route queries, timers or persisted history.
function createLogisticsTrace({ write, clock = () => performance.now(), itemName = typeID => typeID,
  station = defaultStation, gates = defaultGates,
  enabled = !/^(0|false|off)$/i.test(process.env.EVEJS_LOGISTICS_TRACE || ""),
  intervalMs = Number(process.env.EVEJS_LOGISTICS_TRACE_INTERVAL_MS) || DEFAULT_INTERVAL_MS } = {}) {
  const windows = new Map();
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_INTERVAL_MS;
  function emit(line) { try { write?.(line); } catch { /* Diagnostics cannot refuse gameplay work. */ } }
  function windowFor(id) {
    if (!windows.has(id)) windows.set(id, { since: clock(), trips: 0, rounds: 0,
      crewJumps: new Map(), cargoJumps: new Map(), pickups: [], unmeasured: 0, samples: [], factoryCrews: 0 });
    return windows.get(id);
  }
  function beginRound() {
    if (!enabled) return null;
    const factions = new Map(), bills = new Map(), protectedSources = new Map();
    const requests = new Map(), groups = new Map(), routeOffers = new Map(), observations = new Map(), served = new Set();
    let holderIndex = null;
    function faction(id) {
      if (!factions.has(id)) factions.set(id, { stations: new Set(), held: new Map(),
        offers: 0, free: 0, half: 0, first: new Set(), took: 0, left: new Map() });
      windowFor(id);
      return factions.get(id);
    }
    function observe(row, reason) {
      if (!row?.factionLogistics) return;
      const id = sourceKey(row), previous = observations.get(id);
      // A usable crew disproves an earlier crew's refusal. Keep actual stock
      // claims separate: their current quantity is read at assignment below.
      if (reason === "usable" || previous !== "usable") observations.set(id, reason);
    }
    function request(row) {
      if (!(row.factoryNeed > 0)) return;
      const id = `${row.factionID}:${row.stationID}:${row.typeID}`;
      requests.set(id, { factionID: row.factionID, reason: "no stock offer" });
      faction(row.factionID);
    }
    function rejected(row) {
      if (!(row.factoryNeed > 0)) return;
      const entry = requests.get(`${row.factionID}:${row.stationID}:${row.typeID}`);
      if (entry) entry.reason = "no legal route";
    }
    function index(rows) {
      for (const row of rows) {
        if (!row.factionLogistics) continue;
        const id = key(row);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(row);
        if (!routeOffers.has(row.routeSpec)) routeOffers.set(row.routeSpec, []);
        routeOffers.get(row.routeSpec).push(row);
        if (row.factoryInputNeeded > 0) faction(row.factionID).offers++;
      }
    }
    function assigned(flight, chosen, remaining = null) {
      const id = chosen.factionID, f = faction(id), w = windowFor(id);
      w.trips++;
      bump(w.crewJumps, chosen.repositionJumps || 0); bump(w.cargoJumps, chosen.jumps);
      if (chosen.factoryInputNeeded > 0) { f.took++; w.factoryCrews++; served.add(key(chosen)); }
      const alternatives = (groups.get(key(chosen)) || []).filter(row => row.sourceStation.stationID !== chosen.sourceStation.stationID);
      const lost = row => {
        const view = remaining?.get(row) || row;
        if (!(view.sourceAvailable > 0) || !(view.destinationNeeded > 0)) return "already claimed";
        const observation = observations.get(sourceKey(row));
        return reasons.includes(observation) ? observation : "other";
      };
      // Keep references and checked causes only; the summary searches distances.
      const trip = { source: chosen.sourceStation.stationID, destination: chosen.destinationStation.stationID,
        quantity: chosen.quantity, factory: chosen.factoryInputNeeded > 0,
        holders: chosen.factionLogistics && !chosen.miningDropoff ? holderIndex?.get(`${id}:${chosen.good.typeID}`) : null,
        checked: alternatives.map(row => ({ stationID: row.sourceStation.stationID, name: row.sourceStation.name,
          available: row.sourceAvailable, reason: lost(row) })) };
      if (w.pickups.length < MAX_TRIPS) w.pickups.push(trip); else w.unmeasured++;
      if (w.samples.length < 3) w.samples.push({ trip, routeJumps: chosen.jumps,
        protected: (protectedSources.get(`${id}:${chosen.good.typeID}`) || []).map(row => row.stationID),
        head: `[LogisticsTrace] pickup sample faction=${id}; ${logText(chosen.good.name || chosen.good.typeID)} x${chosen.quantity}; ` +
          `to=${logText(chosen.destinationStation.name || chosen.destinationStation.stationID)}; source=${logText(chosen.sourceStation.name || chosen.sourceStation.stationID)}; ` +
          `crew/source=${chosen.repositionJumps || 0}j source/destination=${chosen.jumps}j` });
    }
    function sample(entry, search) {
      const { trip } = entry, result = search.compare(trip);
      const name = (stationID, known) => logText(known || station(stationID)?.name || stationID);
      const gap = value => `${value ?? "?"}j`;
      const planned = result && result.jumps !== entry.routeJumps ? ` (gates ${gap(result.jumps)})` : "";
      const others = result ? result.list.slice(0, MAX_OTHERS).map(row => `${name(row.stationID, row.name)}:${gap(row.jumps)} ${row.reason}`)
        : trip.checked.slice(0, MAX_OTHERS).map(row => `${name(row.stationID, row.name)}:?j ${row.reason}`);
      const shown = new Set(result ? result.list.slice(0, MAX_OTHERS).map(row => row.stationID) : []);
      const held = entry.protected.filter(id => id !== trip.source && id !== trip.destination && !shown.has(id))
        .map(id => ({ id, jumps: result?.distanceTo(id) })).sort((a, b) => (a.jumps ?? Infinity) - (b.jumps ?? Infinity) || a.id - b.id);
      for (const row of held) others.push(`${name(row.id)}:${gap(row.jumps)} protected`);
      return `${entry.head}${planned}; others=${others.join(" | ") || "none"}`;
    }
    return {
      observe, request, rejected, index, assigned,
      // The planner's own faction:item -> holder rows. Stored by reference.
      holders(sources) { holderIndex = sources; },
      planner(planner) {
        return { ...planner,
          chooseForFlight: (flight, stationID, rows, profile) =>
            planner.chooseForFlight(flight, stationID, rows, profile, observe),
          chooseRepositionForFlight(flight, stationID, rows, profile, options = {}) {
            const chosen = planner.chooseRepositionForFlight(flight, stationID, rows, profile, { ...options, observe });
            if (chosen) observe(chosen, "usable");
            return chosen;
          },
        };
      },
      refusedRoute(spec) {
        for (const row of routeOffers.get(spec) || []) observe(row, "no reachable crew");
      },
      bill(owner, batch, input) {
        faction(owner.factionID).stations.add(batch.station.stationID);
        bump(bills, `${owner.factionID}:${batch.station.stationID}:${input.typeID}`, input.quantity);
      },
      balance(row) {
        const held = Math.min(row.available, bills.get(`${row.factionID}:${row.stationID}:${row.typeID}`) || 0);
        if (!(held > 0)) return;
        bump(faction(row.factionID).held, row.typeID, held);
        const id = `${row.factionID}:${row.typeID}`;
        if (held >= row.available) {
          if (!protectedSources.has(id)) protectedSources.set(id, []);
          if (protectedSources.get(id).length < 4) protectedSources.get(id).push(row);
        }
      },
      freeCrew(id) { faction(id).free++; },
      inputShare(id, count) { faction(id).half += count; },
      offeredInputFirst(id, flight) { faction(id).first.add(flight.flightID); },
      finish(remaining, full = false) {
        for (const [id, request] of requests) {
          if (served.has(id)) continue;
          const rows = groups.get(id) || [];
          const reason = rows.length ? full ? "round full" : faction(request.factionID).free === 0 ? "no free crew"
            : rows.every(row => !((remaining?.get(row) || row).sourceAvailable > 0)) ? "already claimed"
              : observations.get(sourceKey(rows[0])) === "usable" ? "other" : observations.get(sourceKey(rows[0])) || "other"
            : request.reason;
          bump(faction(request.factionID).left, reason);
        }
        let search = null;
        for (const [id, f] of factions) {
          const w = windowFor(id); w.rounds++;
          if (clock() - w.since < interval) continue;
          search ||= createSummarySearch(station, gates);
          // Samples search first, so the search cap cannot leave them unmeasured.
          const samples = w.samples.map(entry => sample(entry, search));
          let farther = 0, measured = 0, unmeasured = w.unmeasured;
          const why = new Map();
          for (const trip of w.pickups) {
            const result = search.compare(trip);
            if (result?.jumps === undefined) { unmeasured++; continue; }
            measured++;
            const nearest = result.list.find(row => row.enough && row.jumps !== undefined);
            if (nearest && nearest.jumps < result.jumps) { farther++; bump(why, nearest.reason); }
          }
          emit(`[LogisticsTrace] pickup faction=${id}; trips=${w.trips}; jumps median/largest crew/source=${distance(w.crewJumps)} source/destination=${distance(w.cargoJumps)}; ` +
            `farther than nearest holder=${farther} of ${measured}${unmeasured ? ` (unmeasured ${unmeasured})` : ""}; reasons=${counts(why)}; rounds=${w.rounds}`);
          const held = [...f.held].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([typeID, quantity]) => `${logText(itemName(typeID))}=${quantity}`).join(",") || "none";
          emit(`[LogisticsTrace] factory faction=${id}; last round: protected factories=${f.stations.size}; held=${held}; offers=${f.offers}; ` +
            `free crews=${f.free}; half=${f.half}; offered first=${f.first.size}; took inputs=${f.took}; requests without crew=${counts(f.left)}; window input crews=${w.factoryCrews}`);
          for (const line of samples) emit(line);
          windows.delete(id);
        }
      },
    };
  }
  return {
    beginRound,
    hull(actor, stationID, token, shipTypeID = actor.shipTypeID, smallShipTypeID = null) {
      if (!enabled || actor.role !== "hauler" || actor.haulerMixVersion !== 1 || !actor.haulerSmallDoctrineID ||
          actor.doctrineID === actor.haulerSmallDoctrineID || Number(shipTypeID) === Number(smallShipTypeID)) return;
      emit(`[LogisticsTrace] hull pilot=${logText(actor.pilot?.characterName || actor.pilot?.name || actor.actorID)}; hull=${logText(itemName(shipTypeID))}; station=${stationID}; issue=${logText(token)}`);
    },
    capsule(actor, trip, outcome) {
      if (!enabled) return;
      emit(`[LogisticsTrace] capsule pilot=${logText(actor.pilot?.characterName || actor.pilot?.name || actor.actorID)}; from=${trip.originStationID}; to=${trip.sourceStationID}; outcome=${logText(outcome)}`);
    },
  };
}

module.exports = { createLogisticsTrace, DEFAULT_INTERVAL_MS };
