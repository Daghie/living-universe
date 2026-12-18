"use strict";

const { createFactoryBatchProtection } = require("./factoryBatchProtection");
const keyOf = (factionID, stationID, typeID) => `${factionID}:${stationID}:${typeID}`;
const units = value => Math.max(0, Math.trunc(Number(value) || 0));

// One input/freight operation, discarded before the next pass. Read the cached
// policy addresses and current bounded bills, never a population or stock table.
// Requests overlap the two selected batches through #306's existing index.
function buildWorkingNeeds(policy, { requirements = [], factoryBatches = [], employer,
  available, inboundQuantity = () => 0, batchProtection }) {
  const bases = new Map(), byAddress = new Map();
  function add(factionID, stationID, typeID, quantity, buffer = false) {
    const base = bases.get(`${factionID}:${stationID}`);
    if (!base || !(quantity > 0)) return;
    const key = keyOf(factionID, stationID, typeID);
    const row = byAddress.get(key) || { factionID, stationID, typeID, buffer: 0, bills: 0 };
    row[buffer ? "buffer" : "bills"] += units(quantity);
    byAddress.set(key, row);
  }
  for (const faction of policy?.factions || []) for (const base of faction.bases) {
    bases.set(`${faction.factionID}:${base.stationID}`, base);
    for (const [id, quantity] of Object.entries(base.working)) add(faction.factionID, base.stationID, Number(id), quantity, true);
  }
  for (const request of requirements) {
    if (request.demandKind !== "production_input" || request.demandClass === "reserve") continue;
    const owner = employer(request.corporationID);
    if (owner) add(owner.factionID, request.stationID, request.typeID, request.remainingQuantity);
  }
  const additional = batchProtection || createFactoryBatchProtection({ employerOf: employer }).index(factoryBatches, requirements);
  for (const [key, quantity] of additional) {
    const [factionID, stationID, typeID] = key.split(":").map(Number);
    add(factionID, stationID, typeID, quantity);
  }
  const uncoveredFactions = new Set();
  for (const row of byAddress.values()) {
    row.available = units(available(row.factionID, row.typeID, row.stationID));
    row.inbound = units(inboundQuantity(row.factionID, row.stationID, row.typeID));
    row.quantity = row.buffer + row.bills;
    row.shortfall = Math.max(0, row.quantity - row.available - row.inbound);
    if (row.shortfall > 0) uncoveredFactions.add(row.factionID);
  }
  return { byAddress, uncoveredFactions };
}

module.exports = { buildWorkingNeeds, keyOf };
