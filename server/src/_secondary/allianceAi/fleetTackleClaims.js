"use strict";

// Which enemy each tackler chases.
//
// Tackle is a movement role: a tackler leaves the formation and pins the one
// hull it claimed. That only works if the claims are spread, and spreading
// them is the kind of thing an FC would normally do -- which is exactly why it
// does not happen here. The FC broadcasts one primary and nothing else, so an
// assignment travelling down the order channel would be one more thing to
// re-post every pass and one more thing to lose when the FC dies.
//
// Instead every tackler computes the same assignment from facts all of them
// can already see, and reads its own claim out of it. Same inputs, same
// answer, no messages. The pattern is allianceCombat.engageFleet's modulo
// spread with one addition: the fleet's called primary is dealt first, so the
// hull the fleet is trying to kill is also the hull it can hold down.
//
// The deal is by value, not by entity ID. Points are scarce and an enemy
// tackler is the one hull worth none of one: it carries no damage worth
// stopping and no tank worth stripping, so two tacklers holding each other down
// is four frigates removed from a fight neither of them changes. So the enemy's
// own tacklers come out of the deal entirely while anything else is alive, and
// what is left is dealt heaviest first -- their logi, then their line.
// The enemy's tackle is shot by one line fleet of its own (allianceFcFleet tackleHunted, #9), not by a point.
//
// The role AI spec on the roadmap is the design authority.

const path = require("path");

const targetValue = require(path.join(__dirname, "fleetTargetValue"));

function toEntityID(value) {
  const id = Math.trunc(Number(value) || 0);
  return id > 0 ? id : 0;
}

/**
 * Deal one claim to each tackler.
 *
 * `hostileIDs` is ordered here rather than trusted in the caller's order: the
 * whole no-messages guarantee rests on every tackler seeing the same list, and
 * a live sweep hands them back in whatever order the scene iterated.
 *
 * `roleFor(entityID)` answers an enemy hull's fleet role. A caller that cannot
 * say leaves every hostile at the default, which deals them by entity ID the
 * way this did before values existed.
 */
function resolveTackleClaims({
  tacklerIDs = [],
  hostileIDs = [],
  primaryTargetID = 0,
  roleFor = () => targetValue.DEFAULT_ROLE,
} = {}) {
  const tacklers = (Array.isArray(tacklerIDs) ? tacklerIDs : [])
    .map(toEntityID)
    .filter((entityID) => entityID > 0);
  const byValue = targetValue.orderByValue(hostileIDs, roleFor);
  if (tacklers.length <= 0 || byValue.length <= 0) {
    return {};
  }

  // Enemy tacklers are dropped rather than dealt last, because the deal wraps:
  // two tacklers against four hostiles only ever reach the top two, but two
  // tacklers against two hostiles would reach both, and "both" must not mean a
  // pair of frigates chasing each other while the line is untouched. Dropped
  // *unless* they are all that is left, when pinning one is the last useful
  // thing a tackler can do.
  const worthwhile = byValue.filter((entityID) => !targetValue.isLowValueRole(roleFor(entityID)));
  const hostiles = worthwhile.length > 0 ? worthwhile : byValue;

  // The primary moves to the front of the deal rather than being dealt in
  // place, so tackler zero holds the hull the fleet is trying to kill whatever
  // its value sorts to. A primary that came out with the enemy's tacklers is
  // not put back: the fleet may shoot a frigate, but a point spent on one is a
  // point off the hull that matters.
  const primary = toEntityID(primaryTargetID);
  const ordered = hostiles.includes(primary)
    ? [primary, ...hostiles.filter((entityID) => entityID !== primary)]
    : hostiles;

  const claims = {};
  tacklers.forEach((entityID, index) => {
    claims[entityID] = ordered[index % ordered.length];
  });
  return claims;
}

module.exports = {
  resolveTackleClaims,
};
