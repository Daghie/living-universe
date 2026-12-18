"use strict";
// Real-daemon smoke for the phantom NPC buy orders. NOT part of any test lane (it needs a built market daemon).
//
//   node tools/phantom-bids/real-daemon-smoke.js <this worktree> <market-server binary> <phantomBidUniverse.json> <market-server source dir>
//
// Starts the Rust market daemon on scratch ports with a scratch SQLite database seeded with 60 stations and the universe's item types
// (never the owner's folder or ports 26000-26002 / 40110-40111), then drives the phantom service against it through the real
// MarketDaemonClient: first rolls, book rows (source seed + seed_source phantom), a real FillOrder through the sale hook, price decay,
// Hold all / release, a daemon restart, a long outage (expired books held, re-rolled, hold flag released), and the feature-OFF hold.
// Prints a JSON summary and exits 0 when every check passed.
const path = require("path");
const fs = require("fs");
const net = require("net");
const assert = require("assert/strict");
const { spawn } = require("child_process");
const { once } = require("events");
const { DatabaseSync } = require("node:sqlite");

const ROOT = process.argv[2];                 // P3 worktree
const BIN = process.argv[3];                  // daemon binary
const UNIVERSE = process.argv[4];             // P2 universe json
const DAEMON_SRC = process.argv[5];           // P1 worktree market-server dir (for the schema)
const base = path.join(ROOT, "server/src/_secondary/phantomBids");
const { loadUniverse } = require(path.join(base, "universe"));
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createScheduler } = require(path.join(base, "scheduler"));
const saleHook = require(path.join(base, "saleHook"));
const fixture = require(path.join(ROOT, "server/tests/helpers/phantomBidsFixture"));
const { MarketDaemonClient } = require(path.join(ROOT, "server/src/services/market/marketDaemonClient"));

const silent = { info() {}, warn(...a) { console.log("WARN", ...a); }, err(...a) { console.log("ERR", ...a); }, debug() {} };
const out = { checks: [] };
const check = (name, value) => { out.checks.push(name); return value; };

async function freePort() {
  const s = net.createServer(); s.listen(0, "127.0.0.1"); await once(s, "listening");
  const port = s.address().port; await new Promise((r) => s.close(r)); return port;
}

const universe = loadUniverse(UNIVERSE);
const typeIDs = universe.ranges.flatMap((r) => r.items.map((i) => i.typeID));
const stations = [];
for (let i = 0; i < 60; i += 1) stations.push({ stationID: 60000000 + i, solarSystemID: 30000000 + Math.floor(i / 3), regionID: 10000000 + (i % 3),
  constellationID: 20000000 + (i % 3), security: i % 10 < 6 ? 0.8 : i % 10 < 9 ? 0.3 : -0.2 });

function seedDatabase(file) {
  const src = fs.readFileSync(path.join(DAEMON_SRC, "crates/market-common/src/lib.rs"), "utf8");
  const schema = src.match(/pub const SCHEMA_SQL: &str = r#"([\s\S]*?)"#;/)[1];
  const db = new DatabaseSync(file);
  db.exec(schema);
  const regions = new Set(stations.map((s) => s.regionID));
  for (const r of regions) db.prepare("INSERT OR IGNORE INTO regions VALUES (?,?)").run(r, `Region ${r}`);
  for (const s of stations) {
    db.prepare("INSERT OR IGNORE INTO solar_systems VALUES (?,?,?,?,?)").run(s.solarSystemID, s.regionID, s.constellationID, `System ${s.solarSystemID}`, s.security);
    db.prepare("INSERT OR IGNORE INTO stations VALUES (?,?,?,?,?,?)").run(s.stationID, s.solarSystemID, s.constellationID, s.regionID, `Station ${s.stationID}`, s.security);
  }
  const insertType = db.prepare("INSERT OR IGNORE INTO market_types VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (const t of typeIDs) insertType.run(t, 1, 4, 1, `Type ${t}`, "Group", 10, 0.01, 1, 1);
  db.prepare("INSERT OR REPLACE INTO manifest VALUES (?,?)").run("manifest_json", JSON.stringify({ schema_version: 1, generated_at: new Date().toISOString(),
    static_data_dir: "scratch", database_path: file, region_count: regions.size, solar_system_count: stations.length, station_count: stations.length,
    market_type_count: typeIDs.length, seed_row_count: 0, default_quantity_per_station_type: 0, seed_buy_orders_enabled: false,
    history_days_seeded: 0, seed_markup_percent: 0, station_jitter_percent: 0, region_jitter_percent: 0 }));
  db.close();
}

async function startDaemon(dir) {
  const file = path.join(dir, "market.sqlite");
  if (!fs.existsSync(file)) seedDatabase(file);
  const http = await freePort(), rpc = await freePort();
  assert.ok(![26000, 26001, 26002, 40110, 40111].includes(http) && ![26000, 26001, 26002, 40110, 40111].includes(rpc));
  const cfg = path.join(dir, "market.toml");
  fs.writeFileSync(cfg, `[network]\nport = ${http}\n[rpc]\nenabled = true\nport = ${rpc}\n[storage]\ndatabase_path = ${JSON.stringify(file)}\n[logging]\nlog_level = "warn"\n`);
  const child = spawn(BIN, ["--config", cfg, "serve"], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (c) => { logs = (logs + c).slice(-6000); });
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error("daemon exited: " + logs);
    try { const r = await fetch(`http://127.0.0.1:${http}/health`, { signal: AbortSignal.timeout(500) }); if (r.ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const client = new MarketDaemonClient({ host: "127.0.0.1", port: rpc });
  return { child, client, logs: () => logs, stop: async () => { if (child.exitCode === null) { const e = once(child, "exit"); child.kill(); await e; } } };
}

function service(client, repo, overrides = {}) {
  const policy = normalizePolicy({ enabled: true, cohortStaggerMs: 1_000, rollSpacingMs: 0, maxRollsPerTick: 50, playerDailyCapIsk: 400_000_000,
    pActive: { high: 1, low: 1, null: 1 }, rareStationShare: 0.5, ...overrides });
  const state = createPhantomState({ repo });
  const ledger = createBudgetLedger({ policy, state });
  const scheduler = createScheduler({ policy, state, ledger, daemon: client, log: silent, universe, stations, hubStationIDs: new Set(),
    localRangeIDsFor: () => new Set(), startGate: () => true });
  return { policy, state, ledger, scheduler };
}

(async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "p3-real-daemon-"));
  let daemon = await startDaemon(dir);
  const T0 = 200 * 86_400_000;
  try {
    const repo = fixture.makeMemoryRepo();
    let svc = service(daemon.client, repo);
    await svc.scheduler.initialize(T0);
    const rep = await svc.scheduler.reconcile(T0);
    assert.equal(rep.reapplied + rep.orphansCleared, 0); check("empty daemon reconciles with nothing to repair");
    for (let i = 0; i < 6; i += 1) { const r = await svc.scheduler.tick(T0 + 3_600_000 + i * 5_000); out.state = r.state; }
    assert.equal(svc.scheduler.status().state, "running", JSON.stringify(svc.scheduler.status())); check("scheduler running against the real daemon");
    const list = await daemon.client.call("ListPhantomSeedBuyStations", {});
    out.activeStations = list.length; out.rows = list.reduce((n, s) => n + s.rows, 0);
    assert.equal(list.length, svc.scheduler.summary().activeStations); check("daemon station list == scheduler's applied stations");
    assert.equal(out.rows, svc.scheduler.summary().rowsLive); check("daemon row count == scheduler row count");
    // pick a bulk row to sell into
    const station = list.find((s) => s.rows > 3);
    const rows = await daemon.client.call("ListSeedBuyOrders", { station_id: station.station_id, source: "phantom" });
    const row = rows.find((r) => r.quantity > 3);
    const regionID = stations.find((s) => s.stationID === station.station_id).regionID;
    const book = await daemon.client.call("GetOrders", { region_id: regionID, type_id: row.type_id });
    const buy = book.buys.find((b) => Number(b.station_id) === station.station_id);
    assert.ok(buy, "phantom bid visible in the order book"); assert.equal(buy.seed_source, "phantom"); assert.equal(buy.source, "seed"); check("book row carries source seed + seed_source phantom");
    // a sale through the real hook + real FillOrder
    saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy, universe, now: () => T0 + 3_600_000 });
    const sale = saleHook.beginSale({ buyOrder: buy, characterID: 90000001, stationID: station.station_id, typeID: row.type_id, price: buy.price, quantity: Math.max(1, Math.floor(row.quantity / 2)) });
    assert.ok(sale.allowedQuantity > 0);
    const fill = await daemon.client.call("FillOrder", { order_id: buy.order_id, fill_quantity: sale.allowedQuantity, idempotency_key: "p3-smoke-1", expected_price: buy.price });
    sale.finish(sale.allowedQuantity);
    assert.equal(Number(fill.filled_quantity), sale.allowedQuantity); check("real FillOrder fills a phantom row at the quoted price");
    const after = (await daemon.client.call("GetSeedBuyOrders", { keys: [{ station_id: station.station_id, type_id: row.type_id }] }))[0];
    assert.equal(after.quantity, row.quantity - sale.allowedQuantity); check("row quantity went down by the sale");
    // decay through the real Adjust
    await svc.scheduler.tick(T0 + 3_600_000 + 60_000);
    const decayed = (await daemon.client.call("GetSeedBuyOrders", { keys: [{ station_id: station.station_id, type_id: row.type_id }] }))[0];
    out.decay = { before: row.price, after: decayed.price };
    const expected = Math.max(row.price * 0.6, row.price * (1 - 0.4 * (sale.allowedQuantity / row.quantity)));
    assert.ok(Math.abs(decayed.price - expected) <= 0.011 && decayed.price <= row.price, `decayed ${decayed.price} expected ${expected}`); check("price decayed through AdjustSeedBuyOrders, within the 60% floor");
    // stale price: a fill quoted before the decay is refused by the daemon, the hook hold is released by the proxy path
    // world ceiling hold / release
    await daemon.client.call("HoldSeedBuyOrders", { hold: true, reason: "p3-smoke" });
    const visibleHeld = await daemon.client.call("ListPhantomSeedBuyStations", {});
    assert.equal(visibleHeld.reduce((n, s) => n + (s.rows_live || 0), 0), 0); check("Hold all: no live phantom row");
    await daemon.client.call("HoldSeedBuyOrders", { hold: false, reason: "p3-smoke" });
    const released = await daemon.client.call("ListPhantomSeedBuyStations", {});
    assert.ok(released.reduce((n, s) => n + (s.rows_live || 0), 0) > 0); check("Hold release restores live rows");
    // restart the daemon: rows persist, reconcile finds nothing to repair
    await daemon.stop();
    daemon = await startDaemon(dir);
    const svc2 = service(daemon.client, repo);
    await svc2.scheduler.initialize(T0 + 7_200_000);
    const rep2 = await svc2.scheduler.reconcile(T0 + 7_200_000);
    assert.equal(rep2.reapplied, 0); assert.equal(rep2.orphansCleared, 0); check("daemon restart: rows persisted, reconcile repairs nothing");
    // long outage: expired stations are held and re-rolled
    const back = T0 + 5 * 86_400_000;
    const svc3 = service(daemon.client, repo);
    await svc3.scheduler.initialize(back);
    const rep3 = await svc3.scheduler.reconcile(back);
    assert.ok(rep3.rerolled > 0);
    const heldNow = await daemon.client.call("ListPhantomSeedBuyStations", {});
    assert.equal(heldNow.reduce((n, s) => n + (s.rows_live || 0), 0), 0); check("outage: expired books held at once");
    for (let i = 0; i < 10; i += 1) await svc3.scheduler.tick(back + 1_000 + i * 5_000);
    const rolled = await daemon.client.call("ListPhantomSeedBuyStations", {});
    out.afterOutage = { stations: rolled.length, live: rolled.reduce((n, s) => n + (s.rows_live || 0), 0), held: rolled.reduce((n, s) => n + (s.rows_held || 0), 0) };
    assert.ok(out.afterOutage.live > 0 && out.afterOutage.held === 0); check("outage: re-rolled books are live (hold flag released after each re-roll)");
    // feature OFF with rows present: one hold
    const off = service(daemon.client, fixture.makeMemoryRepo(), { enabled: false });
    await off.scheduler.initialize(back + 100_000);
    await off.scheduler.reconcile(back + 100_000);
    const offList = await daemon.client.call("ListPhantomSeedBuyStations", {});
    assert.equal(offList.reduce((n, s) => n + (s.rows_live || 0), 0), 0); check("feature OFF + rows present + lost state: everything held at start");
    out.ok = true;
  } catch (error) {
    out.ok = false; out.error = String(error && error.stack || error); out.daemonLogs = daemon.logs();
  } finally {
    await daemon.stop();
  }
  console.log(JSON.stringify(out, null, 1));
  process.exit(out.ok ? 0 : 1);
})();
