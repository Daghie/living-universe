"use strict";

// How much a simulated PI colony makes (PI phase 2). Everything is sampled
// from eve.js through lib/pi/piEveJs: the planet's real resource layers and
// eve.js's own extractor quote for output, eve.js's schematics for factories,
// and the command center's CPU and power for what fits.
//
// createPiRates({ eveJs }) -> {
//   rateFor({ planetID, product, ccLevel, kind? }) -> rate (cached per planet,
//       product, CC level and kind)
// }
//
// rate = { planetID, planetTypeID, product, tier, kind, ccLevel, perHour,
//          perWeek, extractors: [{ resourceTypeID, heads, perHour }],
//          factories: { [pinTypeID]: count }, resourcesPerHour: { [typeID]: qty },
//          inputsPerHour: { [typeID]: qty }, cpu: { used, budget },
//          power: { used, budget }, pins: { command, ecu, launchpad },
//          storageM3, unitM3, constructionCost, reason }
//
// storageM3: what the layout stores, the Command Center's capacity plus the
// launchpad's (eve.js type capacity); unitM3: the product's volume. A
// colony stops making goods once storage is full (lib/pi/colonies).
//
// kind: "extraction" makes P0 to P2 from the planet's own resources;
// "factory" imports the top schematic's inputs (P3, P4 by default; P1, P2
// when asked). reason is null when the colony makes something, else
// PI_UNKNOWN_PLANET, PI_BAD_CC_LEVEL, PI_NOT_PI_GOOD, PI_NOT_ON_PLANET,
// PI_NO_FACTORY or PI_CC_TOO_SMALL (perHour 0).
//
// Layout, as a TQ player lays one out: one launchpad, extractors of 10 heads
// each (the last one takes the heads that still fit) and the factories the
// chain needs; 10% of CPU and power is kept for links. Each extractor sits on
// its own spot: the planet's hotspots and a coarse grid are ranked by eve.js's
// resource value, the best few are quoted with eve.js's estimateProgramResult
// (10 heads in a hex pattern that does not overlap, a 7-day program), and
// extractor N takes the Nth best quote. Factories are sized from schematic
// ratios; the output is the most the extractors and the fitting factories
// both carry.

const { HOUR_TICKS, DEFAULT_ECU_TYPE_ID } = require("./piEveJs");

const HEADS_PER_EXTRACTOR = 10;
const PROGRAM_HOURS = 168;
// eve.js: program hours = (r - 0.01) / 0.04 * 335 + 1.
const HEAD_RADIUS = 0.01 + ((PROGRAM_HOURS - 1) / 335) * 0.04;
const LINK_RESERVE = 0.1;
const MAX_EXTRACTORS_PER_RESOURCE = 4;
const SPOT_CANDIDATES = 6;
const GRID_LAT = 6;
const GRID_LON = 12;
// Spots far enough apart that two extractors' heads never overlap.
const MIN_SPOT_SEPARATION = 10 * HEAD_RADIUS;
const HEAD_SPACING = 2.1 * HEAD_RADIUS;
const SEARCH_STEPS = 50;

function toInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value));
  return Number.isFinite(numeric) ? numeric : fallback;
}

function round3(value) {
  return Math.floor(value * 1000 + 1e-6) / 1000;
}

function wrapLongitude(longitude) {
  const full = Math.PI * 2;
  return ((longitude % full) + full) % full;
}

function clampLatitude(latitude) {
  return Math.min(Math.PI - 0.01, Math.max(0.01, latitude));
}

// Same as eve.js's sphericalDistance (latitude is the polar angle, 0..pi).
function sphericalDistance(a, b) {
  let delta = wrapLongitude(a.longitude - b.longitude);
  if (delta > Math.PI) delta = Math.PI * 2 - delta;
  const cosine = Math.cos(a.latitude) * Math.cos(b.latitude) + Math.sin(a.latitude) * Math.sin(b.latitude) * Math.cos(delta);
  return Math.acos(Math.min(1, Math.max(-1, cosine)));
}

// Up to 10 heads around a spot: the centre, a ring of 6 and 3 in the second
// ring, each 2.1 head radii from its neighbours (no overlap, with room for
// the sphere's curvature).
const HEX_OFFSETS = (() => {
  const offsets = [[0, 0]];
  for (let k = 0; k < 6; k += 1) offsets.push([Math.cos((k * Math.PI) / 3), Math.sin((k * Math.PI) / 3)]);
  const outer = Math.sqrt(3);
  for (let k = 0; k < 3; k += 1) {
    const angle = Math.PI / 6 + (k * 2 * Math.PI) / 3;
    offsets.push([outer * Math.cos(angle), outer * Math.sin(angle)]);
  }
  return offsets;
})();

function headLayout(spot, count) {
  const sinLat = Math.max(0.2, Math.sin(spot.latitude));
  return HEX_OFFSETS.slice(0, Math.max(0, Math.min(HEADS_PER_EXTRACTOR, count))).map(([dy, dx], headID) => [
    headID,
    clampLatitude(spot.latitude + dy * HEAD_SPACING),
    wrapLongitude(spot.longitude + (dx * HEAD_SPACING) / sinLat),
  ]);
}

function addUsage(total, usage, times = 1) {
  total.cpu += usage.cpu * times;
  total.power += usage.power * times;
  return total;
}

function createPiRates(deps = {}) {
  const { eveJs } = deps;
  if (!eveJs) throw new TypeError("createPiRates requires eveJs");
  const cache = new Map(); // planet:product:level:kind -> rate
  const spotsCache = new Map(); // planet:resource -> [spot]
  const outputCache = new Map(); // planet:resource:spot:heads -> units per hour

  const capacityOf = (typeID) => (typeID && typeof eveJs.pinCapacity === "function" ? Number(eveJs.pinCapacity(typeID)) || 0 : 0);

  function ecuOf(pins) {
    return (pins && pins.ecu) || DEFAULT_ECU_TYPE_ID;
  }

  function quote(planetID, resourceTypeID, spot, heads, ecuTypeID) {
    const result = eveJs.estimateProgram({ planetID, resourceTypeID, heads: headLayout(spot, heads), headRadius: HEAD_RADIUS, ecuTypeID });
    const hours = (result.numCycles * result.cycleTime) / HOUR_TICKS;
    if (!(hours > 0)) return 0;
    return eveJs.programTotal(result, ecuTypeID) / hours;
  }

  // The best spots for one resource, best quote first.
  function spotsFor(planetID, resourceTypeID, ecuTypeID) {
    const key = `${planetID}:${resourceTypeID}`;
    if (spotsCache.has(key)) return spotsCache.get(key);
    const layer = eveJs.resourceLayer(planetID, resourceTypeID);
    const candidates = [];
    for (const hotspot of (layer && Array.isArray(layer.hotspots) ? layer.hotspots : [])) {
      const latitude = Number(hotspot.latitude);
      const longitude = Number(hotspot.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) continue;
      candidates.push({ latitude: clampLatitude(latitude), longitude: wrapLongitude(longitude), prior: Number(hotspot.amplitude) || 0 });
    }
    for (let i = 0; i < GRID_LAT; i += 1) {
      for (let j = 0; j < GRID_LON; j += 1) {
        candidates.push({ latitude: ((i + 0.5) * Math.PI) / GRID_LAT, longitude: (j * 2 * Math.PI) / GRID_LON, prior: 0 });
      }
    }
    for (const candidate of candidates) {
      const value = eveJs.resourceValueAt(planetID, resourceTypeID, candidate.latitude, candidate.longitude);
      candidate.score = value === null ? candidate.prior : value;
    }
    candidates.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const candidate of candidates) {
      if (picked.length >= SPOT_CANDIDATES) break;
      if (picked.some((spot) => sphericalDistance(spot, candidate) < MIN_SPOT_SEPARATION)) continue;
      picked.push(candidate);
    }
    const quoted = picked
      .map((spot) => ({ latitude: spot.latitude, longitude: spot.longitude, full: quote(planetID, resourceTypeID, spot, HEADS_PER_EXTRACTOR, ecuTypeID) }))
      .sort((a, b) => b.full - a.full);
    spotsCache.set(key, quoted);
    return quoted;
  }

  // Units per hour of extractor `index` (best spot first) with `heads` heads.
  function extractorPerHour(planetID, resourceTypeID, index, heads, ecuTypeID) {
    const spots = spotsFor(planetID, resourceTypeID, ecuTypeID);
    const spot = spots[index];
    if (!spot) return 0;
    if (heads === HEADS_PER_EXTRACTOR) return spot.full;
    const key = `${planetID}:${resourceTypeID}:${index}:${heads}`;
    if (!outputCache.has(key)) outputCache.set(key, quote(planetID, resourceTypeID, spot, heads, ecuTypeID));
    return outputCache.get(key);
  }

  // The production chain for `product` on this planet type: which pin makes
  // each schematic, and what the chain consumes at its leaves.
  function buildChain(product, kind, pins, resources) {
    const factoryPins = [pins.basic, pins.advanced, pins.highTech].filter(Boolean);
    const nodes = new Map(); // typeID -> { schematic, pinTypeID, outQty, cycleHours }
    let failure = null;
    const top = eveJs.schematicFor(product);
    function visit(typeID, depth) {
      if (failure || nodes.has(typeID)) return;
      const tier = eveJs.commodityTier(typeID);
      const leaf = kind === "extraction" ? tier === 0 : depth > 0;
      if (leaf) {
        if (kind === "extraction" && !resources.includes(typeID)) failure = "PI_NOT_ON_PLANET";
        return;
      }
      if (tier === 0) {
        failure = "PI_NOT_ON_PLANET";
        return;
      }
      const schematic = depth === 0 ? top : eveJs.schematicFor(typeID);
      if (!schematic) {
        failure = "PI_NOT_PI_GOOD";
        return;
      }
      const pinTypeID = (schematic.pinTypeIDs || []).map((id) => toInt(id, 0)).find((id) => factoryPins.includes(id)) || 0;
      if (!pinTypeID) {
        failure = "PI_NO_FACTORY";
        return;
      }
      const output = (schematic.outputs || []).find((entry) => toInt(entry.typeID, 0) === typeID);
      const outQty = toInt(output && output.quantity, 0);
      const cycleHours = (Number(schematic.cycleTime) || 0) / 3600;
      if (outQty <= 0 || !(cycleHours > 0)) {
        failure = "PI_NOT_PI_GOOD";
        return;
      }
      const inputs = (schematic.inputs || []).map((entry) => ({ typeID: toInt(entry.typeID, 0), quantity: toInt(entry.quantity, 0) }))
        .filter((entry) => entry.typeID > 0 && entry.quantity > 0);
      nodes.set(typeID, { pinTypeID, outQty, cycleHours, inputs });
      for (const input of inputs) visit(input.typeID, depth + 1);
    }
    visit(product, 0);
    if (failure) return { failure };
    // For y units/h of the product: factories per pin type and units/h at the leaves.
    function needs(y) {
      const factories = {};
      const leaves = {};
      function need(typeID, rate) {
        const node = nodes.get(typeID);
        if (!node) {
          leaves[typeID] = (leaves[typeID] || 0) + rate;
          return;
        }
        const cyclesPerHour = rate / node.outQty;
        const count = Math.ceil(cyclesPerHour * node.cycleHours - 1e-9);
        factories[node.pinTypeID] = (factories[node.pinTypeID] || 0) + count;
        for (const input of node.inputs) need(input.typeID, cyclesPerHour * input.quantity);
      }
      if (y > 0) need(product, y);
      return { factories, leaves };
    }
    const unit = needs(1).leaves; // leaf units per product unit
    return { needs, unit, nodeCount: nodes.size, top: nodes.get(product) || null };
  }

  function factoryUsage(factories) {
    const total = { cpu: 0, power: 0 };
    for (const [pinTypeID, count] of Object.entries(factories)) addUsage(total, eveJs.pinUsage(Number(pinTypeID)), count);
    return total;
  }

  function fits(usage, budget) {
    return usage.cpu <= budget.cpu && usage.power <= budget.power;
  }

  // Most product per hour with `room` left for factories, at most `cap`.
  function bestOutput(chain, room, cap) {
    if (!(cap > 0)) return 0;
    if (chain.nodeCount === 0) return cap;
    if (fits(factoryUsage(chain.needs(cap).factories), room)) return cap;
    let low = 0;
    let high = cap;
    for (let step = 0; step < SEARCH_STEPS; step += 1) {
      const mid = (low + high) / 2;
      if (fits(factoryUsage(chain.needs(mid).factories), room)) low = mid;
      else high = mid;
    }
    return low;
  }

  function compute({ planetID, product, ccLevel, kind }) {
    const empty = (reason, extra = {}) => ({
      planetID, planetTypeID: 0, product, tier: null, kind, ccLevel, perHour: 0, perWeek: 0,
      extractors: [], factories: {}, resourcesPerHour: {}, inputsPerHour: {},
      cpu: { used: 0, budget: 0 }, power: { used: 0, budget: 0 }, pins: { command: 0, ecu: 0, launchpad: 0 },
      storageM3: 0, unitM3: 0, constructionCost: 0, reason, ...extra,
    });
    const meta = eveJs.planetMeta(planetID);
    if (!meta) return empty("PI_UNKNOWN_PLANET");
    const center = eveJs.commandCenter(ccLevel);
    if (!center) return empty("PI_BAD_CC_LEVEL", { planetTypeID: meta.typeID });
    const tier = eveJs.commodityTier(product);
    if (tier === null || tier < 0 || tier > 4) return empty("PI_NOT_PI_GOOD", { planetTypeID: meta.typeID });
    const resolvedKind = kind || (tier <= 2 ? "extraction" : "factory");
    if (resolvedKind === "factory" && tier === 0) return empty("PI_NOT_PI_GOOD", { planetTypeID: meta.typeID, tier, kind: resolvedKind });
    const pins = eveJs.pinTypesFor(meta.typeID) || {};
    const base = { planetTypeID: meta.typeID, tier, kind: resolvedKind, pins: { command: pins.command || 0, ecu: pins.ecu || 0, launchpad: pins.launchpad || 0 } };
    const budget = {
      cpu: Math.floor(center.cpuOutput * (1 - LINK_RESERVE)),
      power: Math.floor(center.powerOutput * (1 - LINK_RESERVE)),
    };
    const resources = eveJs.resourceTypesOf(meta.typeID);
    if (resolvedKind === "extraction" && (!pins.ecu)) return empty("PI_NO_FACTORY", base);
    const chain = buildChain(product, resolvedKind, pins, resources);
    if (chain.failure) return empty(chain.failure, base);

    const fixed = addUsage({ cpu: 0, power: 0 }, pins.launchpad ? eveJs.pinUsage(pins.launchpad) : { cpu: 0, power: 0 });
    const ecuTypeID = ecuOf(pins);
    const ecuUsage = eveJs.pinUsage(ecuTypeID);
    const perHead = eveJs.headUsage(ecuTypeID);

    let best = null;
    const consider = (candidate) => {
      if (!best || candidate.perHour > best.perHour + 1e-9
        || (Math.abs(candidate.perHour - best.perHour) <= 1e-9 && candidate.used.cpu + candidate.used.power < best.used.cpu + best.used.power)) {
        best = candidate;
      }
    };
    const finish = (perHour, extractors, used0) => {
      const needs = chain.needs(perHour);
      const used = addUsage({ ...used0 }, factoryUsage(needs.factories));
      return { perHour, extractors, factories: needs.factories, leaves: needs.leaves, used };
    };

    if (resolvedKind === "factory") {
      if (!fits(fixed, budget)) return empty("PI_CC_TOO_SMALL", base);
      // Only the top schematic runs here (its inputs are imported): as many
      // of its factories as fit, each at the schematic rate.
      const room = { cpu: budget.cpu - fixed.cpu, power: budget.power - fixed.power };
      const usage = eveJs.pinUsage(chain.top.pinTypeID);
      const byCpu = usage.cpu > 0 ? Math.floor(room.cpu / usage.cpu) : Infinity;
      const byPower = usage.power > 0 ? Math.floor(room.power / usage.power) : Infinity;
      const count = Math.min(byCpu, byPower);
      if (!Number.isFinite(count) || count <= 0) return empty("PI_CC_TOO_SMALL", base);
      consider(finish((count * chain.top.outQty) / chain.top.cycleHours, [], fixed));
    } else {
      const leafTypes = Object.keys(chain.unit).map(Number);
      // Extractor options per resource: n extractors, the last with h heads.
      const optionsFor = (resourceTypeID) => {
        const options = [];
        for (let n = 1; n <= MAX_EXTRACTORS_PER_RESOURCE; n += 1) {
          for (let heads = 1; heads <= HEADS_PER_EXTRACTOR; heads += 1) {
            const usage = addUsage(addUsage({ cpu: 0, power: 0 }, ecuUsage, n), perHead, (n - 1) * HEADS_PER_EXTRACTOR + heads);
            if (!fits(addUsage({ ...usage }, fixed), budget)) continue;
            options.push({ resourceTypeID, n, heads, usage });
          }
        }
        return options;
      };
      const perResource = leafTypes.map(optionsFor);
      if (perResource.some((options) => options.length === 0)) return empty("PI_CC_TOO_SMALL", base);
      const supplyOf = (option) => {
        let total = 0;
        const list = [];
        for (let index = 0; index < option.n; index += 1) {
          const heads = index === option.n - 1 ? option.heads : HEADS_PER_EXTRACTOR;
          const perHour = extractorPerHour(planetID, option.resourceTypeID, index, heads, ecuTypeID);
          total += perHour;
          list.push({ resourceTypeID: option.resourceTypeID, heads, perHour: round3(perHour) });
        }
        return { total, list };
      };
      const walk = (index, chosen) => {
        if (index === perResource.length) {
          const used = { ...fixed };
          for (const option of chosen) addUsage(used, option.usage);
          if (!fits(used, budget)) return;
          let cap = Infinity;
          const extractors = [];
          for (const option of chosen) {
            const supply = supplyOf(option);
            extractors.push(...supply.list);
            cap = Math.min(cap, supply.total / chain.unit[option.resourceTypeID]);
          }
          const room = { cpu: budget.cpu - used.cpu, power: budget.power - used.power };
          consider(finish(bestOutput(chain, room, cap), extractors, used));
          return;
        }
        for (const option of perResource[index]) walk(index + 1, [...chosen, option]);
      };
      walk(0, []);
    }

    if (!best || !(best.perHour > 0)) return empty("PI_CC_TOO_SMALL", base);
    const perHour = round3(best.perHour);
    const resourcesPerHour = {};
    const inputsPerHour = {};
    for (const [typeID, quantity] of Object.entries(best.leaves)) {
      (resolvedKind === "factory" ? inputsPerHour : resourcesPerHour)[typeID] = round3(quantity);
    }
    let constructionCost = eveJs.upgradeCost(ccLevel);
    if (pins.launchpad) constructionCost += eveJs.basePrice(pins.launchpad);
    constructionCost += best.extractors.length * eveJs.basePrice(ecuTypeID);
    for (const [pinTypeID, count] of Object.entries(best.factories)) constructionCost += count * eveJs.basePrice(Number(pinTypeID));
    return {
      planetID,
      product,
      ccLevel,
      ...base,
      perHour,
      perWeek: Math.floor(perHour * PROGRAM_HOURS),
      extractors: best.extractors,
      factories: best.factories,
      resourcesPerHour,
      inputsPerHour,
      cpu: { used: best.used.cpu, budget: budget.cpu },
      power: { used: best.used.power, budget: budget.power },
      storageM3: capacityOf(pins.command) + capacityOf(pins.launchpad),
      unitM3: typeof eveJs.commodityVolume === "function" ? eveJs.commodityVolume(product) : 0,
      constructionCost: Math.round(constructionCost),
      reason: null,
    };
  }

  function rateFor({ planetID, product, ccLevel = 0, kind = null } = {}) {
    const request = { planetID: toInt(planetID, 0), product: toInt(product, 0), ccLevel: toInt(ccLevel, -1), kind: kind === "extraction" || kind === "factory" ? kind : null };
    const key = `${request.planetID}:${request.product}:${request.ccLevel}:${request.kind || ""}`;
    if (cache.has(key)) return cache.get(key);
    const work = () => compute(request);
    const rate = Object.freeze(typeof eveJs.withPlanetRead === "function" ? eveJs.withPlanetRead(work) : work());
    // An unknown planet may only mean the celestials are not loaded yet.
    if (rate.reason !== "PI_UNKNOWN_PLANET") cache.set(key, rate);
    return rate;
  }

  return Object.freeze({ rateFor });
}

module.exports = {
  createPiRates,
  headLayout,
  sphericalDistance,
  HEADS_PER_EXTRACTOR,
  HEAD_RADIUS,
  HEAD_SPACING,
  LINK_RESERVE,
  PROGRAM_HOURS,
};
