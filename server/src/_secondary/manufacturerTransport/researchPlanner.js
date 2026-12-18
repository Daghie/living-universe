"use strict";

// Uses the existing invention recipe and faction consumer indexes. Compile the
// registered advanced lines once; cache each faction's basket by usage revision.
// Per review: one workplace/worker pass, one disposable blueprint lookup, then
// station-local Map/ledger reads. No SDE lookup or whole-stock history scan.
// The eligible-bill gates live in exoticMaterials/researchBills.js, which the
// datacore lane reads too (#275, 18 Oct 2026), so a trip and the lane never
// disagree about which attempt a factory may start.
const { createResearchBills } = require("../exoticMaterials/researchBills");
const { billAvailable } = require("../exoticMaterials/datacoreSalePile");

function createResearchPlanner(d) {
  const bills = createResearchBills(d);
  function plans({ state, usage, ledger }) {
    const view = bills.review({ state, usage, ledger });
    if (!view) return [];
    const result = [];
    for (const worker of view.workers) {
      const factionID = d.factionOf(worker.corporationID), source = view.source(factionID);
      // Provisional #275: Guristas, Blood Raiders and Serpentis already have
      // researchers at the source. Let those workers invent there; do not move
      // their scarce cores to the second workplace without an owner decision.
      if (view.staffed(factionID)) continue;
      if (!source || Number(source.stationID) === Number(worker.stationID)) continue;
      // #275 fetches an attempt toward three ready copies even with full stock
      // or premium spares (owner, 23 Oct 2026); replacements keep priority.
      const ordered = view.billsAt(worker).slice().sort((a, b) =>
        Number(b.demandDriven) - Number(a.demandDriven) || a.usableCopies - b.usableCopies);
      for (const bill of ordered) {
        if (!bill.sourceComplete) continue;
        if (bill.datacores.every(core =>
          billAvailable(ledger.factionResources, factionID, core.typeID, worker.stationID) >= core.quantity)) continue;
        result.push({ actorID: String(worker.authoritativeActorID || ""),
          factionID, corporationID: Number(worker.corporationID), productTypeID: bill.productTypeID,
          sourceStationID: Number(source.stationID), sourceSystemID: Number(source.systemID || source.solarSystemID),
          destinationStationID: Number(worker.stationID), destinationSystemID: Number(worker.systemID),
          datacores: bill.datacores.map(core => ({ typeID: core.typeID, quantity: core.quantity })) });
        break;
      }
    }
    return result;
  }
  return { plans };
}

module.exports = { createResearchPlanner };
