#!/usr/bin/env node
"use strict";

// Fresh-world baseline for the Phase 1 rules: start stock by station and the price each stocked
// station would list. Catalog only: no runtime, pulse, database or network call.
// Usage: node tools/faction-markets/localBaseline.js [--json file] [--markdown file] [--seed-stations]
// --seed-stations measures the b23 O1 new-world rule (up to five seed stations per region, no
// null-sec) and adds its per-region picks to the JSON as `seedStations`.
// The pure buildLocalBaseline() takes its catalog, planner and pricer as arguments.

const fs = require("node:fs");
const path = require("node:path");

const TODAY_START_VALUE_ISK = 490_570_240; // Phase 0 baseline: 8 minerals at 37 hubs, at anchor
const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;
const quantile = (sorted, fraction) => sorted.length ? sorted[Math.floor(fraction * (sorted.length - 1))] : null;

// One configuration's numbers: what opens, what it lists for, and how far apart the prices sit.
function measure({ catalog, plan, pricer }) {
  const byItem = new Map();
  let totalValue = 0;
  const holders = new Set();
  const roleCounts = {};
  for (const row of plan.rows) {
    holders.add(row.station.stationID);
    totalValue += row.quantity * row.good.priceAnchor;
    const parts = pricer.parts(row.good, row.station, row.quantity);
    if (!byItem.has(row.good.typeID)) byItem.set(row.good.typeID, { good: row.good, rows: [] });
    byItem.get(row.good.typeID).rows.push({ stationID: row.station.stationID, name: row.station.name, quantity: row.quantity,
      ratio: parts.price / row.good.priceAnchor, parts });
  }
  for (const role of plan.roleByStation.values()) roleCounts[role] = (roleCounts[role] || 0) + 1;
  const items = [...byItem.values()].map(({ good, rows }) => {
    const ratios = rows.map((row) => row.ratio).sort((a, b) => a - b);
    const units = rows.reduce((sum, row) => sum + row.quantity, 0);
    const busiest = rows.reduce((best, row) => (row.quantity > best.quantity ? row : best), rows[0]);
    const [min, p10, median, p90, max] = [0, 0.1, 0.5, 0.9, 1].map((f) => quantile(ratios, f));
    return { typeID: good.typeID, name: good.name, anchorPrice: good.priceAnchor, stationsHoldingStock: rows.length, startUnits: units,
      priceVsReference: { min: round(min), p10: round(p10), median: round(median), p90: round(p90), max: round(max) },
      bulkGap: round(p90 / p10 - 1), medianOverCheapest: round(median / min - 1), maxOverMin: round(max / min - 1),
      busiestStation: { stationID: busiest.stationID, name: busiest.name, share: round(busiest.quantity / units) } };
  }).sort((a, b) => a.typeID - b.typeID);
  return { stationsWithStock: holders.size, roleCounts, startValueISK: Math.round(totalValue),
    startValueVsToday: round(totalValue / TODAY_START_VALUE_ISK), items,
    busiestShareMax: round(Math.max(0, ...items.map((item) => item.busiestStation.share))) };
}

function buildLocalBaseline(catalog, { planStartStock, createPricer, fractions, params, sweeps = [], seedPlan = null }) {
  const run = (overrides = {}) => {
    const plan = planStartStock({ catalog, fractions: overrides.fractions || fractions, seedPlan });
    const pricer = createPricer(catalog, overrides.params || params);
    return measure({ catalog, plan, pricer });
  };
  const chosen = run();
  const tuning = sweeps.map((sweep) => {
    const result = run(sweep.overrides);
    const medianRatios = result.items.map((item) => item.priceVsReference.median).sort((a, b) => a - b);
    const bulk = result.items.map((item) => item.bulkGap).sort((a, b) => a - b);
    return { label: sweep.label, overrides: sweep.overrides, startValueISK: result.startValueISK, startValueVsToday: result.startValueVsToday,
      stationsWithStock: result.stationsWithStock, cheapestVsReference: round(Math.min(...result.items.map((i) => i.priceVsReference.min))),
      medianVsReference: quantile(medianRatios, 0.5), bulkGapMedian: quantile(bulk, 0.5), busiestShareMax: result.busiestShareMax };
  });
  return { schemaVersion: 1, scope: "catalog only; minerals; Phase 1 start stock and local price rule",
    todayStartValueISK: TODAY_START_VALUE_ISK, economyStations: (catalog.STATIONS || []).length, ...chosen, tuning,
    ...(seedPlan ? { seedStations: { revision: seedPlan.revision, stations: seedPlan.stationIDs.size, regions: seedPlan.regions } } : {}) };
}

const pct = (value) => `${(value * 100).toFixed(1)}%`;
function renderMarkdown(result, today = null) {
  const lines = ["# Phase 1 fresh-world baseline (switch ON) — 24 October 2026", "",
    "Scope: catalog only (minerals). No world, market database or imported order was opened.", "",
    `${result.economyStations} economy stations; ${result.stationsWithStock} open with mineral stock (today: 37 regional hubs). Roles: ${Object.entries(result.roleCounts).map(([role, n]) => `${role} ${n}`).join(", ")}.`, "",
    `Start stock at anchor value: ${result.startValueISK.toLocaleString("en-US")} ISK = ${pct(result.startValueVsToday)} of today's ${result.todayStartValueISK.toLocaleString("en-US")} ISK. Busiest station share of any item: ${pct(result.busiestShareMax)} (target at most 35%).`, "",
    "Prices are relative to the reference (priceAnchor = 1.00) at each station's opening stock.", "",
    "| Item | Stations | Start units | min | p10 | median | p90 | max | p90/p10 gap | Busiest share |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |"];
  for (const item of result.items) {
    const p = item.priceVsReference;
    lines.push(`| ${item.name} (${item.typeID}) | ${item.stationsHoldingStock} | ${item.startUnits} | ${p.min.toFixed(3)} | ${p.p10.toFixed(3)} | ${p.median.toFixed(3)} | ${p.p90.toFixed(3)} | ${p.max.toFixed(3)} | ${pct(item.bulkGap)} | ${item.busiestStation.name}: ${pct(item.busiestStation.share)} |`);
  }
  if (result.tuning.length) {
    lines.push("", "## Tuning table", "", "| Setting | Start value (vs today) | Stations | Cheapest vs reference | Median vs reference | Typical gap (p90/p10) | Busiest share |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |");
    for (const row of result.tuning) lines.push(`| ${row.label} | ${(row.startValueISK / 1e6).toFixed(0)}M (${pct(row.startValueVsToday)}) | ${row.stationsWithStock} | ${row.cheapestVsReference.toFixed(3)} | ${row.medianVsReference.toFixed(3)} | ${pct(row.bulkGapMedian)} | ${pct(row.busiestShareMax)} |`);
  }
  if (today) lines.push("", "## Switch OFF (today)", "", today, "");
  return lines.join("\n");
}

function main(args) {
  const outputs = {};
  const withSeedStations = args.includes("--seed-stations");
  args = args.filter((arg) => arg !== "--seed-stations");
  for (let i = 0; i < args.length; i += 2) {
    if (!["--json", "--markdown"].includes(args[i]) || !args[i + 1]) throw Error("Usage: localBaseline.js [--json file] [--markdown file] [--seed-stations]");
    outputs[args[i]] = path.resolve(args[i + 1]);
  }
  const root = path.join(__dirname, "../../server/src");
  const catalog = require(path.join(root, "space/npc/ambientTraffic/livingEconomyCatalog"));
  const stock = require(path.join(root, "_secondary/factionMarkets/localStartStock"));
  const pricing = require(path.join(root, "_secondary/factionMarkets/localPricing"));
  const { createDefaultLocalPricer } = require(path.join(root, "space/npc/ambientTraffic/livingEconomyLocalPricer"));
  const withFreight = (freightPerJump) => ({ ...pricing.DEFAULT_PARAMS, freightPerJump });
  const f = stock.START_FRACTIONS;
  const sweeps = [
    { label: "chosen (shipped defaults)", overrides: {} },
    { label: "freight 0.5%/jump", overrides: { params: withFreight(0.005) } },
    { label: "freight 1.0%/jump", overrides: { params: withFreight(0.01) } },
    { label: "freight 2.0%/jump", overrides: { params: withFreight(0.02) } },
    { label: "reserves 0.35, factories 0.01", overrides: { fractions: { ...f, mineralReserve: 0.35 } } },
    { label: "reserves 0.10, factories 0.01", overrides: { fractions: { ...f, mineralReserve: 0.10 } } },
    { label: "factories 0.03", overrides: { fractions: { ...f, factory: 0.03 } } },
    { label: "factories 0.005", overrides: { fractions: { ...f, factory: 0.005 } } },
    { label: "hubs 0.15", overrides: { fractions: { ...f, hub: 0.15 } } },
    { label: "suppliers 0.4", overrides: { fractions: { ...f, supplier: 0.4 } } },
    { label: "today's rule: hubs 0.8 only", overrides: { fractions: { supplier: 0, mineralReserve: 0, border: 0, factory: 0, hub: 0.8 } } },
  ];
  let seedPlan = null;
  if (withSeedStations) {
    const counts = new Map();
    for (const row of require(path.join(root, "space/worldData")).getStations()) {
      counts.set(Number(row.solarSystemID), (counts.get(Number(row.solarSystemID)) || 0) + 1);
    }
    const topology = require(path.join(root, "services/market/marketTopology"));
    seedPlan = require(path.join(root, "_secondary/factionMarkets/seedStations")).planSeedStations({
      stations: catalog.STATIONS, classify: require(path.join(root, "space/securityBands")).classifySecurityStatus,
      stationCountOf: (systemID) => counts.get(systemID) || 0,
      gateCountOf: (systemID) => topology.getNeighborSystemIDs(systemID).size });
  }
  const result = buildLocalBaseline(catalog, { planStartStock: stock.planStartStock, createPricer: createDefaultLocalPricer,
    fractions: f, params: pricing.DEFAULT_PARAMS, sweeps, seedPlan });
  for (const [option, file] of Object.entries(outputs)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, option === "--json" ? `${JSON.stringify(result, null, 2)}\n` : renderMarkdown(result));
  }
  if (!outputs["--json"]) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

module.exports = { buildLocalBaseline, measure, renderMarkdown, TODAY_START_VALUE_ISK };
