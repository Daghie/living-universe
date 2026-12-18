#!/usr/bin/env node
"use strict";

// Deterministic catalog seed baseline, not a market database or imported TQ seed.
// Usage: node tools/faction-markets/baseline.js [--json file] [--markdown file]
// With no paths, writes JSON to stdout. Importing this module loads no catalog.
// Uses only catalog.GOODS: raw procurement targets are not catalog opening stock.
// No runtime startup, pulse, daemon, database or network call is made.

const fs = require("node:fs");
const path = require("node:path");

const JITA_STATION_ID = 60003760;
const number = value => Number.isFinite(Number(value)) ? Number(value) : 0;
const money = value => Math.round(value * 100) / 100;
const share = (part, total) => total > 0 ? part / total : null;

// livingEconomyRuntime.computePrice, including the inspector's cent rounding.
// The focused test compares this against that runtime seam (no pulse/startup).
function stockPrice(anchor, target, quantity) {
  const stockRatio = Math.max(0, number(quantity) / Math.max(1, target));
  const multiplier = Math.max(0.8, Math.min(1.6, 1 + ((1 - stockRatio) * 0.35)));
  return Math.max(0.01, money(anchor * multiplier));
}

function buildBaseline(catalog, { topItems = 30 } = {}) {
  const stations = [...(catalog.STATIONS || [])].sort((a, b) => a.stationID - b.stationID);
  const goods = [...(catalog.GOODS || [])].sort((a, b) => a.typeID - b.typeID);
  const stationByID = new Map(stations.map(station => [station.stationID, station]));
  const seededValues = new Map();
  let totalCents = 0, hubCents = 0, jitaCents = 0;
  const items = goods.map(good => {
    let quantity = 0, hubs = 0, jita = 0, holding = 0, targetValue = 0;
    let min = Infinity, max = -Infinity, busiest = null;
    let demandMin = Infinity, demandMax = -Infinity, productionMin = Infinity, productionMax = -Infinity;
    for (const station of stations) {
      const target = Math.max(0, number(catalog.getTargetQuantity(station, good)));
      const initial = Math.max(0, number(catalog.getInitialQuantity(station, good)));
      const demand = Math.max(0, number(station.demand?.[good.category]));
      const production = Math.max(0, number(station.production?.[good.category]));
      demandMin = Math.min(demandMin, demand); demandMax = Math.max(demandMax, demand);
      productionMin = Math.min(productionMin, production); productionMax = Math.max(productionMax, production);
      targetValue += Math.round(target * good.priceAnchor * 100);
      if (!initial) continue;
      holding++;
      quantity += initial;
      const cents = Math.round(initial * good.priceAnchor * 100);
      totalCents += cents;
      seededValues.set(station.stationID, (seededValues.get(station.stationID) || 0) + cents);
      if (station.hubTier === "regional") { hubs += initial; hubCents += cents; }
      if (station.stationID === JITA_STATION_ID) { jita += initial; jitaCents += cents; }
      const listed = stockPrice(good.priceAnchor, target, initial);
      min = Math.min(min, listed); max = Math.max(max, listed);
      if (!busiest || initial > busiest.quantity) busiest = {
        stationID: station.stationID, name: station.name, quantity: initial,
      };
    }
    return { typeID: good.typeID, name: good.name, category: good.category,
      anchorPrice: good.priceAnchor, stationsHoldingStock: holding, startQuantity: quantity,
      startAnchorValueISK: money(quantity * good.priceAnchor), targetedValueISK: targetValue / 100,
      listedPrice: { min: holding ? min : null, max: holding ? max : null,
        spreadRatio: holding ? max / min : null },
      busiestStation: busiest ? { ...busiest, share: share(busiest.quantity, quantity) } : null,
      regionalHubShare: share(hubs, quantity), jitaShare: share(jita, quantity),
      demandMultiplier: { min: stations.length ? demandMin : null, max: stations.length ? demandMax : null },
      productionMultiplier: { min: stations.length ? productionMin : null, max: stations.length ? productionMax : null } };
  });
  items.sort((a, b) => b.startAnchorValueISK - a.startAnchorValueISK ||
    b.targetedValueISK - a.targetedValueISK || a.typeID - b.typeID);
  const routes = [...(catalog.FREIGHT_ROUTES || [])].map(route => ({
    routeID: route.routeID, routeClass: route.routeClass, riskBand: route.riskBand,
    endpoints: route.endpointStationIDs.map(stationID => ({ stationID,
      name: stationByID.get(stationID)?.name || `Station ${stationID}` })),
    touchesJita: route.endpointStationIDs.includes(JITA_STATION_ID),
  })).sort((a, b) => a.routeID.localeCompare(b.routeID, "en"));
  const stationRows = stations.map(station => ({ stationID: station.stationID, name: station.name,
    regionID: station.regionID || 0, regionName: station.regionName || "", hubTier: station.hubTier || "",
    security: number(station.security), factionID: number(station.factionID), seedBaseStock: station.seedBaseStock === true,
    demand: { ...station.demand }, production: { ...station.production },
    seedAnchorValueISK: (seededValues.get(station.stationID) || 0) / 100 }));
  const busiest = [...seededValues].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0];
  return { schemaVersion: 1, scope: "catalog seed only; excludes imported market orders and faction genesis stock",
    ranking: "start anchor value, then targeted anchor value, then typeID",
    priceRule: "anchor * clamp(1 + (1 - quantity / max(1,target)) * 0.35, 0.8, 1.6), rounded to cents",
    summary: { economyStations: stations.length, itemsConsidered: goods.length,
      regionalHubs: stationRows.filter(station => station.hubTier === "regional").length,
      stationsWithSeededStock: seededValues.size, seededItems: items.filter(item => item.startQuantity > 0).length,
      seedAnchorValueISK: totalCents / 100, regionalHubValueShare: share(hubCents, totalCents),
      jitaValueShare: share(jitaCents, totalCents), busiestStation: busiest ? {
        stationID: busiest[0], name: stationByID.get(busiest[0]).name, share: share(busiest[1], totalCents) } : null,
      freightRoutes: routes.length, freightRoutesTouchingJita: routes.filter(route => route.touchesJita).length },
    items: items.slice(0, Math.max(0, Math.min(200, Math.trunc(number(topItems))))),
    regionalHubs: stationRows.filter(station => station.hubTier === "regional"), stations: stationRows, routes };
}

const percentage = value => value === null ? "—" : `${(value * 100).toFixed(2)}%`;
const cell = value => String(value).replace(/\|/g, "\\|").replace(/[\r\n]/g, " ");
function renderMarkdown(result) {
  const summary = result.summary;
  const lines = ["# Fresh-world price baseline — 24 October 2026", "",
    "Scope: catalog seed only. No world or market database was opened; imported Tranquility orders and faction genesis stock are excluded.", "",
    `${summary.economyStations} economy stations; ${summary.regionalHubs} regional hubs; ${summary.stationsWithSeededStock} stations with catalog starting stock; ${summary.seededItems} seeded items.`, "",
    `Starting stock at regional hubs: ${percentage(summary.regionalHubValueShare)} by anchor value. Jita: ${percentage(summary.jitaValueShare)}.`, "",
    `Authored freight routes: ${summary.freightRoutes}; touching Jita: ${summary.freightRoutesTouchingJita}. These are legacy public routes, not faction logistics plans.`, "",
    "Prices below exist only where stock is seeded. Unstocked goods have no listing or spread. Shares within each item use units; the overall shares above use anchor value.", "",
    "Top items by starting anchor value, then targeted anchor value:", "",
    "| Item | Stations holding | Start units | Listed price min–max ISK | Max/min | Busiest station share | Regional hubs | Jita |",
    "| --- | ---: | ---: | --- | ---: | --- | ---: | ---: |"];
  for (const item of result.items) lines.push(`| ${cell(item.name)} (${item.typeID}) | ${item.stationsHoldingStock} | ${item.startQuantity} | ${item.listedPrice.min === null ? "no stock" : `${item.listedPrice.min}–${item.listedPrice.max}`} | ${item.listedPrice.spreadRatio === null ? "—" : item.listedPrice.spreadRatio.toFixed(6)} | ${item.busiestStation ? `${cell(item.busiestStation.name)}: ${percentage(item.busiestStation.share)}` : "—"} | ${percentage(item.regionalHubShare)} | ${percentage(item.jitaShare)} |`);
  lines.push("", "## Authored freight routes", "", "| Route | Endpoints | Touches Jita |", "| --- | --- | --- |");
  for (const route of result.routes) lines.push(`| ${cell(route.routeID)} | ${route.endpoints.map(row => cell(row.name)).join(" → ")} | ${route.touchesJita ? "yes" : "no"} |`);
  lines.push("", "The JSON also records every catalog station's demand/production multipliers, hub tier and starting anchor value. This describes the current catalog, not the later owner-approved small local seed policy.", "");
  return lines.join("\n");
}

function main(args) {
  const outputs = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!["--json", "--markdown"].includes(args[i]) || !args[i + 1]) {
      throw Error("Usage: baseline.js [--json file] [--markdown file]");
    }
    outputs[args[i]] = path.resolve(args[i + 1]);
  }
  const catalog = require("../../server/src/space/npc/ambientTraffic/livingEconomyCatalog");
  const result = buildBaseline(catalog);
  for (const [option, file] of Object.entries(outputs)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, option === "--json" ? `${JSON.stringify(result, null, 2)}\n` : renderMarkdown(result));
  }
  if (!outputs["--json"]) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.summary.economyStations) process.stderr.write("Catalog has no stations: static reference data is unavailable.\n");
  return result;
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

module.exports = { buildBaseline, stockPrice, renderMarkdown, main };
