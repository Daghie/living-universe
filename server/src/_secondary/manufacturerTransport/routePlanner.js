"use strict";

// A gate route inside the faction's permitted geography, independently of an
// ambient wing's small operating radius. Cache the <=18 workplace/HQ pairs;
// immutable static geography needs no pulse-lifetime full-world read.
function createResearchRoutes({ world, permitsSystem }) {
  const cache = new Map();
  function path(factionID, source, target) {
    const key = `${factionID}:${source}:${target}`;
    if (cache.has(key)) return cache.get(key)?.slice() || null;
    const parents = new Map([[Number(source), null]]), queue = [Number(source)];
    if (permitsSystem(factionID, source) && permitsSystem(factionID, target)) {
      for (let cursor = 0; cursor < queue.length && !parents.has(Number(target)); cursor++) {
        const systemID = queue[cursor];
        for (const gate of world.getStargatesForSystem(systemID)) {
          const next = Number(gate.destinationSolarSystemID);
          if (!(next > 0) || parents.has(next) || !permitsSystem(factionID, next)) continue;
          parents.set(next, systemID); queue.push(next);
        }
      }
    }
    let found = null;
    if (parents.has(Number(target)) && permitsSystem(factionID, source)) {
      found = []; let id = Number(target);
      while (id != null) { found.push(id); id = parents.get(id); }
      found.reverse();
    }
    if (cache.size >= 64) cache.delete(cache.keys().next().value);
    cache.set(key, found);
    return found?.slice() || null;
  }
  return { path };
}
module.exports = { createResearchRoutes };
