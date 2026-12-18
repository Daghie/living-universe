"use strict";

// Sale material goals (corp selling v2, V-9, plan 3.5; v1 Q3). A sale build
// first uses free stock (lib/jobs/industryWorker saleFor). When a product is
// still profitable on the pressure curve and the free stock is short, the
// industry worker raises a goal for its INPUTS, never the product: the planner
// plans each input as a "deliver" line with source "sale" (so mining,
// reprocessing and PI feed it), and saleFor still builds the product into the
// trade division. The stock a goal brought in is the goals' to use: board
// batches and the stock kept back do not hold it from saleFor, and the floor
// sale keeps it (board.saleHeld, up to the goals' amounts).
//
// Goals are raised only while the sale pipeline's expected profit over the
// next 7 days is under the corp's own 7-day costs, the sale pipeline's own
// costs left out (lib/market/costLedger), times the stance's ambition
// (lib/market/stance). Free-stock builds are never capped.
//
// Stored at /saleGoals/<corpID> = { goals: [{ goalID, name, blueprintItemID,
// blueprintTypeID, productTypeID, runs, items: { [typeID]: quantity }, profit
// }], atMs }, saved by the worker passes (an empty list clears it). Goals
// a pass has not saved for STALE_MS are not listed: a stopped worker raises
// nothing for the planner to chase. LU: a pass whose goals are the stored
// ones (by goalID, runs and items; a goal's profit moves with the curve every
// pass and is left out) writes nothing until the row is REWRITE_MS old, and no
// goals remove the row (none stored: nothing is written), so the passes do not
// rewrite every corp's row each minute.
//
//   list(corpID) -> goals; save(corpID, goals); heldByType(corpID) -> { [typeID]: quantity }
//   capGoals({ candidates, pipeline, target }) -> the candidates raised, in
//     order, while pipeline + their profit so far is under target

const STALE_MS = 2 * 60 * 60 * 1000;
// Unchanged goals are saved again only this often (well inside STALE_MS).
const REWRITE_MS = 10 * 60 * 1000;
// At most this many goals are raised at once (each is one product's inputs).
const MAX_SALE_GOALS = 5;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// What makes two goal lists the same for a rewrite: each goal's ID, runs and
// items (by type), not its profit.
function shapeOf(goals) {
  return JSON.stringify((goals || []).map((goal) => [String(goal && goal.goalID), toPositiveInt(goal && goal.runs, 0),
    Object.entries((goal && goal.items) || {}).map(([typeID, quantity]) => [toPositiveInt(typeID, 0), Number(quantity) || 0]).sort((a, b) => a[0] - b[0])]));
}

function capGoals({ candidates = [], pipeline = 0, target = 0 } = {}) {
  const raised = [];
  let expected = Math.max(0, Number(pipeline) || 0);
  for (const goal of candidates) {
    if (raised.length >= MAX_SALE_GOALS || !(expected < (Number(target) || 0))) break;
    raised.push(goal);
    expected += Math.max(0, Number(goal.profit) || 0);
  }
  return raised;
}

function createSaleGoals(deps = {}) {
  const repo = deps.repo || null;
  const table = deps.table || "playerCorpPlanning";
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const log = deps.log || null;
  const memory = new Map();
  const pathOf = (corpID) => `/saleGoals/${corpID}`;

  function read(corpID) {
    if (!repo) return memory.get(corpID) || null;
    try {
      const result = repo.read(table, pathOf(corpID));
      const data = result && result.success ? result.data : null;
      return data && Array.isArray(data.goals) ? data : null;
    } catch (error) {
      if (log) log.warn(`[sales] corp=${corpID} sale goals unreadable: ${error.message}`);
      return null;
    }
  }

  function list(corporationID) {
    const corpID = toPositiveInt(corporationID, 0);
    const stored = corpID ? read(corpID) : null;
    if (!stored || now() - (Number(stored.atMs) || 0) > STALE_MS) return [];
    return stored.goals.filter((goal) => goal && goal.goalID && goal.items && typeof goal.items === "object");
  }

  function save(corporationID, goals) {
    const corpID = toPositiveInt(corporationID, 0);
    if (!corpID) return false;
    const value = { goals: (goals || []).slice(0, MAX_SALE_GOALS), atMs: now() };
    const stored = read(corpID);
    if (!value.goals.length) {
      if (!stored) return true;
      if (!repo) {
        memory.delete(corpID);
        return true;
      }
      try {
        const result = typeof repo.remove === "function" ? repo.remove(table, pathOf(corpID)) : repo.write(table, pathOf(corpID), null);
        return !(result && result.success === false);
      } catch (error) {
        if (log) log.warn(`[sales] corp=${corpID} sale goals not cleared: ${error.message}`);
        return false;
      }
    }
    if (stored && now() - (Number(stored.atMs) || 0) < REWRITE_MS && shapeOf(stored.goals) === shapeOf(value.goals)) return true;
    if (!repo) {
      memory.set(corpID, value);
      return true;
    }
    try {
      const result = repo.write(table, pathOf(corpID), value);
      return !(result && result.success === false);
    } catch (error) {
      if (log) log.warn(`[sales] corp=${corpID} sale goals not saved: ${error.message}`);
      return false;
    }
  }

  function heldByType(corporationID) {
    const held = {};
    for (const goal of list(corporationID)) {
      for (const [key, quantity] of Object.entries(goal.items)) {
        const typeID = toPositiveInt(key, 0);
        if (typeID) held[typeID] = (held[typeID] || 0) + toPositiveInt(quantity, 0);
      }
    }
    return held;
  }

  return Object.freeze({ heldByType, list, save });
}

module.exports = { MAX_SALE_GOALS, REWRITE_MS, STALE_MS, capGoals, createSaleGoals };
