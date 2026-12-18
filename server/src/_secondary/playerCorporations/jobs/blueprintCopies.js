"use strict";

// Copies before research, builds from copies (industry blueprints plan,
// docs/changelog/lu-corp-industry-blueprints.md). Pure helpers shared by the job board
// (jobs/jobBoard), the industry worker (jobs/industryWorker) and the
// planner's runtime: how many runs a new copy carries, whether the copies a
// blueprint type has cover the batches that wait for one, and how long a
// research or copy job takes when eve.js cannot quote it.
//
// Runs per copy (copyRunsFor) depend on what one run makes:
// - an item made 1 per run (ships, modules): a small copy, the runs of the
//   batch it is for, capped by the blueprint's max runs per copy. More
//   copies rather than longer ones.
// - a bulk item (one run makes more than 1 unit: charges, fuel blocks): a
//   long copy, the blueprint's max runs per copy, lowered until one copy
//   job (copies x runs) takes at most MAX_JOB_SECONDS for its installer;
//   never fewer runs than the batch it is for. Still too long at that: fewer
//   copies, down to one.
//
// "Enough copies" (coverCopies, copiesToMake): the copies with runs left
// cover every waiting batch of the type (one batch takes runs off one copy;
// a long copy covers several batches), and one spare copy is left over that
// could take a whole batch (at least the largest batch of the type).

const MAX_COPIES = 5;
// Owner rule (7 Dec, replacing the 2 Dec per-center count): one blueprint
// type gathers at most this many copies in the corp. The cap is a ceiling,
// not a trigger: the copies a new copy job makes are clamped to the room left
// under it (the BPCs the corp holds ANYWHERE plus the copies the type's copy
// jobs queued or running anywhere will make, the incoming ones listed on the
// board included), so a corp at nine gets one more copy, never a job that
// jumps over ten. The pile is untouched: copies already made stay and are
// used as before.
// Owner exception (2 Dec, BPC EXCEPTION A; revised 7-8 Dec): when the runs a
// waiting manufacturing batch needs are not on any copy the builds can use
// (manufacturing-hub copies only; a copy at a center the build cannot reach
// does not count), one copy job sized for those runs may still be made at a
// center that both researches and manufactures, even at ten - one per waiting
// batch, no repeat while that copy exists or is queued/running.
const MAX_COPIES_PER_BLUEPRINT = 10;
// Owner playtest 17 Dec (P3): 10 is the DEFAULT cap, not a hard limit. A CEO
// may set a copy goal above it; the corp-wide cap of that blueprint type then
// rises to the highest goal set for it (copyCapFor). MAX_COPY_GOAL is only a
// sanity bound on what one goal may ask for: every loop over copies is bounded
// by MAX_COPIES (5 per job) or by the pile, and a row holds a single number, so
// 1000 costs nothing, yet a typo such as 99999999 cannot queue years of copies.
const MAX_COPY_GOAL = 1000;
// A research level or a copy job is not started when it would take longer.
const MAX_JOB_SECONDS = 24 * 60 * 60;
// A bulk stock build is never fewer runs (decision 3).
const MIN_BULK_RUNS = 10;
// eve.js industryConstants RESEARCH_TIME_MULTIPLIERS: research time of each
// level, as a multiple of the activity's base time (level 0 to 9).
const RESEARCH_TIME_MULTIPLIERS = Object.freeze([
  1.0, 29 / 21.0, 23 / 7.0, 39 / 5.0, 278 / 15.0, 928 / 21.0, 2200 / 21.0, 5251 / 21.0, 4163 / 7.0, 29660 / 21.0,
]);
const ACTIVITY_RESEARCH_TIME = 3;
const ACTIVITY_RESEARCH_MATERIAL = 4;
const ACTIVITY_COPYING = 5;
const ACTIVITY_KEYS = Object.freeze({
  [ACTIVITY_RESEARCH_TIME]: "research_time",
  [ACTIVITY_RESEARCH_MATERIAL]: "research_material",
  [ACTIVITY_COPYING]: "copying",
});

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// A blueprint definition's copy facts: { maxRuns (runs per copy at most),
// perRun (units one manufacturing run makes), bulk, skills (copying) }.
// definition: eve.js's blueprint definition (getBlueprintForProduct or
// getBlueprintDefinitionByTypeID); productTypeID picks the product line.
function copyFactsOf(definition, productTypeID = 0) {
  const activities = (definition && definition.activities) || {};
  const products = (activities.manufacturing && Array.isArray(activities.manufacturing.products)) ? activities.manufacturing.products : [];
  const wanted = toPositiveInt(productTypeID, 0);
  const product = products.find((entry) => toPositiveInt(entry && entry.typeID, 0) === wanted) || products[0];
  const perRun = toPositiveInt(product && product.quantity, 1);
  const copying = activities.copying || null;
  return {
    maxRuns: Math.max(1, toPositiveInt(definition && definition.maxProductionLimit, 1)),
    perRun,
    bulk: perRun > 1,
    canCopy: Boolean(copying),
    skills: (copying && Array.isArray(copying.skills) ? copying.skills : [])
      .map((entry) => ({ typeID: toPositiveInt(entry && entry.typeID, 0), level: toPositiveInt(entry && entry.level, 0) }))
      .filter((entry) => entry.typeID),
  };
}

// The runs on each new copy and how many copies one job makes.
//   batchRuns: the runs of the batch the copy is for
//   perRun, maxRuns: copyFactsOf
//   copies: copies wanted (1 by default)
//   seconds(copies, licensedRuns) -> the copy job's install time for its
//     installer, or null (unknown: no time cap)
//   cut: cut the job to MAX_JOB_SECONDS even for an item made one per run
//     (a goal copy: its runs are the owner's goal or the waiting batch, not a
//     bulk copy's max runs; the 24 h limit still holds for the installer)
// -> { licensedRuns, copies }
function copyRunsFor({ batchRuns, perRun = 1, maxRuns = 1, copies = 1, seconds = null, cut = false } = {}) {
  const cap = Math.max(1, toPositiveInt(maxRuns, 1));
  const batch = Math.min(cap, Math.max(1, toPositiveInt(batchRuns, 1)));
  let count = Math.max(1, toPositiveInt(copies, 1));
  if (!(toPositiveInt(perRun, 1) > 1) && !cut) return { licensedRuns: batch, copies: count };
  let runs = cap;
  if (typeof seconds !== "function") return { licensedRuns: runs, copies: count };
  const timeOf = (n, r) => {
    try {
      const value = Number(seconds(n, r));
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch (_) {
      return null;
    }
  };
  let time = timeOf(count, runs);
  if (time === null || time <= MAX_JOB_SECONDS) return { licensedRuns: runs, copies: count };
  // Job time is linear in copies x runs: one guess, then a few steps down
  // for eve.js's rounding.
  runs = Math.max(batch, Math.floor((runs * MAX_JOB_SECONDS) / time));
  for (let step = 0; step < 50 && runs > batch; step += 1) {
    time = timeOf(count, runs);
    if (time === null || time <= MAX_JOB_SECONDS) break;
    runs -= 1;
  }
  for (let step = 0; step < MAX_COPIES && count > 1; step += 1) {
    time = timeOf(count, runs);
    if (time === null || time <= MAX_JOB_SECONDS) break;
    count -= 1;
  }
  return { licensedRuns: runs, copies: count };
}

// Which batches the copies cover. copyRuns: the runs left on each copy;
// batchRuns: the runs of each batch that needs a copy. Biggest batch first,
// each on the copy with the fewest runs that still holds it.
// -> { uncovered: [runs], left: [runs left on each copy afterwards] }
function coverCopies(copyRuns, batchRuns) {
  const left = (Array.isArray(copyRuns) ? copyRuns : []).map((runs) => Math.max(0, Math.trunc(Number(runs) || 0))).filter((runs) => runs > 0);
  const uncovered = [];
  const batches = (Array.isArray(batchRuns) ? batchRuns : []).map((runs) => toPositiveInt(runs, 1)).sort((a, b) => b - a);
  for (const runs of batches) {
    let pick = -1;
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] >= runs && (pick < 0 || left[index] < left[pick])) pick = index;
    }
    if (pick < 0) uncovered.push(runs);
    else left[pick] -= runs;
  }
  return { uncovered, left };
}

// What one copy job should make so the copies cover every batch and leave
// a spare. existing: runs left on each copy (in a job or on the way too);
// batches: the runs of each batch waiting for a copy; licensedRuns: runs per
// new copy; spareRuns: what a spare must hold (the largest batch of the
// type). -> { copies (0: enough), uncovered (batches no copy covers), spare }
function copiesToMake({ existing = [], batches = [], licensedRuns = 1, spareRuns = 1 } = {}) {
  const per = Math.max(1, toPositiveInt(licensedRuns, 1));
  const spareNeed = Math.max(1, toPositiveInt(spareRuns, 1));
  const covered = coverCopies(existing, batches);
  const bins = [];
  for (const runs of covered.uncovered) {
    const take = Math.min(runs, per);
    const bin = bins.findIndex((room) => room >= take);
    if (bin >= 0) bins[bin] -= take;
    else bins.push(per - take);
  }
  const spare = [...covered.left, ...bins].some((runs) => runs >= spareNeed);
  return {
    copies: Math.min(MAX_COPIES, bins.length + (spare ? 0 : 1)),
    uncovered: covered.uncovered.length,
    spare,
  };
}

// The copies of a blueprint type one center holds: the BPCs there (blueprint
// board entries, isCopy, incoming ones included) plus the copies the type's
// copy jobs queued or running there will make (a job's runs are the copies it
// makes). An entry or job without a station counts at every center (a
// one-station board has no station IDs); stationID filters only when both are
// known. The owner's goal and cap use copiesInCorp instead; this is a single
// center's own accounting. -> count
function copiesAtCenter({ blueprints = [], jobs = [], blueprintTypeID = 0, stationID = 0 } = {}) {
  const typeID = toPositiveInt(blueprintTypeID, 0);
  if (!typeID) return 0;
  const station = toPositiveInt(stationID, 0);
  const there = (entry) => !station || !toPositiveInt(entry && entry.stationID, 0) || toPositiveInt(entry.stationID, 0) === station;
  let count = 0;
  for (const entry of Array.isArray(blueprints) ? blueprints : []) {
    if (entry && entry.isCopy && toPositiveInt(entry.typeID, 0) === typeID && there(entry)) count += 1;
  }
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || toPositiveInt(job.activityID, 0) !== ACTIVITY_COPYING) continue;
    // A claim carries blueprintTypeID; a listed job carries it on its blueprint.
    const jobType = toPositiveInt(job.blueprintTypeID, 0) || toPositiveInt(job.blueprint && job.blueprint.typeID, 0);
    // A copy job's runs are the copies it makes.
    if (jobType === typeID && there(job)) count += Math.max(1, toPositiveInt(job.runs, 1));
  }
  return count;
}

// The copies of a blueprint type the corp holds anywhere: every BPC of the
// type in the corp's blueprint list (incoming copies included) plus the
// copies the type's copy jobs queued or running anywhere will make. Owner
// rule (7 Dec): the goal and the cap count the corp's copies, never one
// center's alone; copiesAtCenter stays for a single center's own accounting.
function copiesInCorp({ blueprints = [], jobs = [], blueprintTypeID = 0 } = {}) {
  return copiesAtCenter({ blueprints, jobs, blueprintTypeID, stationID: 0 });
}

// The cap of one blueprint type: the default 10, or the highest goal the CEO
// set for the type at any center (goals: [{ blueprintTypeID, goal }]).
function copyCapFor(blueprintTypeID, goals = []) {
  const typeID = toPositiveInt(blueprintTypeID, 0);
  let cap = MAX_COPIES_PER_BLUEPRINT;
  for (const entry of Array.isArray(goals) ? goals : []) {
    if (!entry || toPositiveInt(entry.blueprintTypeID, 0) !== typeID) continue;
    cap = Math.max(cap, Math.min(MAX_COPY_GOAL, toPositiveInt(entry.goal, 0)));
  }
  return cap;
}

// options.cap (copyCapFor) lifts the default; never below it.
function capOf(options = {}) {
  return Math.max(MAX_COPIES_PER_BLUEPRINT, Math.min(MAX_COPY_GOAL, toPositiveInt(options && options.cap, 0)));
}

// The owner's cap: the corp's pile (copiesInCorp) reaches
// MAX_COPIES_PER_BLUEPRINT, so no copies may be added.
function copyCapReached(options = {}) {
  return copiesInCorp(options) >= capOf(options);
}

// The room left under the ceiling in the corp: what a new copy job may make.
// -> count, never below 0
function copiesRoomAt(options = {}) {
  return Math.max(0, capOf(options) - copiesInCorp(options));
}

// The owner's exception (2 Dec, BPC EXCEPTION A; revised 7 Dec and 8 Dec): at
// the corp's cap, one copy job sized for the waiting batch runs no copy the
// build can USE covers. options.runs is the runs of the copies at the
// manufacturing hubs (jobBoard copiesForBuilds' existing list; the worker's
// build-station copies) - a copy at a center whose copies the build cannot
// reach does not count, so the shortfall still gets its copy where the builds
// are. The need is clamped to the blueprint's max runs per copy (one copy
// cannot carry more), and while a usable copy with that many runs exists or
// is coming there is no exception. The callers ask only when the cap is
// reached and a manufacturing batch waits for a copy.
// -> { copies: 1, licensedRuns } or null
function copyExceptionAt(options = {}) {
  const need = toPositiveInt(options.batchRuns, 0);
  if (!need) return null;
  const licensedRuns = Math.min(need, Math.max(1, toPositiveInt(options.maxRuns, need)));
  const runs = Array.isArray(options.runs) ? options.runs : [];
  if (runs.some((value) => toPositiveInt(value, 0) >= licensedRuns)) return null;
  return { copies: 1, licensedRuns };
}

// Batch sizes for `total` runs: at most `count` equal batches (the last one
// smaller); with minRuns, no batch under it while there are runs for it
// (fewer, bigger batches); with maxRuns, none over it (more batches, up to
// maxCount).
function splitRuns(total, { count = 10, maxCount = 50, minRuns = 0, maxRuns = 0 } = {}) {
  const runs = toPositiveInt(total, 0);
  if (!runs) return [];
  let batches = Math.min(runs, Math.max(1, toPositiveInt(count, 10)));
  if (toPositiveInt(minRuns, 0) > 1) batches = Math.max(1, Math.min(batches, Math.floor(runs / toPositiveInt(minRuns, 0))));
  if (toPositiveInt(maxRuns, 0)) batches = Math.max(batches, Math.min(toPositiveInt(maxCount, 50), Math.ceil(runs / toPositiveInt(maxRuns, 0))));
  const size = Math.ceil(runs / batches);
  const sizes = [];
  for (let left = runs; left > 0; left -= size) sizes.push(Math.min(size, left));
  return sizes;
}

// A research or copy job's time from the blueprint definition alone (no
// skills, no facility, no job speed): what eve.js's quote gives when it
// cannot be asked. Research: the next level from the blueprint's current one
// (ME in steps of 1, TE in steps of 2). null when the activity is unknown.
function baseJobSeconds(definition, activityID, { materialEfficiency = 0, timeEfficiency = 0, runs = 1, licensedRuns = 1 } = {}) {
  const key = ACTIVITY_KEYS[toPositiveInt(activityID, 0)];
  const activity = key && definition && definition.activities ? definition.activities[key] : null;
  if (!activity) return null;
  const base = Math.max(0, Number(activity.time) || 0);
  if (activityID === ACTIVITY_COPYING) return base * Math.max(1, toPositiveInt(runs, 1)) * Math.max(1, toPositiveInt(licensedRuns, 1));
  const level = activityID === ACTIVITY_RESEARCH_TIME
    ? Math.floor(Math.max(0, Number(timeEfficiency) || 0) / 2)
    : Math.floor(Math.max(0, Number(materialEfficiency) || 0));
  return base * RESEARCH_TIME_MULTIPLIERS[Math.min(level, RESEARCH_TIME_MULTIPLIERS.length - 1)];
}

// The original copies are made from, first: a free one before one in a job,
// then the best ME, then TE, then the lowest itemID. The job board copies it,
// the worker's filler copies it and the planner bills a type built from
// copies at its ME/TE, so the three agree.
function bestOriginalFirst(a, b) {
  return (Number(Boolean(a.inJob)) - Number(Boolean(b.inJob))) ||
    ((Number(b.materialEfficiency) || 0) - (Number(a.materialEfficiency) || 0)) ||
    ((Number(b.timeEfficiency) || 0) - (Number(a.timeEfficiency) || 0)) ||
    ((Math.trunc(Number(a.itemID) || 0) || Infinity) - (Math.trunc(Number(b.itemID) || 0) || Infinity));
}

// "31h" / "45m": a job time in words for the Plans page.
function hoursText(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  return value >= 3600 ? `${Math.round(value / 3600)}h` : `${Math.max(1, Math.round(value / 60))}m`;
}

module.exports = {
  MAX_COPIES,
  MAX_COPIES_PER_BLUEPRINT,
  MAX_COPY_GOAL,
  copyCapFor,
  MAX_JOB_SECONDS,
  MIN_BULK_RUNS,
  RESEARCH_TIME_MULTIPLIERS,
  baseJobSeconds,
  bestOriginalFirst,
  copiesAtCenter,
  copiesInCorp,
  copiesRoomAt,
  copiesToMake,
  copyCapReached,
  copyExceptionAt,
  copyFactsOf,
  copyRunsFor,
  coverCopies,
  hoursText,
  splitRuns,
};
