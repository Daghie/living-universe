"use strict";

// Hull sensors own scene time; flight memory and the hunt coordinator own LU time.
// Crossing that boundary must preserve report age without rewriting the owner's evidence.
function sceneTime(scene, fallbackMs) {
  return typeof scene?.getCurrentSimTimeMs === "function" ? scene.getCurrentSimTimeMs() : fallbackMs;
}

function rebaseReport(report, fromNowMs, toNowMs) {
  if (!report) return report;
  const result = { ...report }, offsetMs = toNowMs - fromNowMs;
  for (const key of Object.keys(result)) {
    if (!(key.endsWith("AtMs") || key.endsWith("UntilMs") || key === "untilMs") ||
        !Number.isFinite(result[key])) continue;
    // A zero precision/deadline means no fix/deadline, rather than a time in either clock.
    if ((key.endsWith("UntilMs") || key === "untilMs") && result[key] === 0) continue;
    result[key] += offsetMs;
  }
  return result;
}

function rebaseOrder(order, fromNowMs, toNowMs) {
  const result = rebaseReport(order, fromNowMs, toNowMs);
  if (order.report) result.report = rebaseReport(order.report, fromNowMs, toNowMs);
  if (order.rendezvous) result.rendezvous = rebaseReport(order.rendezvous, fromNowMs, toNowMs);
  return result;
}

module.exports = { sceneTime, rebaseReport, rebaseOrder };
