"use strict";

// Read-only comparison. Prices are explicitly supplied static anchors, never
// live EVE prices. Native component/reaction costs are apportioned per output
// unit; unused batch output is not charged to just one hull.
function createHullBillAudit({ types, definitions, getGood, getRecipe }) {
  const byTypeID = new Map(types.map(row => [row.typeID, row]));
  const production = new Map();
  for (const definition of definitions) {
    for (const activityName of ["manufacturing", "reaction"]) {
      const activity = definition.activities?.[activityName];
      if (!activity?.materials?.length) continue;
      for (const product of activity.products || []) production.set(product.typeID,
        { definition, activity, output: product.quantity });
    }
  }
  const price = typeID => Number(getGood(typeID)?.priceAnchor) || Number(byTypeID.get(typeID)?.basePrice) || 0;
  const name = typeID => byTypeID.get(typeID)?.name || String(typeID);
  const describe = rows => rows.map(row => ({ ...row, name: name(row.typeID), price: price(row.typeID) }));
  function valueOf(typeID, path = new Set()) {
    const known = price(typeID);
    if (known > 0) return { value: known, unpriced: [], source: getGood(typeID)?.priceAnchor
      ? "LU static anchor" : "SDE basePrice" };
    const source = production.get(typeID);
    if (!source || path.has(typeID)) return { value: 0, unpriced: [typeID], source: "unpriced" };
    const next = new Set(path).add(typeID);
    let value = 0;
    const unpriced = new Set();
    for (const material of source.activity.materials) {
      const quote = valueOf(material.typeID, next);
      value += quote.value * material.quantity / source.output;
      for (const id of quote.unpriced) unpriced.add(id);
    }
    return { value, unpriced: [...unpriced], source: "apportioned component/reaction inputs" };
  }
  function expand(typeID, quantity, totals, path = new Set()) {
    const source = production.get(typeID);
    if (!source || path.has(typeID)) {
      totals.set(typeID, (totals.get(typeID) || 0) + quantity);
      return;
    }
    const next = new Set(path).add(typeID);
    for (const material of source.activity.materials) {
      expand(material.typeID, quantity * material.quantity / source.output, totals, next);
    }
  }
  function audit(typeID, corporationID, factionID = 0) {
    const good = getGood(typeID);
    const ours = getRecipe(good, corporationID);
    const source = production.get(typeID);
    if (!ours || !source) return { typeID, name: name(typeID), factionID, corporationID,
      error: !ours ? "LU_RECIPE_MISSING" : "EVE_BLUEPRINT_MISSING" };
    const native = source.activity.materials.map(row => ({ typeID: row.typeID, quantity: row.quantity / source.output }));
    const lu = ours.materials.map(row => ({ typeID: row.typeID,
      quantity: row.quantityPerRun / ours.productQuantityPerRun }));
    const totals = new Map();
    for (const row of native) expand(row.typeID, row.quantity, totals);
    const leaves = describe([...totals].map(([typeID, quantity]) => ({ typeID, quantity })));
    const minerals = new Set([34, 35, 36, 37, 38, 39, 40, 11399]);
    const leafValuations = leaves.map(row => ({ ...row, ...valueOf(row.typeID) }));
    const leafValueISK = leafValuations.some(row => row.unpriced.length) ? null :
      leafValuations.reduce((n, row) => n + row.quantity * row.value, 0);
    const valuations = native.map(row => ({ ...row, name: name(row.typeID), ...valueOf(row.typeID) }));
    const unpriced = [...new Set(valuations.flatMap(row => row.unpriced))].map(typeID => ({ typeID, name: name(typeID) }));
    const luValueISK = lu.reduce((n, row) => n + row.quantity * price(row.typeID), 0);
    const eveKnownValueISK = valuations.reduce((n, row) => n + row.quantity * row.value, 0);
    const eveValueISK = unpriced.length ? null : eveKnownValueISK;
    // A reviewable OPTION only: value EVE's full non-NET bill in the same
    // 60/25/15 mineral mix. No 82% is applied again to EVE's ingredient value.
    const net = native.filter(row => /NET Resonator$/.test(name(row.typeID)));
    const nonNetValueISK = eveValueISK === null ? null : eveValueISK -
      net.reduce((n, row) => n + row.quantity * price(row.typeID), 0);
    const equivalent = nonNetValueISK === null ? null : [
      { typeID: 34, share: 0.6 }, { typeID: 35, share: 0.25 }, { typeID: 36, share: 0.15 },
    ].map(row => ({ typeID: row.typeID, quantity: Math.max(1,
      Math.ceil(nonNetValueISK * row.share / price(row.typeID))) })).concat(net);
    return {
      typeID, name: name(typeID), factionID, corporationID,
      kind: ours.factionRecipe || (ours.foundationAssembly ? "foundation" : "native"),
      outputPerRun: ours.productQuantityPerRun, materialEfficiency: 0, runs: 1,
      luBill: describe(lu), eveBlueprintTypeID: source.definition.blueprintTypeID,
      eveBill: describe(native), eveLeaves: leaves, eveValuations: valuations, unpriced,
      eveMineralBill: leaves.filter(row => minerals.has(row.typeID)),
      eveNonMineralLeaves: leaves.filter(row => !minerals.has(row.typeID)),
      eveLeafValuations: leafValuations, eveLeafValueISK: leafValueISK,
      expandedValueRatio: leafValueISK ? luValueISK / leafValueISK : null,
      luValueISK, eveValueISK, eveKnownValueISK,
      valueRatio: eveValueISK ? luValueISK / eveValueISK : null,
      tritaniumRatio: (native.find(row => row.typeID === 34)?.quantity || 0) > 0
        ? (lu.find(row => row.typeID === 34)?.quantity || 0) / native.find(row => row.typeID === 34).quantity : null,
      expandedTritaniumRatio: (leaves.find(row => row.typeID === 34)?.quantity || 0) > 0
        ? (lu.find(row => row.typeID === 34)?.quantity || 0) / leaves.find(row => row.typeID === 34).quantity : null,
      eveValueMineralOption: equivalent && describe(equivalent),
    };
  }
  return { audit, expand, price };
}

module.exports = { createHullBillAudit };
