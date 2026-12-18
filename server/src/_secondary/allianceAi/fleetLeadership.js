"use strict";

// One leader per fleet, elected rather than appointed.
//
// The POC supervisor designated an FC at spawn and had no answer for its
// death: the fleet degraded to individual brains and stayed that way, which is
// why a watched fight fell apart the moment the commander popped. This is the
// answer, and it is deliberately the cheapest one that works -- a pure
// preference over the hulls still alive, rerun whenever the sitting leader is
// gone.
//
// The role AI spec on the roadmap is the design authority.

function toEntityID(value) {
  const id = Math.trunc(Number(value) || 0);
  return id > 0 ? id : 0;
}

function toHitpoints(candidate) {
  return Math.max(0, Number(candidate && candidate.effectiveHitpoints) || 0);
}

/**
 * Elect this fleet's leader.
 *
 * Candidates are the hulls still alive, each carrying what the preference
 * reads: its station, how much it can absorb, and whether its doctrine
 * declared it a commander.
 */
function electFleetLeader(candidates = [], currentLeaderID = 0) {
  const live = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => toEntityID(candidate && candidate.entityID) > 0);
  if (live.length <= 0) {
    return 0;
  }

  // Incumbency, and it is the point rather than a nicety. The preference below
  // reads a health bar, so rerunning it every pass would move the fleet's FC --
  // and with it the fleet's called target -- every time the sitting one took a
  // volley. It reruns on a death.
  const sitting = toEntityID(currentLeaderID);
  if (sitting > 0 && live.some((candidate) => toEntityID(candidate.entityID) === sitting)) {
    return sitting;
  }

  const designated = live.filter((candidate) => candidate.fc === true);
  if (designated.length > 0) {
    return toEntityID(toughest(designated).entityID);
  }
  // The back line before the melee: the FC is meant to be the last ship
  // standing, and a brawler orbiting inside everybody's guns is the first
  // thing to die rather than the last.
  const backLine = live.filter((candidate) => (
    String(candidate && candidate.station || "") === "line"
  ));
  return toEntityID(toughest(backLine.length > 0 ? backLine : live).entityID);
}

// Ties break on the lower entity ID rather than on list order. Two hulls off
// the same doctrine have the same tank to the kilogram, and the caller's list
// is a live sweep -- so without this the same fleet could elect two different
// leaders on two consecutive passes and re-post every order for nothing.
function toughest(candidates) {
  return candidates.reduce((best, candidate) => {
    const gap = toHitpoints(candidate) - toHitpoints(best);
    if (gap > 0) return candidate;
    if (gap < 0) return best;
    return toEntityID(candidate.entityID) < toEntityID(best.entityID) ? candidate : best;
  });
}

module.exports = {
  electFleetLeader,
};
