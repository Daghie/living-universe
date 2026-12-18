"use strict";

// The skill map eve.js's liveFittingState.buildShipResourceState takes, made
// from a pilot's levels: Map<typeID, level>, an iterable of [typeID, level]
// pairs, or a plain { typeID: level } object. Levels are clamped to 0-5 and
// untrained or malformed entries are left out; anything else gives an empty
// map. Shared by lib/careers/fitOnline and lib/ships/holdProfile.

function dogmaSkillMapOf(levels) {
  let pairs = [];
  if (levels && typeof levels[Symbol.iterator] === "function") pairs = levels;
  else if (levels && typeof levels === "object") pairs = Object.entries(levels);
  const map = new Map();
  for (const pair of pairs) {
    if (!Array.isArray(pair)) continue;
    const [typeID, level] = pair;
    const numeric = Math.max(0, Math.min(5, Math.trunc(Number(level) || 0)));
    if (!(Number(typeID) > 0) || !numeric) continue;
    map.set(Number(typeID), {
      typeID: Number(typeID), skillLevel: numeric, trainedSkillLevel: numeric, effectiveSkillLevel: numeric,
    });
  }
  return map;
}

module.exports = { dogmaSkillMapOf };
