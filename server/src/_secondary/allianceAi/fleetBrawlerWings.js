"use strict";

// Brawler wings: the part of the fleet that stops taking orders.
//
// A brawler under the first doctrine flew at whatever the FC called, which is
// a hull chosen for the fleet as a whole and routinely one the brawler could
// never reach. Brawlers here ignore the call completely and fight what is in
// front of them, in wings of five so that five hulls at least land on the same
// ship instead of five.
//
// Everything is nearest-to-the-wing-leader, one leader position per wing
// rather than a centroid: it is one distance sweep per five hulls instead of
// per hull, and the difference between the two at melee ranges is not visible.
// The whole pass is O(wings x enemies), which at 200 a side is 40 x 200
// squared-distance comparisons -- the most expensive thing the doctrine does
// per pass, and still microseconds.
//
// The fleet movement spec on the roadmap is the design authority.

// Five hulls: small enough that a wing focuses meaningfully, large enough that
// the sweep count stays in the noise.
const BRAWLER_WING_SIZE = 5;

// How far a wing's target may drift from its leader before the wing gives up
// on it. Sticky rather than re-picked every pass, because five ships changing
// their minds in unison every 1.5 seconds is not focus fire.
const BRAWLER_WING_LEASH_METERS = 30_000;

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function toEntityID(value) {
  const id = Math.trunc(toNumber(value));
  return id > 0 ? id : 0;
}

function squaredDistance(a, b) {
  return (
    ((toNumber(a && a.x) - toNumber(b && b.x)) ** 2) +
    ((toNumber(a && a.y) - toNumber(b && b.y)) ** 2) +
    ((toNumber(a && a.z) - toNumber(b && b.z)) ** 2)
  );
}

function livePosition(scene, entityID) {
  const entity = scene && scene.getEntityByID ? scene.getEntityByID(entityID) : null;
  return entity && entity.position ? entity.position : null;
}

/**
 * Cut a fleet's brawlers into wings.
 *
 * Assignment is by spawn order and is fixed for the duel: a wing loses hulls
 * as they die and is never topped up. Re-cutting the wings on every death
 * would re-target every survivor at once, which is the churn the stickiness
 * below exists to avoid, arriving through a different door.
 */
function assignWings(entityIDs = [], wingSize = BRAWLER_WING_SIZE) {
  const size = Math.max(1, Math.trunc(toNumber(wingSize)) || BRAWLER_WING_SIZE);
  const wings = [];
  const wingIndexByEntityID = {};
  const ids = entityIDs.map(toEntityID).filter((entityID) => entityID > 0);
  for (let index = 0; index < ids.length; index += 1) {
    const wingIndex = Math.floor(index / size);
    if (!wings[wingIndex]) {
      wings[wingIndex] = { index: wingIndex, memberIDs: [] };
    }
    wings[wingIndex].memberIDs.push(ids[index]);
    wingIndexByEntityID[ids[index]] = wingIndex;
  }
  return { wings, wingIndexByEntityID };
}

/**
 * Who the wing measures from: the lowest live entity ID in it. A rule, not an
 * election -- every hull of the wing reaches the same answer, and a leader
 * dying promotes the next without anything having to notice.
 */
function resolveWingLeaderID(scene, memberIDs = []) {
  let leader = 0;
  for (const value of memberIDs) {
    const entityID = toEntityID(value);
    if (entityID <= 0 || !livePosition(scene, entityID)) {
      continue;
    }
    if (leader === 0 || entityID < leader) {
      leader = entityID;
    }
  }
  return leader;
}

function nearestLiveEntityID(scene, fromPosition, candidateIDs = []) {
  let best = 0;
  let bestDistance = Infinity;
  for (const value of candidateIDs) {
    const entityID = toEntityID(value);
    if (entityID <= 0) {
      continue;
    }
    const position = livePosition(scene, entityID);
    if (!position) {
      continue;
    }
    const gap = squaredDistance(fromPosition, position);
    if (gap < bestDistance) {
      best = entityID;
      bestDistance = gap;
    }
  }
  return best;
}

/**
 * What one wing shoots.
 *
 * Enemy brawlers first -- that is the melee, and it is what is actually in
 * reach. Then the enemy's line. The enemy commander last, the same convention
 * the FC's own call follows.
 */
function pickWingTargetID(scene, leaderPosition, enemy = {}, previousTargetID = 0, leashMeters = BRAWLER_WING_LEASH_METERS) {
  const previous = toEntityID(previousTargetID);
  if (previous > 0) {
    const position = livePosition(scene, previous);
    const leash = Math.max(0, toNumber(leashMeters));
    if (position && squaredDistance(leaderPosition, position) <= (leash ** 2)) {
      return previous;
    }
  }
  const tiers = [
    enemy.brawlerIDs || [],
    enemy.lineIDs || [],
    [enemy.commanderID || 0],
  ];
  for (const tier of tiers) {
    const found = nearestLiveEntityID(scene, leaderPosition, tier);
    if (found > 0) {
      return found;
    }
  }
  return 0;
}

/**
 * One pass over a fleet's wings: what each one shoots now, given what it shot
 * last pass. Wings with nobody left in them drop out of the result.
 */
function resolveWingTargets(scene, wings = [], enemy = {}, previousTargetIDs = {}, leashMeters = BRAWLER_WING_LEASH_METERS) {
  const targets = {};
  for (const wing of wings) {
    if (!wing) {
      continue;
    }
    const leaderID = resolveWingLeaderID(scene, wing.memberIDs);
    if (leaderID <= 0) {
      continue;
    }
    const targetID = pickWingTargetID(
      scene,
      livePosition(scene, leaderID),
      enemy,
      previousTargetIDs && previousTargetIDs[wing.index],
      leashMeters,
    );
    if (targetID > 0) {
      targets[wing.index] = targetID;
    }
  }
  return targets;
}

module.exports = {
  assignWings,
  resolveWingLeaderID,
  pickWingTargetID,
  resolveWingTargets,
  BRAWLER_WING_SIZE,
  BRAWLER_WING_LEASH_METERS,
};
