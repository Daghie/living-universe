"use strict";

// Breadth-first reach over a stargate graph, written once.
//
// Five copies of this loop existed across the territory modules -- the corporate
// planner's radius search and its patrol walk, the empire authority's area
// search, the expedition route planner, the pirate deployment staging walk and
// the corridor authority's own. They differed in what they returned (a jump
// count here, a whole path there) and in nothing else: same queue discipline,
// same neighbour order, and, once the arithmetic was lined up, the same
// off-by-one on the limit. `limit` is a jump count, and a system exactly `limit`
// jumps out is included but not expanded from.
//
// The search is multi-source because one caller needs that and it costs nothing:
// every source starts at zero jumps. `passable` is asked about candidates only,
// never about a source, which is what lets a caller seed from a home system it
// would not otherwise be allowed to traverse.

// Returns Map<systemID, { jumps, parent }>. `parent` is null at a source, so a
// path back to one is a walk up the chain -- see pathTo.
function reach(graph, sources, passable, limit) {
  const found = new Map(), queue = [];
  for (const id of sources) {
    if (found.has(id)) continue;
    found.set(id, { jumps: 0, parent: null });
    queue.push(id);
  }
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i], jumps = found.get(id).jumps;
    if (jumps >= limit) continue;
    for (const next of graph.get(id) || []) {
      if (found.has(next) || !passable(next)) continue;
      found.set(next, { jumps: jumps + 1, parent: id });
      queue.push(next);
    }
  }
  return found;
}

// The outward path from the source that found `id`, source first. Empty for a
// system the search never reached.
function pathTo(found, id) {
  if (!found.has(id)) return [];
  const route = [];
  for (let cursor = id; cursor != null; cursor = found.get(cursor)?.parent) route.push(cursor);
  return route.reverse();
}

// The same search where a jump may cost more than one. `step(systemID)` returns the
// cost of *entering* that system and must be a positive integer; `limit` is then a
// budget in those units rather than a jump count. Cheapest-first, so a route that
// avoids the expensive systems always wins over one that crosses them -- which is how
// a pirate deployment prefers null and lowsec and still crosses highsec when that is
// the only way through. Rows carry both `cost` (the budget spent) and `jumps` (the
// real gate count), and `parent`, so pathTo works on this result unchanged.
//
// A bucket queue rather than a heap: the costs are small integers, so the whole
// search stays linear in edges, and this runs once per world at derivation time.
function reachCost(graph, sources, passable, limit, step) {
  const found = new Map(), buckets = [];
  const offer = (id, row) => (buckets[row.cost] ||= []).push([id, row]);
  for (const id of sources) offer(id, { jumps: 0, cost: 0, parent: null });
  for (let cost = 0; cost <= limit; cost++) {
    const bucket = buckets[cost];
    for (let i = 0; bucket && i < bucket.length; i++) {
      const [id, row] = bucket[i];
      if (found.has(id)) continue;
      found.set(id, row);
      for (const next of graph.get(id) || []) {
        if (found.has(next) || !passable(next)) continue;
        const total = cost + Math.max(1, Math.trunc(step(next)));
        if (total <= limit) offer(next, { jumps: row.jumps + 1, cost: total, parent: id });
      }
    }
  }
  return found;
}

// Map<systemID, jumps>, for callers that only want the distance.
function jumps(found) {
  return new Map([...found].map(([id, row]) => [id, row.jumps]));
}

// Map<systemID, path>, for callers that want every route at once.
function paths(found) {
  return new Map([...found.keys()].map(id => [id, pathTo(found, id)]));
}

module.exports = { reach, reachCost, pathTo, jumps, paths };
