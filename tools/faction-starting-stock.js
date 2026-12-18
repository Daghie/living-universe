#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { buildCleanupManifest, applyReviewedCleanup } = require("../server/src/_secondary/factionMaterialCleanup");
const goods = require("../server/src/space/npc/ambientTraffic/factionProductionGoods.json");

function sha256(file) {
  const hash = crypto.createHash("sha256"), fd = fs.openSync(file, "r"), buffer = Buffer.alloc(1024 * 1024);
  try { let bytes; while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes)); }
  finally { fs.closeSync(fd); }
  return hash.digest("hex");
}

function readMarketAdjustments(marketPath) {
  const market = new DatabaseSync(marketPath, { readOnly: true });
  try {
    market.exec("PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA mmap_size=0");
    return market.prepare("SELECT * FROM seed_stock_adjustments ORDER BY adjustment_id").all();
  } finally { market.close(); }
}

function readSnapshot(gameStorePath, marketPath) {
  const world = new DatabaseSync(gameStorePath, { readOnly: true });
  try {
    world.exec("PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA mmap_size=0");
    const stock = {};
    for (const row of world.prepare("SELECT key,json FROM livingCorporationStock ORDER BY key").iterate()) {
      const parts = row.key.split("\u001f");
      if (parts.length > 2) throw Error("CLEANUP_STOCK_KEY_INVALID");
      const value = JSON.parse(row.json);
      if (parts.length === 1) {
        if (Object.hasOwn(stock, parts[0])) throw Error("CLEANUP_STOCK_GROUP_COLLISION");
        stock[parts[0]] = value;
      } else {
        const group = stock[parts[0]] ||= {};
        if (Object.hasOwn(group, parts[1])) throw Error("CLEANUP_STOCK_ROW_COLLISION");
        group[parts[1]] = value;
      }
    }
    const rows = group => Object.values(stock[group] || {});
    const balances = rows("factionBalancesByID");
    return { snapshot: {
      balances: balances.filter(row => Number(row.stationID) > 0),
      aggregateBalances: balances.filter(row => !(Number(row.stationID) > 0)),
      custody: rows("factionCustodyByID"), receipts: rows("factionReceiptsByID"),
      custodyRollup: rows("factionCustodyRollupByID"),
    }, marketAdjustments: readMarketAdjustments(marketPath) };
  } finally { world.close(); }
}

function writeManifest(file, manifest) {
  fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  const columns = ["factionID", "stationID", "typeID", "itemName", "category", "available", "provenanceBound", "proposedDebit", "exclusions", "sourceReceipts"];
  const cell = value => (typeof value === "object" ? JSON.stringify(value) : String(value ?? "")).replace(/[\t\r\n]/g, " ");
  fs.writeFileSync(file + ".tsv", columns.join("\t") + "\n" + manifest.rows.map(row => columns.map(name => cell(row[name])).join("\t")).join("\n") + "\n", { flag: "wx" });
}

function main(argv = process.argv.slice(2)) {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--enable-free-material-cleanup") args.enabled = true;
    else if (["--game-store", "--market", "--output", "--apply-reviewed"].includes(arg) && argv[index + 1] && !argv[index + 1].startsWith("--")) {
      if (args[arg]) throw Error(`Duplicate argument: ${arg}`);
      args[arg] = path.resolve(argv[++index]);
    } else throw Error(`Unknown or incomplete argument: ${arg}`);
  }
  // Default OFF, including when somebody supplies a reviewed file by itself.
  if (args["--apply-reviewed"] && args.enabled !== true) throw Error("FACTION_MATERIAL_CLEANUP_DISABLED");
  if (args.enabled && !args["--apply-reviewed"]) throw Error("CLEANUP_REVIEWED_MANIFEST_REQUIRED");
  if (!args["--game-store"] || !args["--market"] || !args["--output"]) {
    throw Error("Use --game-store <copy/gamestore.sqlite> --market <copy/market.sqlite> --output <new-manifest.json>");
  }
  if (args["--output"] === args["--game-store"] || args["--output"] === args["--market"]) throw Error("CLEANUP_OUTPUT_IS_DATABASE");
  if (fs.existsSync(args["--output"]) || (!args["--apply-reviewed"] && fs.existsSync(args["--output"] + ".tsv"))) {
    throw Error("CLEANUP_OUTPUT_ALREADY_EXISTS");
  }
  if (!args["--apply-reviewed"]) {
    const current = buildCleanupManifest({ ...readSnapshot(args["--game-store"], args["--market"]), goods });
    current.source = { gameStorePath: args["--game-store"], marketPath: args["--market"],
      gameStoreSHA256: sha256(args["--game-store"]), marketSHA256: sha256(args["--market"]) };
    writeManifest(args["--output"], current);
    console.log(JSON.stringify({ mode: "dry-run", digest: current.digest, rows: current.rows.length,
      proposedDebit: current.proposedDebit, debitableRows: current.rows.filter(row => row.proposedDebit).length,
      excludedRows: current.rows.filter(row => !row.proposedDebit).length, output: args["--output"] }));
    return current;
  }
  const reviewed = JSON.parse(fs.readFileSync(args["--apply-reviewed"], "utf8"));
  // The table's ordinary world-owner lease refuses a concurrent writer. Acquire
  // it through gameStore, then rebuild the evidence from that authoritative
  // cache before applying. The market is never opened for writes.
  if (path.basename(args["--game-store"]) !== "gamestore.sqlite") throw Error("CLEANUP_GAMESTORE_FILENAME_REQUIRED");
  process.env.EVEJS_GAMESTORE_DATA_DIR = path.join(path.dirname(args["--game-store"]), "data");
  process.env.EVEJS_GAMESTORE_OWNER_ROLE = process.env.EVEJS_TEST_STORE_ISOLATED === "1" ? "standalone" : "world";
  const { createCorporationStockLedger } = require("../server/src/space/npc/ambientTraffic/livingCorporationStock");
  const ledger = createCorporationStockLedger({ authorizeFactionBase: () => false,
    readCleanupMarketAdjustments: () => readMarketAdjustments(args["--market"]) });
  if (ledger.getIndustryRevision().state !== "available") throw Error("CLEANUP_AUTHORITATIVE_STOCK_UNAVAILABLE");
  const result = applyReviewedCleanup({ resources: ledger.factionResources, reviewed, enabled: true });
  fs.writeFileSync(args["--output"], JSON.stringify({ ...result, reviewedDigest: reviewed.digest }, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ mode: "apply-reviewed", ...result, reviewedDigest: reviewed.digest }));
  return result;
}

if (require.main === module) {
  Promise.resolve().then(() => main()).finally(async () => {
    // A cold operator process owns a production lease. Release it after the
    // durable result (or a refused review) so the next invocation need not
    // wait for that exited process's lease to expire.
    const store = require.cache[require.resolve("../server/src/gameStore")]?.exports;
    if (!store) return;
    const result = await store.shutdown("faction-starting-stock-cli");
    if (!result.success) throw Error(result.errorMsg || "CLEANUP_GAMESTORE_SHUTDOWN_FAILED");
  }).catch(error => { console.error(error); process.exitCode = 1; });
}
module.exports = { readSnapshot, readMarketAdjustments, writeManifest, sha256, main };
