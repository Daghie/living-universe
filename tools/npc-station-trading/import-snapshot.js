"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const crypto = require("node:crypto");

async function importSnapshot({ csv, archive, source, dataDir, output }) {
  const read = table => JSON.parse(fs.readFileSync(path.join(dataDir, table, "data.json"), "utf8"));
  const types = read("itemTypes"), blueprints = read("industryBlueprints"), stations = read("stations");
  const blueprint = blueprints.blueprintDefinitions.find(b => b.blueprintName === "Antimatter Charge S Blueprint");
  if (!blueprint) throw new Error("Missing real ammunition recipe");
  const manufacturing = blueprint.activities.manufacturing;
  const ids = new Set([blueprint.productTypeID, ...manufacturing.materials.map(m => m.typeID)]);
  const items = types.types.filter(t => ids.has(t.typeID)).map(t => ({ item: t.name, typeID: t.typeID, volume: t.volume }));
  const selected = stations.stations.filter(s => ["Jita IV - Moon 4 - Caldari Navy Assembly Plant", "Dodixie IX - Moon 20 - Federation Navy Assembly Plant"].includes(s.stationName || s.name));
  if (selected.length !== 2 || items.length !== ids.size) throw new Error("Missing station or item authority");
  const hubs = selected.map((s, i) => ({ station: String(s.stationID), name: s.stationName || s.name,
    systemID: s.solarSystemID, regionID: s.regionID, constellationID: s.constellationID, owner: String(90001 + i) }));
  const stationIDs = new Set(hubs.map(h => h.station));
  const rows = [], seen = new Set();
  let headers, scanned = 0;
  for await (const line of readline.createInterface({ input: fs.createReadStream(csv), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    if (!headers) { headers = line.split(","); continue; }
    scanned++;
    const columns = line.split(",");
    if (columns.length !== headers.length) throw new Error(`Malformed snapshot row ${scanned}`);
    const row = Object.fromEntries(headers.map((h, i) => [h, columns[i]]));
    if (!stationIDs.has(row.station_id) || !ids.has(Number(row.type_id))) continue;
    if (seen.has(row.order_id)) throw new Error(`Duplicate snapshot order ${row.order_id}`);
    seen.add(row.order_id);
    const quantity = Number(row.volume_remain), price = Number(row.price);
    if (!Number.isSafeInteger(quantity) || quantity < 0 || !Number.isFinite(price) || price <= 0) throw new Error("Invalid snapshot quantity or price");
    rows.push({ orderID: row.order_id, station: row.station_id, typeID: Number(row.type_id), bid: row.is_buy_order === "true",
      quantity, priceCents: Math.round(price * 100), capturedAt: row.http_last_modified });
  }
  for (const hub of hubs) for (const item of items) if (!rows.some(r => r.station === hub.station && r.typeID === item.typeID && !r.bid)) throw new Error(`Missing ask coverage: ${hub.name}, ${item.item}`);
  const metadata = JSON.parse(fs.readFileSync(source));
  const csvDigest = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(csv)) csvDigest.update(chunk);
  const digest = crypto.createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(archive)) { digest.update(chunk); bytes += chunk.length; }
  if (bytes !== metadata.size) throw new Error("Incomplete snapshot archive");
  const byID = new Map(items.map(t => [t.typeID, t.item]));
  const fixture = { provenance: { ...metadata, sha256: digest.digest("hex"), csvSha256: csvDigest.digest("hex"), scannedRows: scanned,
    coverage: "All rows in the pinned archive for the two named station hubs and the named recipe; no history sample",
    staticData: types.source, blueprintData: blueprints.source, historyAvailable: false },
    hubs, items, recipe: { item: blueprint.productName, blueprint: blueprint.blueprintName, quantity: manufacturing.products[0].quantity,
      inputs: Object.fromEntries(manufacturing.materials.map(m => [byID.get(m.typeID), m.quantity])) }, rows };
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(fixture, null, 2) + "\n");
  return { scanned, retained: rows.length, sha256: fixture.provenance.sha256 };
}

if (require.main === module) {
  const [csv, archive, source, dataDir, output] = process.argv.slice(2);
  if (!output) throw new Error("Usage: node import-snapshot.js <csv> <bz2> <source.json> <static-data-dir> <output.json>");
  importSnapshot({ csv, archive, source, dataDir, output }).then(console.log).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { importSnapshot };
