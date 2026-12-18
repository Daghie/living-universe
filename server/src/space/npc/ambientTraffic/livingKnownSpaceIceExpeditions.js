"use strict";

const path = require("path");
const { simNow } = require(path.join(__dirname, "./livingSimClock"));
const { performance } = require("perf_hooks");
const {
  createKnownSpaceIceDiscovery,
} = require(path.join(__dirname, "../../../_secondary/miningMissions/knownSpaceIceDiscovery"));

const CLOSED = new Set(["complete", "failed", "lost", "cancelled"]);

function positive(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function text(value, maximum = 180) {
  return String(value === undefined || value === null ? "" : value)
    .trim()
    .slice(0, maximum);
}

function copy(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function unitsForType(field, typeID) {
  const key = String(positive(typeID, 0));
  if (field && field.remainingUnitsByTypeID && typeof field.remainingUnitsByTypeID === "object") {
    return Math.max(0, Math.trunc(Number(field.remainingUnitsByTypeID[key]) || 0));
  }
  return (Array.isArray(field && field.members) ? field.members : [])
    .filter(member => positive(member && member.yieldTypeID, 0) === positive(typeID, 0))
    .reduce((sum, member) => (
      sum + Math.max(0, Math.trunc(Number(member && member.remainingQuantity) || 0))
    ), 0);
}

function hasRecordedMiningHullLoss(actor, operation) {
  const loss = operation?.equipmentLossSettlements?.[actor.actorID];
  return Boolean(loss && (!actor.stockReservationID || actor.stockReservationID === loss.stockToken));
}

function hasUnclearedMiningCasualtyCargo(actor, operation, receiptedActors) {
  return receiptedActors.has(actor.actorID) &&
    (!operation.equipmentLossSettlements?.[actor.actorID] || hasRecordedMiningHullLoss(actor, operation));
}

function settleKnownSpaceIceCasualtyHolds(flight, operation, d) {
  const journey = flight.missionJourney;
  const casualties = new Set(journey?.ownerID === operation.ownerID ? journey.casualties || [] : []);
  if (flight.lastMissionJourney?.ownerID === operation.ownerID) {
    for (const actorID of flight.lastMissionJourney.casualties || []) casualties.add(actorID);
  }
  const actors = d.actors(flight);
  for (const actor of actors) {
    if (positive(actor.liveEntityID) > 0 && actor.lastRecordedLossEntityID === actor.liveEntityID &&
        (!operation.equipmentLossSettlements?.[actor.actorID] || hasRecordedMiningHullLoss(actor, operation))) {
      casualties.add(actor.actorID);
    }
  }
  let newLoss = false;
  let unknownLoss = false;
  for (const actor of actors) {
    if (!casualties.has(actor.actorID)) continue;
    const units = (d.actorHolds(actor) || [])
      .filter(row => Number(row.typeID) === Number(operation.typeID))
      .reduce((sum, row) => sum + positive(row.quantity), 0);
    if (operation.cargoObservationUnknown?.[actor.actorID] &&
        !operation.cargoDestructionEvidence?.[actor.actorID]) {
      operation.cargoLossObservedUnits ||= {};
      operation.cargoLossObservedUnits[actor.actorID] = units;
      unknownLoss = true;
      continue;
    }
    const lossID = operation.cargoDestructionEvidence?.[actor.actorID]?.lossID ||
      [(operation.resourceFamily || "ice").toUpperCase() + "-CARGO-CASUALTY", operation.ownerID, operation.startedAtMs, actor.actorID].join(":");
    if (units > 0 && !operation.cargoLossReceipts?.[lossID]) {
      operation.cargoLossReceipts ||= {};
      operation.cargoLossReceipts[lossID] = units;
      operation.cargoLossActorIDs ||= {};
      operation.cargoLossActorIDs[lossID] = actor.actorID;
      newLoss = true;
    }
  }
  if (newLoss) operation.pendingDurabilityBoundary = "cargo-casualty-loss";
  operation.cargoLossEvidencePending = unknownLoss;
  if (unknownLoss) operation.lastError = "ICE_CARGO_LOSS_QUANTITY_UNVERIFIED";
  // Persist the receipt and unchanged holds together before clearing a victim.
  // Replays clear the same held cargo without changing its immutable receipt.
  if (operation.pendingDurabilityBoundary || unknownLoss) return false;
  for (const actor of actors) if (casualties.has(actor.actorID)) d.clearActorHold(actor);
  return true;
}

function captureKnownSpaceIceCargo(flight, actors, liveEntitiesByID, d) {
  const operation = flight.knownSpaceIceExpedition || flight.gasExpedition;
  if (!operation || operation.depositID) return false;
  for (const actor of actors) {
    const entity = liveEntitiesByID.get(positive(actor.liveEntityID));
    if (entity) {
      d.setActorHold(actor, d.entityOre(entity));
      if (operation.cargoObservationUnknown) delete operation.cargoObservationUnknown[actor.actorID];
    } else {
      // Absence is not a destruction receipt. Preserve the last observed hold;
      // the quantity mined since that observation is explicitly unverified.
      const exact = operation.cargoDestructionEvidence?.[actor.actorID];
      if (!exact || Number(exact.entityID) !== Number(actor.liveEntityID)) {
        operation.cargoObservationUnknown ||= {};
        operation.cargoObservationUnknown[actor.actorID] = "entity-unavailable-last-observed-hold-only";
      }
    }
  }
  settleKnownSpaceIceCasualtyHolds(flight, operation, {
    actors: () => actors, actorHolds: d.actorHolds,
    clearActorHold: actor => d.setActorHold(actor, []),
  });
  return true;
}

function prepareKnownSpaceIceDeposit(flight, stationID, operation, d) {
  const journey = flight && flight.missionJourney;
  if (!operation || !flight.miningManifest || journey?.status !== "arrived" ||
      journey.ownerID !== operation.ownerID ||
      positive(flight.currentSystemID) !== positive(operation.destinationSystemID) ||
      positive(journey.destination?.systemID) !== positive(operation.destinationSystemID) ||
      positive(journey.destination?.anchorID) !== positive(stationID) ||
      positive(stationID) !== positive(operation.destinationStationID)) return false;
  if (flight.miningManifest.depositID) return true;
  const receiptedActors = new Set(Object.values(operation.cargoLossActorIDs || {}));
  operation.extractedUnits ??= d.actors(flight)
    .filter(actor => !hasUnclearedMiningCasualtyCargo(actor, operation, receiptedActors))
    .flatMap(actor => d.actorHolds(actor) || [])
    .filter(row => Number(row.typeID) === Number(operation.typeID))
    .reduce((sum, row) => sum + positive(row.quantity), 0) +
    Object.values(operation.cargoLossReceipts || {}).reduce((sum, units) => sum + positive(units), 0);
  if (!settleKnownSpaceIceCasualtyHolds(flight, operation, d)) return false;
  const ore = d.holds(flight);
  flight.miningManifest.ore = ore;
  flight.miningManifest.totalVolumeM3 = ore.reduce((sum, row) => sum + row.quantity * row.volume, 0);
  operation.minedUnits = ore.filter(row => Number(row.typeID) === Number(operation.typeID))
    .reduce((sum, row) => sum + row.quantity, 0);
  operation.noSurvivingCargo = operation.minedUnits === 0 &&
    Object.values(operation.cargoLossReceipts || {}).some(units => positive(units) > 0);
  return operation.minedUnits > 0;
}

function createKnownSpaceIceExpeditions(d = {}) {
  const family = d.resourceFamily || "ice";
  const operationKey = family === "gas" ? "gasExpedition" : "knownSpaceIceExpedition";
  const code = value => family === "ice" ? value : value.replaceAll("ICE", "GAS").replaceAll("ice", "gas");
  // #371: one log line per trip outcome, per timeout and per refused return while mining (never per tick), so a
  // world run can count delivered and timed-out trips from the server log.
  const logTag = `[${family === "gas" ? "Gas" : "Ice"}Expedition]`;
  const opLabel = (flight, operation) => `${family} op ${operation.ownerID} flight=${flight && flight.flightID}`;
  function logOutcome(flight, operation) {
    d.log?.info?.(`${logTag} ${opLabel(flight, operation)} outcome=${operation.status} ` +
      `delivered=${positive(operation.deliveredUnits, 0)}${operation.lastError ? ` lastError=${operation.lastError}` : ""}`);
  }
  const state = () => d.state && d.state();
  const flights = () => d.flights ? d.flights() : Object.values(state()?.flights || {});
  const fail = errorMsg => ({ success: false, errorMsg });
  const beltDispatch = d.beltDispatch || require("../../../_secondary/miningBeltDispatch")
    .createMiningBeltDispatch({ flights: () => state()?.flights });
  const fieldSite = field => ({ ...field, resourceFamily: family, generatedResourceSite: true,
    anchorID: field.siteID, dutyAnchorID: field.siteID });
  const discovery = createKnownSpaceIceDiscovery({
    resourceFamily: family,
    candidateSystems: d.candidateSystems,
    listFleets: d.listFleets,
    rankSystem: d.rankSystem,
    ensureSystem: d.ensureSystem,
    listFields: d.listFields,
    rankField: d.rankField,
    rankingRevision: d.rankingRevision,
    materializationRevision: d.materializationRevision,
    maxCandidatePairs: d.maxCandidatePairs,
    maxMaterializations: d.maxMaterializations,
    siteAvailable: (summary, field) => beltDispatch.use(pass =>
      pass.canUse(fieldSite(field), state()?.flights?.[summary.flightID])),
  });

  function plan(request = {}) {
    return beltDispatch.withPass(() => planInPass(request));
  }
  function planInPass(request) {
    if (d.enabled && !d.enabled()) return fail("MINING_MISSIONS_DISABLED");
    const ownerID = text(request.missionID, 120);
    const recoveredFlight = ownerID && flights().find(flight => {
      const operation = flight && flight[operationKey];
      return operation && operation.ownerID === ownerID &&
        !CLOSED.has(operation.status) && operation.cancelRequested !== true;
    });
    if (recoveredFlight) {
      const operation = recoveredFlight[operationKey];
      const claim = copy(request[`${family}Claim`] || operation.claim);
      if (claim && claim.status === "active") {
        return {
          success: true,
          data: {
            ...copy(operation),
            flightID: recoveredFlight.flightID,
            supplierCorporationID: operation.supplierCorporationID,
            systemID: operation.systemID,
            siteID: operation.site.siteID,
            field: copy(operation.site),
            claim,
            diagnostics: {
              recoveredJourney: true,
              candidatePairsVisited: 0,
              materializations: 0,
              liveFieldsVisited: 0,
            },
          },
        };
      }
    }
    const runtimeClaims = flights()
      .map(flight => flight && flight[operationKey])
      .filter(operation => operation && !CLOSED.has(operation.status))
      .map(operation => operation.claim)
      .filter(claim => claim && claim.status === "active");
    const claimsByID = new Map();
    for (const claim of [
      ...(Array.isArray(request.claims) ? request.claims : []),
      ...runtimeClaims,
    ]) {
      const key = text(claim && claim.claimID, 180) || [
        text(claim && claim.missionID, 120),
        positive(claim && claim.systemID, 0),
        positive(claim && claim.siteID, 0),
        text(claim && claim.generationKey),
        positive(claim && claim.typeID, 0),
      ].join(":");
      claimsByID.set(key, claim);
    }
    return discovery.discover({
      ...request,
      claims: [...claimsByID.values()],
    });
  }

  function checkRoute(flight, systemID, request) {
    const result = d.rankSystem?.({
      flightID: flight && flight.flightID,
      systemID: positive(flight && flight.currentSystemID, 0),
      corporationID: positive(flight && flight.homeCorporationID, 0),
      factionID: positive(flight && flight.homeFactionID, 0),
    }, systemID, request);
    return result && result.success === true
      ? { success: true, data: result }
      : fail(text(result && result.errorMsg) || code("ICE_FIELD_ROUTE_NOT_PERMITTED"));
  }

  // A checkpoint is a whole-state persist plus a durable flush. While storage
  // refuses it, retrying on every tick for every flight multiplies that cost by
  // the fleet, so a failing boundary backs off: 5 s, 10 s ... capped at 60 s.
  // Kept in this process only: a restart should retry the durable boundary at once.
  const checkpointRetries = new Map();
  function checkpointBackoffMs(failures) {
    const base = Math.max(1, positive(d.checkpointRetryMs, 5_000));
    return Math.min(base * 12, base * (2 ** Math.min(Math.max(0, failures - 1), 16)));
  }

  function checkpoint(flight, operation, now, boundary) {
    if (!operation) return false;
    operation.pendingDurabilityBoundary = text(boundary, 80);
    d.mark?.(flight);
    if (!d.checkpoint || d.checkpoint(now, boundary, flight, operation) === true) {
      delete operation.pendingDurabilityBoundary;
      checkpointRetries.delete(operation.ownerID);
      d.mark?.(flight);
      return true;
    }
    const failures = (checkpointRetries.get(operation.ownerID)?.failures || 0) + 1;
    checkpointRetries.set(operation.ownerID, {
      failures, nextAtMs: now + checkpointBackoffMs(failures),
    });
    const boundaryCode = text(boundary, 60).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
    operation.lastError = `${family.toUpperCase()}_${boundaryCode}_PERSISTENCE_PENDING`;
    d.mark?.(flight);
    return false;
  }

  function currentField(operation, options = {}) {
    if (!operation || typeof d.listFields !== "function") return null;
    const field = (d.listFields(operation.systemID, operation) || []).find(candidate =>
      positive(candidate && candidate.instanceID, 0) === positive(operation.instanceID, 0) &&
      Math.max(0, Number(candidate && candidate.rotationIndex) || 0) ===
        Math.max(0, Number(operation.rotationIndex) || 0) &&
      positive(candidate && candidate.siteID, 0) ===
        positive(operation.site && operation.site.siteID, 0)) || null;
    if (!field || options.requireSupply !== true) return field;
    const wing = state()?.flights?.[operation.flightID] || flights()
      .find(flight => flight[operationKey]?.ownerID === operation.ownerID);
    return unitsForType(field, operation.typeID) > 0 && beltDispatch.use(pass =>
      pass.canUse(fieldSite(field), wing)) ? field : null;
  }

  function claim(request = {}) {
    return beltDispatch.withPass(() => claimInPass(request));
  }
  function claimInPass(request) {
    if (d.isTaskHeld?.(`${family}:${request.missionID}`)) return fail("CAPSULEER_TASK_ONE_HOUR_HOLD");
    if (d.enabled && !d.enabled()) return fail("MINING_MISSIONS_DISABLED");
    const missionID = text(request.missionID, 120);
    const selected = request[`${family}Plan`] && typeof request[`${family}Plan`] === "object"
      ? request[`${family}Plan`]
      : null;
    if (!missionID || !selected || !text(selected.flightID, 120)) {
      return fail(code("ICE_JOURNEY_REQUEST_INCOMPLETE"));
    }
    const flight = state()?.flights?.[text(selected.flightID, 120)] || null;
    if (!flight || flight.family !== "miner") return fail("MINER_FLIGHT_NOT_FOUND");
    const resumed = d.resumeRefit?.(flight, positive(request.nowMs, simNow()));
    if (resumed && !resumed.success) return fail(resumed.errorMsg);
    const existing = flights().find(candidate =>
      candidate[operationKey]?.ownerID === missionID &&
      !CLOSED.has(text(candidate[operationKey].status)));
    if (existing) {
      return existing.flightID === flight.flightID
        ? { success: true, data: { flightID: flight.flightID, relocating: true } }
        : fail(code("ICE_JOURNEY_ALREADY_ASSIGNED"));
    }
    if (flight[operationKey] || flight.missionJourney) {
      return fail("MINER_ALREADY_CLAIMED");
    }
    if (positive(d.holdUnits?.(flight), 0) > 0) return fail(code("ICE_FLEET_CARGO_NOT_EMPTY"));
    const qualification = d.qualifyFlight ? d.qualifyFlight(flight, request) : { success: true };
    if (!qualification || qualification.success !== true) {
      return fail(text(qualification && qualification.errorMsg) || "NO_ICE_HARVESTING_CAPABILITY");
    }
    const routeCheck = checkRoute(flight, selected.systemID, request);
    if (!routeCheck.success) return routeCheck;
    const selectedOperation = {
      ...selected,
      ownerID: missionID,
      site: selected.field,
      typeID: request.typeID,
      requestedUnits: request.requestedUnits,
    };
    const liveGeneration = currentField(selectedOperation);
    if (!liveGeneration) return fail(code("ICE_FIELD_GENERATION_CHANGED"));
    const field = currentField(selectedOperation, {
      requireSupply: true,
      neededUnits: request.requestedUnits,
    });
    if (!field) return fail(code("ICE_FIELD_SUPPLY_CHANGED"));
    if (d.fieldBlocker?.(field)) return fail(d.fieldBlocker(field));
    const destinationStation = d.destinationStation && d.destinationStation(request, flight);
    if (!destinationStation) return fail("DESTINATION_NOT_AUTHORIZED");
    const site = {
      ...copy(field),
      systemID: positive(selected.systemID, 0),
      anchorID: positive(field.siteID, 0),
      dutyAnchorID: positive(field.siteID, 0),
      entityIDs: (field.members || [])
        .filter(member => positive(member && member.yieldTypeID, 0) === positive(request.typeID, 0))
        .map(member => positive(member && member.entityID, 0))
        .filter(Boolean),
      resourceFamily: family,
      kind: "duty",
      generatedResourceSite: true,
      yieldTypeIDs: [positive(request.typeID, 0)],
      seedBaselines: false,
      systemIDs: [positive(selected.systemID, 0)],
    };
    if (!site.systemID || !site.anchorID || !site.position) return fail(code("ICE_FIELD_ANCHOR_UNAVAILABLE"));
    const now = positive(request.nowMs, simNow());
    // Check the live field and route before spending any finite equipment.
    // The refit saves and settles the whole wing before journey custody begins.
    const refit = d.refitWing?.(flight, family, now, missionID);
    if (refit && !refit.success) return fail(refit.errorMsg);
    const operation = {
      ownerID: missionID,
      ...(family === "ice" && require("../../../_secondary/miningMissions/pirateIceTrip").isPirateIceRequest(flight, request)
        ? { pirate: true } : {}),
      revision: 1,
      resourceFamily: family,
      status: "outbound",
      requiredIceSupply: family === "ice" && request.requiredIceSupply === true,
      routeID: text(selected.routeID),
      claim: copy(request[`${family}Claim`] || selected.claim),
      claimID: text(request[`${family}Claim`] && request[`${family}Claim`].claimID || selected.claim && selected.claim.claimID),
      generationKey: text(selected.generationKey),
      instanceID: positive(selected.instanceID, 0),
      rotationIndex: Math.max(0, Number(selected.rotationIndex) || 0),
      systemID: site.systemID,
      site,
      typeID: positive(request.typeID, 0),
      typeName: text(request.typeName),
      requestedUnits: positive(request.requestedUnits, 0),
      requestingCorporationID: positive(request.corporationID, 0),
      factionID: positive(request.factionID, 0),
      supplierCorporationID: positive(flight.homeCorporationID, 0),
      destinationStationID: positive(destinationStation.stationID, 0),
      destinationSystemID: positive(destinationStation.systemID || destinationStation.solarSystemID, 0),
      startedAtMs: now,
      deliveredUnits: 0,
      deliveryID: null,
      depositID: null,
      lastError: null,
    };
    flight[operationKey] = operation;
    const assigned = d.journeys.assign(flight.flightID, {
      ownerID: missionID,
      kind: `known_space_${family}`,
      destination: { systemID: site.systemID, anchorID: site.anchorID },
    }, now);
    if (!assigned || assigned.success !== true) {
      delete flight[operationKey];
      return fail(text(assigned && assigned.errorMsg) || code("ICE_JOURNEY_ROUTE_UNAVAILABLE"));
    }
    d.mark?.(flight);
    beltDispatch.use(pass => pass.claim(flight, site, true));
    if (!checkpoint(flight, operation, now, "journey-assignment")) {
      operation.cancelRequested = true;
      operation.returnReason = "mission-release";
      requestReturn(flight, now, code("ICE_JOURNEY_ASSIGNMENT_PERSISTENCE_PENDING"));
      return fail(code("ICE_JOURNEY_ASSIGNMENT_PERSISTENCE_PENDING"));
    }
    return {
      success: true,
      data: {
        flightID: flight.flightID,
        relocating: true,
        supplierCorporationID: operation.supplierCorporationID,
        chosenField: {
          systemID: operation.systemID,
          siteID: operation.site.siteID,
          instanceID: operation.instanceID,
          rotationIndex: operation.rotationIndex,
        },
      },
    };
  }

  function stopMining(flight) {
    d.stopMining?.(flight);
  }

  function recordCargoLoss(flight, operation, now) {
    if (Object.keys(operation.cargoObservationUnknown || {}).some(actorID =>
      !operation.cargoDestructionEvidence?.[actorID])) {
      operation.cargoLossEvidencePending = true;
      operation.status = "loss-evidence-pending";
      operation.lastError = code("ICE_CARGO_LOSS_QUANTITY_UNVERIFIED");
      d.mark?.(flight);
      return null;
    }
    const lossID = [
      code("ICE-LOSS"),
      operation.ownerID,
      operation.claimID || operation.generationKey,
      operation.startedAtMs,
    ].map(value => text(value, 120)).join(":");
    operation.cargoLossReceipts ||= {};
    if (!Object.hasOwn(operation.cargoLossReceipts, lossID)) {
      const alreadyLost = Object.values(operation.cargoLossReceipts)
        .reduce((sum, units) => sum + positive(units), 0);
      const held = positive(d.holdUnits?.(flight), 0);
      const unreceipted = d.unreceiptedHoldUnits
        ? positive(d.unreceiptedHoldUnits(flight, operation)) : held;
      const unaccounted = operation.extractedUnits == null ? unreceipted
        : Math.max(0, positive(operation.extractedUnits) - alreadyLost);
      operation.cargoLossReceipts[lossID] = Math.min(unreceipted, unaccounted);
    }
    operation.lossID = lossID;
    operation.lostUnits = operation.cargoLossReceipts[lossID];
    operation.pendingDestroyedCargoClear = true;
    if (checkpoint(flight, operation, now, "cargo-destruction-loss")) {
      d.clearCargo?.(flight);
      delete operation.pendingDestroyedCargoClear;
      d.mark?.(flight);
    }
    return lossID;
  }

  function pendingCargoUnits(flight, operation) {
    if (!operation || operation.deliveryID) return 0;
    const holdUnits = positive(d.holdUnits?.(flight), 0);
    if (operation.status === "settling") {
      return Math.max(holdUnits, positive(operation.minedUnits, 0));
    }
    return holdUnits;
  }

  function releaseOperationClaim(operation, now, reason) {
    const claim = operation && operation.claim;
    if (!claim || claim.status !== "active") return false;
    claim.status = "released";
    claim.remainingUnits = 0;
    claim.closedAtMs = now;
    claim.closeReason = reason;
    return true;
  }

  function requestReturn(flight, now, reason) {
    const operation = flight && flight[operationKey];
    if (!operation || CLOSED.has(operation.status)) return false;
    const returnReason = operation.returnReason === "mission-release"
      ? "mission-release"
      : reason;
    if (operation.status === "mining") {
      const mined = d.finishMining ? d.finishMining(flight, operation.site, now)
        : d.mine?.(flight, operation.site, now, true);
      if (mined !== true) {
        if (operation.cancelRequested !== true) {
          d.log?.warn?.(`${logTag} ${opLabel(flight, operation)} return refused while mining (${reason}): ` +
            "mining has not finished; retried every tick");
        }
        operation.cancelRequested = true;
        operation.lastError = reason;
        d.mark?.(flight);
        return false;
      }
      stopMining(flight);
    }
    if (flight.missionJourney) {
      const returning = d.journeys.returnHome(flight.flightID, operation.ownerID, now);
      if (!returning || returning.success !== true) {
        operation.lastError = text(returning && returning.errorMsg) || code("ICE_RETURN_ROUTE_UNAVAILABLE");
        d.mark?.(flight);
        return false;
      }
    }
    operation.status = "returning";
    // A transient routing refusal must not erase the durable release marker;
    // otherwise a later successful return leaves the closed operation attached.
    operation.returnReason = returnReason;
    d.mark?.(flight);
    checkpoint(flight, operation, now, "return-order");
    return true;
  }

  function release(flightID, missionID, now = simNow()) {
    const flight = state()?.flights?.[text(flightID, 120)] || null;
    const operation = flight && flight[operationKey];
    if (!operation || operation.ownerID !== text(missionID, 120)) return false;
    // The field claim is a quantity reservation and the operation's custody
    // (loss settlement, cargo evidence, durability) is a separate matter: the
    // mission has let go of the supply, so free it now rather than counting the
    // units as committed until custody settles, which can take arbitrarily long.
    if (releaseOperationClaim(operation, now, "mission-release")) d.mark?.(flight);
    if (Object.values(operation.equipmentLossSettlements || {}).some(row => row.status !== "complete")) {
      return { success: false, errorMsg: code("ICE_EQUIPMENT_LOSS_SETTLEMENT_PENDING") };
    }
    if (operation.cargoLossEvidencePending) {
      return { success: false, errorMsg: code("ICE_CARGO_LOSS_QUANTITY_UNVERIFIED") };
    }
    if (operation.pendingDurabilityBoundary) {
      return { success: false, errorMsg: code("ICE_CUSTODY_DURABILITY_PENDING") };
    }
    if (CLOSED.has(operation.status) && !flight.missionJourney) {
      delete flight[operationKey];
      d.mark?.(flight);
      return true;
    }
    operation.cancelRequested = true;
    operation.returnReason = "mission-release";
    if (!operation.deliveryID) operation.lastError ||= code("ICE_TRIP_CANCELLED");
    releaseOperationClaim(operation, now, "mission-release");
    if (operation.recoveryDelivery && pendingCargoUnits(flight, operation) > 0) {
      d.mark?.(flight);
      return { success: false, errorMsg: code("ICE_CARGO_RECOVERY_PENDING") };
    }
    if (operation.status === "recovery") {
      if (pendingCargoUnits(flight, operation) > 0) {
        operation.lastError ||= code("ICE_CARGO_RECOVERY_PENDING");
        d.mark?.(flight);
        return { success: false, errorMsg: code("ICE_CARGO_RECOVERY_PENDING") };
      }
      delete flight[operationKey];
      d.mark?.(flight);
      return true;
    }
    if (operation.status !== "returning") requestReturn(flight, now, "mission-release");
    d.mark?.(flight);
    if (pendingCargoUnits(flight, operation) > 0) {
      return { success: false, errorMsg: code("ICE_CARGO_RECOVERY_PENDING") };
    }
    return true;
  }

  function routeFor(operation) {
    return {
      ...operation.site,
      routeID: operation.routeID,
      stationID: operation.destinationStationID,
      systemID: operation.systemID,
      dutyAnchorID: operation.site.siteID,
      resourceFamily: family,
      kind: "duty",
      yieldTypeIDs: [operation.typeID],
      entityIDs: operation.site.entityIDs,
      generatedResourceSite: true,
      seedBaselines: false,
    };
  }

  function beginDelivery(flight, operation, now) {
    stopMining(flight);
    releaseOperationClaim(operation, now, "cargo-handoff");
    operation.status = "delivering";
    operation.minedUnits = positive(d.holdUnits?.(flight), 0);
    if (operation.extractedUnits == null) {
      const losses = Object.values(operation.cargoLossReceipts || {})
        .reduce((sum, units) => sum + positive(units), 0);
      const unreceipted = d.unreceiptedHoldUnits ? positive(d.unreceiptedHoldUnits(flight, operation))
        : losses === 0 ? operation.minedUnits : null;
      // A scalar hold cannot distinguish a victim's not-yet-cleared hold from
      // surviving cargo. Defer the baseline to the per-actor deposit view.
      if (unreceipted !== null) operation.extractedUnits = unreceipted + losses;
    }
    const redirected = d.journeys.divert(flight.flightID, operation.ownerID, {
      systemID: operation.destinationSystemID,
      anchorID: operation.destinationStationID,
    }, now, false);
    if (!redirected || redirected.success !== true) {
      operation.lastError = text(redirected && redirected.errorMsg) || code("ICE_DELIVERY_ROUTE_UNAVAILABLE");
      requestReturn(flight, now, operation.lastError);
      return false;
    }
    d.mark?.(flight);
    return checkpoint(flight, operation, now, "cargo-handoff");
  }

  function settleDelivery(flight, operation, now) {
    if (operation.depositID) return true;
    const accepted = d.deposit?.(flight, operation.destinationStationID, now, operation);
    if (!accepted) {
      if (operation.cargoLossEvidencePending) {
        operation.lastError = code("ICE_CARGO_LOSS_QUANTITY_UNVERIFIED");
        d.mark?.(flight);
        return false;
      }
      if (operation.noSurvivingCargo && !operation.pendingDurabilityBoundary) {
        operation.lastError = code("ICE_MINED_CARGO_DESTROYED");
        requestReturn(flight, now, operation.lastError);
        return false;
      }
      operation.lastError = code("ICE_DESTINATION_CREDIT_PENDING");
      d.mark?.(flight);
      return false;
    }
    operation.depositID = text(flight.miningManifest && flight.miningManifest.depositID);
    if (!operation.depositID) {
      operation.lastError = code("ICE_DESTINATION_RECEIPT_MISSING");
      d.mark?.(flight);
      return false;
    }
    operation.status = "settling";
    d.clearCargo?.(flight);
    d.mark?.(flight);
    return checkpoint(flight, operation, now, "deposit-custody");
  }

  function resumeCargoDelivery(flight, operation, now) {
    if (operation.depositID || operation.deliveryID ||
        positive(d.holdUnits?.(flight), 0) <= 0) return false;
    if (now < positive(operation.nextRecoveryAttemptAtMs, 0)) return false;
    // This is the same loaded trip, not a new extraction or a fresh demand.
    // Bound route checks while access is revoked; never retain an authorization.
    operation.nextRecoveryAttemptAtMs = now + 30_000;
    const station = d.destinationStation?.(operation, flight);
    if (!station || positive(station.stationID, 0) !== operation.destinationStationID ||
        positive(station.systemID || station.solarSystemID, 0) !== operation.destinationSystemID) {
      operation.lastError = code("ICE_RECOVERY_DESTINATION_NOT_AUTHORIZED");
      d.mark?.(flight);
      return false;
    }
    const route = checkRoute(flight, operation.destinationSystemID, operation);
    if (!route.success) {
      operation.lastError = route.errorMsg;
      d.mark?.(flight);
      return false;
    }
    operation.minedUnits = positive(d.holdUnits?.(flight), 0);
    const result = d.journeys.resumeIceCargo?.(flight.flightID, {
      ownerID: operation.ownerID,
      kind: `known_space_${family}`,
      recoveryUnits: operation.minedUnits,
      destination: {
        systemID: operation.destinationSystemID,
        anchorID: operation.destinationStationID,
      },
    }, now);
    if (!result?.success) {
      operation.lastError = text(result?.errorMsg) || code("ICE_RECOVERY_JOURNEY_UNAVAILABLE");
      d.mark?.(flight);
      return false;
    }
    operation.status = "delivering";
    operation.recoveryDelivery = true;
    operation.minedUnits = positive(d.holdUnits?.(flight), 0);
    operation.lastError = null;
    return checkpoint(flight, operation, now, "cargo-recovery-journey");
  }

  // T2 item A2 (b29 perf): one pass may be cut into calls of at most budgetMs (the
  // host's slice left; Infinity = the whole pass in one call, as before). Returns
  // true while flights of this pass are still to be visited; the next call with the
  // same pass time continues at the cursor. At 15k pilots the ice pass held the
  // game thread 129 ms (p95) / 628 ms (max) in one call. Carried between calls: the
  // pass's flight list, the cursor and the flights object it came from; rebuilt per
  // call: the belt-dispatch pass. A later call skips a flight removed or replaced
  // since the listing. Every write uses the pass's now, as a one-call pass did.
  let iceJob = null;
  const sliceClock = d.sliceClock || (() => performance.now());
  function tick(now = simNow(), budgetMs = Infinity) {
    return beltDispatch.withPass(() => tickInPass(now, budgetMs));
  }
  function tickInPass(now, budgetMs = Infinity) {
    const owner = state()?.flights;
    if (iceJob && (iceJob.owner !== owner || iceJob.now !== now)) iceJob = null;
    const resumed = iceJob !== null;
    const list = resumed ? iceJob.list : flights();
    const budgeted = Number.isFinite(budgetMs);
    const startedAt = budgeted ? sliceClock() : 0;
    const present = resumed && d.flights ? new Set(flights()) : null;
    let index = resumed ? iceJob.cursor : 0, checkDue = false;
    iceJob = null;
    for (; index < list.length; index++) {
      // The clock is read only after a flight with an operation; every call
      // visits at least one of those.
      if (checkDue && sliceClock() - startedAt >= budgetMs) {
        iceJob = { owner, now, list, cursor: index };
        return true;
      }
      const flight = list[index];
      // R7 nit: an id lookup, not a Set of every flight per resumed call (production).
      // An injected flight list (d.flights, tests) is checked against that list.
      if (resumed && (present ? !present.has(flight) : owner?.[flight.flightID] !== flight)) continue;
      const operation = flight[operationKey];
      checkDue = budgeted && Boolean(operation);
      if (!operation) continue;
      if (d.resumeMining?.(flight, now)) continue;
      if (d.recoverCargo?.(flight, now) === false) continue;
      if (operation.pendingDurabilityBoundary) {
        if (now < (checkpointRetries.get(operation.ownerID)?.nextAtMs || 0)) continue;
        if (!checkpoint(
          flight,
          operation,
          now,
          operation.pendingDurabilityBoundary,
        )) continue;
      }
      if (operation.pendingDestroyedCargoClear) {
        d.clearCargo?.(flight);
        delete operation.pendingDestroyedCargoClear;
        d.mark?.(flight);
      }
      if (d.replayDestruction && d.replayDestruction(flight, now) !== true) continue;
      if (flight.capsuleerGroupRecovery) continue;
      if (CLOSED.has(operation.status)) continue;
      const journey = flight.missionJourney;
      if (operation.status === "recovery" && !journey &&
          flight.lastMissionJourney?.status !== "lost") {
        resumeCargoDelivery(flight, operation, now);
        continue;
      }
      if (!journey && flight.lastMissionJourney?.ownerID === operation.ownerID &&
          (!operation.depositID || operation.deliveryID)) {
        const statusBefore = operation.status;
        if (flight.lastMissionJourney.status === "lost") {
          if (operation.deliveryID) {
            operation.status = "complete";
          } else {
            operation.status = "lost";
            operation.lastError = code("ICE_FLEET_LOST");
            recordCargoLoss(flight, operation, now);
          }
        } else if (flight.lastMissionJourney.status === "returned") {
          const survivingCargoUnits = positive(d.holdUnits?.(flight), 0);
          operation.status = operation.deliveryID
            ? "complete"
            : survivingCargoUnits > 0
              ? "recovery"
              : "failed";
          operation.lastError ||= operation.deliveryID
            ? null
            : survivingCargoUnits > 0
              ? code("ICE_CARGO_RECOVERY_PENDING")
              : code("ICE_TRIP_RETURNED_WITHOUT_DELIVERY");
          if (operation.status === "recovery") operation.recoveredAtMs ||= now;
        }
        if (operation.status !== statusBefore) logOutcome(flight, operation);
        if (operation.returnReason === "mission-release" && operation.status !== "recovery" &&
            !operation.pendingDurabilityBoundary) {
          delete flight[operationKey];
        }
        d.mark?.(flight);
        continue;
      }
      if (CLOSED.has(operation.status) || operation.status === "returning") continue;
      if (family === "gas" && !operation.depositID && d.isTaskHeld?.(`gas:${operation.ownerID}`, flight, now)) continue;
      if (operation.cancelRequested && !operation.recoveryDelivery && !operation.depositID) {
        requestReturn(flight, now, operation.lastError || code("ICE_TRIP_CANCELLED"));
        continue;
      }
      if (!operation.recoveryDelivery && !operation.depositID &&
          now - operation.startedAtMs > 6 * 60 * 60_000) {
        operation.lastError ||= code("ICE_TRIP_TIMED_OUT");
        // Once per op: a refused return route leaves the op here, and this block runs again every tick.
        if (!operation.timeoutLoggedAtMs) {
          operation.timeoutLoggedAtMs = now;
          d.log?.warn?.(`${logTag} ${opLabel(flight, operation)} ${code("ICE_TRIP_TIMED_OUT")} after ` +
            `${Math.round((now - operation.startedAtMs) / 60_000)} min in status ${operation.status}`);
        }
        requestReturn(flight, now, code("ICE_TRIP_TIMED_OUT"));
        continue;
      }
      if (operation.status === "outbound") {
        const liveGeneration = currentField(operation);
        if (!liveGeneration) {
          operation.lastError = code("ICE_FIELD_GENERATION_CHANGED");
          requestReturn(flight, now, operation.lastError);
          continue;
        }
        const fieldBlocker = d.fieldBlocker?.(liveGeneration);
        if (fieldBlocker) {
          operation.lastError = fieldBlocker;
          requestReturn(flight, now, fieldBlocker);
          continue;
        }
        if (!currentField(operation, {
          requireSupply: true,
          neededUnits: Math.max(1, operation.requestedUnits - positive(d.holdUnits?.(flight), 0)),
        })) {
          operation.lastError = code("ICE_FIELD_SUPPLY_CHANGED");
          requestReturn(flight, now, operation.lastError);
          continue;
        }
        if (journey?.status !== "arrived") continue;
        if (journey.pending || Number(journey.destination?.anchorID || operation.site.anchorID) !==
            Number(operation.site.anchorID)) continue;
        const qualification = d.qualifyFlight ? d.qualifyFlight(flight, operation) : { success: true };
        if (!qualification || qualification.success !== true) {
          operation.lastError = text(qualification && qualification.errorMsg) || "NO_ICE_HARVESTING_CAPABILITY";
          requestReturn(flight, now, operation.lastError);
          continue;
        }
        const routeCheck = checkRoute(flight, operation.systemID, operation);
        if (!routeCheck.success) {
          operation.lastError = routeCheck.errorMsg;
          requestReturn(flight, now, operation.lastError);
          continue;
        }
        operation.status = "mining";
        operation.miningStartedAtMs = now;
        d.beginMining?.(flight, routeFor(operation), now);
        d.mark?.(flight);
        if (!checkpoint(flight, operation, now, "mining-start")) continue;
      }
      if (operation.status === "mining") {
        // Hiding or flying back after a flight from an attacker earns nothing (owner decision 30 Oct 2026);
        // the journey keeps "arrived" while it shelters and re-flies, only the stage says it is back.
        if (d.accrualPause?.gate(flight, now, { arrived: journey?.status === "arrived" && journey.stage === "holding" })) continue;
        const liveField = currentField(operation);
        const fieldBlocker = liveField && d.fieldBlocker?.(liveField);
        if (fieldBlocker) {
          operation.lastError = fieldBlocker;
          requestReturn(flight, now, fieldBlocker);
          continue;
        }
        if (!liveField) {
          if (d.finishMining?.(flight, operation.site, now) !== false &&
              d.continueMining?.(flight, routeFor(operation), now)) continue;
          operation.lastError = code("ICE_FIELD_GENERATION_CHANGED");
          requestReturn(flight, now, operation.lastError);
          continue;
        }
        const targetReached = d.holdFull ? d.holdFull(flight, operation) :
          positive(d.holdUnits?.(flight), 0) >= operation.requestedUnits;
        const workElapsed = now - operation.miningStartedAtMs >= d.workDurationMs(flight, operation);
        if (d.mine?.(flight, routeFor(operation), now, targetReached || workElapsed) === true) {
          if (d.continueMining?.(flight, routeFor(operation), now)) continue;
          if (positive(d.holdUnits?.(flight), 0) <= 0) {
            operation.lastError = code("ICE_FIELD_DEPLETED_BEFORE_EXTRACTION");
            requestReturn(flight, now, operation.lastError);
          } else {
            beginDelivery(flight, operation, now);
          }
        }
        d.mark?.(flight);
        continue;
      }
      if (operation.status === "delivering") {
        if (journey?.status !== "arrived" ||
            positive(journey.destination && journey.destination.systemID, 0) !== operation.destinationSystemID ||
            positive(journey.destination && journey.destination.anchorID, 0) !== operation.destinationStationID) {
          continue;
        }
        settleDelivery(flight, operation, now);
        continue;
      }
      if (operation.status === "settling") {
        const manifest = flight.miningManifest || {};
        const depositStatus = text(manifest.depositStatus);
        if (!["credited", "delivered"].includes(depositStatus)) {
          if (depositStatus === "lost") {
            // Legacy manifests also say "lost" for one pilot casualty or a
            // failed refine adjustment. Neither destroys an off-ship deposit.
            operation.lastError = code("ICE_DESTINATION_LOSS_UNCONFIRMED");
            d.mark?.(flight);
          } else if (["failed", "denied"].includes(depositStatus)) {
            // The economy owns this deposit already. A refused stock credit is
            // not evidence that the physical cargo vanished, so retain the
            // custody identity and wait for recovery or an explicit loss.
            operation.lastError = `${family.toUpperCase()}_DESTINATION_${depositStatus.toUpperCase()}`;
            d.mark?.(flight);
          }
          continue;
        }
        operation.deliveredUnits = positive(manifest.deliveredUnits, 0);
        operation.deliveryID = text(manifest.depositID || manifest.cycleID);
        operation.creditedAtMs = now;
        if (!checkpoint(flight, operation, now, "station-credit")) continue;
        if (!flight.missionJourney) {
          // The ship can be gone after handing cargo to station custody. Its
          // later destruction cannot undo the station's delivery receipt.
          operation.status = "complete";
          logOutcome(flight, operation);
          d.mark?.(flight);
        } else {
          requestReturn(flight, now, `${family}-delivered`);
        }
      }
    }
    return false;
  }
  const tickPending = () => iceJob !== null;

  function report(flightID) {
    const flight = state()?.flights?.[text(flightID, 120)] || null;
    const operation = flight && flight[operationKey];
    if (!operation || flight.family !== "miner") return null;
    const holdUnits = positive(d.holdUnits?.(flight), 0);
    const pendingUnits = pendingCargoUnits(flight, operation);
    const equipmentPending = Object.values(operation.equipmentLossSettlements || {})
      .some(row => row.status !== "complete");
    const custodyPending = equipmentPending || Boolean(operation.pendingDurabilityBoundary || operation.cargoLossEvidencePending) ||
      (!operation.deliveryID && pendingUnits > 0 &&
      ["delivering", "settling", "returning", "recovery"].includes(operation.status));
    const journey = flight.missionJourney;
    // A saved operation alone is not departure. Keep the authority's stall
    // guard while the first leg is waiting or its journey is missing. Once
    // travelling, the native trip owns its own failure and cargo recovery.
    const iceTripActive = family === "ice" && !CLOSED.has(operation.status) &&
      journey?.ownerID === operation.ownerID &&
      (operation.status !== "outbound" || journey.stage !== "waiting" ||
        positive(journey.legStartedAtMs) > 0 || positive(journey.cursor) > 0);
    return {
      success: true,
      data: {
        flightID: flight.flightID,
        iceTripActive,
        relocating: operation.status === "outbound",
        mining: operation.status === "mining",
        returning: ["delivering", "settling", "returning"].includes(operation.status),
        recoveringCargo: operation.status === "recovery",
        delivered: operation.status === "complete" && operation.deliveredUnits > 0,
        deliveredUnits: positive(operation.deliveredUnits, 0),
        deliveryID: operation.deliveryID || null,
        depositID: text(flight.miningManifest && flight.miningManifest.depositID) || null,
        custodyPending,
        pendingCargoUnits: pendingUnits,
        beltEmpty: operation.status === "failed" && [
          code("ICE_FIELD_GENERATION_CHANGED"),
          code("ICE_FIELD_SUPPLY_CHANGED"),
          code("ICE_FIELD_DEPLETED_BEFORE_EXTRACTION"),
        ].includes(operation.lastError),
        replan: operation.status === "failed" && !equipmentPending && !operation.cargoLossEvidencePending &&
          !operation.pendingDurabilityBoundary,
        lost: operation.status === "lost" && !equipmentPending && !operation.pendingDurabilityBoundary && !operation.cargoLossEvidencePending,
        lostUnits: operation.pendingDurabilityBoundary ? 0 : Object.keys(operation.cargoLossReceipts || {}).length
          ? Object.values(operation.cargoLossReceipts).reduce((sum, units) => sum + positive(units), 0)
          : positive(operation.lostUnits, 0),
        lossID: operation.pendingDurabilityBoundary ? null : operation.lossID || null,
        lossReceipts: operation.pendingDurabilityBoundary
          ? {}
          : copy(operation.cargoLossReceipts || {}),
        cargoObservationUnknown: copy(operation.cargoObservationUnknown || {}),
        cargoLossObservedUnits: copy(operation.cargoLossObservedUnits || {}),
        holdUnits,
        blocker: operation.lastError || null,
        claimID: operation.claimID || null,
        supplierCorporationID: operation.supplierCorporationID,
        destinationStationID: operation.destinationStationID,
        chosenField: {
          systemID: operation.systemID,
          siteID: operation.site.siteID,
          instanceID: operation.instanceID,
          rotationIndex: operation.rotationIndex,
        },
      },
    };
  }

  return { plan, claim, release, tick, tickPending, report, currentField };
}

module.exports = { CLOSED, createKnownSpaceIceExpeditions, prepareKnownSpaceIceDeposit,
  captureKnownSpaceIceCargo, hasRecordedMiningHullLoss, hasUnclearedMiningCasualtyCargo };
