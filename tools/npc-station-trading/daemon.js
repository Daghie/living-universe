"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const Database = require(path.join(__dirname, "../../server/node_modules/better-sqlite3"));

async function availablePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function seedDatabase(filename, hubs) {
  const source = fs.readFileSync(path.join(__dirname, "../../externalservices/market-server/crates/market-common/src/lib.rs"), "utf8");
  const schema = source.match(/pub const SCHEMA_SQL: &str = r#"([\s\S]*?)"#;/)?.[1];
  if (!schema) throw new Error("Cannot locate the daemon's schema");
  const db = new Database(filename);
  try {
    db.exec(schema);
    for (const h of hubs) {
      db.prepare("INSERT OR IGNORE INTO regions VALUES (?,?)").run(h.regionID, `Region ${h.regionID}`);
      db.prepare("INSERT OR IGNORE INTO solar_systems VALUES (?,?,?,?,?)").run(h.systemID, h.regionID, h.constellationID, h.name, 0.9);
      db.prepare("INSERT OR IGNORE INTO stations VALUES (?,?,?,?,?,?)").run(Number(h.station), h.systemID, h.constellationID, h.regionID, h.name, 0.9);
    }
    db.prepare("INSERT OR REPLACE INTO manifest VALUES (?,?)").run("manifest_json", JSON.stringify({
      schema_version: 1, generated_at: new Date().toISOString(), static_data_dir: "disposable proof fixture",
      database_path: filename, region_count: hubs.length, solar_system_count: hubs.length, station_count: hubs.length,
      market_type_count: 4, seed_row_count: 0, default_quantity_per_station_type: 0, seed_buy_orders_enabled: false,
      history_days_seeded: 0, seed_markup_percent: 0, station_jitter_percent: 0, region_jitter_percent: 0,
    }));
  } finally { db.close(); }
}

async function startDaemon(directory, hubs) {
  const filename = path.join(directory, "market.sqlite");
  seedDatabase(filename, hubs);
  const port = await availablePort();
  const config = path.join(directory, "market.toml");
  fs.writeFileSync(config, `[network]\nport = ${port}\n[rpc]\nenabled = false\n[storage]\ndatabase_path = ${JSON.stringify(filename.replaceAll("\\", "/"))}\n[logging]\nlog_level = "warn"\n`);
  const binary = path.join(__dirname, "../../externalservices/market-server/target/debug", process.platform === "win32" ? "market-server.exe" : "market-server");
  if (!fs.existsSync(binary)) throw new Error("Build the daemon first: cargo build --manifest-path externalservices/market-server/Cargo.toml");
  const child = spawn(binary, ["--config", config, "serve"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "", spawnError;
  child.on("error", error => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { logs = (logs + chunk).slice(-8000); });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null || spawnError) return;
    const exited = once(child, "exit"); child.kill(); await exited;
  };
  let ready = false;
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null) throw new Error(`Disposable daemon exited: ${logs}`);
      try { const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) }); if (response.ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!ready) throw new Error(`Disposable daemon failed readiness: ${logs}`);
  } catch (error) { await stop(); throw error; }
  let calls = 0;
  async function request(url, body) {
    calls++;
    const response = await fetch(base + url, { method: body ? "POST" : "GET", ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Market ${response.status}: ${await response.text()}`);
    const envelope = await response.json();
    if (envelope.ok !== true) throw new Error("Market refused request");
    return envelope.data;
  }
  return {
    place: body => request("/v1/orders", body), get: id => request(`/v1/orders/${id}`),
    fill: body => request(`/v1/orders/${body.order_id}/fill`, body), cancel: id => request(`/v1/orders/${id}/cancel`, {}),
    book: (region, type) => request(`/v1/orders/${region}/${type}`),
    summary: (scope, id) => request(`/v1/summaries/${scope}/${id}`),
    stop, get calls() { return calls; }, filename,
  };
}
module.exports = { startDaemon };
