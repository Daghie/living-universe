"use strict";

// What a faction REQUIRES on its factory shelves (#296, owner decisions of 7 Oct 2026):
//   (a) anything some pilot of the faction flies or fits, exactly as the pilot
//       production usage index counts it (main, spare, miners' ice and gas fits);
//   (b) everything the economy's own recipes need to build an item under (a),
//       followed as far down as the inputs are themselves manufactured goods;
//   (c) for Tech 2 / pirate items under (a), the manufactured inputs of the
//       invention path this economy really uses.
// Everything else is built only when something asks for it (a replacement
// request or another demand-driven order); that path never reads this set.
//
// One definition, read by the candidate builder and by the stock-input planner
// (they share buildCandidate), so they cannot disagree. A factory with explicit
// dependencies. The set of each faction is built once per usage snapshot (the
// snapshot object is replaced whenever a grant moves) and a lookup afterwards is
// a Set.has; nothing is built per station-item pair.
function createFactionRequirements({ getEmployer, employers, getGood, isManufactured, getRecipe, inventionInputs = () => [] }) {
  const memo = new WeakMap();
  const work = { setsBuilt: 0, goodsVisited: 0, lookups: 0, recipeErrors: 0 };
  const corporationOf = new Map();
  for (const employer of employers) {
    if (!corporationOf.has(Number(employer.factionID))) corporationOf.set(Number(employer.factionID), Number(employer.corporationID));
  }

  function build(usage, factionID) {
    work.setsBuilt += 1;
    const required = new Set(), corporationID = corporationOf.get(factionID) || 0;
    const pending = [];
    for (const typeID of usage.types(factionID)) {
      const good = getGood(typeID);
      if (good && isManufactured(good)) pending.push(good);
    }
    while (pending.length > 0) {
      const good = pending.pop();
      if (required.has(Number(good.typeID))) continue;
      required.add(Number(good.typeID));
      work.goodsVisited += 1;
      // A recipe that cannot be read (data not installed, a blocked line) must never
      // drop the item itself, or the other items of the faction: it is required
      // because its pilots use it, and only its own inputs go unfollowed.
      let recipe = null;
      try { recipe = getRecipe(good, corporationID); } catch (_error) { work.recipeErrors += 1; }
      const inputs = [...(recipe?.materials || []).map(material => material.typeID), ...inventionInputs(good)];
      for (const typeID of inputs) {
        const input = getGood(typeID);
        if (input && isManufactured(input) && !required.has(Number(input.typeID))) pending.push(input);
      }
    }
    return required;
  }

  function forFaction(usage, factionID) {
    let byFaction = memo.get(usage);
    if (!byFaction) memo.set(usage, byFaction = new Map());
    let set = byFaction.get(factionID);
    if (!set) byFaction.set(factionID, set = build(usage, factionID));
    return set;
  }

  // null: the station is not under this rule (no faction view, not a faction
  // operator), so the caller keeps its old behaviour. true / false otherwise.
  // A faction view whose usage is not available yet requires nothing (provisional,
  // #296): a factory builds no shelf stock until it knows what its pilots use.
  function requires(station, good) {
    const usage = station?.pilotProductionUsage;
    if (!usage || station.factionResourceAccess !== true) return null;
    const factionID = Number(getEmployer(station.corporationID)?.factionID) || 0;
    if (!factionID) return null;
    work.lookups += 1;
    if (usage.state !== "available") return false;
    return forFaction(usage, factionID).has(Number(good?.typeID));
  }

  return { requires, forFaction, getWorkCounts: () => ({ ...work }) };
}

module.exports = { createFactionRequirements };
