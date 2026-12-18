"use strict";

// Shared fixtures for the phantom-bids unit tests: a small universe in P2's file format
// (ranges -> items {typeID, base, ceiling, grade}), a station list, and a mock market daemon
// that records every RPC the service sends (P1's interface, mocked until it merges).

const fs = require("fs");
const path = require("path");

const DAY = 86_400_000;
const HOUR = 3_600_000;

function item(typeID, base, ceiling, grade = "common") {
  return { typeID, base, ceiling, grade };
}

function makeUniverse() {
  const ranges = [];
  let nextType = 1000;
  const add = (rangeID, name, kind, count, base, grade = "common") => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      const typeID = nextType;
      nextType += 1;
      const itemBase = base * (1 + i / 10);
      items.push(item(typeID, itemBase, itemBase * 1.3, grade));
    }
    ranges.push({ rangeID, name, kind, items });
  };
  add(1, "Veldspar", "ore", 3, 10);
  add(2, "Scordite", "ore", 3, 12);
  add(3, "Minerals", "mineral", 8, 3);
  add(4, "Salvaged Materials", "salvage", 10, 500);
  add(5, "Hybrid Charge", "ammo", 12, 800);
  add(6, "Projectile Weapon", "module", 30, 9000);
  add(7, "Drones", "drone", 6, 6000);
  add(8, "Criminal Tags", "commodity", 5, 4000);
  add(9, "Faction Hybrid", "module", 6, 900000, "special");
  // A mixed range: mostly common modules plus a few special-grade ones (rare stations only).
  ranges[5].items.push(item(5001, 700000, 910000, "special"), item(5002, 800000, 1040000, "special"));
  add(10, "Harvestable Cloud", "gas", 6, 2000);
  add(11, "Ice Products", "ice", 7, 600);
  add(12, "Empire Insignia", "commodity", 6, 3500);
  return { version: 1, generatedAt: "2026-11-07T00:00:00Z", ranges };
}

function makeStations(count, { startID = 60000000 } = {}) {
  const stations = [];
  for (let i = 0; i < count; i += 1) {
    const mod = i % 10;
    const security = mod < 6 ? 0.9 - (mod * 0.05) : mod < 9 ? 0.3 : -0.2;
    stations.push({
      stationID: startID + i,
      solarSystemID: 30000000 + Math.floor(i / 3),
      regionID: 10000000 + (i % 7),
      security,
    });
  }
  return stations;
}

// A daemon double with P1's frozen interface (internal-docs/SPEC-phantom-rpc-interface-20261107.md).
// `failNext` makes the next call reject; `unsupported` answers like an old daemon.
// N6: the market daemon's row-value rule, same limit and "at most 2 units" semantics and message shape as
// externalservices/market-server/src/state/phantom_buy.rs checked_row_value (RARE_ROW_VALUE 25,000,000,
// MAX_RARE_ROW_QUANTITY 2): a row worth MORE than the limit may hold at most 2 units. Null when the row is fine.
// The limits come from the Rust source (read at load), so this mock cannot drift from the daemon.
const RUST_SOURCE = path.join(__dirname, "../../../externalservices/market-server/src/state/phantom_buy.rs");
function rustConst(name) {
  const match = new RegExp(`const ${name}: \\w+ = ([0-9_.]+);`).exec(fs.readFileSync(RUST_SOURCE, "utf8"));
  if (!match) throw new Error(`cannot read ${name} from phantom_buy.rs`);
  return Number(match[1].replace(/_/g, ""));
}
const DAEMON_RARE_ROW_VALUE = rustConst("RARE_ROW_VALUE");
const DAEMON_MAX_RARE_QUANTITY = rustConst("MAX_RARE_ROW_QUANTITY");
function daemonRowRefusal(row, limit = DAEMON_RARE_ROW_VALUE) {
  const value = row.price * row.quantity;
  if (value > limit && row.quantity > DAEMON_MAX_RARE_QUANTITY) {
    return `seed_buy:value_too_high: type ${row.type_id}: a row worth more than ${limit} may hold at most ${DAEMON_MAX_RARE_QUANTITY} units (price ${row.price} x quantity ${row.quantity})`;
  }
  return null;
}

function makeDaemon(options = {}) {
  const calls = [];
  const rowsByStation = new Map();
  const daemon = {
    calls,
    rowsByStation,
    failNext: null,
    stationList: options.stationList === true, // answers ListPhantomSeedBuyStations (P1's later build)
    holdAll: false,            // daemon-side world hold flag
    holdStations: new Set(),   // daemon-side station hold flags
    isHeld(stationID) { return daemon.holdAll || daemon.holdStations.has(stationID); },
    unknownTypes: new Set(),   // types the daemon does not know
    refuseWith: null,          // a definitive refusal message for every Replace
    rareRowValue: DAEMON_RARE_ROW_VALUE, // a test may lower the limit to make rows the generator allows over-value (safety-net rows)
    realRowRule: false,        // N6: enforce the market daemon's own row-value rule (see daemonRowRefusal)
    // b23 C2: best player/faction orders per "region:type" -> { bid, ask } (GetBestMarketOrders).
    best: new Map(),
    bestUnsupported: false,
    bestFails: 0,              // the next N GetBestMarketOrders calls fail (not "unsupported")
    unsupported: options.unsupported === true,
    // Rows a player could sell into right now (quantity > 0).
    visibleRowCount() {
      let n = 0;
      for (const entry of rowsByStation.values()) n += entry.rows.filter((row) => row.quantity > 0).length;
      return n;
    },
    async call(method, params) {
      calls.push({ method, params: JSON.parse(JSON.stringify(params || {})) });
      if (daemon.unsupported) {
        throw Object.assign(new Error(`unsupported market RPC method: ${method}`), { code: -32601 });
      }
      if (daemon.failNext) {
        const error = daemon.failNext;
        daemon.failNext = null;
        throw error;
      }
      if (method === "ReplaceSeedBuyOrders") {
        if (daemon.refuseWith) throw new Error(daemon.refuseWith);
        if (daemon.realRowRule) {
          const refusal = params.rows.map((row) => daemonRowRefusal(row, daemon.rareRowValue)).find(Boolean);
          if (refusal) throw new Error(refusal);
        }
        const unknown = params.rows.filter((row) => daemon.unknownTypes.has(row.type_id)).map((row) => row.type_id);
        if (unknown.length > 0) throw new Error(`seed_buy:type_not_found: type ids not in market_types: ${unknown.join(", ")}`);
        const previous = rowsByStation.get(params.station_id);
        if (previous && previous.cycle_id === params.cycle_id) {
          return { status: "replayed", station_id: params.station_id, cycle_id: params.cycle_id, removed: 0, inserted: 0, skipped_real_seed: [], rows: [] };
        }
        const removed = previous ? previous.rows.length : 0;
        if (params.rows.length > 0) {
          // While a hold flag covers the station, new rows are stored HELD (quantity 0).
          const held = daemon.isHeld(params.station_id);
          rowsByStation.set(params.station_id, { cycle_id: params.cycle_id,
            rows: params.rows.map((row) => (held ? { ...row, quantity: 0, held_quantity: row.quantity } : { ...row, held_quantity: 0 })) });
        } else {
          rowsByStation.delete(params.station_id);
        }
        return { status: "replaced", station_id: params.station_id, cycle_id: params.cycle_id, removed,
          inserted: params.rows.length, skipped_real_seed: [], rows: params.rows };
      }
      if (method === "AdjustSeedBuyOrders") {
        return params.adjustments.map((a) => {
          const entry = rowsByStation.get(a.station_id);
          const row = entry && entry.rows.find((r) => r.type_id === a.type_id);
          if (!row) return { station_id: a.station_id, type_id: a.type_id, quantity: 0, price: 0, applied: false, status: "not_found", source: "phantom" };
          if (a.new_price !== undefined) row.price = Math.round(a.new_price * 100) / 100;
          if (a.new_quantity !== undefined) {
            // During a hold the new quantity is stored HELD.
            if (daemon.isHeld(a.station_id) && a.new_quantity > 0) { row.quantity = 0; row.held_quantity = a.new_quantity; }
            else { row.quantity = a.new_quantity; row.held_quantity = 0; }
          }
          return { station_id: a.station_id, type_id: a.type_id, quantity: row.quantity, price: row.price, applied: true, status: "updated", source: "phantom" };
        });
      }
      if (method === "HoldSeedBuyOrders") {
        const ids = Array.isArray(params.station_ids) && params.station_ids.length ? new Set(params.station_ids) : null;
        let changed = 0, stations = 0;
        if (params.hold) { if (ids) ids.forEach((id) => daemon.holdStations.add(id)); else daemon.holdAll = true; }
        else if (ids) ids.forEach((id) => daemon.holdStations.delete(id));
        else { daemon.holdAll = false; daemon.holdStations.clear(); }
        for (const [stationID, entry] of rowsByStation) {
          if (ids && !ids.has(stationID)) continue;
          stations += 1;
          for (const row of entry.rows) {
            if (params.hold && row.quantity > 0) { row.held_quantity = row.quantity; row.quantity = 0; changed += 1; }
            // Releasing one station while the world hold is on changes nothing.
            if (!params.hold && !daemon.isHeld(stationID) && row.quantity === 0 && row.held_quantity > 0) { row.quantity = row.held_quantity; row.held_quantity = 0; changed += 1; }
          }
        }
        return { hold: params.hold, stations, rows_changed: changed, regions_touched: 1 };
      }
      if (method === "GetBestMarketOrders") {
        if (daemon.bestUnsupported) throw Object.assign(new Error("unsupported market RPC method: GetBestMarketOrders"), { code: -32601 });
        if (daemon.bestFails > 0) { daemon.bestFails -= 1; throw new Error("best orders: database is busy"); }
        if (params.type_ids.length > 256) throw new Error("seed_buy:too_many_types");
        return params.type_ids.map((typeID) => {
          const entry = daemon.best.get(`${params.region_id}:${typeID}`) || {};
          return { type_id: typeID, best_bid: entry.bid ?? null, best_ask: entry.ask ?? null };
        });
      }
      if (method === "GetSeedBuyHoldState") {
        return { world_hold: daemon.holdAll, held_stations: [...daemon.holdStations].sort((a, b) => a - b) };
      }
      if (method === "ListPhantomSeedBuyStations") {
        if (!daemon.stationList) throw Object.assign(new Error("unsupported market RPC method: ListPhantomSeedBuyStations"), { code: -32601 });
        return [...rowsByStation.entries()].map(([stationID, entry]) => ({ station_id: stationID, region_id: 1, rows: entry.rows.length,
          rows_live: entry.rows.filter((r) => r.quantity > 0).length, rows_held: entry.rows.filter((r) => r.held_quantity > 0).length,
          cycle_id: entry.cycle_id, updated_at: 0 }));
      }
      if (method === "ListSeedBuyOrders") {
        const out = [];
        const limit = params.limit || 10_000;
        const ids = [...rowsByStation.keys()].sort((a, b) => a - b);
        for (const stationID of ids) {
          if (params.station_id && params.station_id !== stationID) continue;
          const entry = rowsByStation.get(stationID);
          for (const row of [...entry.rows].sort((a, b) => a.type_id - b.type_id)) {
            if (params.after_station_id !== undefined &&
                (stationID < params.after_station_id || (stationID === params.after_station_id && row.type_id <= (params.after_type_id || 0)))) continue;
            if (out.length >= limit) return out;
            out.push({ station_id: stationID, type_id: row.type_id, quantity: row.quantity, initial_quantity: row.quantity,
              held_quantity: row.held_quantity || 0, price: row.price, source: "phantom", cycle_id: entry.cycle_id });
          }
        }
        return out;
      }
      throw new Error(`unexpected daemon method ${method}`);
    },
    callsOf(method) {
      return calls.filter((entry) => entry.method === method);
    },
  };
  return daemon;
}

// An in-memory stand-in for the phantomBidState table store (same surface as state.js's repo).
function makeMemoryRepo() {
  const data = {};
  return {
    data,
    read(group) {
      return data[group] || {};
    },
    writeRow(group, key, value) {
      (data[group] ||= {})[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    removeRow(group, key) {
      if (data[group]) delete data[group][key];
      return true;
    },
    writeGroup(group, value) {
      data[group] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
}

module.exports = { daemonRowRefusal, DAEMON_RARE_ROW_VALUE, DAEMON_MAX_RARE_QUANTITY, DAY, HOUR, makeUniverse, makeStations, makeDaemon, makeMemoryRepo };
