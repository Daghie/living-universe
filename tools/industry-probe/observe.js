"use strict";

// Detached replay observations only. Scheduling alternatives belong in the
// caller's scratch patches; this module never changes a candidate or a request.
const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const dayOf = (now, epoch) => Math.max(1, Math.ceil((now - epoch) / 86_400_000));
const parentID = row => row.parentDemandID || String(row.demandID).split(":input:")[0];

function createObserver({ epoch, state, population, factionOf, nameOf, available, restored }) {
  const data = restored || { blocks: {}, reviews: [], saves: [], holders: {}, jobs: [] };
  let now = epoch, requirements = [], currentReservations = new Map();
  const seen = new Set();
  function context(time, rows) { now = time; requirements = rows; seen.clear(); }
  function demandDetails(row) {
    const demand = state.replacementDemands?.[parentID(row)] || state.campaignDemands?.[parentID(row)];
    const actor = population.actors?.[demand?.actorID];
    const item = demand?.requirements?.find(item => Number(item.typeID) === Number(row.outputTypeID));
    return { demandID: parentID(row), actorID: demand?.actorID || null,
      pilot: actor?.pilot?.characterName || actor?.name || actor?.displayName || demand?.pilotName || demand?.actorID || null,
      flightID: actor?.flightID || null, outputTypeID: row.outputTypeID, item: nameOf(row.outputTypeID),
      missingOutput: item ? Math.max(0, positive(item.quantity) - positive(demand.fulfilledQuantities?.[item.typeID])) : null,
      createdAtMs: demand?.createdAtMs || row.demandCreatedAtMs,
      ageDays: (now - Number(demand?.createdAtMs || row.demandCreatedAtMs)) / 86_400_000,
      status: demand?.status || null, miningRefit: Boolean(demand?.miningRefit),
      bill: (item?.supply?.inputRequirements || []).map(input => ({ typeID: input.typeID,
        name: nameOf(input.typeID), required: input.requiredQuantity,
        held: available(factionOf(row.corporationID), row.stationID, input.typeID),
        missing: Math.max(0, input.requiredQuantity - available(factionOf(row.corporationID), row.stationID, input.typeID)) })) };
  }
  function reservations(rows, result) {
    currentReservations = new Map();
    for (const [stationID, materials] of result) {
      const station = new Map(); currentReservations.set(stationID, station);
      for (const [typeID, reservation] of materials) {
        const matches = rows.filter(row => row.demandKind === "production_input" &&
          Number(row.stationID) === stationID && Number(row.typeID) === typeID &&
          Number(row.outputTypeID) === reservation.outputTypeID);
        const priority = matches.filter(row => Number(row.demandCreatedAtMs) === reservation.demandCreatedAtMs);
        const quantity = matches.filter(row => Number(row.remainingQuantity) === reservation.remainingQuantity);
        const holder = { ...reservation, stationID, mineral: nameOf(typeID),
          held: matches.length ? available(factionOf(matches[0].corporationID), stationID, typeID) : 0,
          priorityRequests: priority.map(demandDetails), quantityRequests: quantity.map(demandDetails) };
        station.set(typeID, holder);
        const id = `${dayOf(now, epoch)}:${stationID}:${typeID}:${reservation.outputTypeID}`;
        data.holders[id] ||= { firstAtMs: now, first: holder };
        Object.assign(data.holders[id], { lastAtMs: now, last: holder });
      }
    }
  }
  function candidate({ station, good, inputs, runs, recipe, options }) {
    const factionID = factionOf(station.corporationID);
    const waiting = Object.values(state.replacementDemands || {}).filter(demand =>
      demand.status === "pending" && factionOf(demand.corporationID) === factionID &&
      demand.requirements?.some(item => Number(item.typeID) === Number(good.typeID) &&
        positive(item.quantity) > positive(demand.fulfilledQuantities?.[item.typeID])));
    for (const input of inputs) {
      if (!(input.reservedForPriorityDemand > 0 && input.availableForCandidate < input.quantity)) continue;
      const observation = `${now}:${station.stationID}:${good.typeID}:${input.typeID}`;
      if (seen.has(observation)) continue; seen.add(observation);
      const id = `${dayOf(now, epoch)}:${factionID}:${station.stationID}:${input.typeID}:${good.typeID}`;
      const record = { atMs: now, held: input.available, reserved: input.reservedForPriorityDemand,
        usable: input.availableForCandidate, required: input.quantity, units: runs * recipe.productQuantityPerRun,
        reservationAloneShort: input.quantity <= input.available,
        allPhysicalInputsReady: inputs.every(item => item.quantity <= item.available),
        finiteCopy: recipe.finiteRuns === true, demandDriven: positive(options.priorityDemandUnits) > 0,
        waiting: waiting.map(demand => ({ demandID: demand.demandID, actorID: demand.actorID,
          flightID: population.actors?.[demand.actorID]?.flightID || null, miningRefit: Boolean(demand.miningRefit),
          units: demand.requirements.filter(item => Number(item.typeID) === Number(good.typeID))
            .reduce((sum, item) => sum + positive(item.quantity) - positive(demand.fulfilledQuantities?.[item.typeID]), 0) })),
        holder: currentReservations.get(Number(station.stationID))?.get(Number(input.typeID)) || null,
        otherShortInputs: inputs.filter(item => item.quantity > item.availableForCandidate && item.typeID !== input.typeID) };
      const row = data.blocks[id] ||= { day: dayOf(now, epoch), factionID, stationID: station.stationID,
        mineralTypeID: input.typeID, mineral: nameOf(input.typeID), productTypeID: good.typeID, item: good.name,
        observations: 0, reservationAloneObservations: 0, physicalReadyObservations: 0,
        unitsMin: record.units, unitsMax: record.units, waitingByDemand: {}, first: record, last: record };
      row.unitsMin = Math.min(row.unitsMin, record.units); row.unitsMax = Math.max(row.unitsMax, record.units);
      row.physicalReadyObservations += Number(record.allPhysicalInputsReady);
      for (const request of record.waiting) {
        const pilot = population.actors?.[request.actorID];
        const current = row.waitingByDemand[request.demandID] ||= { ...request,
          pilot: pilot?.pilot?.characterName || pilot?.name || pilot?.displayName || request.actorID,
          firstAtMs: now, lastAtMs: now, unitsMin: request.units, unitsMax: request.units };
        current.lastAtMs = now;
        current.unitsMin = Math.min(current.unitsMin, request.units); current.unitsMax = Math.max(current.unitsMax, request.units);
      }
      row.observations++; row.reservationAloneObservations += Number(record.reservationAloneShort); row.last = record;
    }
  }
  return { data, context, reservations, candidate,
    review(record) { data.reviews.push(record); }, save(record) { data.saves.push(record); },
    job(record) { data.jobs.push(record); } };
}

function dailyJobs(jobs, epoch) {
  const rows = new Map();
  for (const job of jobs) {
    const day = dayOf(job.completedAtMs || job.atMs, epoch);
    const activity = job.activity || "manufacturing";
    const id = `${day}:${job.factionID}:${activity}`;
    const row = rows.get(id) || { day, factionID: job.factionID, activity, jobs: 0, units: 0 };
    row.jobs++; row.units += positive(job.productQuantity); rows.set(id, row);
  }
  return [...rows.values()].sort((a, b) => a.day - b.day || a.factionID - b.factionID || a.activity.localeCompare(b.activity));
}

function compactHistory(jobs, epoch) {
  const records = {};
  for (const job of jobs) {
    const day = dayOf(job.completedAtMs || job.atMs, epoch);
    const activity = job.activity || "manufacturing";
    const id = `${job.factionID}:${job.productTypeID}:${activity}:${day}`;
    const row = records[id] ||= { factionID: job.factionID, typeID: job.productTypeID,
      activity, onlineDay: day, jobs: 0, units: 0, successes: 0 };
    row.jobs++; row.units += positive(job.productQuantity);
    row.successes += Number(job.inventionSucceeded === true);
  }
  return records;
}

module.exports = { createObserver, dailyJobs, compactHistory, dayOf };
