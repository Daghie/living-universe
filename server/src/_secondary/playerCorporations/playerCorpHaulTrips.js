"use strict";

// b34 corp hauling in view, slice 1: where a virtual corp trip is right now.
//
// Couriers, center hauls and work trips are timed records with no position:
// TRIP_BASE_MS in the system the pilot leaves, then TRIP_PER_JUMP_MS per jump
// (jobs/couriers). A trip here is { startedAtMs, arriveAtMs, route: [systemID,
// ...] } (route from marketTopology.getShortestPath). The record's own clock is
// the only clock: this file never prices a trip, it only reads one. The origin
// owns the base time, every later system owns the per-jump slice spent after
// reaching it, so a player in system k sees the hull for exactly that slice.

const { TRIP_BASE_MS, TRIP_PER_JUMP_MS } = require("./jobs/couriers");

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

// [{ index, systemID, startMs, endMs }]: slices in trip time (0..total). Null for a trip that cannot be read.
function splitOf(trip) {
  if (!trip || !Array.isArray(trip.route)) return [];
  const route = trip.route.map((id) => toPositiveInt(id, 0));
  if (route.length === 0 || route.some((id) => !id)) return [];
  const startedAtMs = Number(trip.startedAtMs);
  const arriveAtMs = Number(trip.arriveAtMs);
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(arriveAtMs) || arriveAtMs <= startedAtMs) return [];
  const total = arriveAtMs - startedAtMs;
  const jumps = route.length - 1;
  const weight = (index) => (index === 0 ? TRIP_BASE_MS : TRIP_PER_JUMP_MS);
  const weights = route.map((_, index) => weight(index));
  const sum = weights.reduce((left, right) => left + right, 0) || 1;
  const scale = total / sum;
  const slices = [];
  let cursor = 0;
  for (let index = 0; index <= jumps; index += 1) {
    const end = index === jumps ? total : cursor + weights[index] * scale;
    slices.push({ index, systemID: route[index], startMs: cursor, endMs: end });
    cursor = end;
  }
  return slices;
}

// The visit at nowMs, or null before the start / from the arrival instant:
// { index, systemID, role: origin|via|dest|local, previousSystemID, nextSystemID,
//   segStartMs, segEndMs (wall clock), fraction (0..1 through the slice) }.
function visitAt(trip, nowMs) {
  const slices = splitOf(trip);
  if (slices.length === 0) return null;
  const elapsed = Number(nowMs) - Number(trip.startedAtMs);
  const total = slices[slices.length - 1].endMs;
  if (!(elapsed >= 0) || elapsed >= total) return null;
  const slice = slices.find((entry) => elapsed < entry.endMs) || slices[slices.length - 1];
  const last = slices.length - 1;
  const role = last === 0 ? "local" : slice.index === 0 ? "origin" : slice.index === last ? "dest" : "via";
  const length = slice.endMs - slice.startMs;
  return {
    index: slice.index,
    systemID: slice.systemID,
    role,
    previousSystemID: slice.index > 0 ? slices[slice.index - 1].systemID : 0,
    nextSystemID: slice.index < last ? slices[slice.index + 1].systemID : 0,
    segStartMs: Number(trip.startedAtMs) + slice.startMs,
    segEndMs: Number(trip.startedAtMs) + slice.endMs,
    fraction: length > 0 ? Math.min(1, Math.max(0, (elapsed - slice.startMs) / length)) : 1,
  };
}

module.exports = { splitOf, visitAt };
