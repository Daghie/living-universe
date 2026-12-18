"use strict";

// The Phase 1 pricer wired to the real topology and security bands, for callers outside the
// economy runtime (the market bootstrap script, the baseline report, tests). The runtime builds
// its own from its injected seams; both come out of createLocalPricer with the same inputs.
// Kept here, beside the other stock-side wiring, so the secondary service stays dependency-free.

const path = require("path");
const localPricing = require(path.join(__dirname, "../../../_secondary/factionMarkets/localPricing"));
const marketTopology = require(path.join(__dirname, "../../../services/market/marketTopology"));
const { classifySecurityStatus } = require(path.join(__dirname, "../../securityBands"));

function createDefaultLocalPricer(catalog, params = localPricing.DEFAULT_PARAMS) {
  return localPricing.createLocalPricer({
    catalog,
    neighbors: marketTopology.getNeighborSystemIDs,
    jumpCount: marketTopology.getJumpCount,
    classify: classifySecurityStatus,
    params,
  });
}

module.exports = { createDefaultLocalPricer };
