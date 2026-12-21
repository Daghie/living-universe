"use strict";

// B5a item 3: marketTools.js must not keep market.sqlite open between requests. Red on LU 1.0: the module-level
// read-only handle stayed open for the life of the process (kept the WAL alive and blocked a launcher start).
// Method: a tiny market.sqlite in a temp folder; after load and after each request count this process's open file
// descriptors that point at it (and its -wal/-shm).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-markettools-"));
const dbPath = path.join(dir, "market.sqlite");
{
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE regions (region_id INTEGER, region_name TEXT);
    CREATE TABLE solar_systems (solar_system_id INTEGER, region_id INTEGER, solar_system_name TEXT, security REAL);
    CREATE TABLE stations (station_id INTEGER, solar_system_id INTEGER, station_name TEXT, security REAL);
    CREATE TABLE market_types (type_id INTEGER, name TEXT, category_id INTEGER);
    CREATE TABLE seed_stock (station_id INTEGER, solar_system_id INTEGER, region_id INTEGER, type_id INTEGER, price REAL, quantity INTEGER, initial_quantity INTEGER);
    CREATE TABLE seed_buy_orders (station_id INTEGER, solar_system_id INTEGER, region_id INTEGER, type_id INTEGER, price REAL, quantity INTEGER, initial_quantity INTEGER);
    CREATE TABLE market_orders (station_id INTEGER, solar_system_id INTEGER, region_id INTEGER, type_id INTEGER, bid INTEGER, state TEXT, price REAL,
      vol_remaining INTEGER, vol_entered INTEGER, issued_at TEXT, duration_days INTEGER, min_volume INTEGER);
    CREATE TABLE seed_stock_adjustments (station_id INTEGER, type_id INTEGER, reason TEXT, delta_quantity INTEGER, quantity_after INTEGER, applied_at TEXT);
    INSERT INTO regions VALUES (10000002, 'The Forge');
    INSERT INTO solar_systems VALUES (30000142, 10000002, 'Jita', 0.9);
    INSERT INTO stations VALUES (60003760, 30000142, 'Jita IV - Moon 4', 0.9);
    INSERT INTO market_types VALUES (34, 'Tritanium', 18);
    INSERT INTO seed_stock VALUES (60003760, 30000142, 10000002, 34, 5.0, 100, 100);
  `);
  db.close();
}
process.env.MARKET_DB_PATH = dbPath;
process.env.MARKET_GROUPS_PATH = path.join(dir, "marketGroups.jsonl");
process.env.MARKET_BRIDGE_HANDSHAKE = path.join(dir, "bridge.json");

function openHandles() {
  const found = [];
  for (const fd of fs.readdirSync("/proc/self/fd")) {
    let target = "";
    try { target = fs.readlinkSync(path.join("/proc/self/fd", fd)); } catch { continue; }
    if (target.startsWith(dbPath)) found.push(target);
  }
  return found;
}

test("market.sqlite is closed after load and after every request (no handle kept)", { skip: process.platform !== "linux" && "reads /proc/self/fd" }, () => {
  const tools = require("./marketTools.js");
  assert.deepEqual(openHandles(), [], "after load");
  const answer = tools.fit(new URLSearchParams({ fit: JSON.stringify([{ name: "Tritanium", qty: 10 }]) }));
  assert.ok(JSON.stringify(answer).includes("Tritanium"), "the request really read the file: " + JSON.stringify(answer).slice(0, 200));
  assert.deepEqual(openHandles(), [], "after a Fit Finder request");
  tools.luMadeStock(Date.now());
  assert.deepEqual(openHandles(), [], "after a LU-made stock read");
  // the file can be taken over exclusively right now (what the launcher's start does)
  const exclusive = new DatabaseSync(dbPath);
  exclusive.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
  exclusive.close();
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
