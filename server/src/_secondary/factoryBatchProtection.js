"use strict";

const address = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
const line = (factionID, stationID, productTypeID, typeID) => `${factionID}:${stationID}:${productTypeID}:${typeID}`;
const units = value => Math.max(0, Math.trunc(Number(value) || 0));

// Derived bills belong to one input/planning pass. No stock is reserved or saved.
// A request for this same product/material already protects its complete bill;
// only the uncovered part is additional. Other products' requests still add up.
function createFactoryBatchProtection({ employerOf }) {
  function index(batches = [], requests = [], trace = null) {
    const covered = new Map(), additional = new Map();
    for (const request of requests) {
      const owner = employerOf(request.corporationID);
      if (!owner || request.demandKind !== "production_input" || request.demandClass === "reserve") continue;
      const key = line(owner.factionID, request.stationID, request.outputTypeID, request.typeID);
      covered.set(key, (covered.get(key) || 0) + units(request.remainingQuantity));
    }
    for (const batch of batches) {
      const owner = employerOf(batch.station.corporationID);
      if (!owner) continue;
      for (const input of batch.inputs) {
        trace?.bill(owner, batch, input);
        const key = line(owner.factionID, batch.station.stationID, batch.good.typeID, input.typeID);
        const quantity = units(input.quantity), overlap = Math.min(quantity, covered.get(key) || 0);
        covered.set(key, (covered.get(key) || 0) - overlap);
        const id = address(owner.factionID, batch.station.stationID, input.typeID);
        additional.set(id, (additional.get(id) || 0) + quantity - overlap);
      }
    }
    return additional;
  }
  function addToRequests(openRequests, batches, requests) {
    for (const [id, quantity] of index(batches, requests)) {
      const [, stationID, typeID] = id.split(":");
      const key = `${stationID}:${typeID}`;
      openRequests.set(key, (openRequests.get(key) || 0) + quantity);
    }
    return openRequests;
  }
  // Industry runs after input planning but before freight. An installed line
  // replaces its proposal. A refused or partial reservation still owns its
  // unconsumed inputs; consumed materials need no second bill.
  function pending(batches = [], activeJobs = []) {
    const started = new Set(activeJobs.map(job => `${job.stationID}:${job.productTypeID}`));
    const result = batches.filter(batch => !started.has(`${batch.station.stationID}:${batch.good.typeID}`));
    for (const job of activeJobs) {
      if (job.status !== "reserving" || String(job.activity || "manufacturing") !== "manufacturing") continue;
      const consumed = new Set((job.reservedInputTypeIDs || []).map(Number));
      const inputs = (job.inputs || []).filter(input => !consumed.has(Number(input.typeID)));
      if (inputs.length) result.push({ station: { stationID: job.stationID, corporationID: job.corporationID },
        good: { typeID: job.productTypeID }, inputs });
    }
    return result;
  }
  return { index, addToRequests, pending };
}

module.exports = { createFactoryBatchProtection };
