"use strict";

// Phase 1 local prices: what a good costs at one station.
//
//   price = reference x (1 + freight + risk) x scarcity, kept inside 0.8x-2.0x of the reference
//
//   reference  the good's fixed priceAnchor (unchanged)
//   freight    a small share of the reference for every gate jump from the nearest station that
//              can supply that kind of good, capped
//   risk       a flat share by the station's security band (high-sec none)
//   scarcity   the stock-versus-target factor the economy always used, 0.8 to 1.6
//
// Everything here is pure: explicit inputs, no config, no clock, no world scan. The factory at the
// bottom is the only part that touches a catalog, through the seams it is handed, and it keeps one
// breadth-first pass per kind of good (not one per station or per price) for as long as the
// catalog's station list is the same object.
//
// With freight and risk at zero the result is the old reference x scarcity to the last bit, which
// is what the "switch off" path and the parity tests lean on.

const DEFAULT_PARAMS = Object.freeze({
  // Share of the reference per gate jump from the nearest supplier, and its cap (about 8 jumps).
  freightPerJump: 0.015,
  freightCap: 0.12,
  // Share of the reference by security band. High-sec carries none.
  riskLowsec: 0.05,
  riskNullsec: 0.10,
  // The existing valuation band around the reference.
  minMultiplier: 0.8,
  maxMultiplier: 2.0,
  // A jump count at or above this means "no route", as marketTopology.RANGE_REGION does.
  unreachableJumps: 1000,
});

const SCARCITY_MIN = 0.8;
const SCARCITY_MAX = 1.6;

const finite = (value, fallback = 0) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
};

// Exactly the stock factor the runtime and the bootstrap script always used.
function scarcityFactor(quantity, target) {
  const stockRatio = Math.max(0, finite(quantity, 0) / Math.max(1, finite(target, 0)));
  return Math.max(SCARCITY_MIN, Math.min(SCARCITY_MAX, 1 + ((1 - stockRatio) * 0.35)));
}

// 0 for an unknown or unreachable distance: the price then carries no freight rather than a guess.
function freightShare(jumps, params = DEFAULT_PARAMS) {
  const count = finite(jumps, -1);
  if (!(count > 0) || count >= params.unreachableJumps) return 0;
  return Math.min(params.freightCap, count * params.freightPerJump);
}

// `band` is a securityBands name; anything else (unknown, wormhole) carries no risk share.
function riskShare(band, params = DEFAULT_PARAMS) {
  if (band === "lowsec") return params.riskLowsec;
  if (band === "nullsec") return params.riskNullsec;
  return 0;
}

// The price and every part of it. `price` is unrounded: each caller rounds the way it always did.
function priceParts({ reference, jumps = 0, band = null, quantity = 0, target = 0 }, params = DEFAULT_PARAMS) {
  const base = finite(reference, 0);
  const freight = freightShare(jumps, params);
  const risk = riskShare(band, params);
  const scarcity = scarcityFactor(quantity, target);
  const unclamped = base * (1 + freight + risk) * scarcity;
  const price = Math.max(base * params.minMultiplier, Math.min(base * params.maxMultiplier, unclamped));
  return { reference: base, jumps: finite(jumps, 0), band, freight, risk, scarcity, unclamped, price };
}

// Jumps from every reachable system to the nearest of `sourceSystemIDs`, in one pass.
// `neighbors(systemID)` yields the gate neighbours. Returns Map<systemID, jumps>.
function nearestSupplierJumps(sourceSystemIDs, neighbors) {
  const jumps = new Map();
  let frontier = [];
  for (const systemID of sourceSystemIDs) {
    if (!jumps.has(systemID)) {
      jumps.set(systemID, 0);
      frontier.push(systemID);
    }
  }
  let depth = 0;
  while (frontier.length > 0) {
    depth += 1;
    const next = [];
    for (const systemID of frontier) {
      for (const neighbor of neighbors(systemID) || []) {
        if (jumps.has(neighbor)) continue;
        jumps.set(neighbor, depth);
        next.push(neighbor);
      }
    }
    frontier = next;
  }
  return jumps;
}

function isMineralReserveStation(station) {
  return Boolean(station) && (
    station.archetype === "mineral_reserve" ||
    /mineral reserve/i.test(String(station.name || ""))
  );
}

// catalog     STATIONS, REGIONAL_HUBS, CATEGORY, getProductionMultiplier, getTargetQuantity
// neighbors   gate neighbours of a system (marketTopology.getNeighborSystemIDs)
// jumpCount   jumps between two systems, >= params.unreachableJumps when none (marketTopology.getJumpCount)
// classify    security status -> band name (securityBands.classifySecurityStatus)
function createLocalPricer({ catalog, neighbors, jumpCount = null, classify = () => null, params = DEFAULT_PARAMS }) {
  let built = null;
  const metrics = { classBuilds: 0, hubFallbacks: 0 };

  function context() {
    const stations = catalog.STATIONS;
    // A different station list means a different catalog: drop everything derived from the old one.
    if (!built || built.stations !== stations) {
      built = { stations, jumpsByCategory: new Map(), hubByRegion: null };
    }
    return built;
  }

  function isSupplier(station, category) {
    if (finite(catalog.getProductionMultiplier(station, category), 0) > 0) return true;
    const mineral = category === catalog.CATEGORY.LOW_MINERAL || category === catalog.CATEGORY.HIGH_MINERAL;
    return mineral && isMineralReserveStation(station);
  }

  function jumpsForCategory(category) {
    const state = context();
    let jumps = state.jumpsByCategory.get(category);
    if (!jumps) {
      const sources = new Set();
      for (const station of state.stations) {
        if (isSupplier(station, category)) sources.add(Number(station.systemID));
      }
      jumps = neighbors ? nearestSupplierJumps(sources, neighbors) : new Map();
      state.jumpsByCategory.set(category, jumps);
      metrics.classBuilds += 1;
    }
    return jumps;
  }

  function hubFor(station) {
    const state = context();
    if (!state.hubByRegion) {
      state.hubByRegion = new Map();
      for (const hub of catalog.REGIONAL_HUBS || []) state.hubByRegion.set(Number(hub.regionID), hub);
    }
    return state.hubByRegion.get(Number(station.regionID)) || null;
  }

  // Nearest supplier of this kind of good; failing that the station's regional hub; failing that 0.
  function jumpsFor(station, category) {
    const direct = jumpsForCategory(category).get(Number(station.systemID));
    if (direct !== undefined) return direct;
    metrics.hubFallbacks += 1;
    const hub = hubFor(station);
    if (!hub || !jumpCount) return 0;
    const jumps = jumpCount(Number(station.systemID), Number(hub.systemID));
    return finite(jumps, 0) >= params.unreachableJumps ? 0 : jumps;
  }

  function parts(good, station, quantity) {
    const target = catalog.getTargetQuantity(station, good);
    return priceParts({
      reference: good.priceAnchor,
      jumps: jumpsFor(station, good.category),
      band: classify(station.security),
      quantity,
      target,
    }, params);
  }

  return Object.freeze({
    params,
    metrics,
    parts,
    price: (good, station, quantity) => parts(good, station, quantity).price,
  });
}

module.exports = {
  DEFAULT_PARAMS,
  scarcityFactor,
  freightShare,
  riskShare,
  priceParts,
  nearestSupplierJumps,
  isMineralReserveStation,
  createLocalPricer,
};
