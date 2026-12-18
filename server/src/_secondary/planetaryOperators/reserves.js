"use strict";

// P5: what a faction keeps on hand is the recipe need plus a burst buffer.
//
// The direct PI inputs of registered LU products, authored by NAME from the
// #260 research. All six native consuming recipes, including their twelve
// distinct PI inputs, are checked against build 3396210's industryBlueprints
// by planetaryOperatorsVerification.test.js. These are quantities per recipe
// run (a Nanite Repair Paste run produces ten paste), not per output unit.
const DIRECT_INPUTS = Object.freeze([
  Object.freeze({ product: "Armor Command Burst I", input: "Synthetic Synapses", perRun: 3 }),
  Object.freeze({ product: "Mining Foreman Burst I", input: "Synthetic Synapses", perRun: 3 }),
  Object.freeze({ product: "Skirmish Command Burst I", input: "Synthetic Synapses", perRun: 3 }),
  Object.freeze({ product: "Nanite Repair Paste", input: "Nanites", perRun: 4 }),
  Object.freeze({ product: "Nanite Repair Paste", input: "Data Chips", perRun: 1 }),
  Object.freeze({ product: "Nanite Repair Paste", input: "Gel-Matrix Biopaste", perRun: 1 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Integrity Response Drones", perRun: 3 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Recursive Computing Module", perRun: 3 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Self-Harmonizing Power Core", perRun: 3 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Sterile Conduits", perRun: 3 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Nano-Factory", perRun: 5 }),
  Object.freeze({ product: "Structure Construction Parts", input: "Organic Mortar Applicators", perRun: 5 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Broadcast Node", perRun: 1 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Integrity Response Drones", perRun: 1 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Nano-Factory", perRun: 1 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Recursive Computing Module", perRun: 1 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Sterile Conduits", perRun: 1 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Organic Mortar Applicators", perRun: 2 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Self-Harmonizing Power Core", perRun: 2 }),
  Object.freeze({ product: "Standup Reprocessing Facility I", input: "Wetware Mainframe", perRun: 2 }),
]);

// Owner 4 Oct 2026: hold enough for ten runs of every consuming recipe
// (config.reserveRuns; the callers pass it).
const RUNS_COVERED = 10;

// Returns Map<typeID, recipeNeed>. Live production-input requests (already
// planned demand at a real factory) raise a need; they never lower it.
function recipeNeeds(catalog, { directInputs = DIRECT_INPUTS, runsCovered = RUNS_COVERED, liveRequests = [] } = {}) {
  const needs = new Map();
  for (const row of directInputs) {
    const product = catalog.byName(row.input);
    if (!product) throw Error(`PI_ITEM_NAME_UNRESOLVED:${row.input}`);
    needs.set(product.typeID, (needs.get(product.typeID) || 0) + row.perRun * runsCovered);
  }
  const live = new Map();
  for (const request of liveRequests || []) {
    const typeID = Number(request.typeID);
    if (!catalog.product(typeID) || request.demandKind !== "production_input") continue;
    live.set(typeID, (live.get(typeID) || 0) + Math.max(0, Math.trunc(Number(request.remainingQuantity) || 0)));
  }
  for (const [typeID, quantity] of live) needs.set(typeID, Math.max(needs.get(typeID) || 0, quantity));
  return needs;
}

// The faction hub's two caps for one PI product (owner 4 Oct 2026): the
// reserve target (recipe need plus the burst buffer) and a second, larger
// surplus cap that planet goods above the reserve may also fill.
function hubTargets(recipeNeed, { burstFraction, hubSurplusCapFactor }) {
  const reserve = Math.ceil(Math.max(0, Number(recipeNeed) || 0) * (1 + burstFraction));
  return { reserve, surplusCap: Math.ceil(reserve * hubSurplusCapFactor) };
}

module.exports = { DIRECT_INPUTS, RUNS_COVERED, recipeNeeds, hubTargets };
