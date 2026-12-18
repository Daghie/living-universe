"use strict";

const quantities = items => new Map((items || []).map(i => [Number(i.typeID), Number(i.quantity)]));

// Only drone quantities may be smaller than the complete selected fit. Every
// other item, and the absence of extra items, still has to match exactly.
function matches(droneBay, full, issued) {
  if (JSON.stringify(full) === JSON.stringify(issued)) return true;
  const drones = new Set((droneBay || []).map(d => Number(d.typeID)));
  const expected = quantities(full), actual = quantities(issued);
  for (const [typeID, quantity] of actual) {
    if (!expected.has(typeID) || quantity > expected.get(typeID)) return false;
  }
  for (const [typeID, quantity] of expected) {
    if (drones.has(typeID)) {
      if ((actual.get(typeID) || 0) > quantity) return false;
    } else if (actual.get(typeID) !== quantity) return false;
  }
  return true;
}

function remainingBay(droneBay, issuedItems) {
  const issued = quantities(issuedItems);
  const bay = (droneBay || []).map(d => ({ ...d,
    quantity: Math.min(Number(d.quantity), issued.get(Number(d.typeID)) || 0) })).filter(d => d.quantity > 0);
  // null keeps the established full-bay representation. [] is an intentional
  // empty issued bay, and remains truthy in the condition/launch readers.
  return JSON.stringify(bay) === JSON.stringify(droneBay || []) ? null : bay;
}

function reserve(stock, prepared) {
  const { details, droneBay } = prepared;
  let result = stock.reserve(details);
  if (result.success || !["BASE_FIT_UNAVAILABLE", "FACTION_STOCK_UNAVAILABLE"].includes(result.errorMsg) ||
      !droneBay?.length) return result;
  const drones = new Set(droneBay.map(d => Number(d.typeID)));
  const items = [];
  for (const item of details.items) {
    const available = stock.available(details.corporationID, item.typeID, details.stationID);
    if (!drones.has(Number(item.typeID)) && available < item.quantity) return result;
    const quantity = drones.has(Number(item.typeID)) ? Math.min(item.quantity, available) : item.quantity;
    if (quantity > 0) items.push({ ...item, quantity });
  }
  const reduced = { ...details, items };
  result = stock.reserve(reduced);
  if (result.success) details.items = items;
  return result;
}

module.exports = { matches, remainingBay, reserve };
