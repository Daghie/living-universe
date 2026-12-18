"use strict";

/**
 * LU b29 perf counters for the 10 s runtime-performance capture (PLAN-perf-scale-20261119 §3).
 *
 * - M4 `market`: market daemon calls per method in this window (services/market/marketCallCounters).
 * - M5 `holders`: entry counts of long-lived holders (utils/holderSizes registry), the Living
 *   Universe runtime's own indexes (`livingUniverse`) and the market route caches (`marketTopology`,
 *   from getRouteCacheStats when the bounded-cache change L8 is in the build; null otherwise).
 *   Size reads only, no walks.
 * - `livingUniverse`: LU pass counters from other b29 perf branches, read only when present:
 *   `pirateMining` (L14 slices, expeditions.pirateMiningMetrics) and `beltIndex` (L13 belt-index
 *   builds, getBeltIndexMetrics). null where a build lacks them.
 *
 * Measurement only. Every part is caught on its own, so one failing reader leaves the rest.
 */

const path = require("path");

const holderSizes = require(path.join(__dirname, "../utils/holderSizes"));
const marketCallCounters = require(path.join(__dirname, "../services/market/marketCallCounters"));

function readLivingUniverseHolders() {
  const runtime = require(path.join(__dirname, "./npc/ambientTraffic/livingUniverseRuntime"));
  return typeof runtime.getHolderSizes === "function" ? runtime.getHolderSizes() : null;
}

function readLivingUniverseCounters() {
  const runtime = require(path.join(__dirname, "./npc/ambientTraffic/livingUniverseRuntime"));
  const expeditions = runtime.expeditions;
  return {
    pirateMining: (expeditions && typeof expeditions.pirateMiningMetrics === "function"
      ? expeditions.pirateMiningMetrics() : null) || null,
    beltIndex: (typeof runtime.getBeltIndexMetrics === "function" ? runtime.getBeltIndexMetrics() : null) || null,
  };
}

// Read only when marketTopology is already loaded (never loads it); null without L8's getRouteCacheStats.
function readRouteCacheStats() {
  let loaded;
  try {
    loaded = require.cache[require.resolve(path.join(__dirname, "../services/market/marketTopology"))];
  } catch (_) {
    return null;
  }
  const stats = loaded && typeof loaded.exports.getRouteCacheStats === "function"
    ? loaded.exports.getRouteCacheStats() : null;
  if (!stats || typeof stats !== "object") return null;
  const out = {};
  for (const [cache, row] of Object.entries(stats)) {
    for (const [key, value] of Object.entries(row || {})) {
      if (typeof value === "number" && Number.isFinite(value)) out[`${cache}.${key}`] = value;
    }
  }
  return out;
}

/** Called once per capture by runtimePerformanceTelemetry.maybeCapture; takes the market window. */
function capture(nowMs = Date.now(), options = {}) {
  const out = {};
  try {
    out.market = marketCallCounters.takeWindow(nowMs);
  } catch (error) {
    out.market = { error: error.message };
  }
  try {
    out.holders = holderSizes.capture();
  } catch (error) {
    out.holders = { error: error.message };
  }
  try {
    out.holders.livingUniverse = (options.readLivingUniverseHolders || readLivingUniverseHolders)();
  } catch (error) {
    out.holders.livingUniverse = { error: error.message };
  }
  try {
    out.holders.marketTopology = (options.readRouteCacheStats || readRouteCacheStats)();
  } catch (error) {
    out.holders.marketTopology = { error: error.message };
  }
  try {
    out.livingUniverse = (options.readLivingUniverseCounters || readLivingUniverseCounters)();
  } catch (error) {
    out.livingUniverse = { error: error.message };
  }
  return out;
}

module.exports = { capture, _testing: { readRouteCacheStats, readLivingUniverseCounters } };
