"use strict";

const HOUR_MS = 3_600_000;

// One lane's finite production between two instants, in integers only.
//
// `msCarry` is the unpaid fraction of a P0 unit (unit-milliseconds), and
// `p0Carry` the P0 units not yet enough for one product. A full buffer
// discards the elapsed time it could not use, so time spent full never comes
// back as a burst when stock is drawn down. The clock only moves forward:
// replaying the same `toMs` adds nothing.
function accrueLane(lane, toMs, { unitsPerHour, p0Cost, capUnits, maxWindowMs }) {
  const from = Number(lane.accruedThroughMs);
  const to = Math.trunc(Number(toMs));
  const before = Math.max(0, Math.trunc(Number(lane.available) || 0));
  const result = { produced: 0, elapsedMs: 0, discardedMs: 0, from, to: from,
    lane: { ...lane, available: before } };
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) return result;
  if (!(p0Cost > 0) || !Number.isSafeInteger(p0Cost)) throw Error("PI_P0_COST_INVALID");
  const elapsed = to - from;
  const window = Math.min(elapsed, Math.max(0, Math.trunc(maxWindowMs || elapsed)));
  const room = Math.max(0, Math.trunc(Number(capUnits) || 0) - before);
  const numerator = window * Math.trunc(unitsPerHour) + Math.max(0, Math.trunc(Number(lane.msCarry) || 0));
  if (!Number.isSafeInteger(numerator)) throw Error("PI_ACCRUAL_OVERFLOW");
  const p0 = Math.floor(numerator / HOUR_MS);
  let msCarry = numerator % HOUR_MS;
  const pool = Math.max(0, Math.trunc(Number(lane.p0Carry) || 0)) + p0;
  let produced = Math.floor(pool / p0Cost);
  let p0Carry = pool % p0Cost;
  if (produced >= room) {
    produced = room;
    p0Carry = 0;
    msCarry = 0;
    result.discardedMs = elapsed - window;
    // Time past the instant the buffer filled is lost, not banked.
    if (unitsPerHour > 0) {
      const needed = room * p0Cost - Math.max(0, Math.trunc(Number(lane.p0Carry) || 0));
      const usedMs = Math.max(0, Math.ceil(needed * HOUR_MS / unitsPerHour));
      result.discardedMs = Math.max(0, elapsed - Math.min(window, usedMs));
    }
  } else result.discardedMs = elapsed - window;
  result.produced = produced;
  result.elapsedMs = elapsed;
  result.to = to;
  result.lane = { ...lane, available: before + produced, accruedThroughMs: to, msCarry, p0Carry };
  return result;
}

// P5: recipe needs plus a burst buffer, never below one product, and never
// above what the lane's storage can physically hold.
function laneCapUnits({ recipeNeed, burstFraction, volume, storageM3 }) {
  const need = Math.max(0, Math.trunc(Number(recipeNeed) || 0));
  const target = Math.max(1, Math.ceil(need * (1 + Math.max(0, Number(burstFraction) || 0))));
  const storage = volume > 0 ? Math.floor(Math.max(0, Number(storageM3) || 0) / volume) : target;
  return Math.max(0, Math.min(target, storage));
}

module.exports = { HOUR_MS, accrueLane, laneCapUnits };
