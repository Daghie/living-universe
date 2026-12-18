#!/usr/bin/env node
"use strict";

// Fills server/src/_secondary/factionMarkets/moonMaterialPrices.json from a
// pinned EVE Ref market-orders snapshot (#255 owner Q11: real snapshot prices
// as they are, no forced tier order).
//
//   node tools/faction-markets/import-moon-prices.js <orders.csv> <source.json> [--write]
//
// <orders.csv> is the decompressed snapshot. <source.json> records where it came
// from: { "url": ..., "capturedAt": ..., "sha256": <of the compressed archive> }.
// Materials are matched by name through the committed LU goods table, so no
// static data is needed. The price is the midpoint of the best bid and best ask
// at Jita IV - Moon 4 - Caldari Navy Assembly Plant; a material with only one
// side uses that side. Without --write it prints the table and changes nothing.

const fs = require("node:fs");
const path = require("node:path");

const STATION_ID = 60003760;
const ROOT = path.join(__dirname, "../..");
const TABLE = path.join(ROOT, "server/src/_secondary/factionMarkets/moonMaterialPrices.json");
const GOODS = path.join(ROOT, "server/src/space/npc/ambientTraffic/lowsecMiningGoods.json");

function parseCsvLine(line) {
  const cells = [];
  let cell = "", quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quoted) {
      if (char === "\"" && line[index + 1] === "\"") { cell += "\""; index++; }
      else if (char === "\"") quoted = false;
      else cell += char;
    } else if (char === "\"") quoted = true;
    else if (char === ",") { cells.push(cell); cell = ""; }
    else cell += char;
  }
  cells.push(cell);
  return cells;
}

// Best bid and ask per type at one station, from CSV text with a header row.
function bestQuotes(csvText, typeIDs, stationID = STATION_ID) {
  const lines = csvText.split(/\r?\n/).filter(Boolean);
  const header = parseCsvLine(lines.shift());
  const column = name => {
    const index = header.indexOf(name);
    if (index < 0) throw Error(`snapshot has no ${name} column`);
    return index;
  };
  const typeColumn = column("type_id"), priceColumn = column("price"), buyColumn = column("is_buy_order");
  const locationColumn = header.includes("location_id") ? column("location_id") : column("station_id");
  const quotes = new Map();
  for (const line of lines) {
    const cells = parseCsvLine(line);
    const typeID = Number(cells[typeColumn]);
    if (!typeIDs.has(typeID) || Number(cells[locationColumn]) !== stationID) continue;
    const price = Number(cells[priceColumn]);
    if (!(price > 0)) continue;
    const quote = quotes.get(typeID) || { bid: null, ask: null };
    if (/^(true|1)$/i.test(cells[buyColumn])) quote.bid = quote.bid === null ? price : Math.max(quote.bid, price);
    else quote.ask = quote.ask === null ? price : Math.min(quote.ask, price);
    quotes.set(typeID, quote);
  }
  return quotes;
}

function priceFrom(quote) {
  if (!quote) return null;
  const sides = [quote.bid, quote.ask].filter(value => value !== null);
  if (!sides.length) return null;
  return Math.round(sides.reduce((sum, value) => sum + value, 0) / sides.length * 100) / 100;
}

function buildTable({ csvText, source, table, goods }) {
  if (!source?.url || !source?.capturedAt || !/^[0-9a-f]{64}$/.test(String(source.sha256 || ""))) {
    throw Error("source.json needs url, capturedAt and the archive's sha256");
  }
  const typeByName = new Map(goods.filter(good => good.category === "moon_material").map(good => [good.name, good.typeID]));
  const quotes = bestQuotes(csvText, new Set(typeByName.values()));
  const materials = table.materials.map(row => {
    const quote = quotes.get(typeByName.get(row.name));
    return { ...row, priceISK: priceFrom(quote), bestBidISK: quote?.bid ?? null, bestAskISK: quote?.ask ?? null };
  });
  const missing = materials.filter(row => row.priceISK === null).map(row => row.name);
  return { source: { ...table.source, status: missing.length ? "incomplete" : "reviewed", url: source.url,
    capturedAt: source.capturedAt, sha256: source.sha256, stationID: STATION_ID, missing }, materials };
}

if (require.main === module) {
  const [csvPath, sourcePath, flag] = process.argv.slice(2);
  if (!csvPath || !sourcePath) {
    process.stderr.write("usage: node tools/faction-markets/import-moon-prices.js <orders.csv> <source.json> [--write]\n");
    process.exit(2);
  }
  const result = buildTable({ csvText: fs.readFileSync(csvPath, "utf8"), source: JSON.parse(fs.readFileSync(sourcePath, "utf8")),
    table: JSON.parse(fs.readFileSync(TABLE, "utf8")), goods: JSON.parse(fs.readFileSync(GOODS, "utf8")) });
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (flag === "--write") fs.writeFileSync(TABLE, text);
  process.stdout.write(text);
}

module.exports = { bestQuotes, priceFrom, buildTable, parseCsvLine };
