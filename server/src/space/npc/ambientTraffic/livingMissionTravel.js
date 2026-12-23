"use strict";

const path = require("path");
const { createMissionJourneys } = require(path.join(__dirname, "livingMissionJourney"));
const { createMissionHullState } = require(path.join(__dirname, "livingMissionHullState"));
const territory = require(path.join(__dirname, "livingTerritorialPopulation"));
const { getMiningSiteJourney } = require("../../../_secondary/miningSiteJourney");
const { sceneTime } = require("./livingHuntClock");
const { simNow } = require("./livingSimClock");
const pirateSpace = require("./livingPirateSpace");

function createMissionTravel(d) {
  const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
  const normalize = anchor => anchor && { ...anchor,
    // Belt radii describe the field's extent, not a solid collision surface.
    radius: anchor.kind === "asteroidBelt" ? 0 : anchor.radius,
    itemID: Number(anchor.itemID || anchor.stationID),
    kind: anchor.kind || (anchor.destinationSolarSystemID ? "stargate"
      : d.worldData.getStationByID(anchor.itemID || anchor.stationID) ? "station" : "coordinates"),
  };
  const getAnchor = (systemID, anchorID, flight) => normalize(d.worldData.getStaticSceneForSystem(systemID)
    .find(a => Number(a.itemID || a.stationID) === Number(anchorID)) ||
    d.getSceneAnchor(d.getSpaceRuntime().scenes.get(systemID), anchorID) ||
    [flight?.lowsecExpedition?.site, flight?.knownSpaceIceExpedition?.site, flight?.gasExpedition?.site, getMiningSiteJourney(flight)?.site, flight?.salvageSite,
      flight?.capsuleerDestination]
      .filter(s => s?.systemID === Number(systemID) && s.anchorID === Number(anchorID))
      .map(s => ({ itemID: s.anchorID, kind: "coordinates", position: s.position, radius: 1 }))[0]);
  const liveOrigin = (runtime, flight) => {
    const entity = d.getLiveEntities(runtime, flight)[0];
    return entity && { kind: "coordinates", itemID: 0, radius: 0,
      position: copy(entity.position), direction: copy(entity.direction) };
  };
  function homeAnchor(flight, route, index) {
    const mining = getMiningSiteJourney(flight);
    if (mining) return getAnchor(mining.homeSystemID, mining.homeStationID, flight);
    if (flight.family === "salvage") return getAnchor(flight.homeSystemID, flight.operationalBaseStationID || flight.homeStationID);
    if (flight.lowsecExpedition && !["complete", "lost"].includes(flight.lowsecExpedition.status)) {
      return getAnchor(flight.currentSystemID, flight.lowsecExpedition.homeStationID);
    }
    const stationID = route.kind === "duty" ? route.stationID
      : index === 0 ? route.endpointStationIDs && route.endpointStationIDs[0]
        : index === route.systemIDs.length - 1 ? route.endpointStationIDs && route.endpointStationIDs[1] : 0;
    const incoming = route.edges && route.edges[flight.direction < 0 ? index : index - 1];
    return getAnchor(flight.currentSystemID, stationID) ||
      (incoming && getAnchor(flight.currentSystemID, flight.direction < 0 ? incoming.sourceGateID : incoming.destinationGateID)) ||
      normalize(d.worldData.getStargatesForSystem(flight.currentSystemID)[0]);
  }
  const journeyActors = flight => {
    const actors = d.getFlightActors(flight);
    return flight?.manufacturerTrip && flight.missionJourney?.actorIDs
      ? actors.filter(actor => flight.missionJourney.actorIDs.includes(actor.actorID)) : actors;
  };
  const hulls = createMissionHullState({ ...d, getFlightActors: journeyActors,
    store: d.nativeNpcStore,
    getService: () => d.nativeNpcService || require(path.join(__dirname, "../nativeNpcService")),
    getResearchCargo: d.getResearchCargo,
    getCargo: (flight, actor) => flight?.manufacturerTrip ? d.getResearchCargo?.(flight, actor) || []
      : actor.role === "salvager" || d.getEconomy().actorCarriesFreight(actor)
        ? d.getEconomy().getActorCargo(actor, flight) : d.getMiningCargo?.(flight, actor) || [],
  });
  const journeys = createMissionJourneys({
    ...d,
    // C32: the one pirate rule (livingPirateSpace). Wired here, the only createMissionJourneys caller.
    pirateGuard: d.pirateGuard || ((flight, systemIDs) => pirateSpace.refusesPath(flight, systemIDs, d.worldData)),
    pirateFlight: d.pirateFlight || pirateSpace.isPirateFlight,
    pirateRoute: d.pirateRoute || ((source, target) => pirateSpace.piratePath(d.worldData, source, target)),
    pirateNote: d.pirateNote || ((kind, flight, systemID) => pirateSpace.note(kind, flight, systemID, simNow())),
    getAnchor, getHomeAnchor: homeAnchor,
    getGate: (source, target) => normalize(d.getGate(source, target)),
    getPath: (source, target, flight, kind) => d.getJourneyPath ? d.getJourneyPath(source, target, flight, kind) : flight?.manufacturerTrip
      ? require("../../../_secondary/manufacturerTransport/routePermission").route(flight, source, target)
      : territory.pathFor(d.getState(), flight, source, target, d.worldData,
      () => source === target ? [source] : d.marketTopology.getShortestPath(source, target), kind),
    validatePath: (flight, systemIDs, kind) => d.validateJourneyPath ? d.validateJourneyPath(flight, systemIDs, kind) : flight?.manufacturerTrip
      ? require("../../../_secondary/manufacturerTransport/routePermission").permits(flight, systemIDs, d.worldData)
      : territory.allowsMissionRoute(d.getState(), flight, systemIDs, d.worldData, kind),
    getFlight: d.getFlight || (id => d.getState() && d.getState().flights[String(id)]),
    getOrigin: (flight, route, index) => {
      const incoming = route.edges && route.edges[flight.direction < 0 ? index : index - 1];
      const site = getMiningSiteJourney(flight)?.origin;
      return liveOrigin(d.getSpaceRuntime(), flight) ||
        (site && { kind: "coordinates", itemID: site.anchorID || site.dutyAnchorID, radius: 0,
          position: copy(site.position || site.dutyAnchor?.position) }) ||
        (flight.phase !== "docked" && incoming && getAnchor(flight.currentSystemID,
          flight.direction < 0 ? incoming.sourceGateID : incoming.destinationGateID)) || homeAnchor(flight, route, index);
    },
    liveOrigin, capture: hulls.capture, spawn: hulls.spawn,
    departure(runtime, flight, gate, now) {
      const scene = runtime.scenes.get(flight.currentSystemID);
      if (!scene || !gate) return;
      const { hunterIntel } = require(path.join(__dirname, "../npcBehaviorLoop"));
      const sceneNowMs = sceneTime(scene, now);
      for (const ship of d.getLiveEntities(runtime, flight)) hunterIntel.witnessGate(scene, ship, gate, sceneNowMs);
      // This method shadows the caller's own departure port, which plays the jump-out.
      d.departure?.(runtime, flight, gate, now);
    },
    detachRoaming(flight, now) {
      const state = d.getState();
      if (flight.roamingGroupID && state.roamingConflict) {
        flight.missionJourney.roaming = copy(state.roamingConflict.groups[flight.roamingGroupID]);
        d.roamingKernel.removeTaskGroup(state.roamingConflict, flight.roamingGroupID, now);
        d.markRoaming();
      }
      delete flight.roamingGroupID;
      delete flight.roamingPhase;
      delete flight.roamingGateID;
    },
    resume(flight, now, journey) {
      // Ordinary travel resumes at the actual corridor node; no economic
      // arrival callback runs for a mission's destination or return.
      flight.phase = flight.phase === "docked" ? "docked" : "virtual_transit";
      flight.nextTransitionAtMs = now + 1000;
      const roaming = d.getState().roamingConflict;
      if (journey.roaming && roaming && flight.family !== "police") {
        const group = copy(journey.roaming);
        const cursor = group.route.systemIDs.indexOf(flight.currentSystemID);
        if (cursor < 0) return;
        Object.assign(group, { phase: "dwelling", routeCursor: cursor,
          currentSystemID: flight.currentSystemID, direction: flight.direction,
          currentEdgeIndex: -1, currentGateID: "", presence: null,
          phaseStartedAtMs: now, nextActionAtMs: now + 1000,
          transitionNumber: (Number(group.transitionNumber) || 0) + 1 });
        roaming.groups[group.groupID] = group;
        flight.roamingGroupID = group.groupID;
        flight.roamingPhase = group.phase;
        d.roamingKernel.rebuildIndexes(roaming);
        d.roamingKernel.rebuildDeadlineHeap(roaming);
        // combat-w4 (C3): a gate camp that left on a chase goes back to camp and camps out its ORIGINAL time.
        if (journey.kind === "pirate_pursuit" && journey.roaming.phase === "camping" &&
            d.roamingKernel.resumeCamp(roaming, group.groupID,
              { gateID: journey.roaming.currentGateID, untilMs: journey.roaming.nextActionAtMs }, now)) {
          flight.roamingPhase = group.phase;
        }
        d.markRoaming();
      }
    },
    recordLosses: d.recordLosses || function recordLosses(runtime, flight, now) {
      const j = flight.missionJourney;
      // Once on the encounter grid, the conflict ledger owns these losses.
      if (flight.encounterID && j.status === "arrived") return;
      d.handleLoss(null, flight, runtime, now, { preserveFlight: true });
      for (const actor of journeyActors(flight)) {
        if (actor.pendingIceDestruction) continue;
        const operation = flight.knownSpaceIceExpedition || flight.gasExpedition;
        if (Number(actor.liveEntityID) > 0 && actor.lastRecordedLossEntityID === actor.liveEntityID &&
            (!operation?.equipmentLossSettlements?.[actor.actorID] ||
              require("./livingKnownSpaceIceExpeditions").hasRecordedMiningHullLoss(actor, operation))) {
          if (!j.casualties.includes(actor.actorID)) j.casualties.push(actor.actorID);
          j.bookedCasualties = [...new Set([...(j.bookedCasualties || []), actor.actorID])];
          delete j.hulls[actor.actorID];
        }
      }
    },
  });
  function responseDestination(encounter) {
    const defender = d.getState().flights[encounter.defenderFlightID];
    const route = defender && d.getRoute(defender.routeID);
    const anchor = getAnchor(encounter.targetSystemID, encounter.targetAnchorID || encounter.targetGateID) ||
      (route && route.kind === "duty" && getAnchor(encounter.targetSystemID, route.dutyAnchorID)) ||
      d.worldData.getStargatesForSystem(encounter.targetSystemID)[0] ||
      d.worldData.getStationsForSystem(encounter.targetSystemID)[0];
    return { systemID: Number(encounter.targetSystemID), anchorID: anchor && (anchor.itemID || anchor.stationID) };
  }
  function recoverResponses(state, now) {
    for (const encounter of Object.values(state.encounters || {})) {
      const response = encounter.response;
      if (!response || response.status !== "enroute" || encounter.phase === "resolved") continue;
      const flight = state.flights[response.flightID];
      if (!flight || flight.missionJourney) continue;
      flight.encounterID = null;
      const result = journeys.assign(flight.flightID, { ownerID: encounter.encounterID,
        kind: "security_response", destination: responseDestination(encounter) }, now);
      if (result.success) {
        flight.encounterID = encounter.encounterID;
        response.trackedJourney = true;
      } else {
        response.status = "unavailable";
        response.reason = result.errorMsg;
      }
    }
  }
  return { journeys, hulls, responseDestination, recoverResponses };
}

module.exports = { createMissionTravel };
