#!/usr/bin/env node
"use strict";

// Writes tools/phantom-bids/data/tqReference.json: per type, the lowest Jita sell and highest Jita buy
// price of the real TQ market snapshot (order book CSV, bz2). The phantom universe builder only ever
// uses it to CAP a price that looks too high; it never invents a price from it.
//
//   node tools/phantom-bids/extract-tq-reference.js --snapshot <market-orders-*.v3.csv.bz2> [--out <file>]
//
// Jita = solar system 30000142. Needs `bzcat` on the PATH. Deterministic: sorted keys, 2 decimals.

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const JITA_SYSTEM_ID = 30000142;
const DEFAULT_OUT = path.join(__dirname, "data/tqReference.json");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (["--snapshot", "--out"].includes(argv[i])) args[argv[i].slice(2)] = argv[++i];
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!args.snapshot) throw new Error("--snapshot <csv.bz2> is required");
  return args;
}

// CSV header: duration,is_buy_order,issued,location_id,min_volume,order_id,price,range,system_id,type_id,...
async function extract(snapshotPath) {
  const child = spawn("bzcat", [snapshotPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  let header = null;
  const sell = new Map();
  const buy = new Map();
  let orders = 0;
  for await (const line of lines) {
    if (!header) { header = line.split(","); continue; }
    const cells = line.split(",");
    orders += 1;
    const col = (name) => cells[header.indexOf(name)];
    if (Number(col("system_id")) !== JITA_SYSTEM_ID) continue;
    const typeID = Number(col("type_id"));
    const price = Number(col("price"));
    if (!(price > 0)) continue;
    if (col("is_buy_order") === "true") {
      if (!(buy.get(typeID) >= price)) buy.set(typeID, price);
    } else if (!(sell.get(typeID) <= price)) sell.set(typeID, price);
  }
  const typeIDs = [...new Set([...sell.keys(), ...buy.keys()])].sort((a, b) => a - b);
  const types = {};
  for (const typeID of typeIDs) {
    types[typeID] = { sell: sell.has(typeID) ? Math.round(sell.get(typeID) * 100) / 100 : null,
      buy: buy.has(typeID) ? Math.round(buy.get(typeID) * 100) / 100 : null };
  }
  return { orders, types };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { orders, types } = await extract(args.snapshot);
  const out = {
    _meta: { about: "Jita lowest sell / highest buy from a TQ order-book snapshot. Cap-only input of tools/phantom-bids/build-phantom-bid-universe.js.",
      snapshot: path.basename(args.snapshot), systemID: JITA_SYSTEM_ID, ordersRead: orders, types: Object.keys(types).length },
    types,
  };
  fs.writeFileSync(args.out || DEFAULT_OUT, `${JSON.stringify(out)}\n`);
  console.log(`${Object.keys(types).length} types from ${orders} orders`);
}

if (require.main === module) main().catch((error) => { console.error(error.message); process.exit(1); });
module.exports = { extract };
