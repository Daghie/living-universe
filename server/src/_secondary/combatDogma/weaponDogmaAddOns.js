"use strict";

// Living Universe add-ons on stock space/combat/weaponDogma.
const path = require("path");
// A hull's attributes from the Dogma graph for the pilot's skills and the given
// fitted items (none by default), for callers with no scene entity: the off-grid
// drone miner reads maxActiveDrones and droneBandwidth from it.
function createGraphShipAttributeMap({
  buildNpcEffectiveModuleItem,
  buildEffectiveItemAttributeMap,
}) {
  return function buildGraphShipAttributeMap({ shipItem, fittedItems = [], skillMap }) {
    const fitting = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
    const { buildFitGraphFromContext, readModuleAttributeMap } = require(path.join(
      __dirname,
      "../../services/dogma/evaluator/fitGraph",
    ));
    const items = (Array.isArray(fittedItems) ? fittedItems : [])
      .filter(Boolean)
      .map((item) => buildNpcEffectiveModuleItem(item));
    const { graph } = buildFitGraphFromContext(fitting.resolveFitEvaluationContext(0, shipItem, {
      fittedItems: items,
      skillMap: skillMap instanceof Map ? skillMap : new Map(),
      includeActiveImplantModifiers: false,
    }), {
      rawHullBonusesWithoutSkills: true,
    });
    return readModuleAttributeMap(graph, shipItem.itemID, buildEffectiveItemAttributeMap(shipItem));
  };
}

module.exports = {
  createGraphShipAttributeMap,
};
