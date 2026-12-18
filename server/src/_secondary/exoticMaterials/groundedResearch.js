"use strict";

const salePile = require("./datacoreSalePile"); // b22 C3 3b: bills never count the sale pile

// Disposable review data. Pending requests, usable copies, attempts and trips
// are indexed once, never once per field or pilot. No receipt history is read.
function createGroundedResearchReview({ state = {}, livingState = {}, goods, recipeFor, factionOf, pool }) {
  let grouped;
  const workplaces = new Map(), cargo = new Map();
  const productKey = (corporationID, typeID) => `${factionOf(corporationID)}:${Number(typeID)}`;
  function build() {
    if (grouped) return;
    grouped = new Map();
    const advanced = new Map(goods.filter(good => good.factionRecipe?.kind === "advanced").map(good => [Number(good.typeID), good]));
    const covered = new Set();
    for (const copy of Object.values(state.industryBlueprints || {})) {
      if (copy.original !== true && Number(copy.runsRemaining) > 0) covered.add(productKey(copy.corporationID, copy.productTypeID));
    }
    for (const job of Object.values(state.industryJobs || {})) {
      // Inputs have been spent, but the attempt has not resolved. A failed
      // completion removes this hold and the next review fills another bill.
      if (job.activity === "invention" && ["queued", "reserving", "running"].includes(job.status)) {
        covered.add(productKey(job.corporationID, job.productTypeID));
      }
    }
    const seen = new Set();
    // Provisional owner detail: oldest pending request, then demand/type ID.
    // No new daily percentage ceiling is chosen. Every covered or running bill
    // leaves the priority lane; all remaining daily supply uses the usual mix.
    const requests = Object.values(state.replacementDemands || {}).filter(row => row?.status === "pending")
      .sort((a, b) => Number(a.createdAtMs) - Number(b.createdAtMs) || String(a.demandID).localeCompare(String(b.demandID)));
    for (const demand of requests) {
      const factionID = Number(factionOf(demand.corporationID));
      if (!(factionID > 0) || demand.factionID && Number(demand.factionID) !== factionID) continue;
      for (const item of (demand.requirements || []).slice().sort((a, b) => Number(a.typeID) - Number(b.typeID))) {
        const good = advanced.get(Number(item.typeID)), key = `${factionID}:${Number(item.typeID)}`;
        if (!good || seen.has(key) || covered.has(key) || !(Number(item.quantity) > Number(demand.fulfilledQuantities?.[item.typeID] || 0))) continue;
        const recipe = recipeFor(good, factionID);
        if (!recipe?.supported || !recipe.datacores?.length) continue;
        seen.add(key);
        const rows = grouped.get(factionID) || [];
        rows.push({ demandID: demand.demandID, productTypeID: good.typeID, datacores: recipe.datacores });
        grouped.set(factionID, rows);
      }
    }
    for (const worker of Object.values(state.industryPilots || {})) {
      const factionID = Number(factionOf(worker.corporationID));
      if (!grouped.has(factionID) || !(Number(worker.stationID) > 0)) continue;
      if (!workplaces.has(factionID)) workplaces.set(factionID, new Set());
      workplaces.get(factionID).add(Number(worker.stationID));
    }
    for (const flight of Object.values(livingState.flights || {})) {
      const trip = flight.manufacturerTrip;
      if (!trip?.cargoToken || !grouped.has(Number(trip.factionID))) continue;
      const operation = pool.getOperation(trip.corporationID, trip.cargoToken);
      if (operation?.status !== "in-transit" || Number(factionOf(trip.corporationID)) !== Number(trip.factionID)) continue;
      if (!cargo.has(Number(trip.factionID))) cargo.set(Number(trip.factionID), new Map());
      const held = cargo.get(Number(trip.factionID));
      for (const item of operation.items || []) held.set(Number(item.typeID), (held.get(Number(item.typeID)) || 0) + Number(item.quantity));
    }
  }
  return {
    get(factionID, sourceStationID) {
      build();
      const bills = grouped.get(Number(factionID)) || [];
      const stations = new Set(workplaces.get(Number(factionID)) || []);
      stations.add(Number(sourceStationID));
      const types = new Set(bills.flatMap(bill => bill.datacores.map(core => Number(core.typeID))));
      const held = new Map();
      for (const typeID of types) {
        let quantity = cargo.get(Number(factionID))?.get(typeID) || 0;
        // Every bill in this review is a grounded/replacement wait: its fields are bill stock
        // even when the sale pile would otherwise hold them back.
        for (const stationID of stations) if (stationID > 0) quantity += Number(salePile.billAvailable(pool, factionID, typeID, stationID, true)) || 0;
        held.set(typeID, quantity);
      }
      return { bills, held };
    },
  };
}

// Fill complete attempts in request order, counting the same held/shared pair
// once. A small accrual lot may fill part of the oldest bill over several reviews.
function chooseBills(units, bills, held) {
  const assigned = new Map();
  let left = units;
  for (const bill of bills) {
    for (const core of bill.datacores) {
      const typeID = Number(core.typeID);
      const missing = Math.max(0, Number(core.quantity) - Number(held.get(typeID) || 0) - (assigned.get(typeID) || 0));
      const quantity = Math.min(left, missing);
      if (quantity > 0) { assigned.set(typeID, (assigned.get(typeID) || 0) + quantity); left -= quantity; }
    }
    if (!(left > 0)) break;
  }
  return [...assigned].map(([typeID, quantity]) => ({ typeID, quantity }));
}

module.exports = { createGroundedResearchReview, chooseBills };
