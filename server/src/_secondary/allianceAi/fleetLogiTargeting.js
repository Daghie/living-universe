"use strict";

// Which friendly a fleet's logi hold their reps on.
//
// A player fleet's logi rep whoever is being primaried, because that pilot
// broadcasts for reps the moment the damage lands. There is no broadcast
// channel here and building one would mean the FC re-posting a rep call every
// pass -- slower than the targeting that already works, and dead the moment
// the FC is. The enemy's own primary call is the same information from the
// other side of the fight, and it is already computed.
//
// So logi read the enemy's call. When there is nothing to read -- the enemy FC
// is dead, or the attacker is a rat, a Drifter or a player with no call to
// make -- they fall back to the need sweep the engine has always done, scoped
// to their own fleet so a wing does not fly off repping ambient traffic.
//
// Within either step, need alone was the wrong ranking. It sent a wing's whole
// rep output to whichever hull was furthest down, and the hull furthest down in
// a mixed fleet is usually the cheapest one on the field -- a tackle frigate
// out on its claim, taking fire from everything it flew past. So need is scaled
// by what the hull is worth: a commander, then the logi themselves, then the
// line, then tackle. A frigate has to be five times as badly hurt as a
// commander before it out-ranks one.
//
// The role AI spec on the roadmap is the design authority.

const path = require("path");

const targetValue = require(path.join(__dirname, "fleetTargetValue"));

function toEntityID(value) {
  const id = Math.trunc(Number(value) || 0);
  return id > 0 ? id : 0;
}

// Worst off for its weight wins, ties to the lower entity ID so two logi in the
// same wing reach the same answer without comparing notes.
function worstOff(entityIDs, needRatioFor, roleFor) {
  let best = 0;
  let bestScore = 0;
  for (const entityID of entityIDs) {
    const need = Math.max(0, Number(needRatioFor(entityID)) || 0);
    if (need <= 0) {
      continue;
    }
    // An undamaged hull scores zero whatever it is worth, which is why the
    // need check above is on the raw ratio: value decides who is repped first,
    // never that somebody untouched is repped at all.
    const score = need * targetValue.valueWeightOf(roleFor(entityID));
    if (score > bestScore || (score === bestScore && entityID < best)) {
      best = entityID;
      bestScore = score;
    }
  }
  return best;
}

/**
 * The one friendly this fleet's logi should be repping, or 0 for "nobody in
 * this fleet needs it".
 *
 * `enemyCalledTargetIDs` is every primary every enemy fleet on the grid has
 * called. Two enemy fleets calling two different hulls of ours is a real case
 * and the answer is the more valuable of the two once need is weighed -- the
 * need sweep, run over the called set instead of over the whole fleet.
 *
 * `roleFor(entityID)` answers a friendly's fleet role, or "commander" for one.
 * A caller that cannot say leaves every friendly at the default, which ranks
 * them on need alone the way this did before values existed.
 */
function resolveLogiTarget({
  fleetMemberIDs = [],
  enemyCalledTargetIDs = [],
  needRatioFor = () => 0,
  roleFor = () => targetValue.DEFAULT_ROLE,
} = {}) {
  const members = new Set(
    (Array.isArray(fleetMemberIDs) ? fleetMemberIDs : []).map(toEntityID).filter(Boolean),
  );
  if (members.size <= 0) {
    return 0;
  }

  // A call naming somebody who is not ours -- another alliance's hull, or one
  // of our own that has already died -- is not a call this fleet can act on.
  const called = [...new Set(
    (Array.isArray(enemyCalledTargetIDs) ? enemyCalledTargetIDs : []).map(toEntityID),
  )].filter((entityID) => members.has(entityID));

  return worstOff(called, needRatioFor, roleFor) ||
    worstOff([...members], needRatioFor, roleFor);
}

module.exports = {
  resolveLogiTarget,
};
