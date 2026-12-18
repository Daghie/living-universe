"use strict";

const { shared: incursionAvoid } = require("./livingIncursionAvoid");

const STEPS_PER_PASS = 64;
const STEPS_PER_WING = 16;

function tree(source) {
  return { queue: [source], nodes: new Map([[source, { parent: null, depth: 0 }]]),
    cursor: 0, edge: -1 };
}
function path(tree, target) {
  const result = [];
  for (let id = target; id != null; id = tree.nodes.get(id).parent) result.push(id);
  return result.reverse();
}

// Only route IDs/cursors survive a slice. Claims, ore, fits and permissions are
// read again through the next pass. One runtime owns these disposable searches;
// changing trip/source/policy, completion or a full hold discards the old tree.
function createMiningSiteSearch(d) {
  const searches = new WeakMap();
  function find(flight, previous, route, nowMs, pass, suitable) {
    const policy = d.permissions?.(flight, route, pass);
    if (!policy || !policy.passable(Number(previous.systemID))) return { done: true };
    // #510: a live Incursion's systems are never a continuation target or a way to one (the pilot's own system may be
    // inside one: leaving it is allowed). The set's version is part of the key, so a change restarts the search.
    const incursion = incursionAvoid(), avoided = incursion && incursion.size() > 0 ? incursion : null;
    const key = `${flight.miningManifest.cycleID}:${pass.key(previous, flight)}:${policy.key}${avoided ? `:i${avoided.version()}` : ""}`;
    let search = searches.get(flight);
    if (!search || search.key !== key) {
      search = { key, outward: tree(Number(previous.systemID)), home: tree(policy.home), siteCursor: 0 };
      if (policy.delivery != null && policy.delivery !== policy.home) search.delivery = tree(policy.delivery);
      searches.set(flight, search);
    }
    const budget = pass.catalog("mining-site-search-work", () => ({ remaining: STEPS_PER_PASS, steps: 0 }));
    let spent = 0;
    const step = () => {
      if (!budget.remaining || spent >= STEPS_PER_WING) return false;
      budget.remaining--; budget.steps++; spent++;
      return true;
    };
    // A step examines one vertex or one directed gate edge, including refused
    // edges. High-degree systems cannot expand all their neighbours in one go.
    function advance(walk, limit) {
      if (walk.cursor >= walk.queue.length) return false;
      if (!step()) return null;
      const id = walk.queue[walk.cursor], row = walk.nodes.get(id);
      if (walk.edge < 0) { walk.edge = 0; return true; }
      const neighbours = row.depth < limit && policy.passable(id) ? policy.graph.get(id) || [] : [];
      if (walk.edge >= neighbours.length) { walk.cursor++; walk.edge = -1; return true; }
      const next = Number(neighbours[walk.edge++]);
      if (!walk.nodes.has(next) && policy.passable(next) && !(avoided && walk === search.outward && avoided.has(next))) {
        walk.nodes.set(next, { parent: id, depth: row.depth + 1 }); walk.queue.push(next);
      }
      return true;
    }
    while (spent < STEPS_PER_WING && budget.remaining) {
      const outward = search.outward, id = outward.queue[outward.cursor];
      if (id == null) { searches.delete(flight); return { done: true, steps: spent }; }
      // Every transit vertex, as well as the destination, stays in the original
      // home/staging radius. A shortcut outside that radius grants no new space.
      while (!search.home.nodes.has(id) && search.home.cursor < search.home.queue.length) {
        if (advance(search.home, policy.maximum) == null) return { pending: true, steps: spent };
      }
      if (!policy.passable(id) || !search.home.nodes.has(id)) {
        if (!step()) return { pending: true, steps: spent };
        outward.cursor++; outward.edge = -1; search.siteCursor = 0;
        continue;
      }
      if (outward.edge < 0 && id !== Number(previous.systemID) && policy.target(id)) {
        const delivery = search.delivery || search.home;
        while (search.delivery && !delivery.nodes.has(id) && delivery.cursor < delivery.queue.length) {
          if (advance(delivery, policy.maximum) == null) return { pending: true, steps: spent };
        }
        if (policy.delivery != null && !delivery.nodes.has(id)) {
          if (advance(outward, policy.outwardMaximum ?? Infinity) == null) return { pending: true, steps: spent };
          continue;
        }
        const sites = d.candidates(flight, { ...previous, systemID: id }, nowMs, pass)
          .filter(site => Number(site.systemID) === id)
          .sort((a, b) => Number(a.dutyAnchorID || a.siteID || a.anchorID) -
            Number(b.dutyAnchorID || b.siteID || b.anchorID));
        while (search.siteCursor < sites.length) {
          if (!step()) return { pending: true, steps: spent };
          const site = sites[search.siteCursor++];
          if (!pass.canUse(site, flight) || !suitable(site)) continue;
          const systemIDs = path(outward, id), homeSystemIDs = path(search.home, id);
          const deliverySystemIDs = policy.delivery == null ? null : path(delivery, id);
          if (!policy.valid(systemIDs) || !policy.valid(homeSystemIDs) ||
              deliverySystemIDs && !policy.valid(deliverySystemIDs)) continue;
          searches.delete(flight);
          return { site: { ...site, miningSiteRoutes: { systemIDs, homeSystemIDs,
            previousHomeSystemIDs: [...policy.homeSystemIDs],
            ...(deliverySystemIDs && { deliverySystemIDs }) } }, steps: spent };
        }
      }
      const before = outward.cursor;
      if (advance(outward, policy.outwardMaximum ?? Infinity) == null) return { pending: true, steps: spent };
      if (outward.cursor !== before) search.siteCursor = 0;
    }
    return { pending: true, steps: spent };
  }
  return { find, clear: flight => searches.delete(flight) };
}

module.exports = { createMiningSiteSearch, STEPS_PER_PASS, STEPS_PER_WING };
