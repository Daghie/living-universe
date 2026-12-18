// Where a hired mining crew's booster parks (industrialHirelingBoosterPositioning).
//
// A crew's Porpoise, Orca or Rorqual runs Mining Foreman Bursts, which reach
// the miners within the burst's range of the booster. This planner decides
// where each booster sits so that range covers the rocks the miners work, and
// when to move it on. Pure: no I/O, no clock; the caller passes nowMs and
// keeps the returned state for the next call.
//
//   - Every rock with ore fits in reach of one point: the booster parks at
//     the ore-weighted centre of the field and stays there.
//   - A field wider than its reach: it parks where it covers the most ore,
//     weighing the miners it covers now and how far it has to fly. A second
//     booster (the Rorqual Division's Orca) covers ore the first does not.
//   - It holds that point while the ore in reach stays above a share of what
//     was in reach when it got there. Below that, while the miners finish the
//     last rocks, it moves on to the next point. A minimum dwell and a minimum
//     move distance keep it from jittering.
//
// Miners whose rock is out of every booster's reach can be steered to a rock
// inside it while there is one (steer), and released when there is none.
// A miner flagged holding (waiting at a compressor) is never steered.

"use strict";

// All tunables in one place. Distances in metres, times in milliseconds.
const PLANNER = Object.freeze({
  // Miners orbit their rock at 5 km (engine MINING_ORBIT_DISTANCE_METERS),
  // plus a little for the orbit's wobble: a rock counts as covered when it is
  // this much inside the burst's reach, so the miner orbiting it is too.
  MINER_STANDOFF_M: 6_000,
  // Move on once the ore in reach falls below this share of what was in reach
  // when the booster arrived.
  DEPLETION_FRACTION: 0.25,
  // Stay at least this long at a point before moving again.
  MIN_DWELL_MS: 5 * 60_000,
  // A new point closer than this to the current one is not worth flying to.
  MIN_MOVE_M: 3_000,
  // Two boosters with the same point are set this far apart.
  STACK_SEPARATION_M: 4_000,
  // Score weights: the share of ore covered counts 1.
  MINER_WEIGHT: 0.25,
  TRAVEL_WEIGHT: 0.15,
  // Travel is weighed against this many reaches of distance.
  TRAVEL_SCALE_REACHES: 4,
  // A miner is steered at most once in this long.
  STEER_COOLDOWN_MS: 60_000,
  // A miner within this of a rock is taken to be working it.
  WORKING_RADIUS_M: 8_000,
});

// Mining Foreman Burst reach by hull, in metres. Not read from the live
// module (the fit carries no range the server can read cheaply): the Porpoise's is the burst module's
// own 15 km with no bonus assumed; the Orca's and Rorqual's are derived
// (15 km, +50% hull role, +25% skill, no industrial core). REACH_MARGIN
// keeps the plan inside them.
const BURST_REACH_M = Object.freeze({
  Porpoise: 15_000,
  Orca: 28_000,
  Rorqual: 28_000,
});
const REACH_MARGIN = 0.9;

/** The planning reach for a booster hull by name; 0 for any other hull. */
function reachForHull(shipTypeName) {
  const base = BURST_REACH_M[String(shipTypeName || "")];
  return base ? Math.round(base * REACH_MARGIN) : 0;
}

function point(p) {
  if (!p || typeof p !== "object") return null;
  const x = Number(p.x);
  const y = Number(p.y);
  const z = Number(p.z);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function centroid(rocks) {
  let total = 0;
  const sum = { x: 0, y: 0, z: 0 };
  for (const rock of rocks) {
    const w = rock.ore > 0 ? rock.ore : 0;
    total += w;
    sum.x += rock.position.x * w;
    sum.y += rock.position.y * w;
    sum.z += rock.position.z * w;
  }
  if (total <= 0) return null;
  return { x: sum.x / total, y: sum.y / total, z: sum.z / total };
}

function cleanRocks(rocks) {
  return (Array.isArray(rocks) ? rocks : [])
    .map((rock) => ({ id: Number(rock && rock.id) || 0, position: point(rock && rock.position), ore: Math.max(0, Number(rock && rock.ore) || 0) }))
    .filter((rock) => rock.id > 0 && rock.position && rock.ore > 0);
}

function cleanMiners(miners) {
  return (Array.isArray(miners) ? miners : [])
    .map((miner) => ({ id: Number(miner && miner.id) || 0, position: point(miner && miner.position), rockID: Number(miner && miner.rockID) || 0, holding: Boolean(miner && miner.holding) }))
    .filter((miner) => miner.id > 0 && miner.position);
}

function cleanBoosters(boosters) {
  return (Array.isArray(boosters) ? boosters : [])
    .map((b) => ({ id: Number(b && b.id) || 0, position: point(b && b.position), reach: Math.max(0, Number(b && b.reach) || 0) }))
    .filter((b) => b.id > 0 && b.position && b.reach > 0)
    // The longest reach chooses first; the others fill in around it.
    .sort((a, b) => b.reach - a.reach || a.id - b.id);
}

// How far from a booster's point a rock may be and still be covered.
function rockReach(reach) {
  return Math.max(0, reach - PLANNER.MINER_STANDOFF_M);
}

function oreWithin(rocks, at, radius, skip = null) {
  let ore = 0;
  for (const rock of rocks) {
    if (skip && skip.has(rock.id)) continue;
    if (distance(rock.position, at) <= radius) ore += rock.ore;
  }
  return ore;
}

function rocksWithin(rocks, at, radius) {
  return rocks.filter((rock) => distance(rock.position, at) <= radius);
}

// Points worth considering: each rock, the centre of what each rock's reach
// holds (one mean-shift step, which finds cluster centres), the centre of the
// whole field, and where the booster is now.
function candidatePoints(rocks, radius, booster) {
  const out = [];
  const whole = centroid(rocks);
  if (whole) out.push(whole);
  for (const rock of rocks) {
    out.push(rock.position);
    const local = centroid(rocksWithin(rocks, rock.position, radius));
    if (local) out.push(local);
  }
  if (booster) out.push(booster.position);
  return out;
}

function score(rocks, miners, booster, at, covered, totalOre) {
  const radius = rockReach(booster.reach);
  const uncovered = oreWithin(rocks, at, radius, covered);
  const minersCovered = miners.filter((m) => distance(m.position, at) <= booster.reach).length;
  const travel = Math.min(1, distance(booster.position, at) / (booster.reach * PLANNER.TRAVEL_SCALE_REACHES));
  return (totalOre > 0 ? uncovered / totalOre : 0) +
    PLANNER.MINER_WEIGHT * (miners.length > 0 ? minersCovered / miners.length : 0) -
    PLANNER.TRAVEL_WEIGHT * travel;
}

// The best point for one booster, not counting ore other boosters cover.
function bestPoint(rocks, miners, booster, covered) {
  const radius = rockReach(booster.reach);
  const totalOre = rocks.reduce((sum, rock) => sum + rock.ore, 0);
  // Nothing left that others do not cover: share their ore instead.
  const nothingNew = rocks.every((rock) => covered.has(rock.id));
  const skip = nothingNew ? new Set() : covered;
  let best = null;
  let bestScore = -Infinity;
  for (const at of candidatePoints(rocks.filter((rock) => !skip.has(rock.id)), radius, booster)) {
    const s = score(rocks, miners, booster, at, skip, totalOre);
    if (s > bestScore + 1e-9) {
      best = at;
      bestScore = s;
    }
  }
  return best;
}

function markCovered(rocks, at, radius, covered) {
  for (const rock of rocks) if (distance(rock.position, at) <= radius) covered.add(rock.id);
}

// Keep a booster off another's point.
function separate(at, taken) {
  let p = { ...at };
  for (let i = 0; i < 8 && taken.some((t) => distance(t, p) < PLANNER.STACK_SEPARATION_M); i += 1) {
    p = { x: p.x + PLANNER.STACK_SEPARATION_M, y: p.y, z: p.z };
  }
  return p;
}

/**
 * @param {object} input
 * @param {{id, position, ore}[]} input.rocks       rocks with ore (ore in m3, or any weight)
 * @param {{id, position, rockID?}[]} input.miners  the crew's miners
 * @param {{id, position, reach}[]} input.boosters  reach: burst range in metres, margin already taken
 * @param {object} [input.state]                     the state this returned last time
 * @param {number} input.nowMs
 * @returns {{
 *   boosters: {id, anchor, move: boolean, reason: string}[],
 *   steer: {minerID, rockID}[],
 *   release: number[],
 *   state: object,
 * }}
 */
function planBoosters({ rocks, miners, boosters, state, nowMs = 0 } = {}) {
  const field = cleanRocks(rocks);
  const crew = cleanMiners(miners);
  const hulls = cleanBoosters(boosters);
  const previous = state && typeof state === "object" ? state : {};
  const prevBoosters = previous.boosters && typeof previous.boosters === "object" ? previous.boosters : {};
  const next = { boosters: {}, steered: { ...(previous.steered || {}) }, steeredAtMs: { ...(previous.steeredAtMs || {}) } };
  const out = { boosters: [], steer: [], release: [], state: next };

  if (hulls.length === 0) {
    // No booster: nothing to steer towards.
    for (const minerID of Object.keys(next.steered)) out.release.push(Number(minerID));
    next.steered = {};
    return out;
  }

  // One point holds the whole field for the longest reach: everyone parks
  // around it and stays.
  const whole = centroid(field);
  const allFit = Boolean(whole) && field.every((rock) => distance(rock.position, whole) <= rockReach(hulls[0].reach));

  const covered = new Set();
  const taken = [];
  // Boosters holding their point claim their ore first; the ones that move
  // then choose around them.
  const decisions = new Map();
  for (const booster of hulls) {
    const prev = prevBoosters[booster.id] || null;
    const anchor = prev && point(prev.anchor);
    if (!anchor) continue;
    const radius = rockReach(booster.reach);
    const reachable = oreWithin(field, anchor, radius);
    const settled = prev.settled === true;
    const dwelling = nowMs - (Number(prev.anchoredAtMs) || 0) < PLANNER.MIN_DWELL_MS;
    const depleted = reachable < PLANNER.DEPLETION_FRACTION * (Number(prev.oreAtAnchor) || 0);
    // Settled holds while it has ore in reach; a field that has moved away
    // from it (a respawned belt) is planned afresh.
    if (field.length === 0 || (reachable > 0 && (settled || !depleted || dwelling))) {
      decisions.set(booster.id, { anchor, move: false, reason: field.length === 0 ? "no_ore" : settled ? "settled" : "holding", prev });
      markCovered(field, anchor, radius, covered);
      taken.push(anchor);
    }
  }

  for (const booster of hulls) {
    if (decisions.has(booster.id)) continue;
    const prev = prevBoosters[booster.id] || null;
    const old = prev && point(prev.anchor);
    if (field.length === 0) {
      // Nothing to cover and nowhere chosen yet: stay put.
      decisions.set(booster.id, { anchor: old, move: false, reason: "no_ore", prev });
      continue;
    }
    let target = allFit ? whole : bestPoint(field, crew, booster, covered);
    if (!target) target = old || booster.position;
    target = separate(target, taken);
    const radius = rockReach(booster.reach);
    if (old && distance(old, target) < PLANNER.MIN_MOVE_M) {
      // Not worth the trip: stay, and judge depletion from here on.
      decisions.set(booster.id, { anchor: old, move: false, reason: "too_close", prev, rebase: true });
      markCovered(field, old, radius, covered);
      taken.push(old);
      continue;
    }
    decisions.set(booster.id, { anchor: target, move: true, reason: old ? "depleted" : "first", prev, settled: allFit });
    markCovered(field, target, radius, covered);
    taken.push(target);
  }

  for (const booster of hulls) {
    const d = decisions.get(booster.id);
    if (!d) continue;
    const radius = rockReach(booster.reach);
    if (d.anchor) {
      const keep = !d.move && !d.rebase && d.prev;
      next.boosters[booster.id] = keep
        ? { ...d.prev, anchor: d.anchor }
        : {
          anchor: d.anchor,
          anchoredAtMs: d.move ? nowMs : Number(d.prev && d.prev.anchoredAtMs) || nowMs,
          oreAtAnchor: oreWithin(field, d.anchor, radius),
          settled: d.move ? d.settled === true : Boolean(d.prev && d.prev.settled),
        };
    }
    out.boosters.push({ id: booster.id, anchor: d.anchor ? { ...d.anchor } : null, move: d.move, reason: d.reason });
  }

  planSteering(field, crew, hulls, next, out, nowMs);
  return out;
}

// Miners outside every booster's reach go to a rock inside it while there is
// one; when there is none they are left to choose for themselves.
function planSteering(field, crew, hulls, next, out, nowMs) {
  const anchored = hulls
    .map((b) => ({ anchor: next.boosters[b.id] && point(next.boosters[b.id].anchor), radius: rockReach(b.reach) }))
    .filter((b) => b.anchor);
  const inReach = (rock) => anchored.some((b) => distance(rock.position, b.anchor) <= b.radius);
  const covered = field.filter(inReach);
  const rockByID = new Map(field.map((rock) => [rock.id, rock]));
  const claims = new Map();
  for (const miner of crew) {
    const rockID = miner.rockID || 0;
    if (rockID && !miner.holding) claims.set(rockID, (claims.get(rockID) || 0) + 1);
  }
  const crewIDs = new Set(crew.map((m) => m.id));
  for (const minerID of Object.keys(next.steered)) {
    const id = Number(minerID);
    const rock = rockByID.get(Number(next.steered[minerID]));
    // Gone from the crew, holding ore for a compressor, its rock mined out or
    // out of reach now: release.
    const holding = crew.some((m) => m.id === id && m.holding);
    if (!crewIDs.has(id) || holding || !rock || !inReach(rock)) {
      if (crewIDs.has(id)) out.release.push(id);
      delete next.steered[minerID];
    }
  }
  if (covered.length === 0) return;
  for (const miner of crew) {
    if (next.steered[miner.id]) continue;
    if (miner.holding) continue; // lasers off, flying to a compressor
    const current = rockByID.get(miner.rockID || workingRock(field, miner));
    // A miner between rocks (warping in, flying over) is left alone.
    if (!current || inReach(current)) continue;
    const lastSteer = next.steeredAtMs[miner.id];
    if (lastSteer !== undefined && nowMs - Number(lastSteer) < PLANNER.STEER_COOLDOWN_MS) continue;
    let best = null;
    let bestKey = null;
    for (const rock of covered) {
      const key = [(claims.get(rock.id) || 0), distance(rock.position, miner.position)];
      if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
        best = rock;
        bestKey = key;
      }
    }
    if (!best) continue;
    claims.set(best.id, (claims.get(best.id) || 0) + 1);
    next.steered[miner.id] = best.id;
    next.steeredAtMs[miner.id] = nowMs;
    out.steer.push({ minerID: miner.id, rockID: best.id });
  }
}

// The rock a miner is orbiting, judged by distance when nothing says.
function workingRock(field, miner) {
  let best = 0;
  let bestDistance = PLANNER.WORKING_RADIUS_M;
  for (const rock of field) {
    const d = distance(rock.position, miner.position);
    if (d <= bestDistance) {
      best = rock.id;
      bestDistance = d;
    }
  }
  return best;
}

module.exports = { BURST_REACH_M, PLANNER, REACH_MARGIN, planBoosters, reachForHull, rockReach };
