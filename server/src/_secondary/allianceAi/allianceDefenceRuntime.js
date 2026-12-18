"use strict";

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const { createAllianceDefence } = require(path.join(__dirname, "allianceDefence"));
const state = require(path.join(__dirname, "allianceState"));
const TABLE = "npcRuntimeState";
const ROOT = "/allianceStrategy";

function createDefenceRuntime(allianceState, options = {}) {
  const lu = options.lu || engine.livingUniverseRuntime;
  const repository = options.repository || engine.tableRepository.createTableRepository("in-space");
  const npc = () => options.npc || engine.npcService;
  const threat = () => options.npcThreatMemory || engine.npcThreatMemory;
  const scene = systemID => (options.space || engine.space).scenes.get(systemID);
  const entities = flight => (flight.actorIDs || []).map(id => lu.inspect.getActorByID(id)?.liveEntityID)
    .filter(id => id && scene(flight.currentSystemID)?.getEntityByID(id));
  const targetIDs = op => {
    const target = op.target;
    if (target.entityID) return [target.entityID];
    const alliance = state.getAlliance(allianceState, target.allianceKey);
    const fleet = alliance && state.getFleet(alliance, target.fleetID);
    return fleet?.materialized && fleet.systemID === op.destination.systemID ? fleet.entityIDs : [];
  };
  const dispatch = engine.npcOrderDispatch.createNpcOrderDispatch({ npc });
  let territories = null;
  const territory = () => territories || lu.inspect.getCorporateTerritories();
  function clear(flight, op) {
    dispatch.clear({ ownerID: op.ownerID, entityIDs: entities(flight) });
  }
  const defence = createAllianceDefence({
    ready: () => lu.inspect.isReady(),
    load() {
      const result = repository.read(TABLE, ROOT);
      if (!result?.success && !["TABLE_NOT_FOUND", "ENTRY_NOT_FOUND"].includes(result?.errorMsg)) {
        throw new Error(`ALLIANCE_STRATEGY_READ_FAILED:${result?.errorMsg || "NO_RESULT"}`);
      }
      return result?.success && result.data ? JSON.parse(JSON.stringify(result.data)) : null;
    },
    save(data, now) {
      const written = repository.write(TABLE, ROOT, JSON.parse(JSON.stringify(data)));
      return written?.success === true && lu.persistence.checkpoint(now);
    },
    corporation(id) {
      // The population's territory catalog names the existing NPC corporations;
      // custom POC shell corporations are deliberately absent.
      return territory().corporations.some(c => c.corporationID === id);
    },
    territorial(flight, systemID) {
      const corporation = territory().corporations
        .find(c => c.corporationID === Number(flight.homeCorporationID));
      const base = corporation?.bases.find(b => b.stationID === flight.operationalBaseStationID);
      const route = lu.journeys.pathTo(flight.currentSystemID, systemID);
      return Boolean(base && route && route.every(id => base.operatingSystemIDs.includes(id)) &&
        flight.actorIDs.every(id => lu.inspect.getActorByID(id)?.corporationID === flight.homeCorporationID));
    },
    destination(alliance) {
      return alliance.fortizarStructureID ? { systemID: alliance.homeSystemID,
        anchorID: alliance.fortizarStructureID } : null;
    },
    flights: () => lu.inspect.listFlights(), flight: id => lu.inspect.getFlightByID(id),
    assignments: lu.assignments, journeys: lu.journeys, entities, clear,
    // The whole threat list, not the last ship to land a shot: a hull under fire from three
    // dispatches its defence at the one doing the damage. The window is the threat memory's
    // own, because it owns the entries; DEFENCE_STAND_DOWN_MS is how long a defence op stays
    // up once raised, which is a longer and different question.
    contact(flight, now) {
      const grid = scene(flight.currentSystemID);
      for (const entityID of entities(flight)) {
        const controller = npc().getControllerByEntityID(entityID);
        for (const entry of threat().threats(controller, now)) {
          if (grid?.getEntityByID(entry.targetID)) {
            return { entityID, aggressorEntityID: entry.targetID };
          }
        }
      }
      return null;
    },
    engage(flight, op) {
      const grid = scene(flight.currentSystemID);
      const targets = targetIDs(op).filter(id => grid?.getEntityByID(id));
      if (!targets.length) { clear(flight, op); return; }
      // The order port promotes dormant hulls and retains NPC target admission,
      // lock and weapon gates. No virtual damage or separate loss settlement.
      dispatch.engage({ ownerID: op.ownerID, entityIDs: entities(flight), targetIDs: targets });
      dispatch.prune();
    },
  });
  for (const name of ["request", "setMembership"]) {
    const action = defence[name];
    defence[name] = (...args) => {
      territories = lu.inspect.getCorporateTerritories();
      try { return action(...args); } finally { territories = null; }
    };
  }
  return defence;
}

module.exports = { createDefenceRuntime };
