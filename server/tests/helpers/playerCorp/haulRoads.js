"use strict";

// C97: a small map and a corp hauler flown over it by the PRODUCTION pieces: createCorpFlightRuntime (which builds the
// real livingMissionTravel / livingMissionJourney), createCorpFlightComposition (route book + haul mover) and, on a tree
// that has it, playerCorpHaulRoutes. Only the native ports (scenes, gates, seconds per leg) are stand-ins. It runs on the
// code before C97 as well (no haulRoutes then), so a row can show what the haulers flew before.
//
//   high-sec  A-C-D-E-B (4 jumps), C-F-G-E (the way around D), I (reached through low-sec only)
//   low-sec   A-L-B (2 jumps, the shortest), B-X-I, and the pocket Q: Q-R-S-B (3 jumps, two low-sec systems on the way)
//             or Q-P-A (one low-sec system on the way)
//   a to z    high-sec, on no road of this map: a row strings long ways of them (`road`)

const { createCorpFlightRuntime } = require("../../../src/_secondary/playerCorporations/playerCorpFlightsWiring");
const { createCorpFlightComposition } = require("../../../src/_secondary/playerCorporations/playerCorpFlightComposition");
const { createDangerMap } = require("../../../src/_secondary/livingDangerMap");

let haulRoutesModule = null;
try { haulRoutesModule = require("../../../src/_secondary/playerCorporations/playerCorpHaulRoutes"); } catch (error) {
  if (error.code !== "MODULE_NOT_FOUND") throw error;
}

const CORP = 98000001;
const CEO = 140000001;
const HAULER = 2129000114;
const T0 = 1_800_000_000_000;
const LEG_MS = 60_000;
const JUMP_MS = 10_000;
const FIRST = 30_000_000;
const SPARE = "abcdefghijklmnopqrstuvwxyz";
const NAMES = `ACDEBFGILXPQRS${SPARE}`.split("");
const S = Object.freeze(Object.fromEntries(NAMES.map((name, index) => [name, FIRST + index + 1])));
const HIGH = new Set(`ACDEBFGI${SPARE}`.split("").map((name) => S[name]));
const EDGES = "AL LB AC CD DE EB CF FG GE BX XI QR RS SB QP PA".split(" ");
const stationOf = (systemID) => 60_000_000 + (Number(systemID) - FIRST);
// The gates of the ways written as names: road("AabB", "ALB") -> Aa, ab, bB, AL, LB.
const road = (...ways) => ways.flatMap((way) => way.split("").slice(1).map((name, index) => way[index] + name));
const names = (systemIDs) => (systemIDs || []).map((id) => NAMES[Number(id) - FIRST - 1] || "?").join("");
// The flight's own time for a way of n jumps: a leg in every system, a transit per jump (livingMissionJourney routeMs).
const flightMs = (jumps) => (jumps + 1) * LEG_MS + jumps * JUMP_MS;

function gateMap(edges = EDGES) {
  const near = new Map(NAMES.map((name) => [S[name], []]));
  for (const [a, b] of edges) { near.get(S[a]).push(S[b]); near.get(S[b]).push(S[a]); }
  const stats = { shortest: 0 };
  function getShortestPath(from, to) {
    stats.shortest += 1;
    const previous = new Map([[Number(from), 0]]);
    const queue = [Number(from)];
    for (let i = 0; i < queue.length && !previous.has(Number(to)); i += 1) {
      for (const next of near.get(queue[i]) || []) if (!previous.has(next)) { previous.set(next, queue[i]); queue.push(next); }
    }
    if (!previous.has(Number(to))) return [];
    const out = [];
    for (let at = Number(to); at; at = previous.get(at)) out.push(at);
    return out.reverse();
  }
  return { getNeighborSystemIDs: (id) => near.get(Number(id)) || [], getShortestPath, stats,
    getJumpCount: (from, to) => { const way = getShortestPath(from, to); return way.length ? way.length - 1 : null; } };
}

// A small keyed store with the planner repo's shape (read answers a row or its children).
function memoryRepo(rows = {}) {
  return {
    rows,
    read(_table, at) {
      if (rows[at] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[at])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${at}/`)) data[key.slice(at.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write(_table, at, value) { rows[at] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove(_table, at) { delete rows[at]; return { success: true }; },
  };
}

// options: { home, edges, haulers, repo, simulations, clock, corporationID, haulRoutes: false, nullSec: names, real }
//   real: { topology, isHighSec, externalPorts, stationOf, gateBetween } = the real map and the LU runtime's own native ports.
function haulRoads(options = {}) {
  const clock = options.clock || { t: T0 };
  const real = options.real || {};
  const topology = real.topology || gateMap(options.edges);
  const isHighSec = real.isHighSec || ((id) => HIGH.has(Number(id)));
  const nullSec = new Set((options.nullSec || []).map((name) => S[name]));
  const berthOf = real.stationOf || stationOf;
  const systemOf = (where) => S[where] || Number(where);
  const blocked = new Set();
  let blockedVersion = 1;
  const danger = createDangerMap({ now: () => clock.t,
    blocked: { has: (id) => blocked.has(Number(id)), version: () => blockedVersion, ids: () => [...blocked], size: () => blocked.size } });
  const repo = options.repo || memoryRepo();
  const home = systemOf(options.home || "A");
  const members = new Map((options.haulers || [HAULER]).map((id) => [id, {
    characterID: id, memberID: id, corporationID: options.corporationID === undefined ? CORP : options.corporationID, allianceID: 0, state: "active", careerRole: "hauler",
    career: "industrialist", sub: "hauler", docked: true, homeSystemID: home, homeStationID: berthOf(home),
    activeHullID: "h", hangar: [{ hullID: "h", typeID: 648, name: "Badger" }], hulls: [{ hullID: "h", typeID: 648, itemID: 5001, name: "Badger" }],
  }]));
  const simulations = options.simulations || new Map([...members.keys()].map((id) => [id, { characterID: id, serial: 1, flight: null }]));
  const store = {
    getMember: (id) => members.get(Number(id)) || null,
    listMembers: () => [...members.values()],
    getSimulation: (id) => simulations.get(Number(id)) || null,
    saveSimulation(row) { simulations.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const haulRoutes = haulRoutesModule && options.haulRoutes !== false ? haulRoutesModule.createHaulRoutes({
    getCorporationRecord: (id) => (Number(id) === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    repo, topology: () => topology, isHighSec, isNullSec: real.isNullSec || ((id) => nullSec.has(Number(id))), dangerMap: () => danger,
    dangerIDsOf: (id) => [10_000_000_000 + Number(id)], now: () => clock.t,
  }) : null;
  const gate = (from, to) => (topology.getNeighborSystemIDs(from).includes(Number(to))
    ? { itemID: 50_000_000 + (Number(from) - FIRST) * 100 + (Number(to) - FIRST), kind: "stargate", destinationSolarSystemID: Number(to),
      position: { x: 1e9, y: 0, z: 0 }, radius: 0 } : null);
  const ports = (owner) => ({
    worldData: {
      getStaticSceneForSystem: (id) => [{ itemID: stationOf(id), kind: "station", position: { x: 0, y: 0, z: 0 }, radius: 0 }],
      getStationByID: () => ({}), getStargatesForSystem: (id) => topology.getNeighborSystemIDs(id).map((to) => gate(id, to)),
    },
    getSceneAnchor: () => null, getSpaceRuntime: () => ({ scenes: new Map() }), getGate: gate, marketTopology: topology,
    dangerMap: () => danger, observed: () => false, pinned: () => false, getLiveEntities: () => [], capture() {}, cleanup() {}, cleanupEntity() {},
    getStoredHull: () => null, estimate: () => LEG_MS, transitMs: () => JUMP_MS, ...owner,
  });
  const runtime = createCorpFlightRuntime({ store, externalPorts: real.externalPorts || ports, now: () => clock.t, log: null,
    haulWay: haulRoutes ? haulRoutes.journeyWay : undefined, getRoute: (id) => composition.routeBook.getRoute(id) });
  const composition = createCorpFlightComposition({ store, flights: runtime.flights, now: () => clock.t, log: null, wingsEnabled: () => false,
    waysOf: haulRoutes ? haulRoutes.ways : undefined, getShortestPath: topology.getShortestPath,
    gateBetween: real.gateBetween || ((from, to) => ({ sourceGateID: gate(from, to).itemID, destinationGateID: gate(to, from).itemID })) });
  const moverOf = (id = HAULER) => runtime.flights.ensure(members.get(id), clock.t);

  // Orders one haul; -> planTrip's answer.
  const order = (from, to, extra = {}) => composition.planTrip({ characterID: HAULER, kind: "courier", fromSystemID: systemOf(from), fromStationID: berthOf(systemOf(from)),
    toSystemID: systemOf(to), toStationID: berthOf(systemOf(to)), at: clock.t, ...extra });
  // Ticks the real engine until the journey ends (or `until` says so). -> the systems the ship was in, by name.
  function fly({ characterID = HAULER, until = () => false, limit = 200, ids = false } = {}) {
    const mover = moverOf(characterID);
    const seen = [mover.currentSystemID];
    for (let i = 0; i < limit && mover.missionJourney && mover.missionJourney.status !== "arrived" && !until(mover); i += 1) {
      clock.t = Math.max(clock.t, Number(mover.nextTransitionAtMs) || clock.t);
      runtime.flights.tickOnce(clock.t);
      if (seen[seen.length - 1] !== mover.currentSystemID) seen.push(mover.currentSystemID);
    }
    return ids ? seen : names(seen);
  }
  return {
    clock, composition, danger, flights: runtime.flights, haulRoutes, members, moverOf, order, fly, repo, simulations, store, topology,
    attack: (name, corporationID = CORP) => danger.onAttack({ factionID: 10_000_000_000 + corporationID, systemID: systemOf(name), atMs: clock.t }),
    incursion(...list) { blocked.clear(); for (const name of list) blocked.add(S[name]); blockedVersion += 1; },
    choose: (style) => haulRoutes.set({ corporationID: CORP, characterID: CEO, style }),
    stop: () => runtime.stop(),
  };
}

module.exports = { CEO, CORP, HAULER, HIGH, JUMP_MS, LEG_MS, S, T0, flightMs, gateMap, haulRoads, haulRoutesModule, memoryRepo, names, road, stationOf };
