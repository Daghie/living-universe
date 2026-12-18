#!/usr/bin/env node
"use strict";

// Adds NPC seed sell lines to a COPY of the LU Standard Market (internal-docs/standard-market/README.md),
// through the running market daemon's own RPC. It never opens a database file.
//
//   node tools/standard-market/add-seed-lines.js <lines.json> --port <daemon port> [--write]
//
// <lines.json> names items by name (resolved against the static itemTypes reference data,
// _local/gameStore/data/itemTypes), the stations, a quantity per item and a price factor on the
// item's SDE base price (see v2-citadel-cores.json). Without --write it reads the current lines
// (GetSeedStocks) and prints the plan; nothing changes.
//
// Rules, per (station, item):
// - no line yet          -> created (AdjustSeedStocks, allow_create + create_only)
// - a line with 0 units  -> filled to the quantity at the new price (an empty preset row)
// - a line with units    -> left alone: a sealed version's stock is never changed by this tool
// Every adjustment carries a fixed adjustment_id (sm-<version>:<station>:<type>), so a re-run
// changes nothing. The daemon must be on loopback (127.0.0.1) and the game server must be stopped. --port has no
// default, so the tool never reaches a daemon by accident. Two uses (owner decision 17 Nov 2026):
//   1. making the next Standard Market version: the scratch daemon on a COPY of the sealed file;
//   2. the owner's current world at an install: its own daemon, server stopped, after the install backup.

const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const ROOT = path.join(__dirname, "../..");
const ITEM_TYPES = path.join(ROOT, "_local/gameStore/data/itemTypes/data.json");

function readSpec(file) {
  const spec = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!spec.version || !Array.isArray(spec.stations) || !Array.isArray(spec.items)) {
    throw Error(`${file}: needs version, stations and items`);
  }
  if (!(Number(spec.priceFactor) > 0)) throw Error(`${file}: priceFactor must be a positive number`);
  if (spec.stations.length === 0) {
    throw Error(`${file}: no stations yet${spec.stationsSource ? ` (${spec.stationsSource})` : ""}`);
  }
  const ids = spec.stations.map(station => Number(station.stationID));
  if (ids.some(id => !(Number.isInteger(id) && id > 0)) || new Set(ids).size !== ids.length) {
    throw Error(`${file}: station IDs must be positive and unique`);
  }
  return spec;
}

// name -> { typeID, basePrice } from the static item table (any shape: list or keyed object).
function loadTypesByName(file = ITEM_TYPES) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const rows = [];
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") {
      if (value.typeID !== undefined && (value.name || value.typeName)) rows.push(value);
      else Object.values(value).forEach(walk);
    }
  };
  walk(data);
  const byName = new Map();
  for (const row of rows) {
    if (row.published === false) continue;
    byName.set(String(row.name || row.typeName), { typeID: Number(row.typeID), basePrice: Number(row.basePrice) });
  }
  return byName;
}

// The wanted lines, by station and type. Unknown names and items without a base price stop the run.
function resolveLines(spec, typesByName) {
  const lines = [];
  for (const item of spec.items) {
    const type = typesByName.get(item.name);
    if (!type) throw Error(`unknown item name: ${item.name}`);
    if (!(type.basePrice > 0)) throw Error(`${item.name} has no SDE base price`);
    const quantity = Math.trunc(Number(item.quantity));
    if (!(quantity > 0)) throw Error(`${item.name}: quantity must be a positive integer`);
    const price = Math.round(type.basePrice * Number(spec.priceFactor) * 100) / 100;
    for (const station of spec.stations) {
      lines.push({ stationID: Number(station.stationID), typeID: type.typeID, name: item.name, quantity, price });
    }
  }
  return lines;
}

const keyOf = (stationID, typeID) => `${stationID}:${typeID}`;

// Split the wanted lines by what the market holds now (GetSeedStocks rows).
function planLines(lines, existingRows, version) {
  const existing = new Map((existingRows || []).map(row => [keyOf(row.station_id, row.type_id), row]));
  const plan = { create: [], fill: [], keep: [] };
  for (const line of lines) {
    const row = existing.get(keyOf(line.stationID, line.typeID));
    const adjustment = {
      station_id: line.stationID, type_id: line.typeID, new_quantity: line.quantity, new_price: line.price,
      reason: `standard-market ${version}`, adjustment_id: `sm-${version}:${line.stationID}:${line.typeID}`,
    };
    if (!row) plan.create.push({ line, adjustment: { ...adjustment, allow_create: true, create_only: true } });
    else if (Number(row.quantity) === 0) plan.fill.push({ line, row, adjustment });
    else plan.keep.push({ line, row });
  }
  return plan;
}

// Newline-delimited JSON RPC, the market daemon's wire format ({id, method, params} -> {id, ok, result|error}).
function createRpcClient({ host = "127.0.0.1", port = 40111, timeoutMs = 15000 } = {}) {
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw Error(`refusing a non-loopback daemon: ${host}`);
  let socket = null, buffer = "", nextID = 1;
  const pending = new Map();
  function connect() {
    return new Promise((resolve, reject) => {
      socket = net.createConnection({ host, port }, resolve);
      socket.once("error", reject);
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const text = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!text) continue;
          const answer = JSON.parse(text);
          const waiter = pending.get(String(answer.id));
          if (!waiter) continue;
          pending.delete(String(answer.id));
          clearTimeout(waiter.timer);
          if (answer.ok === false) waiter.reject(Error(answer.error || "daemon refused the request"));
          else waiter.resolve(answer.result);
        }
      });
    });
  }
  return {
    async call(method, params) {
      if (!socket) await connect();
      const id = String(nextID++);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`${method} timed out`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        socket.write(JSON.stringify({ id, method, params }) + "\n");
      });
    },
    close() { if (socket) socket.end(); },
  };
}

// Read, plan and (with write) apply. Returns the plan and the daemon's answers.
async function run({ spec, typesByName, client, write = false, log = console.log }) {
  const lines = resolveLines(spec, typesByName);
  const keys = lines.map(line => ({ station_id: line.stationID, type_id: line.typeID }));
  const existing = await client.call("GetSeedStocks", { keys });
  const plan = planLines(lines, existing, spec.version);
  log(`[standard-market ${spec.version}] ${lines.length} line(s): create ${plan.create.length}, fill empty ${plan.fill.length}, ` +
    `keep (already stocked) ${plan.keep.length}`);
  for (const { line } of plan.create) log(`  create ${line.stationID} ${line.name} x${line.quantity} @ ${line.price}`);
  for (const { line } of plan.fill) log(`  fill   ${line.stationID} ${line.name} x${line.quantity} @ ${line.price} (empty row)`);
  for (const { line, row } of plan.keep) log(`  keep   ${line.stationID} ${line.name} (has ${row.quantity} @ ${row.price})`);
  if (!write) {
    log("  dry run: nothing written (add --write)");
    return { plan, applied: [] };
  }
  const adjustments = [...plan.create, ...plan.fill].map(entry => entry.adjustment);
  const applied = adjustments.length ? await client.call("AdjustSeedStocks", { adjustments }) : [];
  const after = await client.call("GetSeedStocks", { keys });
  const byKey = new Map((after || []).map(row => [keyOf(row.station_id, row.type_id), row]));
  // An empty row this version already filled once (players bought it out since; the owner's world at an install): the
  // daemon replays the fixed adjustment_id (applied: false) and the row stays empty. Kept, like a stocked line: a re-run
  // never refills (the 48 h NPC restock does). Only fills: a create the daemon did not apply still fails the check.
  const soldOut = plan.fill.filter(({ line }, index) => {
    const answer = (applied || [])[plan.create.length + index];
    return answer && answer.applied === false && Number(answer.station_id) === line.stationID && Number(answer.type_id) === line.typeID;
  });
  for (const { line } of soldOut) log(`  keep   ${line.stationID} ${line.name} (filled once by ${spec.version}, sold out since)`);
  const missing = [...plan.create, ...plan.fill].filter(entry => {
    if (soldOut.includes(entry)) return false;
    const row = byKey.get(keyOf(entry.line.stationID, entry.line.typeID));
    return !row || Number(row.quantity) !== entry.line.quantity;
  });
  log(`  written: ${applied.filter(row => row.applied).length} applied; check ${missing.length === 0 ? "OK" : `FAILED for ${missing.length}`}`);
  if (missing.length) throw Error(`${missing.length} line(s) not at the planned quantity after the write`);
  return { plan, applied, soldOut };
}

async function main(argv) {
  const file = argv.find(arg => !arg.startsWith("--"));
  if (!file) {
    console.error("usage: node tools/standard-market/add-seed-lines.js <lines.json> --port <daemon port> [--write]");
    return 2;
  }
  const portIndex = argv.indexOf("--port");
  const port = portIndex >= 0 ? Number(argv[portIndex + 1]) : NaN;
  if (!(Number.isInteger(port) && port > 0)) {
    console.error("--port <daemon port> is required (no default; server stopped; see the header)");
    return 2;
  }
  const client = createRpcClient({ port });
  try {
    await run({ spec: readSpec(file), typesByName: loadTypesByName(), client, write: argv.includes("--write") });
    return 0;
  } catch (error) {
    console.error(`[standard-market] ${error.message}`);
    return 1;
  } finally {
    client.close();
  }
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });

module.exports = { readSpec, loadTypesByName, resolveLines, planLines, createRpcClient, run };
