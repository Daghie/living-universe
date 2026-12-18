"use strict";

const engine = require("../modApi");
const MAX_STATIONS_PER_PULSE = 16;

// A reserve top-up is the same factory-input freight contract, ranked after
// actual jobs. This derived view is rebuilt with the input plan each pulse.
function addReserveInputs(plan, state, d) {
  if (state.mineralReservePolicy) return require("./mineralReserveInputs").addReserveInputs(plan, state.mineralReservePolicy, {
    ...d, factoryBatches: plan.factoryBatches,
    inboundQuantity: (_factionID, stationID, typeID) => plan.inboundUnits?.get(`${stationID}:${typeID}`) || 0,
  });
  const byStation = new Map(), inbound = new Map(), seen = new Set();
  for (const row of d.requirements) {
    const key = `${row.stationID}:${row.typeID}`;
    byStation.set(key, (byStation.get(key) || 0) + Number(row.remainingQuantity || 0));
  }
  for (const job of Object.values(state.jobs || {})) {
    if (!job.factionLogistics || !["reserving", "in_transit", "delivery_pending"].includes(job.status)) continue;
    const key = `${job.destinationStationID}:${job.typeID}`;
    inbound.set(key, (inbound.get(key) || 0) + Number(job.quantity || 0));
  }
  const stations = d.stations.filter(station => d.employer(station.corporationID)?.pirate && station.factionResourceAccess);
  const start = Math.floor(d.nowMs / 60_000) % Math.max(1, stations.length);
  const selected = stations.slice(start).concat(stations.slice(0, start)).slice(0, MAX_STATIONS_PER_PULSE);
  const goods = [...d.catalog.PROCUREMENT_INPUT_GOODS.filter(g => d.catalog.isMineralGood(g)),
    ...(d.catalog.TRADE_GOODS || []).filter(g => d.catalog.isMiningResourceGood
      ? d.catalog.isMiningResourceGood(g) : g.category === d.catalog.CATEGORY.ORE)];
  for (const station of selected) {
    const employer = d.employer(station.corporationID);
    if (!employer?.pirate || !station.factionResourceAccess || seen.has(`${employer.factionID}:${station.stationID}`)) continue;
    seen.add(`${employer.factionID}:${station.stationID}`);
    const scope = `faction:${employer.factionID}`;
    for (const good of goods) {
      const target = engine.livingLendableStock.keepTarget(station, good.typeID, d.catalog);
      if (!target) continue;
      const key = `${station.stationID}:${good.typeID}`;
      const held = d.available(employer.factionID, good.typeID, station.stationID);
      const factoryQuantity = byStation.get(key) || 0;
      const arriving = inbound.get(key) || 0;
      const shortage = Math.min(target, Math.max(0, target + factoryQuantity - held - arriving));
      if (!shortage) continue;
      plan.rows.push({ demandID: `pirate-reserve:${key}`, corporationID: station.corporationID,
        stationID: station.stationID, systemID: station.systemID, typeID: good.typeID,
        remainingQuantity: target, missingQuantity: shortage, inboundQuantity: arriving,
        demandKind: "production_input", demandClass: "reserve", supplyStatus: "blocked_inputs",
        blockingReason: "PIRATE_RESERVE_BELOW_TARGET", demandCreatedAtMs: d.nowMs });
      if (!d.catalog.isMineralGood(good)) continue; // Raw shelves use freight, never mineral conversion.
      if (!plan.reserveShortfallsByScope) plan.reserveShortfallsByScope = new Map();
      if (!plan.reserveShortfallsByScope.has(scope)) plan.reserveShortfallsByScope.set(scope, new Map());
      const shortfalls = plan.reserveShortfallsByScope.get(scope);
      shortfalls.set(good.typeID, (shortfalls.get(good.typeID) || 0) + shortage);
      shortfalls.stationShortfalls ||= new Map();
      if (!shortfalls.stationShortfalls.has(good.typeID)) shortfalls.stationShortfalls.set(good.typeID, new Map());
      shortfalls.stationShortfalls.get(good.typeID).set(Number(station.stationID), shortage);
    }
  }
  return plan;
}

module.exports = { addReserveInputs, MAX_STATIONS_PER_PULSE };
