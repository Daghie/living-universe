"use strict";

// Haulers get 45 minutes to supply a grounded pilot's complete role fit at home.
// A confirmed loss of that freight permits an earlier capsule trip. A fetched
// fit may be another station's spare; it is still finite, exact and reserved once.
//
// A grounded pilot waits at its berth for a complete fit at its own station. When
// its faction already holds a complete fit (hull, modules, ammunition, drones)
// at another station, the pilot travels there, boards it through the ordinary
// deployment issue, and flies it home. Nothing is created and nothing is hauled:
// the fit changes hands once, at the station that holds it, and the pilot brings
// the ship back.
//
// THE TRIP
//
//   dispatch   the fit is RESERVED at the source station under the pilot's own
//              deterministic token, so two pilots cannot claim one fit;
//   outbound   the travel owner flies a real capsule on observed legs;
//   boarding   the same token is issued at that station. `factionStation` tells the
//              faction pool the station is authorized by the faction, not by the
//              pilot's employer, because the stock belongs to the faction;
//   returning  the pilot flies the issued ship home; its flight stays held until
//              every pilot of the flight is home with a ship (#245 whole flights).
//
// WHAT KEEPS IT SAFE
//
//   * The reservation and the issue use the token an ordinary draw would use, so a
//     replay after a restart finds the same operation instead of a second one.
//   * A trip is one record on the actor. A restart that finds a reservation but no
//     record releases it (`recover`); a failed or withdrawn trip releases it too.
//   * Waves are bounded: at most `perWave` pilots leave per wave, nearest first, ties
//     by actor number, and the whole pass is one scan of the actors plus a search
//     per distinct berth, not one per pilot.
//   * The route is the pilot's own legal travel: the same territory test every
//     flight of its corporation is held to (`allowsRoute`), so an empire pilot
//     keeps to its faction's highsec and a pirate to its own space. No route means
//     the pilot stays grounded with `fetchBlocked` saying why.

const BLOCKED_NO_FIT = "NO_COMPLETE_FIT_IN_FACTION";
const BLOCKED_NO_ROUTE = "NO_LEGAL_ROUTE_TO_STOCK";
const BLOCKED_NO_SURPLUS = "NO_SURPLUS_FIT_IN_FACTION";
const HAULER_WAIT_MS = 45 * 60_000;
const pirateSpace = require("./livingPirateSpace");
const { isPending: isSavePending } = require("../../../_secondary/persistencePending");

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createShipFetch({
  deploymentSupply, getLedger, resolveFit, worldData, territories, allowsRoute, getAuthority, reach,
  travelMs = jumps => Math.max(60_000, jumps * 120_000),
  originStationID, markActorDirty = () => {}, markMetaDirty = () => {},
  onBoard = () => {}, onReleased = () => {},
  perWave = 24, waveMs = 30_000, boardingMs = 60_000,
  isDocked = flight => flight && flight.phase === "docked",
  // The economy's view of the replacement a lost ship raised: snapshot() answers
  // actorID -> { demandID, status, inProgress }; closeForFetch() ends a demand a fetched
  // ship made unnecessary. Optional: without an economy there are no demands.
  replacementDemands = null,
  waitMs = HAULER_WAIT_MS, travel = null, checkpoint = () => true, warn = () => {},
  shipName = actor => actor.shipName || actor.profileID || "role fit",
  isPending = () => false,
  trace = null,
}) {
  trace ||= require("../../../_secondary/logisticsTrace").createLogisticsTrace({ write: warn });
  let nextWaveAtMs = 0;
  // The pilots that may have a ship set aside without a trip: all of them when a server starts (null), later only
  // those whose departure was withdrawn because the stock save failed.
  let unreleased = null;
  let resumed = false;

  // The resolver validates and serializes the whole doctrine on every call, which
  // is most of a wave's cost for 1,650 pilots who share a few dozen fits. Pilots
  // of one doctrine, hull, band and drone bay have the same items.
  const fits = new Map();
  function fitFor(actor) {
    const key = [actor.profileID, actor.doctrineID, actor.shipTypeID, actor.equipmentBand, actor.role,
      JSON.stringify(actor.droneBay || null)].join("|");
    if (fits.has(key)) return fits.get(key);
    if (fits.size >= 512) fits.clear();
    const fit = resolveFit(actor);
    fits.set(key, fit);
    return fit;
  }

  const busy = actor => Boolean(actor && actor.fetch);

  function isGrounded(state, actor) {
    if (!actor || actor.fetch || toInt(actor.awaitingStockShipTypeID) <= 0 || actor.stockDrawn === true) return false;
    if (isPending(actor)) return false;
    if (actor.stockReservationID || actor.retirementOperationID || actor.pendingIceDestruction) return false;
    if (actor.capsuleerRecovery) return actor.capsuleerRecovery.phase === "boarding";
    const flight = state.flights && state.flights[actor.flightID];
    return Boolean(flight && !flight.retirementOperationID && isDocked(flight));
  }

  function metrics(state) { return state.metrics || (state.metrics = {}); }
  function count(state, field, by = 1) { const m = metrics(state); m[field] = toInt(m[field]) + by; }

  function setBlocked(actor, reason) {
    if ((actor.fetchBlocked || null) === reason) return false;
    if (reason) actor.fetchBlocked = reason; else delete actor.fetchBlocked;
    markActorDirty(actor);
    return true;
  }

  function blockRoute(actor, origin, stationID, reason) {
    if (!setBlocked(actor, BLOCKED_NO_ROUTE)) return;
    warn(`[ShipFetch] pilot ${actor.pilot?.characterName || actor.pilot?.name || actor.actorID} (${actor.actorID}); ` +
      `ship ${shipName(actor)} (${actor.shipTypeID}); ` +
      `pilot at station ${origin} (system ${worldData.getStationByID(origin)?.solarSystemID || 0}); ` +
      `ship at station ${stationID} (system ${worldData.getStationByID(stationID)?.solarSystemID || 0}); ` +
      `${BLOCKED_NO_ROUTE}: ${reason}`);
  }

  function inOneCommit(run) {
    const pool = getLedger().factionResources;
    return pool && typeof pool.transaction === "function" ? pool.transaction(run) : run();
  }

  // One pilot's own trouble is named and stops no other.
  function each(actor, what, run) {
    try { run(); } catch (error) {
      if (isSavePending(error)) throw error;
      warn(`[ShipFetch] pilot ${actor.actorID}: ${what}: ${error.message}`);
    }
  }

  // Trips saved by an earlier server go on. Once only: a second time would forget the ship already flying.
  function resumeTrips(state, nowMs) {
    for (const actor of Object.values(state.actors || {})) {
      if (actor?.fetch?.nativeTravel) each(actor, "its saved trip was not taken up", () => travel?.recover(actor, nowMs));
    }
  }

  // Reservations left by a crash or a failed save between the ledger write and the actor write. All in one commit, the
  // lookups too: there only a pilot's own record can fail inside, while a save that is owed or refused ends the wave
  // and the next one tries them all again.
  function recover(state, nowMs) {
    let released = 0;
    inOneCommit(() => {
      for (const actor of unreleased ? [...unreleased].map(id => state.actors?.[id]) : Object.values(state.actors || {})) {
        if (!actor || actor.fetch || toInt(actor.awaitingStockShipTypeID) <= 0 || actor.stockDrawn === true) continue;
        each(actor, "the ship set aside for an earlier trip was not released", () => {
          const held = deploymentSupply.reservedFit(actor, toInt(actor.awaitingStockShipTypeID));
          if (held && deploymentSupply.cancelFit(actor, held, nowMs)) released += 1;
        });
      }
    });
    unreleased = new Set();
    return released;
  }

  function cancel(state, actor, nowMs) {
    const trip = actor.fetch;
    if (!trip) return false;
    if (trip.nativeTravel && travel && travel.cleanup(actor, trip, nowMs) === false) return false;
    if (trip.phase === "outbound") {
      if (!deploymentSupply.cancelFit(actor, { corporationID: trip.corporationID, token: trip.token,
        stationID: trip.sourceStationID }, nowMs)) return false;
    }
    delete actor.fetch;
    count(state, "fetchCancelled");
    markActorDirty(actor);
    trace.capsule(actor, trip, "cancelled");
    return true;
  }

  // Called only by the native confirmed-destruction owner. The reserved role
  // fit is at the source station, not in this capsule's wreck.
  function capsuleLost(state, actor, nowMs) {
    const trip = actor.fetch;
    if (!trip || trip.phase !== "outbound") return false;
    if (!deploymentSupply.cancelFit(actor, { corporationID: trip.corporationID,
      token: trip.token, stationID: trip.sourceStationID }, nowMs)) return false;
    // Freeze the next fit generation with the new wait. A later refused home
    // draw must not advance a cancelled token underneath its freight references.
    actor.stockGeneration = Number(actor.stockGeneration || 0) + 1;
    actor.stockLocationStationID = trip.originStationID;
    actor.currentSystemID = toInt(worldData.getStationByID(trip.originStationID)?.solarSystemID);
    actor.liveEntityID = 0; actor.state = "grounded";
    actor.awaitingStockSinceMs = nowMs;
    delete actor.fetchFreightLostAtMs;
    delete actor.fetch;
    count(state, "fetchCapsulesLost"); markActorDirty(actor);
    trace.capsule(actor, trip, "capsule lost");
    return true;
  }

  // The replacement a lost ship raised is no longer needed once the pilot has the
  // ship: the economy cancels it with a receipt, unless goods are already being
  // staged, in which case it finishes into stock. Idempotent, so it is tried at
  // boarding and again at arrival home.
  function settleDemand(state, actor, trip, ctx, nowMs) {
    const demand = ctx?.demands.get(String(actor.actorID)) || (trip.demandID && { demandID: trip.demandID, status: "pending" });
    if (!demand || demand.status !== "pending" || !replacementDemands || typeof replacementDemands.closeForFetch !== "function") return;
    // The economy is its own durability domain: a failure here must not undo a
    // ship that was issued. The trip is still open, so it is tried again on arrival.
    try {
      const result = replacementDemands.closeForFetch({ demandID: demand.demandID, actorID: actor.actorID,
        token: trip.token, nowMs });
      if (result && result.action === "closed") count(state, "fetchDemandsClosed");
    } catch (error) {
      count(state, "fetchDemandCloseFailures");
    }
  }

  function advance(state, actor, nowMs, ctx = null) {
    const trip = actor.fetch;
    if (!trip) return;
    const transport = trip.nativeTravel ? travel : null;
    const flight = state.flights && state.flights[actor.flightID];
    if (!flight || flight.retirementOperationID || actor.retirementOperationID) {
      // An outbound trip has only a reservation: give it back. A returning trip
      // already holds the issued ship, so it is left to complete below. Retirement
      // cannot settle while `actor.fetch` is set, and the batch gate is all-or-nothing.
      if (trip.phase === "outbound" || !flight) { cancel(state, actor, nowMs); return; }
      if (trip.phase !== "returning") return;
    }
    if (trip.phase === "outbound") {
      if (transport ? !transport.advance(actor, trip, nowMs) : nowMs < trip.arriveAtMs) return;
      const result = deploymentSupply.draw(actor, trip.shipTypeID, {
        stationID: trip.sourceStationID, nowMs, factionStation: true });
      if (result !== "drawn") {
        cancel(state, actor, nowMs);
        return;
      }
      onBoard(actor, nowMs);
      settleDemand(state, actor, trip, ctx, nowMs);
      trip.phase = "returning";
      trip.boardedAtMs = nowMs;
      trip.returnAtMs = nowMs + trip.travelMs;
      actor.stockLocationStationID = trip.sourceStationID;
      transport?.boarded(actor, trip, nowMs);
      count(state, "fetchBoarded");
      markActorDirty(actor);
      return;
    }
    if (trip.phase === "returning" && (transport ? transport.advance(actor, trip, nowMs) : nowMs >= trip.returnAtMs)) {
      settleDemand(state, actor, trip, ctx, nowMs);
      actor.fetchedShip = { token: trip.token, sourceStationID: trip.sourceStationID,
        homeStationID: trip.originStationID, returnedAtMs: nowMs };
      actor.stockLocationStationID = trip.originStationID;
      delete actor.fetch;
      actor.awaitingStockSinceMs = 0;
      delete actor.fetchFreightLostAtMs;
      count(state, "stockGroundedPilotsReleased");
      count(state, "fetchCompleted");
      onReleased(actor);
      markActorDirty(actor);
      trace.capsule(actor, trip, "home with ship");
    }
  }

  // Every system the pilot may legally travel to from its berth, each with its
  // path. Empire pilots follow their faction's highsec inside their base's
  // operating systems; any other corporation keeps to its base's operating systems.
  function routesFrom(state, flight, originSystemID, plan, cache) {
    const key = `${flight.homeCorporationID}:${flight.operationalBaseStationID}:${originSystemID}`;
    if (cache.has(key)) return cache.get(key);
    let routes = null;
    const base = plan.baseFor(flight);
    if (base && Array.isArray(base.operatingSystemIDs)) {
      // C32 r1-2: a pirate-faction pilot's stock run only reaches low/null space, decided HERE at the source, before
      // any fit is reserved (a refusal after reserveFit would leave the reservation behind).
      const pirate = pirateSpace.isPirateFlight(flight);
      const allowed = new Set(base.operatingSystemIDs.map(Number).filter(id => !pirate || pirateSpace.mayEnter(worldData, id)));
      const authority = getAuthority();
      const corporation = plan.empireCorporation(flight.homeCorporationID);
      routes = corporation
        ? authority.area(corporation.factionID, originSystemID, allowed.size, allowed)
        : (allowed.has(originSystemID)
          ? reach.paths(reach.reach(authority.graph, [originSystemID], id => allowed.has(id), Infinity))
          : new Map());
    }
    cache.set(key, routes);
    return routes;
  }

  function wave(state, nowMs, { force = false } = {}) {
    travel?.tick(state, nowMs, actor => advance(state, actor, nowMs));
    if (!force && nowMs < nextWaveAtMs) return null;
    nextWaveAtMs = nowMs + waveMs;
    const startedAt = process.hrtime.bigint();
    const summary = { moving: 0, grounded: 0, dispatched: 0, blockedNoFit: 0, blockedNoRoute: 0 };
    if (!resumed) { resumed = true; resumeTrips(state, nowMs); }
    if (!unreleased || unreleased.size) summary.recovered = recover(state, nowMs);
    const moving = [], grounded = [];
    const ctx = { demands: new Map() };
    if (replacementDemands && typeof replacementDemands.snapshot === "function") ctx.demands = replacementDemands.snapshot();
    for (const actor of Object.values(state.actors || {})) {
      if (!actor) continue;
      if (actor.fetch) moving.push(actor);
      else if (isGrounded(state, actor)) {
        if (!(Number(actor.awaitingStockSinceMs) > 0)) {
          actor.awaitingStockSinceMs = nowMs; markActorDirty(actor);
        }
        grounded.push(actor);
      }
    }
    // One ledger commit for the whole wave: every reservation, issue and release
    // below is otherwise its own flush of the stock table, which is what made a
    // 5,000-pilot genesis take 223 seconds. If the commit fails, the trips this wave
    // recorded are withdrawn so no pilot waits on a reservation that never landed.
    const started = [];
    summary.grounded = grounded.length;
    let stockCommitted = false;
    try {
      inOneCommit(() => {
        for (const actor of moving) advance(state, actor, nowMs, ctx);
        if (grounded.length > 0) dispatch(state, grounded, nowMs, summary, started, ctx);
      });
      stockCommitted = true;
      if (started.length && !checkpoint(nowMs)) throw Error("SHIP_FETCH_DEPARTURE_CHECKPOINT_PENDING");
      for (const actor of [...moving, ...started]) if (actor.fetch?.nativeTravel) travel?.track(actor, nowMs);
      for (const actor of started) trace.capsule(actor, actor.fetch, "started");
    } catch (error) {
      // The save may have failed after the ledger took the ships: the next wave gives back what is still set aside.
      if (!stockCommitted) for (const actor of started) { delete actor.fetch; unreleased.add(actor.actorID); }
      throw error;
    }
    summary.moving = moving.filter(actor => actor.fetch).length + started.length;
    if (grounded.length === 0) {
      const m = metrics(state);
      if (m.fetchBlockedNoFit || m.fetchBlockedNoRoute || m.fetchBlockedNoSurplus) {
        m.fetchBlockedNoFit = 0; m.fetchBlockedNoRoute = 0; m.fetchBlockedNoSurplus = 0; markMetaDirty();
      }
    }
    const m = metrics(state);
    if (toInt(m.fetchInProgress) !== summary.moving) { m.fetchInProgress = summary.moving; markMetaDirty(); }
    summary.ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    return summary;
  }

  // The pilot may use a spare; only already reserved/issued items are absent.
  function stationsHolding(holdings, factionID, fit) {
    let stations = null;
    for (const item of fit.items) {
      const here = holdings.get(`${factionID}:${item.typeID}`) || new Map();
      const list = [...here].filter(([, available]) => available >= item.quantity)
        .map(([stationID]) => stationID);
      stations = stations === null ? new Set(list) : new Set(list.filter(id => stations.has(id)));
      if (stations.size === 0) break;
    }
    return [...(stations || [])];
  }

  function dispatch(state, grounded, nowMs, summary, started = [], ctx = { demands: new Map() }) {
    const ledger = getLedger(), pool = ledger.factionResources;
    const holdings = new Map();
    for (const row of pool.listBalances()) {
      if (!(row.available > 0)) continue;
      const key = `${row.factionID}:${row.typeID}`;
      if (!holdings.has(key)) holdings.set(key, new Map());
      holdings.get(key).set(Number(row.stationID), Number(row.available));
    }
    const plan = territories.forState(state);
    const cache = new Map();
    const options = [];
    const planned = new Map();
    let noFit = 0, noRoute = 0, noSurplus = 0;
    for (const actor of grounded) {
      const flight = state.flights[actor.flightID];
      const fit = toInt(actor.awaitingStockShipTypeID) === toInt(actor.shipTypeID) ? fitFor(actor) : null;
      if (!fit) { noFit += 1; setBlocked(actor, BLOCKED_NO_FIT); continue; }
      const origin = toInt(originStationID(flight, actor));
      // Pilots of one faction and fit see the same stations, so this is computed
      // once per (faction, fit) for the wave, not per grounded pilot.
      let byFaction = planned.get(fit);
      if (!byFaction) planned.set(fit, byFaction = new Map());
      let found = byFaction.get(actor.factionID);
      if (!found) {
        found = {
          complete: stationsHolding(holdings, actor.factionID, fit),
        };
        byFaction.set(actor.factionID, found);
      }
      const complete = found.complete;
      const home = toInt(actor.capsuleerRecovery?.homeStationID || actor.homeStationID || origin);
      if (complete.includes(home)) {
        actor.awaitingStockSinceMs = 0; delete actor.fetchFreightLostAtMs;
        setBlocked(actor, null); markActorDirty(actor); continue;
      }
      if (nowMs - actor.awaitingStockSinceMs < waitMs &&
          !(Number(actor.fetchFreightLostAtMs) >= actor.awaitingStockSinceMs && Number(actor.fetchFreightLostAtMs) <= nowMs)) {
        setBlocked(actor, null); continue;
      }
      const stations = complete.filter(id => id !== origin);
      if (stations.length === 0) {
        if (complete.some(id => id !== origin)) { noSurplus += 1; setBlocked(actor, BLOCKED_NO_SURPLUS); }
        else { noFit += 1; setBlocked(actor, BLOCKED_NO_FIT); }
        continue;
      }
      const originStation = worldData.getStationByID(origin);
      const routes = originStation
        ? routesFrom(state, flight, toInt(originStation.solarSystemID), plan, cache) : null;
      const viable = [];
      for (const stationID of stations) {
        const station = worldData.getStationByID(stationID);
        const path = station && routes && routes.get(toInt(station.solarSystemID));
        if (path) viable.push({ stationID, path, jumps: path.length - 1 });
      }
      if (viable.length === 0) {
        noRoute += 1;
        blockRoute(actor, origin, stations[0], "no connected path inside the pilot's allowed operating area");
        continue;
      }
      viable.sort((a, b) => a.jumps - b.jumps || a.stationID - b.stationID);
      options.push({ actor, flight, fit, viable, origin, nearest: viable[0].jumps });
    }
    const requestAge = actor => Number(ctx.demands.get(String(actor.actorID))?.createdAtMs) || Number.MAX_SAFE_INTEGER;
    options.sort((a, b) => requestAge(a.actor) - requestAge(b.actor) ||
      a.nearest - b.nearest || String(a.actor.actorID).localeCompare(String(b.actor.actorID)));
    for (const option of options) {
      if (summary.dispatched >= perWave) break;
      const { actor, flight, fit } = option;
      let dispatched = false, refusal = BLOCKED_NO_SURPLUS;
      for (const candidate of option.viable) {
        const stillHeld = fit.items.every(item =>
          (holdings.get(`${actor.factionID}:${item.typeID}`)?.get(candidate.stationID) || 0) >= item.quantity);
        if (!stillHeld) continue;
        if (!allowsRoute(state, flight, { systemIDs: candidate.path }, worldData, plan)) { refusal = BLOCKED_NO_ROUTE; continue; }
        const held = deploymentSupply.reserveFit(actor, toInt(actor.awaitingStockShipTypeID), {
          stationID: candidate.stationID, nowMs, factionStation: true });
        if (held.status !== "reserved") continue;
        for (const item of fit.items) {
          const here = holdings.get(`${actor.factionID}:${item.typeID}`);
          here.set(candidate.stationID, here.get(candidate.stationID) - item.quantity);
        }
        const leg = travelMs(candidate.jumps);
        actor.fetch = {
          nativeTravel: Boolean(travel),
          phase: "outbound", corporationID: toInt(actor.corporationID), shipTypeID: toInt(actor.awaitingStockShipTypeID),
          token: held.token,
          sourceStationID: candidate.stationID, originStationID: option.origin,
          jumps: candidate.jumps, systemIDs: candidate.path.map(Number),
          dispatchedAtMs: nowMs, travelMs: leg, arriveAtMs: nowMs + leg + boardingMs,
          demandID: ctx.demands.get(String(actor.actorID))?.demandID || null,
        };
        delete actor.fetchBlocked;
        started.push(actor);
        count(state, "fetchDispatched");
        summary.dispatched += 1;
        markActorDirty(actor);
        dispatched = true;
        break;
      }
      // Every fit it could have had went to a pilot ahead of it (or no path was legal).
      if (!dispatched) {
        if (refusal === BLOCKED_NO_ROUTE) noRoute += 1; else noSurplus += 1;
        if (refusal === BLOCKED_NO_ROUTE) blockRoute(actor, option.origin, option.viable[0].stationID, "travel authority refused the route");
        else setBlocked(actor, refusal);
      }
    }
    const m = metrics(state);
    // Only pilots still waiting, and not yet given a trip, are blocked.
    if (m.fetchBlockedNoFit !== noFit || m.fetchBlockedNoRoute !== noRoute || m.fetchBlockedNoSurplus !== noSurplus) {
      m.fetchBlockedNoFit = noFit;
      m.fetchBlockedNoRoute = noRoute;
      m.fetchBlockedNoSurplus = noSurplus;
      markMetaDirty();
    }
    summary.blockedNoSurplus = noSurplus;
    summary.blockedNoFit = noFit;
    summary.blockedNoRoute = noRoute;
  }

  // Where a grounded pilot may legally travel from its berth: system -> path.
  function reachable(state, actor) {
    const flight = state.flights && state.flights[actor.flightID];
    const station = flight && worldData.getStationByID(toInt(originStationID(flight, actor)));
    if (!station) return new Map();
    return routesFrom(state, flight, toInt(station.solarSystemID), territories.forState(state), new Map()) || new Map();
  }

  return { wave, busy, cancel, capsuleLost, recover, advance, reachable, BLOCKED_NO_FIT, BLOCKED_NO_ROUTE, BLOCKED_NO_SURPLUS,
    // Test seam: start the next wave from a clean clock.
    resetClock() { nextWaveAtMs = 0; unreleased = null; resumed = false; } };
}

module.exports = { createShipFetch, HAULER_WAIT_MS, BLOCKED_NO_FIT, BLOCKED_NO_ROUTE, BLOCKED_NO_SURPLUS };
