"use strict";
const { createPirateHunts } = require("../../src/space/npc/ambientTraffic/livingPirateHunts");

// Shared by pirateScoutAnchor.test.js (invented flights, fast lane) and pirateScoutAnchorWorld.test.js (flights of
// the real population plan). One system (1) with the anchors below, one (2) for the scouts to come from.
const at = (itemID, kind, extra = {}) => ({ itemID, kind, position: { x: itemID, y: 0, z: 0 }, ...extra });
const PLANET = at(100, "planet"), STATION = { stationID: 150, kind: "station", position: { x: 150, y: 0, z: 0 } };
const GATE_LOW = at(300, "stargate"), GATE_HIGH = at(500, "stargate"), SITE = at(700, "asteroidBelt"), SITE_2 = at(650, "asteroidBelt");
// One system (1) with prey, one (2) for the scouts to come from. Every seam is injected, as in livingPirateHunts.test.js.
function world({ extraScouts = 0, preyFlights = 1, countFamilyReads = null, scout = null, prey = null, actors: realActors = null, affiliation = null, mine = true, crowd = [], unissued = [], hunting = null, huntStartAllowed = null, journeysPatch = null, deploymentsPatch = null } = {}) {
  const logs = [], calls = { sites: 0 };
  const actors = realActors || {
    "scout-pilot": { actorID: "scout-pilot", shipTypeID: 2, corporationID: 10, pilot: {} },
    "prey-pilot": { actorID: "prey-pilot", shipTypeID: 1, corporationID: 40, liveEntityID: 0 },
  };
  // Every actor is issued its fit unless the test says otherwise (the intel only reports fully supplied prey).
  for (const a of Object.values(actors)) a.stockReservationID ||= `reservation:${a.actorID}`;
  const holding = (ownerID, kind, anchorID) => ({ ownerID, kind, status: "arrived", stage: "holding", home: { systemID: 2 },
    destination: { systemID: 1, anchorID }, casualties: [] });
  const flights = {
    scout: scout || { flightID: "scout", family: "pirate", pirateRole: "scout", currentSystemID: 2, actorIDs: ["scout-pilot"], entityIDs: [],
      dynamicRouteSpec: { offensiveSystemIDs: [1] } },
  };
  const scoutID = flights.scout.flightID;
  if (scoutID !== "scout") { flights[scoutID] = flights.scout; delete flights.scout; }
  for (let i = 0; i < preyFlights; i++) {
    const id = prey ? prey.flightID : i === 0 ? "prey" : `prey${i}`;
    const flight = prey ? { ...prey, currentSystemID: 1, entityIDs: [], missionJourney: holding(`miner:${id}`, "mining", 700) }
      : { flightID: id, currentSystemID: 1, actorIDs: ["prey-pilot"], entityIDs: [], missionJourney: holding(`miner:${id}`, "mining", 700) };
    if (countFamilyReads) {
      Object.defineProperty(flight, "family", { enumerable: true, get() { countFamilyReads.n++; return "miner"; } });
    } else if (!flight.family) flight.family = "miner";
    flights[id] = flight;
  }
  // Extra prey groups: { n, corporationID, anchorID, issued } -> n miners of that corporation holding at that anchor.
  crowd.forEach((group, g) => {
    for (let i = 0; i < group.n; i++) {
      const actorID = `crowd-${g}-${i}`, id = `crowd-flight-${g}-${i}`;
      actors[actorID] = { actorID, shipTypeID: 1, corporationID: group.corporationID, liveEntityID: 0, stockReservationID: `reservation:${actorID}`, ...(group.alliance ? { pilot: { allianceID: group.alliance } } : {}) };
      if (group.issued === false) unissued.push(actorID);
      flights[id] = { flightID: id, family: group.family || "miner", currentSystemID: 1, actorIDs: [actorID], entityIDs: [],
        ...(group.sheltered ? { fleeShelter: { systemID: 1, stationID: 150, attackerIDs: [], sinceMs: 1, shipID: 0 } } : {}),
        missionJourney: holding(`miner:${id}`, "mining", group.anchorID) };
    }
  });

  for (let i = 0; i < extraScouts; i++) flights[`scout${i}`] = { ...flights[scoutID], flightID: `scout${i}` };
  const state = { metrics: {}, actors, flights };
  const seams = {
    getCorporationAffiliation: affiliation || (id => ({ factionID: id === 10 ? 500012 : 500001 })),
    runtime: {
      journeys: {
        pathTo: (from, to) => (from === to ? [from] : [from, to]),
        assign(id, spec) {
          const f = state.flights[id];
          if (f.missionJourney) return { success: false };
          f.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, status: "outbound", home: { systemID: f.currentSystemID },
            destination: spec.destination, casualties: [] };
          return { success: true };
        },
        divert: () => ({ success: true }),
        // A hunt start takes custody of a scout that is holding on its own patrol.
        handoff(id, ownerID, spec) {
          const f = state.flights[id];
          if (!f.missionJourney || f.missionJourney.ownerID !== ownerID) return { success: false };
          f.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, status: "outbound", home: f.missionJourney.home,
            destination: spec.destination, casualties: [] };
          return { success: true };
        },
        returnHome() { return { success: true }; },
        ...(journeysPatch || {}),
      },
      machines: { getCorporationStockLedger: () => ({ deployments: { getIssue: (corp, reservationID) => {
        const actor = Object.values(actors).find(a => a.stockReservationID === reservationID);
        return actor && !unissued.includes(actor.actorID) ? { status: "issued", actorID: actor.actorID, shipTypeID: actor.shipTypeID } : null;
      } } }), isFlightAssignmentSupplied: () => true,
        isFlightPinnedByCombat: () => false, followFlightHuntGate: () => true },
      persistence: { markFlightDirty() {} },
      plan: { getRouteDefinition: () => null },
      pass: { open: () => ({ livingState: state }) },
    },
    world: { getStaticSceneForSystem: id => (id === 1 ? [PLANET, STATION, GATE_HIGH, GATE_LOW, ...(mine ? [SITE] : [])] : [at(900, "planet")]),
      getStargatesForSystem: () => [GATE_HIGH, GATE_LOW], getStationByID: () => null },
    policy: { isHuntingGround: hunting || (id => Number(id) > 0) },
    ...(huntStartAllowed ? { huntStartAllowed } : {}),
    hunterIntel: { canSee: () => false, fresh: () => [], clear() {} },
    registry: { getControllerByEntityID: () => null },
    equipment: { points: () => [], isPoint: () => false },
    orders: { enable() {}, reset() {}, set() {}, get: () => null },
    deployments: { permitsHunt: () => true, ...(deploymentsPatch || {}) },
    sites: { listLowsecMiningSites: id => { calls.sites++; return id === 1 && mine ? [{ anchor: SITE }] : []; } },
    npcEquipment: { resolveNpcHostileModuleDefinition: () => null },
    transition: { promote() {} },
    log: { info: line => logs.push(line), warn() {} },
  };
  const space = { scenes: new Map() };
  const hunts = createPirateHunts(seams);
  return { state, flights, logs, calls, hunts, space,
    tick(nowMs) { hunts.tick({ runtime: space, nowMs, pass: new Map([["livingState", state]]) }); } };
}


module.exports = { world, at, PLANET, STATION, GATE_LOW, GATE_HIGH, SITE, SITE_2 };
