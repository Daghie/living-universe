"use strict";

// The battle line: where a fleet's snipers stand, and why they stand there.
//
// The first movement doctrine gave every hull a station measured against an
// enemy hull's current position, and the enemy was running the same function
// against us. Two fleets built that way chase each other, and every fix for
// that is a correction to the feedback loop rather than a removal of it.
//
// This module removes it. The line's address is computed from a midpoint
// between the two fleets, and the midpoint is a symmetric function of two
// centroids: both supervisors reach the same point from the same inputs, with
// no message passing and no dependence on who moved last. Everything here is
// pure -- positions and numbers in, positions and numbers out -- so the whole
// geometry is unit-testable without a scene.
//
// The fleet movement spec on the roadmap is the design authority.

// Neighbours in a rank sit this far apart, before the width cap below
// compresses them.
const SNIPER_LINE_FILE_SPACING_METERS = 2_500;

// A line widens before it deepens: the back rank of a deep formation is a rank
// of hulls shooting from further away than the fleet's range was chosen for.
// Small fleets form a single rank rather than a stubby column.
const SNIPER_LINE_MAX_RANKS = 3;
const SNIPER_LINE_MIN_FILES = 6;
const SNIPER_LINE_RANK_DEPTH_METERS = 1_500;

// How wide the line may get, as a fraction of the distance between the two
// lines. A hull on the flank is sqrt(1 + f^2) times the separation from the
// enemy line's centre, and its own reach is separation / 0.8 = 1.25 times it
// (allianceFcFleet's ENGAGEMENT_OPTIMAL_FRACTION). At f = 0.6 the flank sits
// at 1.17 -- inside 1.25, so the whole line can still hit a called target near
// the enemy's middle. Raising this past ~0.75 silences the flanks.
const SNIPER_LINE_HALF_WIDTH_FRACTION = 0.6;

// Logi stand behind the last sniper rank, on the same axis.
const LOGI_RANK_DEPTH_METERS = 4_000;

// Sailing. Both lines slide along the same world axis at the same speed and
// the same phase, so the separation between them never changes and the fight
// reads as two fleets running parallel rather than two firing squads at zero
// angular velocity. The speed is a fraction of a hull's pace, because a line
// whose station outruns its hulls is a line that stretches.
//
// *Which* hull is the caller's problem and the caller has to get it right: the
// cruise period below is `4 x leg / speed`, so two fleets that feed this their
// own slowest member get two different periods and sail out of phase within a
// leg. It has to be a number both supervisors compute identically -- the
// slowest hull on the grid, not the slowest hull in the fleet.
const CRUISE_SPEED_FRACTION = 0.4;
const CRUISE_LEG_METERS = 20_000;

// EVE's vertical. The line lies flat because a line of battle is a 2D idea and
// the eye reads it that way.
const WORLD_UP = Object.freeze({ x: 0, y: 1, z: 0 });

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function toPoint(value) {
  return {
    x: toNumber(value && value.x),
    y: toNumber(value && value.y),
    z: toNumber(value && value.z),
  };
}

function lengthOf(vector) {
  return Math.sqrt((vector.x ** 2) + (vector.y ** 2) + (vector.z ** 2));
}

function subtract(a, b) {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function normalize(vector, fallback = { x: 1, y: 0, z: 0 }) {
  const length = lengthOf(vector);
  if (!(length > 0)) {
    return { ...fallback };
  }
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length };
}

/**
 * The midpoint of two fleets, which is the one point both supervisors agree on
 * without talking to each other.
 */
function resolveMidpoint(a, b) {
  const left = toPoint(a);
  const right = toPoint(b);
  return {
    x: (left.x + right.x) / 2,
    y: (left.y + right.y) / 2,
    z: (left.z + right.z) / 2,
  };
}

/**
 * How far apart the two lines stand: the shorter fleet's own fighting range,
 * so both fleets can shoot. The longer-ranged fleet gives up its advantage to
 * make the fight happen -- a deliberate trade, and the first knob to turn if
 * the fight reads wrong. A fleet with no readable enemy range keeps its own.
 */
function resolveSeparationMeters(ourRangeMeters, theirRangeMeters) {
  const ours = Math.max(0, toNumber(ourRangeMeters));
  const theirs = Math.max(0, toNumber(theirRangeMeters));
  if (ours > 0 && theirs > 0) {
    return Math.min(ours, theirs);
  }
  return ours > 0 ? ours : theirs;
}

/**
 * The line's own address: half the separation back from the midpoint, on our
 * own side of it. Both fleets doing this land exactly `separationMeters`
 * apart.
 */
function resolveLineCenter(midpoint, ourPosition, separationMeters) {
  const center = toPoint(midpoint);
  const toUs = subtract(toPoint(ourPosition), center);
  const length = lengthOf(toUs);
  if (!(length > 0)) {
    return center;
  }
  const half = Math.max(0, toNumber(separationMeters)) / 2;
  return {
    x: center.x + ((toUs.x / length) * half),
    y: center.y + ((toUs.y / length) * half),
    z: center.z + ((toUs.z / length) * half),
  };
}

/**
 * The axis the line is strung out along: the horizontal perpendicular to the
 * bearing between the two lines.
 *
 * The sign is canonicalised against world X, which is the part that matters.
 * Each fleet's bearing is the negation of the other's, so an uncanonicalised
 * cross product hands the two fleets opposite world axes -- they would then
 * sail apart rather than together, and "parallel" would last one leg. Pinned
 * this way, both fleets get the same world vector from opposite bearings.
 */
function resolveLineAxis(bearing) {
  const forward = toPoint(bearing);
  // cross(forward, worldUp), written out: the vertical component falls away
  // and what is left is the horizontal perpendicular.
  let axis = {
    x: -forward.z,
    y: 0,
    z: forward.x,
  };
  if (!(lengthOf(axis) > 0)) {
    // A bearing with no horizontal component at all -- one fleet directly
    // above the other. Rare, and any horizontal axis is as good as another.
    axis = { x: 1, y: 0, z: 0 };
  }
  axis = normalize(axis);
  const flip = axis.x < 0 || (axis.x === 0 && axis.z < 0);
  const sign = flip ? -1 : 1;
  // `+ 0` on every component, not just the flipped ones: negating a zero
  // component leaves -0, which is the same number as 0 and a different value,
  // and two fleets have to agree on this axis by deep equality.
  return {
    x: (sign * axis.x) + 0,
    y: (sign * axis.y) + 0,
    z: (sign * axis.z) + 0,
  };
}

/**
 * How many hulls stand shoulder to shoulder before the line starts a second
 * rank.
 *
 * Ranks exist only because the width cap has to compress spacing to keep the
 * flanks in range, and a single rank of a hundred hulls compresses to ships
 * touching. So a rank takes as many hulls as fit at the nominal spacing inside
 * the cap, and the line deepens only past that -- never below a floor, which
 * stops a short-range fleet forming a column, and never past a ceiling, past
 * which spacing compresses instead of the back rank falling out of range.
 */
function resolveLineLayout(count, separationMeters) {
  const hulls = Math.max(0, Math.trunc(toNumber(count)));
  if (hulls <= 0) {
    return { count: 0, filesPerRank: 0, ranks: 0 };
  }
  const halfWidthCapMeters =
    Math.max(0, toNumber(separationMeters)) * SNIPER_LINE_HALF_WIDTH_FRACTION;
  const filesAtNominal = halfWidthCapMeters > 0
    ? Math.floor((2 * halfWidthCapMeters) / SNIPER_LINE_FILE_SPACING_METERS) + 1
    : hulls;
  let filesPerRank = Math.min(hulls, Math.max(SNIPER_LINE_MIN_FILES, filesAtNominal));
  let ranks = Math.ceil(hulls / filesPerRank);
  if (ranks > SNIPER_LINE_MAX_RANKS) {
    ranks = SNIPER_LINE_MAX_RANKS;
    filesPerRank = Math.ceil(hulls / SNIPER_LINE_MAX_RANKS);
  }
  return { count: hulls, filesPerRank, ranks };
}

/**
 * The gap between neighbours, compressed if the nominal spacing would push the
 * flanks out of range of anything near the enemy's middle.
 */
function resolveFileSpacingMeters(filesPerRank, separationMeters) {
  const files = Math.max(0, Math.trunc(toNumber(filesPerRank)));
  const maxOffsetInSpacings = (files - 1) / 2;
  if (maxOffsetInSpacings <= 0) {
    return SNIPER_LINE_FILE_SPACING_METERS;
  }
  const halfWidthCapMeters =
    Math.max(0, toNumber(separationMeters)) * SNIPER_LINE_HALF_WIDTH_FRACTION;
  if (!(halfWidthCapMeters > 0)) {
    return SNIPER_LINE_FILE_SPACING_METERS;
  }
  return Math.min(
    SNIPER_LINE_FILE_SPACING_METERS,
    halfWidthCapMeters / maxOffsetInSpacings,
  );
}

/**
 * How far along the axis the line has sailed, as a triangle wave: out one leg,
 * back through centre, out the other leg, back. Driven off absolute clock time
 * rather than a stored phase, so two fleets supervised independently still
 * agree on where in the leg they are.
 */
function resolveCruiseOffsetMeters(nowMs, speedMetersPerSecond, legMeters = CRUISE_LEG_METERS) {
  const speed = Math.max(0, toNumber(speedMetersPerSecond));
  const leg = Math.max(0, toNumber(legMeters));
  if (!(speed > 0) || !(leg > 0)) {
    return 0;
  }
  const periodMs = (4 * leg * 1_000) / speed;
  const phase = (((toNumber(nowMs) % periodMs) + periodMs) % periodMs) / periodMs;
  if (phase < 0.25) {
    return leg * 4 * phase;
  }
  if (phase < 0.75) {
    return leg * (2 - (4 * phase));
  }
  return leg * ((4 * phase) - 4);
}

/**
 * Everything a line needs, resolved once per supervisor pass.
 *
 * `count` is how many slots the line has, which is its sniper count -- fixed
 * at spawn, not the live count, because re-dealing slots as hulls die sends
 * every survivor to a new address at once.
 */
function planBattleLine(options = {}) {
  const lineCenter = toPoint(options.lineCenter);
  const bearingUnit = normalize(subtract(toPoint(options.enemyCenter), lineCenter));
  const separationMeters = Math.max(0, toNumber(options.separationMeters));
  const layout = resolveLineLayout(options.count, separationMeters);
  return {
    lineCenter,
    bearingUnit,
    axis: resolveLineAxis(bearingUnit),
    separationMeters,
    count: layout.count,
    filesPerRank: layout.filesPerRank,
    ranks: layout.ranks,
    fileSpacingMeters: resolveFileSpacingMeters(layout.filesPerRank, separationMeters),
    cruiseOffsetMeters: resolveCruiseOffsetMeters(
      options.nowMs,
      Math.max(0, toNumber(options.cruiseSpeedMetersPerSecond)),
      options.cruiseLegMeters === undefined ? CRUISE_LEG_METERS : options.cruiseLegMeters,
    ),
  };
}

/**
 * A rank standing behind somebody else's line rather than laying one of its
 * own.
 *
 * This exists because effort 1 splits a side into one fleet per class and role,
 * and a logi fleet under that split contains nothing but logi. Left to lay its
 * own line it took a midpoint against the enemy's logi fleet and the two rep
 * wings sailed out to meet each other in the middle of the fight, rep range
 * apart, with both battle lines behind them.
 *
 * So a trailing formation borrows every shared number from the line it follows
 * -- centre, bearing, axis, separation and, most importantly, the cruise offset,
 * which is the one number two independently supervised formations cannot
 * recompute and expect to agree on. Only the layout is its own, so a rank of
 * two logi is centred on the line it stands behind instead of sitting off to
 * one flank in the anchor's own file spacing.
 *
 * How far behind is the caller's, through `resolveTrailingDepthMeters(anchor)`
 * -- the same call the anchor's own logi rank and flagship slot already use.
 */
function planTrailingFormation(anchorPlan, count) {
  const separationMeters = Math.max(0, toNumber(anchorPlan && anchorPlan.separationMeters));
  const layout = resolveLineLayout(count, separationMeters);
  return {
    lineCenter: toPoint(anchorPlan && anchorPlan.lineCenter),
    bearingUnit: toPoint(anchorPlan && anchorPlan.bearingUnit),
    axis: toPoint(anchorPlan && anchorPlan.axis),
    separationMeters,
    count: layout.count,
    filesPerRank: layout.filesPerRank,
    ranks: layout.ranks,
    fileSpacingMeters: resolveFileSpacingMeters(layout.filesPerRank, separationMeters),
    cruiseOffsetMeters: toNumber(anchorPlan && anchorPlan.cruiseOffsetMeters),
  };
}

/**
 * One hull's slot. `index` is its fixed place in the line, `extraDepthMeters`
 * puts a rank behind the line proper -- logi, and the commander's flagship
 * slot.
 */
function resolveLineStation(plan, index, extraDepthMeters = 0) {
  const slot = Math.max(0, Math.trunc(toNumber(index)));
  const filesPerRank = Math.max(1, Math.trunc(toNumber(plan && plan.filesPerRank)));
  const file = slot % filesPerRank;
  const rank = Math.floor(slot / filesPerRank);
  const lateralMeters =
    ((file - ((filesPerRank - 1) / 2)) * toNumber(plan && plan.fileSpacingMeters)) +
    toNumber(plan && plan.cruiseOffsetMeters);
  const depthMeters =
    (rank * SNIPER_LINE_RANK_DEPTH_METERS) + Math.max(0, toNumber(extraDepthMeters));
  const center = toPoint(plan && plan.lineCenter);
  const axis = toPoint(plan && plan.axis);
  const bearing = toPoint(plan && plan.bearingUnit);
  return {
    x: center.x + (axis.x * lateralMeters) - (bearing.x * depthMeters),
    y: center.y + (axis.y * lateralMeters) - (bearing.y * depthMeters),
    z: center.z + (axis.z * lateralMeters) - (bearing.z * depthMeters),
  };
}

/**
 * How far behind the line's own last rank a trailing formation sits. The
 * commander and the logi both use it, so neither has to know the layout.
 */
function resolveTrailingDepthMeters(plan, extraMeters = LOGI_RANK_DEPTH_METERS) {
  const ranks = Math.max(1, Math.trunc(toNumber(plan && plan.ranks)));
  return ((ranks - 1) * SNIPER_LINE_RANK_DEPTH_METERS) + Math.max(0, toNumber(extraMeters));
}

module.exports = {
  resolveMidpoint,
  resolveSeparationMeters,
  resolveLineCenter,
  resolveLineAxis,
  resolveLineLayout,
  resolveFileSpacingMeters,
  resolveCruiseOffsetMeters,
  planBattleLine,
  planTrailingFormation,
  resolveLineStation,
  resolveTrailingDepthMeters,
  SNIPER_LINE_FILE_SPACING_METERS,
  SNIPER_LINE_MAX_RANKS,
  SNIPER_LINE_MIN_FILES,
  SNIPER_LINE_RANK_DEPTH_METERS,
  SNIPER_LINE_HALF_WIDTH_FRACTION,
  LOGI_RANK_DEPTH_METERS,
  CRUISE_SPEED_FRACTION,
  CRUISE_LEG_METERS,
};
