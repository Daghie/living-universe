"use strict";

// Miners mine for the plan (step 2 build plan, phase 4): when a corp's plans
// lack minerals (the job board's `minerals`), its miners take the ore that
// reprocesses into those minerals first. When they lack ice products (ice
// and gas mining, step 3), its ice miners rank ice the same way (rank()).
//
// Each ore is scored by the short minerals one cubic metre of it reprocesses
// into (raw's reprocessingStaticData.getTypeMaterials, per portion), each
// mineral weighted by its share of the shortfall. Ores scoring above zero go
// first, best first; the rest follow in the usual order (LU's
// orderIdleMineables, by value). With no shortfall the usual order stands.
//
// LU's idle mining asks for the order without saying whose miner it is, only
// the home system (playerCorpIdleMining's orderMineables). So the shortfall
// is that of every corp whose HQ is in the miner's home system, summed.
// wrapIdleMining() sets the home system for the length of one synchronous
// plan() call.

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// short: { [mineralTypeID]: quantity }. materialsOf(oreTypeID) -> [{ materialTypeID, quantity }]
// per portion; portionSize(oreTypeID); volume(oreTypeID) m3 per unit.
function scoreOre(oreTypeID, short, { materialsOf, portionSize, volume }) {
  const total = Object.values(short).reduce((sum, value) => sum + (Number(value) || 0), 0);
  if (!(total > 0)) return 0;
  const portion = Math.max(1, toPositiveInt(portionSize(oreTypeID), 1));
  const m3 = Math.max(0.000001, Number(volume(oreTypeID)) || 0.000001);
  let score = 0;
  for (const material of materialsOf(oreTypeID) || []) {
    const want = Number(short[toPositiveInt(material && material.materialTypeID, 0)]) || 0;
    if (!(want > 0)) continue;
    score += ((Number(material.quantity) || 0) / portion / m3) * (want / total);
  }
  return score;
}

function createOrePreference(deps = {}) {
  const { shortfallForSystem, materialsOf, portionSize, volume } = deps;
  for (const [name, value] of Object.entries({ shortfallForSystem, materialsOf, portionSize, volume })) {
    if (typeof value !== "function") throw new TypeError(`createOrePreference requires ${name}`);
  }
  const fallback = typeof deps.fallbackOrder === "function" ? deps.fallbackOrder : (list) => list;
  const log = deps.log || null;
  let currentSystemID = 0;

  // usualOrder: the order without a preference (LU's, by value).
  function order(mineables, usualOrder = fallback) {
    const usual = usualOrder(mineables);
    if (!currentSystemID) return usual;
    let short = {};
    try {
      short = shortfallForSystem(currentSystemID) || {};
    } catch (error) {
      if (log) log.warn(`[jobs] mineral shortfall unreadable system=${currentSystemID}: ${error.message}`);
      return usual;
    }
    return rank(usual, short);
  }

  // Ice and gas mining (step 3): the same ranking for any shortfall, e.g.
  // ice by the ice products it reprocesses into. list: entries in their
  // usual order; typeOf(entry) -> the typeID to score (a mineable's yield
  // type by default; an ice field's best type, say). Entries scoring above
  // zero go first, best first; equal scores and the rest keep their order.
  function rank(list, short = {}, typeOf = (entry) => toPositiveInt(entry && entry.yieldTypeID, 0)) {
    const usual = Array.isArray(list) ? list : [];
    if (!short || !Object.keys(short).length) return usual;
    const scores = new Map();
    const scoreOf = (typeID) => {
      if (!scores.has(typeID)) scores.set(typeID, scoreOre(typeID, short, { materialsOf, portionSize, volume }));
      return scores.get(typeID);
    };
    const wanted = usual.filter((entry) => scoreOf(typeOf(entry)) > 0);
    if (!wanted.length) return usual;
    // Stable: equal scores keep the usual order.
    const ranked = wanted.map((entry, index) => ({ entry, index, score: scoreOf(typeOf(entry)) }))
      .sort((a, b) => (b.score - a.score) || (a.index - b.index))
      .map((item) => item.entry);
    return [...ranked, ...usual.filter((entry) => !wanted.includes(entry))];
  }

  // A type's score against a shortfall (0 when it gives none of it).
  function scoreOf(typeID, short = {}) {
    return scoreOre(toPositiveInt(typeID, 0), short || {}, { materialsOf, portionSize, volume });
  }

  // LU's idle mining with the miner's home system known to order().
  function wrapIdleMining(idleMining) {
    return Object.freeze({
      ...idleMining,
      plan(request = {}) {
        currentSystemID = toPositiveInt(request.homeSystemID, 0);
        try {
          return idleMining.plan(request);
        } finally {
          currentSystemID = 0;
        }
      },
    });
  }

  return Object.freeze({ order, rank, scoreOf, wrapIdleMining });
}

module.exports = { createOrePreference, scoreOre };
