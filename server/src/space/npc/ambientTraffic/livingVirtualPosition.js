"use strict";

// Where an off-grid ("virtual") flight is, read from the timing its leg was priced with.
//
// A virtual flight stores no position. Its leg is priced by estimateInSystemTravel into
// consecutive segments -- powered undock, ingress (arrival at the gate), align, warp, then a
// dwell at the destination -- and virtualTravel keeps that estimate beside the clock
// (startedAtMs / durationMs). Reading those back says where the hulls would be if they were
// flying it, which is what a player who arrives mid-leg has to be shown. Pure arithmetic:
// anchors, scenes and hulls belong to the caller.
//
// The segments of each leg, in order. `from` is where the leg starts (station, incoming gate,
// belt), `to` where it ends (outgoing gate, station, belt). A jump transit has one segment,
// spent at the gate it arrived through.
const LEG_SEGMENTS = Object.freeze({
  virtual_departure: ["undock", "ingress", "align", "warp", "dwell"],
  virtual_duty_departure: ["undock", "ingress", "align", "warp", "dwell"],
  virtual_crossing: ["undock", "ingress", "align", "warp", "dwell"],
  virtual_station_approach: ["undock", "ingress", "align", "warp", "dwell"],
  virtual_duty_return: ["undock", "ingress", "align", "warp", "dwell"],
});

const SEGMENT_FIELD = Object.freeze({
  undock: "poweredUndockMs",
  ingress: "ingressMs",
  align: "alignMs",
  warp: "warpMs",
  dwell: "destinationDwellMs",
});

const num = (value, fallback = 0) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
};

function segmentMs(travel, segment) {
  return Math.max(0, num(travel && travel[SEGMENT_FIELD[segment]], 0));
}

// The factor from wall time to estimate time: virtual travel is played faster while nobody is
// watching, and the segments are always in estimate time.
function timeScale(travel) {
  const duration = num(travel && travel.durationMs, 0);
  const base = num(travel && travel.baseDurationMs, 0);
  return duration > 0 && base > 0 ? base / duration : 1;
}

// Estimate-time length of every segment of the leg, in order.
function listSegments(phase, travel) {
  return (LEG_SEGMENTS[phase] || []).map((name) => ({ name, ms: segmentMs(travel, name) }));
}

function hasEstimate(travel) {
  return Boolean(travel) && num(travel.totalMs, 0) > 0 && num(travel.durationMs, 0) > 0 &&
    Number.isFinite(Number(travel.startedAtMs));
}

// Position of a virtual flight at `nowMs`:
//   { kind: "atAnchor", anchor: "from"|"to", segment, remainingMs, segmentRemainingMs, cloakedMs? }
//   { kind: "inWarp", fraction, warpRemainingMs, remainingMs }
//   { kind: "unknown" }   no estimate was stored (the anchors did not resolve when it was priced)
// `remainingMs` is wall time to the end of the leg; the warp and segment figures are in estimate
// time, which is what the movement model prices warps in.
function locate(phase, travel, nowMs, options = {}) {
  if (!hasEstimate(travel)) return { kind: "unknown" };
  const scale = timeScale(travel);
  const totalMs = num(travel.totalMs, 0);
  const wallElapsedMs = Math.max(0, num(nowMs, 0) - num(travel.startedAtMs, 0));
  const elapsedMs = Math.min(totalMs, wallElapsedMs * scale);
  const remainingMs = Math.max(0, Math.round(num(travel.durationMs, 0) - wallElapsedMs));

  if (phase === "virtual_transit") {
    const cloakMs = Math.max(0, num(options.cloakMs, 0));
    return {
      kind: "atAnchor",
      anchor: "to",
      segment: "transit",
      remainingMs,
      segmentRemainingMs: remainingMs,
      cloakedMs: Math.max(0, Math.round(cloakMs - wallElapsedMs)),
    };
  }

  const segments = listSegments(phase, travel);
  if (segments.length <= 0) return { kind: "unknown" };
  let cursor = 0;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const end = cursor + segment.ms;
    const last = index === segments.length - 1;
    // A zero-length segment is never "current"; the final segment also owns the instant the
    // leg ends, so a flight read exactly at its deadline is at its destination.
    if (segment.ms > 0 && (elapsedMs < end || last)) {
      if (segment.name === "warp") {
        const warpElapsedMs = elapsedMs - cursor;
        return {
          kind: "inWarp",
          fraction: segment.ms > 0 ? Math.min(1, Math.max(0, warpElapsedMs / segment.ms)) : 1,
          warpRemainingMs: Math.max(0, Math.round(segment.ms - warpElapsedMs)),
          remainingMs,
        };
      }
      return {
        kind: "atAnchor",
        anchor: segment.name === "dwell" ? "to" : "from",
        segment: segment.name,
        remainingMs,
        segmentRemainingMs: Math.max(0, Math.round((end - elapsedMs) / scale)),
      };
    }
    cursor = end;
  }
  // Every segment is empty or already spent: the leg is done and the flight is at the far end.
  return { kind: "atAnchor", anchor: "to", segment: "dwell", remainingMs, segmentRemainingMs: 0 };
}

// The estimate-time offset into the leg at which a segment ends: what a flight that has finished
// that segment physically has used up. Used when a physical flight goes back to virtual and the
// next leg must carry on rather than restart.
function elapsedAtSegmentEnd(phase, travel, segmentName) {
  let cursor = 0;
  for (const segment of listSegments(phase, travel)) {
    cursor += segment.ms;
    if (segment.name === segmentName) return cursor;
  }
  return cursor;
}

// Offset into the leg for a flight that is in warp with `warpRemainingMs` of warp still to run.
function elapsedAtWarpRemaining(phase, travel, warpRemainingMs) {
  const warpMs = segmentMs(travel, "warp");
  const start = elapsedAtSegmentEnd(phase, travel, "align");
  const remaining = Math.min(warpMs, Math.max(0, num(warpRemainingMs, 0)));
  return start + warpMs - remaining;
}

module.exports = {
  locate,
  listSegments,
  elapsedAtSegmentEnd,
  elapsedAtWarpRemaining,
  hasEstimate,
};
