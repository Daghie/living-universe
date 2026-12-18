"use strict";

const { createGasHarvesting } = require("./gasHarvesting");
const { createGasHarvestingCargo } = require("./gasHarvestingCargo");
const { createGasHarvestingCycles } = require("./gasHarvestingCycles");
const catalog = require("./gasSiteCatalog");

function createGasHarvestingRuntime(d) {
  function hold(actor) {
    const entity = d.entity(actor);
    return entity ? d.nativeCargo(entity).map(row => ({ typeID: row.typeID,
      quantity: row.quantity ?? row.stacksize, volume: row.volume, typeName: row.itemName })) : d.hold(actor);
  }
  function mirror(actor, after, custody) {
    if (d.pendingDestruction(actor)) return false;
    if (!Number(actor.liveEntityID)) return true;
    const entity = d.entity(actor);
    if (!entity) return custody.transient === true && d.state().flights[actor.flightID]?.materialized !== true;
    const actual = new Map(d.nativeCargo(entity).map(row => [Number(row.typeID), Number(row.quantity ?? row.stacksize)]));
    for (const row of after) {
      const difference = row.quantity - (actual.get(Number(row.typeID)) || 0);
      if (difference < 0) return false;
      if (difference > 0) d.appendNative(entity, row.typeID, difference);
    }
    return d.flushNative() === true;
  }
  const holdUnits = flight => d.holds(flight).reduce((sum, row) => sum + row.quantity, 0);
  const destination = (request, flight) => {
    const station = d.station(request.stationID || request.destinationStationID);
    const employer = d.employer(flight.homeCorporationID);
    const requester = d.employer(request.corporationID || request.requestingCorporationID);
    const access = d.ledger().factionAccess; access.configure?.(d.state());
    return station && employer?.specialty === "mining" && requester &&
      Number(requester.factionID) === Number(request.factionID) &&
      Number(employer.factionID) === Number(request.factionID) &&
      access.authorize(employer, station.stationID) && access.authorize(requester, station.stationID) ? station : null;
  };
  const eligibility = d.createEligibility({ ...d.eligibility, state: d.state, actors: d.actors,
    resourceFamily: "gas", authorizeDestination: destination, holdUnits });
  const cargo = createGasHarvestingCargo({ state: d.state, hold, setHold: d.setHold,
    mark: d.markActor, markFlight: d.mark, checkpoint: d.checkpoint,
    gas: typeID => catalog.BY_TYPE.get(Number(typeID)), mirror });
  d.sites.bindNpcCustody({ ...cargo, recipient(entity, typeID, nowMs) {
    const actor = d.state()?.actors?.[entity.livingUniverseActorID];
    const flight = actor && d.state().flights[actor.flightID];
    if (!actor || Number(actor.liveEntityID) !== Number(entity.itemID) || actor.role !== "miner" ||
        actor.miningFitRole !== "gas" || flight?.gasExpedition?.status !== "mining" ||
        d.held(`gas:${flight.gasExpedition.ownerID}`) ||
        flight.gasExpedition.miningTaskPausedAtMs || flight.gasExpedition.pendingMiningClockReset ||
        Number(typeID) !== Number(flight.gasExpedition.typeID)) return null;
    const site = d.sites.findGasSites(flight.gasExpedition.systemID)
      .find(row => row.instanceID === flight.gasExpedition.instanceID);
    if (!site || site.generation !== flight.gasExpedition.rotationIndex || site.defendersPresent) return null;
    return { worldCreatedAtMs: d.state().createdAtMs, actorID: actor.actorID, flightID: flight.flightID,
      issueToken: actor.stockReservationID, generation: actor.stockGeneration,
      entityID: entity.itemID, transient: entity.transient === true, ownerID: flight.gasExpedition.ownerID,
      elapsedMs: (Number(flight.gasExpedition.gasMiningElapsedBaseMs) || 0) +
        Math.max(0, Number(nowMs) - flight.gasExpedition.miningStartedAtMs),
      remainingUnits: Math.max(0, Math.floor((d.capacity(actor) -
        hold(actor).reduce((sum, row) => sum + row.quantity * row.volume, 0)) /
        catalog.BY_TYPE.get(Number(typeID)).volume)) };
  } });
  const cycles = createGasHarvestingCycles({ state: d.state, sites: d.sites,
    actors: d.sortieActors, hold, holdUnits, capacity: d.capacity, fit: d.fit,
    remainingUnits: (flight, actor, cloud) => Math.max(0, Math.floor((d.capacity(actor) -
      hold(actor).reduce((sum, row) => sum + row.quantity * row.volume, 0)) / cloud.unitVolumeM3)),
    offGrid: d.offGrid, depleted: d.depleted, accrualPause: d.accrualPause });
  const service = createGasHarvesting({ state: d.state, sites: d.sites, systems: d.systems,
    createExpeditions: d.createExpeditions, enabled: d.enabled, shortfalls: d.shortfalls,
    held: d.held, volume: typeID => catalog.BY_TYPE.get(typeID)?.volume || 0,
    blocker: d.blocker, finished: d.finished,
    ports: { state: d.state, enabled: d.enabled, journeys: d.journeys, mark: d.mark, accrualPause: d.accrualPause,
      log: d.log, // #371: trip outcome lines
      beltDispatch: d.beltDispatch,
      continueMining: d.continueMining, resumeMining: d.resumeMining, holdFull: d.holdFull,
      checkpoint: d.checkpoint,
      isTaskHeld(taskID, flight, now) {
        const held = d.held(taskID), operation = flight?.gasExpedition;
        if (held && operation?.status === "mining" && operation.miningTaskPausedAtMs == null) {
          operation.miningTaskPausedAtMs = now; d.mark(flight);
        }
        return held;
      },
      listFleets: eligibility.list, qualifyFlight: eligibility.qualify,
      rankSystem(summary, systemID, request) {
        const flight = d.state().flights[summary.flightID];
        const target = flight && destination(request, flight);
        const path = flight && d.path(flight, flight.currentSystemID, systemID);
        const homePath = target && d.path(flight, systemID, target.systemID);
        return Array.isArray(path) && Array.isArray(homePath) && path.length <= 33 && homePath.length <= 33
          ? { success: true, pathSystemIDs: path, deliveryPathSystemIDs: homePath,
            jumpCount: path.length - 1, systemCostMs: (path.length - 1) * d.transitMs() }
          : { success: false, errorMsg: "GAS_ROUTE_NOT_PERMITTED" };
      },
      rankField(summary, field, pair) {
        if (field.defendersPresent) return { success: false, errorMsg: "GAS_SITE_DEFENDERS_ACTIVE" };
        return d.rankField(summary, field, pair);
      },
      resumeRefit: d.resumeRefit, refitWing: d.refitWing, destinationStation: destination,
      holdUnits, clearCargo: d.clearCargo, unreceiptedHoldUnits: d.unreceiptedHoldUnits,
      recoverCargo: (flight, now) => d.sites.recover(flight.gasExpedition.instanceID, now).success,
      replayDestruction: d.replayDestruction,
      beginMining(flight, route, now) {
        flight.gasExpedition.miningJourneyRevision = Number(flight.missionJourney?.revision) || 0;
        d.beginMining(flight, route, now);
      },
      stopMining: d.stopMining,
      mine(flight, route, now, done) {
        if (flight.missionJourney?.status !== "arrived") return false;
        const operation = flight.gasExpedition;
        const revision = Number(flight.missionJourney.revision) || 0;
        if (operation.miningTaskPausedAtMs != null || revision !== (Number(operation.miningJourneyRevision) || 0)) {
          // Crew fallback and its return journey do no harvesting. A new work
          // interval starts only after the wing reaches the original source.
          operation.miningStartedAtMs = now;
          operation.miningJourneyRevision = revision;
          operation.gasMiningCursor = {}; operation.gasMiningCycleOrigin = {};
          operation.gasMiningElapsedBaseMs = 0;
          delete operation.miningTaskPausedAtMs;
          operation.pendingMiningClockReset = true; d.mark(flight);
        }
        if (operation.pendingMiningClockReset) {
          if (d.checkpoint(now) !== true) return false;
          delete operation.pendingMiningClockReset; d.mark(flight);
          done = (d.holdFull ? d.holdFull(flight) : holdUnits(flight) >= operation.requestedUnits) ||
            now - operation.miningStartedAtMs >= d.workDurationMs(flight, operation);
        }
        if (!done && !flight.materialized) return false;
        if (!d.sites.recover(operation.instanceID, now).success) return false;
        if (flight.materialized) return d.minePhysical(flight, route, now, done);
        if (!cycles.mine(flight, now, d.workDurationMs(flight, operation))) return false;
        d.completeManifest(flight, route, now); return true;
      },
      workDurationMs: d.workDurationMs,
      finishMining(flight, route, now) {
        if (flight.materialized) return d.minePhysical(flight, route, now, true);
        d.completeManifest(flight, route, now); return true;
      },
      deposit: d.deposit,
    },
  });
  return service;
}

module.exports = { createGasHarvestingRuntime, authority: {
  id: "gas_harvesting", ownsFlight: flight => Boolean(flight?.gasExpedition),
  routable: false, assignmentLabel: flight => `gas_${flight.gasExpedition.status}`,
} };
