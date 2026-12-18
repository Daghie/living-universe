"use strict";

// A pirate faction raises raw-ice requests for ice products its own
// manufacturing needs (owner, 8 Oct 2026: "Angel should stock ice based on the
// materials they require for manufacturing, not every ice type"). The need is the
// existing reserve policy's shelf-free `need` (measured use plus the recovery
// burst of real fits and recipes) and the queued stock-input requirements, which
// are recipe-derived too. The generic every-ice-type shelf targets are never
// used for pirates (procurement still skips pirate employers).
// Owner, 17 Oct 2026: ALL nine factions also require a small configurable
// minimum of each ice product, independently of recipe use. Existing covered
// products, raw blocks and pending conversions cover that minimum once.
//
// Work per pass is bounded by factions (9) x ice-product materials (7) x
// raw-ice candidates (<= 16), plus one pass over the already-built stock-input rows.
function createPirateIceDemand(d) {
  const n = value => Number.isFinite(Number(value)) ? Math.max(0, Math.trunc(Number(value))) : 0;

  function minerOf(faction) {
    const miners = faction.miners || [], bases = faction.bases || [];
    return miners.find(row => bases.some(base => base.stationID === row.stationID)) || miners[0] || null;
  }

  function shortages(policy, requirements = []) {
    const rows = [];
    const minimum = n(policy?.config?.iceProductMinimum ?? 100);
    const queuedByFaction = new Map();
    for (const row of requirements) {
      if (row.demandClass === "reserve" || !d.isIceProduct(Number(row.typeID))) continue;
      const factionID = d.employer(row.corporationID)?.factionID;
      if (!queuedByFaction.has(factionID)) queuedByFaction.set(factionID, new Map());
      const queued = queuedByFaction.get(factionID);
      queued.set(Number(row.typeID), (queued.get(Number(row.typeID)) || 0) + n(row.remainingQuantity));
    }
    for (const faction of policy?.factions || []) {
      const miner = minerOf(faction);
      const station = miner && d.station(miner.stationID);
      if (!station) continue;
      const queued = queuedByFaction.get(faction.factionID) || new Map();
      const gaps = new Map(), factoryGaps = new Map(), minimumGaps = new Map();
      const materials = new Map((faction.materials || []).filter(row => d.isIceProduct(row.typeID)).map(row => [row.typeID, row]));
      const products = d.iceProducts?.() || [...materials.keys()];
      for (const typeID of products) {
        const material = materials.get(typeID) || {};
        const covered = n(material.covered ?? material.ready);
        const factoryGap = faction.factionID > 500005
          ? Math.max(n(material.needShortfall), n(queued.get(typeID)) - covered) : 0;
        const gap = Math.max(factoryGap, minimum - covered);
        if (gap > 0) gaps.set(typeID, gap);
        if (factoryGap > 0) factoryGaps.set(typeID, factoryGap);
        if (minimum > covered) minimumGaps.set(typeID, minimum - covered);
      }
      for (const [typeID, quantity] of queued) {
        if (!gaps.has(typeID) && !(faction.materials || []).some(row => row.typeID === typeID) && quantity > 0) gaps.set(typeID, quantity);
      }
      if (!gaps.size) continue;
      // Ice in the faction's home region first; any present ice only when no home
      // ice yields the product. Reachability and route rules stay with the planner.
      const regional = d.rawIce(station.systemID);
      const raws = (list) => list.map(good => ({ good, portion: d.portion(good.typeID, miner.stationID) })).filter(row => row.portion);
      const homeRaws = raws(regional.home), anyRaws = raws(regional.all);
      // A yield-rich regional ice may lie outside every actual mining wing's
      // operating area. Prefer an ice already advertised in those areas; the
      // native planner still proves travel, destination and live supply. Keep
      // a refused request when no admitted ice can yield a required product.
      const sourceTypes = new Set(miner.iceTypeIDs || anyRaws.map(row => row.good.typeID));
      const requiredSourceTypes = new Set(miner.requiredIceTypeIDs || [...sourceTypes]);
      const planned = new Map();
      for (const productID of [...gaps.keys()].sort((a, b) => a - b)) {
        const gap = gaps.get(productID);
        if (!(gap > 0)) continue;
        const requiredIceSupply = (minimumGaps.get(productID) || 0) > 0;
        const admitted = requiredIceSupply ? requiredSourceTypes : sourceTypes;
        const admittedHome = homeRaws.filter(row => admitted.has(row.good.typeID));
        const admittedAny = anyRaws.filter(row => admitted.has(row.good.typeID));
        const cheapest = list => list.filter(row => row.portion.perPortion.get(productID) > 0)
          .sort((a, b) => a.good.priceAnchor * a.portion.portionSize / a.portion.perPortion.get(productID) -
            b.good.priceAnchor * b.portion.portionSize / b.portion.perPortion.get(productID) || a.good.typeID - b.good.typeID)[0];
        const choice = cheapest(admittedHome) || cheapest(admittedAny) || cheapest(homeRaws) || cheapest(anyRaws);
        if (!choice) continue;
        const { good, portion } = choice;
        // Raw blocks on the dock, awaiting refining, or promised by a pending refining
        // run or deposit are already inside `covered` (reserve policy), so they are
        // not subtracted a second time here.
        const units = Math.ceil(gap / portion.perPortion.get(productID)) * portion.portionSize;
        const previous = planned.get(good.typeID);
        // `gap` already nets every earlier coproduct from this batch, so these
        // are additional blocks, even when the same raw ice supplies both gaps.
        const additional = units;
        if (previous) {
          previous.shortage += units;
          previous.factoryShortfall = Math.max(previous.factoryShortfall, factoryGaps.get(productID) || 0);
          previous.requiredIceSupply ||= requiredIceSupply;
        }
        else {
          const row = { factionID: faction.factionID, corporationID: miner.corporationID, stationID: miner.stationID,
            systemID: station.systemID, resourceFamily: "ice", oreTypeID: good.typeID, oreTypeName: good.name,
            mineralTypeID: productID, mineralTypeName: d.name(productID), mineralShortfall: gap,
            factoryShortfall: factoryGaps.get(productID) || 0, shortage: units,
            iceProductMinimum: minimum, requiredIceSupply, reservePolicyRevision: policy.revision };
          planned.set(good.typeID, row);
          rows.push(row);
        }
        for (const [coproductID, amount] of portion.perPortion) {
          if (gaps.has(coproductID)) gaps.set(coproductID, Math.max(0, gaps.get(coproductID) -
            Math.floor(amount * additional / portion.portionSize)));
          if (minimumGaps.has(coproductID)) minimumGaps.set(coproductID, Math.max(0, minimumGaps.get(coproductID) -
            Math.floor(amount * additional / portion.portionSize)));
        }
      }
    }
    return rows;
  }
  return { shortages };
}

module.exports = { createPirateIceDemand };
