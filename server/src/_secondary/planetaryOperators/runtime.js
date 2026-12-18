"use strict";

const path = require("node:path");
const engine = require(path.join(__dirname, "../../modApi"));
const { createPlanetaryOperators } = require("./index");
const { resolveConfig } = require("./config");

// Default wiring for the #260 planetary operators over the real world. Every
// world read here is lazy, so requiring this module never loads the SDE.
const PLANET_GROUP_ID = 7;
// Bounds on one faction's candidate scan (one faction per pulse).
const MAX_SYSTEMS = 96;
const MAX_CANDIDATES = 256;

function owners() { return engine.factionProductionOwners; }

function factionIDs() {
  return [...new Set(owners().EMPLOYERS.map(row => Number(row.factionID)))].sort((a, b) => a - b);
}

// The station a faction's planetary goods go to when no factory asked first:
// its industry company's operational HQ, else any of its employers' HQ.
function factionHub(factionID, livingState) {
  const view = engine.livingTerritories.forState(livingState);
  if (!view.present) return null;
  const employers = owners().EMPLOYERS.filter(row => Number(row.factionID) === Number(factionID))
    .sort((a, b) => Number(b.specialty === "industry") - Number(a.specialty === "industry") || a.corporationID - b.corporationID);
  for (const employer of employers) {
    const stationID = Number(view.corporation(employer.corporationID)?.operationalHQStationID) || 0;
    if (stationID > 0) return { corporationID: employer.corporationID, stationID };
  }
  return null;
}

// Owned territory is where the faction's corporations operate (their bases'
// operating systems, or a pirate's claimed home). P6: planets up to
// `nearbyJumps` outside it are candidates where the faction may route.
function territorySystems(factionID, livingState) {
  const view = engine.livingTerritories.forState(livingState);
  const systems = new Set();
  for (const corporation of view.corporations()) {
    if (Number(corporation.factionID) !== Number(factionID)) continue;
    for (const id of corporation.pirateTerritory?.claimedSystemIDs || []) systems.add(Number(id));
    for (const base of corporation.bases || []) {
      systems.add(Number(base.systemID));
      if (!corporation.pirateTerritory) for (const id of base.operatingSystemIDs || []) systems.add(Number(id));
    }
  }
  return systems;
}

// Owner decision (4 Oct 2026): pirate operators also use planets along their
// lowsec corridors (the systems the corridor authority admits for the
// faction's mining expeditions and hauling), nearest to the pirate home
// first, at most `limit` systems.
function corridorSystems(factionID, world, limit, authority = engine.livingLowsecCorridors.forWorld(world)) {
  const best = new Map();
  for (const corridor of authority.corridors || []) {
    if (Number(corridor.pirateFactionID) !== Number(factionID)) continue;
    for (const row of corridor.admitted || []) {
      const id = Number(row.systemID), jumps = Number(row.pirateJumps) || 0;
      if (id > 0 && !(best.get(id) <= jumps)) best.set(id, jumps);
    }
  }
  return [...best].sort((a, b) => a[1] - b[1] || a[0] - b[0]).slice(0, limit).map(([id]) => id);
}

function createWorldCandidates({ world, authority, config, corridors = corridorSystems }) {
  const settings = resolveConfig(config);
  return function candidates(factionID, livingState) {
    const hub = factionHub(factionID, livingState);
    const owned = territorySystems(factionID, livingState);
    if (!owned.size) return { planets: [], hubStationID: hub?.stationID || null, blocker: "PI_NO_TERRITORY" };
    const pirate = Boolean(owners().EMPLOYERS.find(row => Number(row.factionID) === Number(factionID))?.pirate);
    const map = authority();
    const allowed = id => pirate || map.permits(factionID, id);
    // Pirate corridor systems rank after home and base systems and before
    // nearby planets; they are working space, not "outside territory".
    const corridor = new Set(pirate ? corridors(factionID, world, settings.maxCorridorSystems)
      .map(Number).filter(id => !owned.has(id)) : []);
    // Breadth-first out of owned space, bounded by jumps and system count.
    const jumps = new Map([...owned, ...corridor].sort((a, b) => a - b).map(id => [id, 0]));
    let frontier = [...jumps.keys()];
    for (let depth = 1; depth <= settings.nearbyJumps && frontier.length; depth++) {
      const next = [];
      for (const id of frontier) for (const neighbor of map.graph.get(id) || []) {
        if (jumps.has(neighbor) || !allowed(neighbor)) continue;
        jumps.set(neighbor, depth);
        next.push(neighbor);
      }
      frontier = next;
    }
    const rank = id => owned.has(id) ? 0 : corridor.has(id) ? 1 : 2;
    const systems = [...jumps].sort((a, b) => a[1] - b[1] || rank(a[0]) - rank(b[0]) || a[0] - b[0]).slice(0, MAX_SYSTEMS);
    const planets = [];
    for (const [systemID, distance] of systems) {
      if (planets.length >= MAX_CANDIDATES) break;
      // The pickup berth is a real station in the planet's own system.
      const berth = world.getStationsForSystem(systemID).map(row => Number(row.stationID)).sort((a, b) => a - b)[0];
      if (!berth) continue;
      for (const celestial of world.getCelestialsForSystem(systemID)) {
        if (Number(celestial.groupID) !== PLANET_GROUP_ID && String(celestial.kind).toLowerCase() !== "planet") continue;
        planets.push({ planetID: Number(celestial.itemID), typeID: Number(celestial.typeID), systemID,
          berthStationID: berth, outsideTerritory: !owned.has(systemID) && !corridor.has(systemID),
          ...(corridor.has(systemID) ? { corridor: true } : {}), jumps: distance });
        if (planets.length >= MAX_CANDIDATES) break;
      }
    }
    return { planets, hubStationID: hub?.stationID || null, blocker: planets.length ? null : "PI_NO_ELIGIBLE_PLANET" };
  };
}

// Capsuleer staffing (#257): an operator works while its flight exists, is not
// retiring, holds no one-hour task hold, and has a pilot who is not mid-recovery.
function staffing(flight, livingState) {
  if (!flight) return "PI_OPERATOR_MISSING";
  if (flight.retirementOperationID) return "PI_OPERATOR_RETIRING";
  if (flight.capsuleerTaskHold) return "PI_OPERATOR_TASK_HOLD";
  if (flight.capsuleerGroupRecovery) return "PI_OPERATOR_RECOVERING";
  const actors = (flight.actorIDs || []).map(id => livingState?.actors?.[id]).filter(Boolean);
  if (!actors.length) return "PI_OPERATOR_MISSING";
  if (!actors.some(actor => !actor.capsuleerRecovery && !actor.capsuleerDetached)) return "PI_OPERATOR_RECOVERING";
  return null;
}

function createDefault(options = {}) {
  const config = resolveConfig(options.config);
  const world = options.world || engine.worldData;
  const catalog = options.catalog || require("./catalog").defaultCatalog();
  let ledger = null, currentWorld = null, reporter = options.reportFailure || (() => {});
  const service = createPlanetaryOperators({
    config, catalog,
    holdings: () => ledger.factionResources.planetary,
    // b31 P3c caller #2: lane accruals stage their stock fence (ledger.boundedStage; absent API = the plain call).
    boundedStage: run => (typeof ledger?.boundedStage === "function" ? ledger.boundedStage("stock.planetary", run) : run()),
    factions: options.factions || factionIDs,
    candidates: options.candidates || createWorldCandidates({ world, config,
      authority: () => engine.livingTerritories.authority(world) }),
    staffing: options.staffing || staffing,
    flightView: options.flightView || require("./operatorFlights").view,
    employer: id => owners().getEmployer(id),
    now: options.now, reportFailure: (...args) => reporter(...args),
  });
  return {
    ...service,
    // The pulse hands over the current ledger each time: a world reset
    // replaces it, and a cached one would keep serving the retired world.
    pass(args) {
      ledger = args.ledger;
      currentWorld = args.livingState || null;
      if (args.reportFailure) reporter = args.reportFailure;
      if (!ledger?.factionResources?.planetary) return { success: true, skipped: "PI_LEDGER_UNAVAILABLE" };
      return service.pass(args);
    },
    // #255 seam (surplus.js): PI goods the hub holds above its reserve target.
    hubSurplus(factionID, livingState = currentWorld) {
      if (!ledger?.factionResources) return { available: false, reason: "PI_LEDGER_UNAVAILABLE", rows: [] };
      return require("./surplus").hubSurplus({ pool: ledger.factionResources, hub: options.hubOf || factionHub, catalog,
        needs: require("./reserves").recipeNeeds(catalog, { runsCovered: config.reserveRuns }), config, factionID, livingState });
    },
    lanes(factionID) {
      if (!ledger?.factionResources?.planetary) return null;
      return ledger.factionResources.planetary.listLanes(factionID);
    },
  };
}

const holder = { instance: null };
function getDefault() {
  if (!holder.instance) holder.instance = createDefault();
  return holder.instance;
}

module.exports = { createDefault, getDefault, factionHub, factionIDs, territorySystems, corridorSystems, createWorldCandidates, staffing };
