"use strict";

// The engine side of the help calls (callManager.js): builds the manager's `ops` from the living runtime's own pieces -- the
// protection factory (reserve / eligibleRoute: reach, mandate, path), the mission journeys (assign / divert / returnHome), the
// protection combat port (engageAttackers), scenes, sessions and BASE's events. Nothing here keeps state of its own; the call
// state is the manager's (memory only).
//
// d: state(), journeys, protection, combat, itemType, hullClass(typeID,type), highestClass, system(id), live(flight),
//    scene(flight), entity(flight,id), guardsOf(factionID), fleetOf(characterID), flightsInSystem(systemID),
//    neighbors(systemID), staticAnchors(systemID), now(), log, onPlayerEvent(name, fn) -> unsubscribe,
//    friendsOf(factionID) -> friendly faction IDs (governance/factionFriendship).
//    transitMs(), crossingMs() (optional) -> the journey clock at real speed (LUR getTransitMs / getCrossingMs; else clockMs).
//    trueSpeed() (optional) -> b26 livingHelpCallTrueSpeedEnabled; estimatePath(flight, systemIDs, destination, at, delayMs)
//    (optional) -> the runtime's real-clock trip estimate over a path (LUR estimateEmpireResponseTravel; Infinity = unknown).
//    sessions { findSessionByCharacterID }, securityBands { isLawfulSpace }, weaponsTimer { weaponsTimerUntil } -- handed in by the
//    runtime (a secondary mod reaches the engine only through its host, docs/MOD-API.md).

const { createCallManager, PREFIX } = require("./callManager");
const { PLAN, hunt } = require("./callPlan");

const KIND = "security_response";
// b20 help-call-near (SPEC-help-call-near-wings-20261104, owner 04 Nov 2026): a wave picks only wings whose route to the call's
// destination is <= 5 jumps AND whose arrival (journey clock at real speed + start delay) is <= 15 min; a wing that cannot leave
// for > 10 min is busy. One bounded walk of the gates per wave finds the near systems; at most 16 route searches per wave.
const NEAR = Object.freeze({ etaMs: 15 * 60_000, busyMs: 10 * 60_000, paths: 16 });

// The journey clock at real speed (IPL E2), the same numbers as LUR's getTransitMs / getCrossingMs (getDurationMs: livingModuleHost
// applyClamp over livingModuleClamps livingUniverse.virtualTransitSeconds / virtualSystemDwellSeconds and the server config, x 1000).
// Coordinator 6e2d2b78 FINAL-2 (b), 04 Nov 2026: d.transitMs / d.crossingMs when a host hands them in; else the SAME clamp helper
// over the server config, the clamp spec read from the config schema those clamps were written from (key, defaultValue,
// minValue; a secondary mod may not require livingModuleClamps itself). No copied numbers; a parity row in
// livingCallNearWings.test.js holds the result equal to the LUR clamps. Read at call time.
const CLOCK_KEYS = Object.freeze({ transit: "livingUniverseVirtualTransitSeconds", crossing: "livingUniverseVirtualSystemDwellSeconds" });
let clockSpecs = null;
function clockSpec(key) {
  if (!clockSpecs) {
    clockSpecs = new Map(require("../../config/schema/xeve").filter(entry => Object.values(CLOCK_KEYS).includes(entry.key))
      .map(entry => [entry.key, Object.freeze({ key: entry.key, fallback: entry.defaultValue, min: entry.minValue,
        ...(entry.maxValue !== undefined ? { max: entry.maxValue } : {}) })]));
  }
  return clockSpecs.get(key) || null;
}
function clockMs(handed, key) {
  if (handed) return Number(handed());
  const spec = clockSpec(key);
  return spec ? require("../../modApi").livingModuleHost.applyClamp(spec, require("../../config")) * 1000 : NaN;
}

function createCallEngine(d) {
  const { sessions, securityBands: bands, weaponsTimer } = d;
  const friendsOf = d.friendsOf || (() => []);
  const flightOf = id => d.state()?.flights[id] || null;
  const trueSpeed = () => d.trueSpeed?.() === true;
  // The route a divert really flies (journeys.pathTo), or null.
  const routeOf = (flight, systemID) => (flight && d.journeys.pathTo(Number(flight.currentSystemID), Number(systemID), flight, KIND)) || null;
  const distance = (a, b) => a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : Infinity;

  function sessionOf(characterID) {
    const session = sessions.findSessionByCharacterID(Number(characterID) || 0);
    if (!session) return { online: false, shipID: 0, systemID: 0, inSpace: false };
    const space = session._space || null;
    const docked = Boolean(session.stationid2 || session.stationid || session.stationID);
    return { online: true, shipID: Number(space?.shipID ?? session.shipID) || 0, systemID: Number(space?.systemID) || 0,
      inSpace: Boolean(space?.shipID) && !docked };
  }

  function wingPos(flightID) {
    const flight = flightOf(flightID);
    if (!flight) return null;
    const j = flight.missionJourney;
    return { systemID: Number(flight.currentSystemID), materialized: flight.materialized === true,
      arrived: Boolean(j && j.status === "arrived" && !j.pending), ownerID: j ? j.ownerID : null, status: j ? j.status : null };
  }

  // The wing's arrival time if it is near (IPL E1-E3), else null: jumps by the route the divert really flies (journeys.pathTo),
  // jumps x transit + (jumps + 1) x crossing at real speed, plus the time until it can leave (its journey leg or next transition;
  // unreadable = far).
  // b26 (SPEC-b23-A6 C2, livingHelpCallTrueSpeedEnabled): with the switch on, the trip is the runtime's real-clock estimate over
  // that same route to the call's destination anchor (slowest hull's align + warp per leg, one transit per jump), the helper the
  // raid response's Local ETA reads too. An estimate the runtime cannot make (no helper, a missing anchor) = far.
  function arrivalAt(flight, destination, at) {
    const systemID = Number(destination && destination.systemID);
    const route = routeOf(flight, systemID);
    const jumps = route ? route.length - 1 : Infinity;
    if (!Number.isFinite(jumps) || jumps > PLAN.huntJumps) return null;
    const j = flight.missionJourney;
    // #329: a docked guard with no journey is idle; a divert wakes it now, so its own next transition (a long dwell, or unreadable)
    // is not a delay. Any wing flying or holding a journey keeps the old rule.
    const idleDocked = flight.phase === "docked" && !j;
    const startAt = idleDocked ? at : Number(j && Number(j.dueAtMs) > 0 ? j.dueAtMs : flight.nextTransitionAtMs);
    const transit = clockMs(d.transitMs, CLOCK_KEYS.transit), crossing = clockMs(d.crossingMs, CLOCK_KEYS.crossing);
    if (!(startAt > 0) || !(transit >= 0) || !(crossing >= 0)) return null;
    const delay = Math.max(0, startAt - at);
    if (delay > NEAR.busyMs) return null;
    const real = trueSpeed();
    if (real && !d.estimatePath) return null;
    const eta = real ? Number(d.estimatePath(flight, route, destination, at, delay))
      : delay + jumps * transit + (jumps + 1) * crossing;
    if (!Number.isFinite(eta)) return null;
    return eta <= NEAR.etaMs ? at + eta : null;
  }

  // flightID -> etaAtMs of the roster's near wings. The gate walk drops the others in O(1); the nearest 16 in the ring (by
  // gates, a wing already on a call skipped) get a route search.
  function nearWings(roster, destination, at) {
    const systemID = Number(destination && destination.systemID);
    const ring = hunt(systemID, d.neighbors, PLAN.huntJumps);
    const inRing = roster.filter(f => ring.has(Number(f.currentSystemID)) &&
      !String(f.missionJourney?.ownerID || "").startsWith(PREFIX))
      .sort((a, b) => ring.get(Number(a.currentSystemID)) - ring.get(Number(b.currentSystemID)) ||
        String(a.flightID).localeCompare(String(b.flightID)));
    const near = new Map();
    for (const flight of inRing.slice(0, NEAR.paths)) {
      const etaAtMs = arrivalAt(flight, destination, at);
      if (etaAtMs !== null) near.set(flight.flightID, etaAtMs);
    }
    return near;
  }

  const ops = {
    // The attacker's weight: his ship's mass (square root, the unit of every power in this feature); a hull whose mass is
    // unknown counts as one frigate-sized unit rather than "unknown" (design sec 2).
    attackerProfile(args) {
      const typeID = Number(args.attackerShipTypeID) || 0;
      const type = typeID ? d.itemType(typeID) : null;
      const mass = Number(args.mass) > 0 ? Number(args.mass) : Number(type?.mass);
      return { strength: mass > 0 ? Math.sqrt(mass / 1_000_000) : 1,
        cls: typeID ? d.hullClass(typeID, type) : null };
    },
    highestClass: classes => d.highestClass(classes),
    session: sessionOf,
    isLawful: systemID => bands.isLawfulSpace(systemID),
    neighbors: systemID => d.neighbors(systemID),
    pilotsOfFaction: (systemID, factionID) =>
      d.flightsInSystem(systemID).filter(f => Number(f.homeFactionID) === Number(factionID)).length,
    // The static anchor nearest to a place (a gate, station or celestial a journey can fly to); no place: the first gate.
    anchorNear(systemID, position) {
      const anchors = d.staticAnchors(systemID).filter(a => a && a.position);
      if (!anchors.length) return 0;
      const pick = position
        ? anchors.reduce((best, a) => distance(a.position, position) < distance(best.position, position) ? a : best)
        : anchors.find(a => a.destinationSolarSystemID) || anchors[0];
      return Number(pick.itemID || pick.stationID) || 0;
    },
    gates(systemID, stationID) {
      const anchors = d.staticAnchors(systemID).filter(a => a && a.position);
      const station = anchors.find(a => Number(a.itemID || a.stationID) === Number(stationID));
      const gates = anchors.filter(a => a.destinationSolarSystemID);
      if (station) gates.sort((x, y) => distance(x.position, station.position) - distance(y.position, station.position));
      return gates.map(a => Number(a.itemID));
    },
    hullOf: flightID => { const f = flightOf(flightID); return (f && d.live(f)[0]?.itemID) || 0; },

    // Wave: reserve() over the faction's and friends' NEAR guard wings (nearWings; the others are dropped before reserve fills its
    // limit, the full roster still answers home defence). Mandate and area are judged at the attack system (reach); the path to
    // the destination (a hunt may be further on) is eligibleRoute's. The row below is the report that reserve() needs as evidence.
    // Hands back on the request: near (how many near wings there were) and etaAtMs (flightID -> pick ETA, the Monitor's read).
    pickWings(request) {
      const client = flightOf(request.victimFlightID);
      if (!client) return [];
      const evidence = [{ id: `call:${request.call.id}`, source: "witness", systemID: request.reach.systemID,
        observedAtMs: request.at, expiresAtMs: request.at + 3_600_000, strength: request.strength,
        ...(request.attackerClass ? { attackerClass: request.attackerClass } : {}) }];
      const roster = [request.call.factionID, ...friendsOf(request.call.factionID)].flatMap(factionID => d.guardsOf(factionID));
      const near = nearWings(roster, request.destination, request.at);
      request.near = near.size; request.etaAtMs = near;
      if (!near.size) return [];
      // b22 B5 item 4: against a player on a live SMALL lease the limit is the budget's free combat slots (the manager sets smallFree).
      const limit = request.smallFree !== undefined ? Math.min(request.limit, request.smallFree) : request.limit;
      const selected = d.protection.reserve(client, request.destination, evidence, request.required, request.ownerID, KIND,
        request.at, limit, { acceptPartial: true, roster, reach: request.reach, acceptCandidate: g => near.has(g.flightID),
          stepRank: request.stepRank, keepHome: true });
      return selected.map(f => f.flightID);
    },
    wingPos,
    // The sortie generation of a flight (b22 B5 item 4): the runtime's existing stock generations of its hulls, summed; a replacement
    // hull raises it. Handed in by the runtime (d.generationOf(flight)); 0 without one.
    generationOf: flightID => { const f = flightOf(flightID); return f && d.generationOf ? d.generationOf(f) : 0; },
    // A wing's own power (protection's estimate: hull mass x condition of its live guard hulls); null when the flight is gone.
    wingPower: flightID => { const f = flightOf(flightID); return f ? d.protection.power(f) : null; },
    weaponsTimerLeftMs(flightID) {
      const flight = flightOf(flightID);
      if (!flight || flight.materialized !== true) return 0;
      let left = 0;
      for (const entity of d.live(flight)) {
        const until = weaponsTimer.weaponsTimerUntil(entity);
        if (!until) continue;
        const scene = d.scene(flight);
        left = Math.max(left, until - (scene && scene.getCurrentSimTimeMs ? scene.getCurrentSimTimeMs() : d.now()));
      }
      return Math.max(0, left);
    },
    routeOk(wingID, victimID, destination) {
      const wing = flightOf(wingID), victim = flightOf(victimID);
      return Boolean(wing && victim && d.protection.eligibleRoute(wing, victim, destination, KIND));
    },
    redirect: (flightID, ownerID, destination, at) => Boolean(d.journeys.divert(flightID, ownerID, destination, at).success),
    returnHome: (flightID, ownerID, at) => { d.journeys.returnHome(flightID, ownerID, at); },
    owned: (flightID, ownerID) => flightOf(flightID)?.missionJourney?.ownerID === ownerID,
    jumpsTo(flightID, systemID) {
      const route = routeOf(flightOf(flightID), systemID);
      return route ? route.length - 1 : Infinity;
    },

    // The attacker's ship(s) on the grid of `systemID`.
    attackerShips(call, systemID) {
      const ids = [];
      for (const characterID of call.members) {
        const s = sessionOf(characterID);
        if (!s.inSpace || s.systemID !== Number(systemID)) continue;
        if (d.entity({ currentSystemID: systemID }, s.shipID)) ids.push(s.shipID);
      }
      return ids;
    },
    npcAttackers: (call, systemID) => d.combat.attackersPresent(systemID, [...call.attackerEntityIDs]),
    engage(call, flightIDs, targetIDs, at) {
      const guards = flightIDs.map(flightOf).filter(Boolean);
      if (guards.length) d.combat.engageAttackers(guards, { ownerID: call.ownerID }, targetIDs, at);
    },
    clearOrders: call => d.combat.clear({ ownerID: call.ownerID }),
    // #378: a wing whose attacker lost his ship lets go of that fight (hulls another pilot still fights are kept: the runtime's rule).
    releaseWing: (call, flightID) => (d.releaseWing ? d.releaseWing(flightID, [...call.members], "attacker-destroyed") : 0),
    // A fighter that left a fight fights again beside the first wave to land: its escape is cancelled and it takes the call's orders.
    rejoin(call, flightID, targetIDs, at) {
      const flight = flightOf(flightID);
      if (!flight || !d.rejoin) return false;
      d.rejoin(flight);
      d.combat.engageAttackers([flight], { ownerID: call.ownerID }, targetIDs, at);
      return true;
    },
  };

  // BASE's player events reach the manager only while a call is live (attached on the first open, detached on the last end).
  let detach = [];
  const characterOf = ship => Number(ship && ship.session && (ship.session.characterID || ship.session.charid)) || 0;
  const events = {
    attach(m) {
      if (detach.length || !d.onPlayerEvent) return;
      detach = [
        d.onPlayerEvent("playerEnteredSystem", (ship, systemID, fromGateID) =>
          m.onEntered(characterOf(ship), Number(ship.itemID) || 0, Number(systemID), Number(fromGateID) || 0, Number(ship.groupID) || 0)),
        d.onPlayerEvent("playerLeftSystem", ship => m.onLeft(characterOf(ship))),
        d.onPlayerEvent("playerDocked", (ship, stationID, systemID) => m.onDocked(characterOf(ship), stationID, systemID)),
        d.onPlayerEvent("playerUndocked", (ship, stationID, systemID) =>
          m.onUndocked(characterOf(ship), Number(ship.itemID) || 0, Number(systemID), Number(ship.groupID) || 0)),
        d.onPlayerEvent("playerLandedOnGrid", (ship, systemID) => m.onLanded(characterOf(ship), Number(systemID))),
      ];
    },
    detach() { for (const off of detach) { try { off(); } catch (_) { /* already gone */ } } detach = []; },
  };

  const manager = createCallManager({ now: d.now, log: d.log, fleetOf: d.fleetOf, ops, events, plan: d.plan, budget: d.huntBudget });
  return { manager, ops, events, shutdown() { events.detach(); manager.reset(); } };
}

module.exports = { createCallEngine, KIND, CLOCK_KEYS, clockSpec };
