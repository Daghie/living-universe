"use strict";

// The calculations behind the Monitor's Fit Finder and Inventory Pricer (moved from tools/MarketBrowser).
// Read-only on market.sqlite; the panel loads this on first use and runs it in its own process, so the
// game server does none of the work.

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Bridge } = require("./bridge.js");
const luMadeRule = require("./luMadeStock.js");
const { sellSecurityFilter } = require("./sellSecurity.js");

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const DB_PATH = process.env.MARKET_DB_PATH
  || path.join(REPO_ROOT, 'externalservices', 'market-server', 'data', 'generated', 'market.sqlite');
const GROUPS_PATH = process.env.MARKET_GROUPS_PATH
  || path.join(REPO_ROOT, '_local', 'sde', 'eve-online-static-data-3396210-jsonl', 'marketGroups.jsonl');

// Jump counts come from the SDE stargate list (same folder as the market groups by default).
const STARGATES_PATH = process.env.MARKET_STARGATES_PATH
  || path.join(path.dirname(GROUPS_PATH), 'mapStargates.jsonl');

// The game server's LU-Monitor bridge tells us who is logged in and what they carry. It writes its
// port and token here at start-up and removes the file when it stops.
const HANDSHAKE_PATH = process.env.MARKET_BRIDGE_HANDSHAKE
  || path.join(REPO_ROOT, '_local', 'luMonitor', 'bridge.json');

const DEFAULT_LOCATION_ID = 30000142; // Jita
const ORDER_LIMIT = 500;

if (!fs.existsSync(DB_PATH)) throw new Error("market.sqlite not found at " + DB_PATH);

// B5a-3: no connection is kept. An open read-only handle keeps the WAL alive and blocked a launcher start
// (DIAG-launcher-lu-test-world-20261220), so every query opens its own connection and closes it when done.
function withDb(fn) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}

// Reference tables are small, so they are loaded once for name and security lookups.
const regions = new Map(
  withDb((db) => db.prepare('SELECT region_id, region_name FROM regions').all())
    .map((r) => [r.region_id, { id: r.region_id, name: r.region_name }]),
);
const systems = new Map(
  withDb((db) => db.prepare('SELECT solar_system_id, region_id, solar_system_name, security FROM solar_systems').all())
    .map((s) => [s.solar_system_id, {
      id: s.solar_system_id,
      regionId: s.region_id,
      name: s.solar_system_name,
      security: s.security,
    }]),
);
const stations = new Map(
  withDb((db) => db.prepare('SELECT station_id, solar_system_id, station_name, security FROM stations').all())
    .map((s) => [s.station_id, {
      id: s.station_id,
      systemId: s.solar_system_id,
      name: s.station_name,
      security: s.security,
    }]),
);

function loadGateGraph() {
  const graph = new Map();
  if (!fs.existsSync(STARGATES_PATH)) {
    console.warn(`mapStargates.jsonl not found at ${STARGATES_PATH}; jump counts will be unavailable.`);
    return graph;
  }
  const link = (a, b) => {
    if (!graph.has(a)) graph.set(a, new Set());
    graph.get(a).add(b);
  };
  for (const line of fs.readFileSync(STARGATES_PATH, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const gate = JSON.parse(line);
    const from = gate.solarSystemID;
    const to = gate.destination?.solarSystemID;
    if (from == null || to == null) continue;
    link(from, to);
    link(to, from);
  }
  return graph;
}

const gateGraph = loadGateGraph();

// Fewest stargate jumps from one system to every system it can reach (breadth-first).
function jumpsFrom(originId) {
  const dist = new Map([[originId, 0]]);
  const queue = [originId];
  for (let i = 0; i < queue.length; i += 1) {
    const here = queue[i];
    const next = dist.get(here) + 1;
    for (const neighbour of gateGraph.get(here) ?? []) {
      if (!dist.has(neighbour)) {
        dist.set(neighbour, next);
        queue.push(neighbour);
      }
    }
  }
  return dist;
}

// ---- helpers --------------------------------------------------------------

function intParam(params, name) {
  const raw = params.get(name);
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : NaN;
}

function escapeLike(text) {
  return text.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function regionName(id) {
  return regions.get(id)?.name ?? `Region ${id}`;
}

function systemName(id) {
  return systems.get(id)?.name ?? `System ${id}`;
}

function stationLabel(stationId, systemId) {
  const station = stations.get(stationId);
  if (station) return { name: station.name, security: station.security, systemId: station.systemId };
  const system = systems.get(systemId);
  return {
    name: `Structure ${stationId}`,
    security: system?.security ?? null,
    systemId,
  };
}

// Build the WHERE clause that limits seeded and player rows to a region and/or system.
function scope(regionId, systemId) {
  const clauses = [];
  const params = [];
  if (regionId != null) { clauses.push('region_id = ?'); params.push(regionId); }
  if (systemId != null) { clauses.push('solar_system_id = ?'); params.push(systemId); }
  return { sql: clauses.map((c) => ` AND ${c}`).join(''), params };
}

const HAS_PHANTOM_TABLE = Boolean(withDb((db) => db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'phantom_seed_buy'").get()));

function orderRows(typeId, regionId, systemId, bid) {
  const seedTable = bid ? 'seed_buy_orders' : 'seed_stock';
  const seed = scope(regionId, systemId);
  const player = scope(regionId, systemId);
  // Rows at quantity 0 are sold out: the market daemon leaves them out of every book, so the page does too.
  // Phantom bids (the game's capped, system-funded NPC buy orders) are flagged: what they pay is limited.
  const phantom = bid && HAS_PHANTOM_TABLE;
  const [seedRows, playerRows] = withDb((db) => [db.prepare(`
    SELECT s.station_id, s.solar_system_id, s.region_id, s.price,
           s.quantity AS qty, s.initial_quantity AS entered,
           'npc' AS source, NULL AS issued_at, NULL AS duration_days, 1 AS min_volume,
           ${phantom ? 'p.station_id IS NOT NULL' : '0'} AS capped
    FROM ${seedTable} s
    ${phantom ? 'LEFT JOIN phantom_seed_buy p ON p.station_id = s.station_id AND p.type_id = s.type_id' : ''}
    WHERE s.type_id = ? AND s.quantity > 0${seed.sql.replace(/ AND (region_id|solar_system_id)/g, ' AND s.$1')}
  `).all(typeId, ...seed.params), db.prepare(`
    SELECT station_id, solar_system_id, region_id, price,
           vol_remaining AS qty, vol_entered AS entered,
           'player' AS source, issued_at, duration_days, min_volume, 0 AS capped
    FROM market_orders
    WHERE type_id = ? AND bid = ? AND state = 'open' AND vol_remaining > 0${player.sql}
  `).all(typeId, bid ? 1 : 0, ...player.params)]);

  return [...seedRows, ...playerRows].map((row) => {
    const station = stationLabel(row.station_id, row.solar_system_id);
    const system = systems.get(row.solar_system_id);
    let expires = null;
    if (row.issued_at && row.duration_days) {
      const issued = Date.parse(row.issued_at);
      if (!Number.isNaN(issued)) {
        expires = new Date(issued + row.duration_days * 86_400_000).toISOString();
      }
    }
    return {
      stationId: row.station_id,
      stationName: station.name,
      security: station.security,
      systemId: station.systemId,
      systemName: systemName(station.systemId),
      regionId: row.region_id,
      regionName: regionName(row.region_id),
      price: row.price,
      quantity: row.qty,
      entered: row.entered,
      source: row.source,
      expires,
      _systemSecurity: system?.security ?? null,
      _minVolume: row.min_volume ?? 1,
      capped: Boolean(row.capped),
    };
  });
}

function sideSummary(rows, bid) {
  let best = null;
  let volume = 0;
  for (const row of rows) {
    volume += row.quantity;
    if (best === null || (bid ? row.price > best : row.price < best)) best = row.price;
  }
  return { count: rows.length, best, volume };
}

// Adds jump counts from the player's location, then finds the best trade-off between price and
// distance on one side of the book.
//   baseline = the nearest order (best price breaks ties): what you get without travelling.
//   saving   = how much better than the baseline an order is, for the units you asked for.
//   perJump  = saving per jump travelled (an order in your own system counts as one jump).
// Best = highest perJump, so saving 200k over 2 jumps beats saving 200 ISK over 20.
function annotateSide(rows, bid, dist, qty) {
  for (const row of rows) {
    row.jumps = dist.get(row.systemId) ?? null;
    row.saving = 0;
    row.perJump = null;
  }
  const reachable = rows.filter((r) => r.jumps !== null);
  if (reachable.length === 0) return { nearest: null, best: null };

  const nearest = reachable.reduce((a, b) => {
    if (b.jumps !== a.jumps) return b.jumps < a.jumps ? b : a;
    return (bid ? b.price > a.price : b.price < a.price) ? b : a;
  });
  let best = null;
  for (const row of reachable) {
    const units = Math.min(qty, row.quantity);
    const gain = (bid ? row.price - nearest.price : nearest.price - row.price) * units;
    if (gain <= 0) continue;
    row.saving = gain;
    row.perJump = gain / Math.max(row.jumps, 1);
    if (!best || row.perJump > best.perJump
      || (row.perJump === best.perJump && row.jumps < best.jumps)) best = row;
  }
  return { nearest, best };
}

// ---- fit finder -----------------------------------------------------------
// Prices a pasted fit: the cheapest station for each item, and the one station where the whole
// fit costs least. Read-only, like the rest of this tool; the fit arrives as JSON in the query.

const FIT_MAX_ENTRIES = 120;
const typeByName = {
  get: (name) => withDb((db) => db.prepare(
    'SELECT type_id, name, category_id FROM market_types WHERE name = ? COLLATE NOCASE').get(name)),
};

// Cost of buying `qty` units from one station's sell orders (sorted cheapest first).
function fillCost(orders, qty) {
  let left = qty;
  let cost = 0;
  for (const order of orders) {
    if (left <= 0) break;
    const take = Math.min(left, order.quantity);
    cost += take * order.price;
    left -= take;
  }
  return { units: qty - left, cost, complete: left <= 0 };
}

const jumpKey = (jumps) => (jumps === null ? Infinity : jumps);

// Cheapest first. A station that can supply the whole quantity beats one that cannot; among
// stations that cannot, the one with the most stock wins. Ties go to the closer station.
function compareOffers(a, b) {
  if (a.complete !== b.complete) return a.complete ? -1 : 1;
  const byMoney = a.complete ? a.cost - b.cost : (b.units - a.units) || (a.cost - b.cost);
  if (byMoney) return byMoney;
  const ja = jumpKey(a.jumps); const jb = jumpKey(b.jumps);
  return ja === jb ? 0 : ja - jb;
}

function slimOffer(offer) {
  if (!offer) return null;
  return {
    stationId: offer.stationId,
    stationName: offer.stationName,
    security: offer.security,
    systemName: offer.systemName,
    regionName: offer.regionName,
    jumps: offer.jumps,
    units: offer.units,
    cost: offer.cost,
    unit: offer.units > 0 ? offer.cost / offer.units : null,
    complete: offer.complete,
  };
}

// "Saving" is what buying an item at its cheapest station saves over buying it at the best
// overall station (most items fully in stock first, then lowest total, then closest).
function handleFitFinder(params) {
  const regionId = intParam(params, 'regionId');
  const systemId = intParam(params, 'systemId');
  const fromId = intParam(params, 'from') ?? DEFAULT_LOCATION_ID;
  if ([regionId, systemId, fromId].some(Number.isNaN)) throw badRequest('bad regionId, systemId or from');
  if (!systems.has(fromId)) throw badRequest('unknown location');

  let entries;
  try { entries = JSON.parse(params.get('fit') || '[]'); } catch { throw badRequest('fit must be JSON'); }
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > FIT_MAX_ENTRIES) {
    throw badRequest(`fit must list 1 to ${FIT_MAX_ENTRIES} entries`);
  }

  // Resolve names to market types and merge duplicates. "Module, Charge" lines that match no
  // item as written are split into the two items.
  const wanted = new Map();
  const unresolved = [];
  const want = (row, qty, hull) => {
    const known = wanted.get(row.type_id);
    if (known) { known.qty = Math.min(known.qty + qty, 1_000_000_000); known.hull ||= hull; return; }
    wanted.set(row.type_id, {
      typeId: row.type_id, name: row.name, categoryId: row.category_id, qty, hull,
    });
  };
  for (const entry of entries) {
    const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, 120) : '';
    if (!name) continue;
    const qty = Number.isInteger(entry.qty) && entry.qty >= 1 ? Math.min(entry.qty, 1_000_000_000) : 1;
    const hull = entry.hull === true;
    const direct = typeByName.get(name);
    if (direct) { want(direct, qty, hull); continue; }
    const parts = name.includes(',') ? name.split(/,\s*/).filter(Boolean) : [];
    if (parts.length < 2) { unresolved.push(name); continue; }
    parts.forEach((part, i) => {
      const row = typeByName.get(part);
      if (row) want(row, i === 0 ? qty : 1, false);
      else unresolved.push(part);
    });
  }

  const dist = jumpsFrom(fromId);
  const perItem = [];
  for (const item of wanted.values()) {
    const rows = orderRows(item.typeId, regionId, systemId, false)
      .sort((a, b) => a.price - b.price);
    const byStation = new Map();
    for (const row of rows) {
      if (!byStation.has(row.stationId)) byStation.set(row.stationId, []);
      byStation.get(row.stationId).push(row);
    }
    const offers = new Map();
    for (const [stationId, list] of byStation) {
      const first = list[0];
      offers.set(stationId, {
        stationId,
        stationName: first.stationName,
        security: first.security,
        systemName: first.systemName,
        regionName: first.regionName,
        jumps: dist.get(first.systemId) ?? null,
        ...fillCost(list, item.qty),
      });
    }
    perItem.push({ item, offers });
  }

  // Whole-fit total per station: only items the station can supply in full count towards it.
  const stationIds = new Set();
  for (const { offers } of perItem) for (const id of offers.keys()) stationIds.add(id);
  const stationTotals = [...stationIds].map((stationId) => {
    let total = 0;
    let covered = 0;
    let label = null;
    const missing = [];
    for (const { item, offers } of perItem) {
      const offer = offers.get(stationId);
      if (offer) label ||= offer;
      if (offer?.complete) { total += offer.cost; covered += 1; } else missing.push(item.name);
    }
    return {
      stationId,
      stationName: label.stationName,
      security: label.security,
      systemName: label.systemName,
      regionName: label.regionName,
      jumps: label.jumps,
      total,
      covered,
      missing,
    };
  }).sort((a, b) => (a.missing.length - b.missing.length) || (a.total - b.total)
    || (jumpKey(a.jumps) === jumpKey(b.jumps) ? 0 : jumpKey(a.jumps) - jumpKey(b.jumps)));

  const best = stationTotals[0] ?? null;
  const items = perItem.map(({ item, offers }) => {
    const ranked = [...offers.values()].sort(compareOffers);
    const cheapest = ranked[0] ?? null;
    const atBest = best ? offers.get(best.stationId) ?? null : null;
    const saving = cheapest?.complete && atBest?.complete ? atBest.cost - cheapest.cost : null;
    return {
      typeId: item.typeId,
      name: item.name,
      categoryId: item.categoryId,
      qty: item.qty,
      hull: item.hull,
      cheapest: slimOffer(cheapest),
      atBest: slimOffer(atBest),
      saving,
      savingPct: saving !== null && atBest.cost > 0 ? (saving / atBest.cost) * 100 : null,
    };
  });

  let biggest = null;
  let splitSaving = 0;
  for (const item of items) {
    if (!item.saving || item.saving <= 0) continue;
    splitSaving += item.saving;
    if (!biggest || item.saving > biggest.saving) biggest = item;
  }

  return {
    location: { systemId: fromId, name: systemName(fromId) },
    scope: {
      regionName: regionId != null ? regionName(regionId) : 'All regions',
      systemName: systemId != null ? systemName(systemId) : null,
    },
    jumpsAvailable: gateGraph.size > 0,
    items,
    unresolved,
    best,
    stations: stationTotals.slice(0, 8),
    biggest: biggest ? { typeId: biggest.typeId, name: biggest.name, saving: biggest.saving } : null,
    splitSaving,
  };
}

const bridge = new Bridge(HANDSHAKE_PATH);
const typeById = {
  get: (typeId) => withDb((db) => db.prepare('SELECT type_id, name, category_id FROM market_types WHERE type_id = ?').get(typeId)),
};
const SELL_MAX_STOPS = 150;
const HELD_KARP_MAX = 12;

// Proceeds from selling `qty` units into one station's buy orders (sorted dearest first). A bid
// whose minimum volume is larger than what is left cannot take part.
// `room` limits the phantom (capped) bids the way the game does when a sale is paid: the ISK left
// (the smallest of the station, character and world room) and, for rare items, the sales left.
// null means no cap data: phantom bids are then taken at face value and only flagged.
function sellFill(orders, qty, room = null) {
  let left = qty;
  let proceeds = 0;
  let phantomIsk = 0;
  let phantomNormalIsk = 0;
  let capped = false;
  const rare = Boolean(room && room.rare);
  let isk = room ? room.isk : Infinity;
  let slots = room ? room.slots : Infinity;
  for (const order of orders) {
    if (left <= 0) break;
    if (order._minVolume > left) continue;
    let take = Math.min(left, order.quantity);
    if (order.capped) {
      if (room) {
        if (slots <= 0) { capped = true; continue; }
        const afford = Math.floor((isk + 1e-6) / order.price);
        if (afford < take) { take = afford; capped = true; }
        if (take <= 0) continue;
        isk -= take * order.price;
        if (rare) slots -= 1;
      }
      phantomIsk += take * order.price;
      if (!rare) phantomNormalIsk += take * order.price;
    }
    proceeds += take * order.price;
    left -= take;
  }
  return { units: qty - left, proceeds, complete: left <= 0, capped, phantomIsk, phantomNormalIsk };
}

// What the phantom bids at one station could still pay this character (see sellBudgetOf in the game's
// _secondary/phantomBids/server.js). null: no cap data, so nothing is limited.
function phantomRoom(budget, stationId, rare) {
  if (!budget || !budget.known) return null;
  if (!budget.running) return { rare, isk: 0, slots: 0 };
  const data = budget.data;
  const station = data.stations?.[stationId];
  if (!station || data.held) return { rare, isk: 0, slots: 0 };
  if (rare) {
    return {
      rare: true,
      isk: Math.min(data.player.rareIskLeft, data.world.rareIskLeft, data.world.iskLeft),
      slots: station.haltedRare ? 0 : Math.min(data.player.rareSalesLeft, station.rareSalesLeft),
    };
  }
  return {
    rare: false,
    isk: station.haltedNormal ? 0 : Math.min(station.iskLeft, data.player.iskLeft, data.world.iskLeft),
    slots: Infinity,
  };
}

// The game's room for capped bids, or {known:false} when the bridge cannot say (an older game server).
async function fetchPhantomBudget(characterID, typeIds) {
  try {
    const answer = await bridge.phantomBudget(characterID, typeIds);
    if (answer.online === false || answer.ok !== true) return { known: false };
    return { known: true, running: answer.running === true, data: answer.budget };
  } catch (error) {
    return { known: false };
  }
}

function slimSale(offer) {
  if (!offer) return null;
  return {
    stationId: offer.stationId,
    stationName: offer.stationName,
    security: offer.security,
    systemId: offer.systemId,
    systemName: offer.systemName,
    regionName: offer.regionName,
    jumps: offer.jumps,
    units: offer.units,
    proceeds: offer.proceeds,
    unit: offer.units > 0 ? offer.proceeds / offer.units : null,
    complete: offer.complete,
    phantom: offer.phantomIsk > 0 || Boolean(offer.capped),
    capped: Boolean(offer.capped),
    phantomNormalIsk: offer.phantomNormalIsk || 0,
  };
}

// Best trade-off between money and distance when selling. Same rule as annotateSide for buying:
// baseline = the nearest buyer; gain = extra ISK over it; best = highest gain per jump (a buyer in
// your own system counts as one jump). Without any gain the nearest buyer is the answer.
function pickOptimal(candidates, closest) {
  let best = closest;
  let bestPerJump = 0;
  for (const c of candidates) {
    const gain = c.proceeds - closest.proceeds;
    if (gain <= 0) continue;
    const perJump = gain / Math.max(c.jumps, 1);
    if (perJump > bestPerJump || (perJump === bestPerJump && best && c.jumps < best.jumps)) {
      best = c;
      bestPerJump = perJump;
    }
  }
  return best;
}

async function handleSellFinder(params) {
  const characterID = intParam(params, 'characterID');
  const regionId = intParam(params, 'regionId');
  const fromId = intParam(params, 'from') ?? DEFAULT_LOCATION_ID;
  if (!Number.isInteger(characterID) || characterID <= 0) throw badRequest('characterID is required');
  if ([regionId, fromId].some(Number.isNaN)) throw badRequest('bad regionId or from');
  if (!systems.has(fromId)) throw badRequest('unknown location');
  const source = params.get('source') === 'hangar' ? 'hangar' : 'cargo';
  const exclude = new Set((params.get('exclude') || '').split(',').map(Number).filter(Number.isInteger));
  const allowed = sellSecurityFilter(params);

  const answer = await bridge.playerInventory(characterID, source);
  if (answer.online === false) {
    return { online: false, reason: answer.error || 'The game server is not running.', items: [] };
  }
  if (answer.ok === false) throw badRequest(answer.error || 'inventory unavailable');

  // Merge stacks of one type; keep the ones the market has no listing for apart.
  const held = new Map();
  const unsellable = [];
  for (const item of answer.items ?? []) {
    const typeId = item.typeID;
    const known = held.get(typeId);
    if (known) { known.qty += item.quantity; continue; }
    const type = typeById.get(typeId);
    if (!type) {
      const prior = unsellable.find((u) => u.typeId === typeId);
      if (prior) prior.qty += item.quantity;
      else unsellable.push({ typeId, name: item.typeName ?? `Type ${typeId}`, qty: item.quantity });
      continue;
    }
    held.set(typeId, { typeId, name: type.name, qty: item.quantity });
  }

  const budget = await fetchPhantomBudget(characterID, [...held.keys()]);
  const rareTypes = new Set(budget.known && budget.running ? budget.data.rareTypes ?? [] : []);
  const dist = jumpsFrom(fromId);
  const items = [];
  const noBuyers = [];
  const stationAgg = new Map();
  for (const entry of held.values()) {
    if (exclude.has(entry.typeId)) { items.push({ ...entry, excluded: true }); continue; }
    const bids = orderRows(entry.typeId, regionId, null, true)
      .filter(allowed)
      .sort((a, b) => b.price - a.price);
    const byStation = new Map();
    for (const row of bids) {
      if (!byStation.has(row.stationId)) byStation.set(row.stationId, []);
      byStation.get(row.stationId).push(row);
    }
    const offers = [];
    let blockedByCap = false;
    for (const [stationId, list] of byStation) {
      const first = list[0];
      const fill = sellFill(list, entry.qty, phantomRoom(budget, stationId, rareTypes.has(entry.typeId)));
      if (fill.units <= 0) { if (fill.capped) blockedByCap = true; continue; }
      offers.push({
        stationId,
        stationName: first.stationName,
        security: first.security,
        systemId: first.systemId,
        systemName: first.systemName,
        regionName: first.regionName,
        jumps: dist.get(first.systemId) ?? null,
        ...fill,
      });
    }
    if (offers.length === 0) { noBuyers.push(blockedByCap ? { ...entry, capped: true } : entry); continue; }

    const reachable = offers.filter((o) => o.jumps !== null);
    const highest = [...offers].sort((a, b) => (b.proceeds - a.proceeds)
      || (jumpKey(a.jumps) - jumpKey(b.jumps)))[0];
    const closest = reachable.length
      ? reachable.reduce((a, b) => ((b.jumps !== a.jumps ? b.jumps < a.jumps : b.proceeds > a.proceeds) ? b : a))
      : null;
    const optimal = closest ? pickOptimal(reachable, closest) : null;
    items.push({
      ...entry,
      highest: slimSale(highest),
      closest: slimSale(closest),
      optimal: slimSale(optimal),
      leftover: entry.qty - highest.units,
    });
    for (const offer of offers) {
      let agg = stationAgg.get(offer.stationId);
      if (!agg) {
        agg = { ...slimSale(offer), proceeds: 0, units: 0, covered: 0, names: new Set() };
        stationAgg.set(offer.stationId, agg);
      }
      agg.proceeds += offer.proceeds;
      agg.phantomNormalIsk = (agg.phantomNormalIsk || 0) + offer.phantomNormalIsk;
      agg.covered += 1;
      agg.names.add(entry.typeId);
    }
  }

  // Everything at its own highest buy order: one stop per station used.
  const stops = new Map();
  let highestTotal = 0;
  for (const item of items) {
    if (!item.highest) continue;
    highestTotal += item.highest.proceeds;
    const h = item.highest;
    if (!stops.has(h.stationId)) {
      stops.set(h.stationId, {
        stationId: h.stationId, stationName: h.stationName, security: h.security, systemId: h.systemId,
        systemName: h.systemName, jumps: h.jumps, proceeds: 0, phantomNormalIsk: 0, items: [],
      });
    }
    const stop = stops.get(h.stationId);
    stop.proceeds += h.proceeds;
    stop.phantomNormalIsk += h.phantomNormalIsk;
    stop.items.push({ typeId: item.typeId, name: item.name, units: h.units, proceeds: h.proceeds });
  }

  // The caps are per station and per character, not per item, so the items above can each fit while the
  // sum does not: take the excess off the stop, then whatever the character's own day cannot hold.
  let planCut = 0;
  if (budget.known && budget.running && budget.data) {
    let planPhantom = 0;
    for (const stop of stops.values()) {
      const over = Math.max(0, stop.phantomNormalIsk - phantomRoom(budget, stop.stationId, false).isk);
      stop.proceeds -= over;
      planCut += over;
      planPhantom += stop.phantomNormalIsk - over;
    }
    planCut += Math.max(0, planPhantom - Math.min(budget.data.player.iskLeft, budget.data.world.iskLeft));
    highestTotal -= planCut;
  }

  // One station for everything: what each station would pay for the whole (sellable) list.
  const sellable = items.filter((i) => i.highest);
  const candidates = [...stationAgg.values()].map((agg) => {
    const { names, ...rest } = agg;
    const missing = sellable.filter((i) => !names.has(i.typeId)).map((i) => i.name);
    const room = phantomRoom(budget, agg.stationId, false);
    const over = room && budget.running ? Math.max(0, (agg.phantomNormalIsk || 0) - room.isk) : 0;
    return { ...rest, total: agg.proceeds - over, missing };
  });
  const reachableStations = candidates.filter((c) => c.jumps !== null);
  const closestStation = reachableStations.length
    ? reachableStations.reduce((a, b) => ((b.jumps !== a.jumps ? b.jumps < a.jumps : b.total > a.total) ? b : a))
    : null;
  const optimalStation = closestStation
    ? pickOptimal(reachableStations.map((c) => ({ ...c, proceeds: c.total })), closestStation && { ...closestStation, proceeds: closestStation.total })
    : null;
  const byTotal = [...candidates].sort((a, b) => (b.total - a.total) || (jumpKey(a.jumps) - jumpKey(b.jumps)));
  const slimStation = (c) => c && {
    stationId: c.stationId, stationName: c.stationName, security: c.security, systemId: c.systemId,
    systemName: c.systemName, regionName: c.regionName, jumps: c.jumps, total: c.total,
    covered: c.covered, missing: c.missing,
  };

  return {
    online: true,
    source,
    reason: answer.reason ?? null,
    location: { systemId: fromId, name: systemName(fromId) },
    jumpsAvailable: gateGraph.size > 0,
    items,
    noBuyers,
    unsellable,
    // Capped (phantom) bids: how the page knows what they pay. known=false: the game server is older than
    // this page, so they are shown at face value and flagged.
    caps: {
      known: budget.known,
      running: budget.known ? budget.running : null,
      playerLeft: budget.known && budget.running ? budget.data.player.iskLeft : null,
    },
    highestPlan: { total: highestTotal, cut: planCut, stops: [...stops.values()].sort((a, b) => b.proceeds - a.proceeds) },
    oneStation: {
      closest: slimStation(closestStation),
      optimal: slimStation(optimalStation),
      highest: slimStation(byTotal[0]),
      stations: byTotal.slice(0, 8).map(slimStation),
    },
  };
}

// Visiting order for a set of stops, starting in `from` and not coming back. Several stops in one
// system cost nothing extra, so the tour is over the distinct systems. Exact up to 12 systems
// (Held-Karp); beyond that nearest-neighbour then 2-opt, which is good but not guaranteed best.
function tourOrder(matrix, n) {
  // matrix[i][j]: jumps between node i and node j; node 0 is the start.
  if (n <= 1) return [];
  if (n - 1 <= HELD_KARP_MAX) {
    const m = n - 1; // stops are nodes 1..m
    const size = 1 << m;
    const dp = Array.from({ length: size }, () => new Array(m).fill(Infinity));
    const prev = Array.from({ length: size }, () => new Array(m).fill(-1));
    for (let j = 0; j < m; j += 1) dp[1 << j][j] = matrix[0][j + 1];
    for (let mask = 1; mask < size; mask += 1) {
      for (let j = 0; j < m; j += 1) {
        const here = dp[mask][j];
        if (here === Infinity) continue;
        for (let k = 0; k < m; k += 1) {
          if (mask & (1 << k)) continue;
          const next = mask | (1 << k);
          const cost = here + matrix[j + 1][k + 1];
          if (cost < dp[next][k]) { dp[next][k] = cost; prev[next][k] = j; }
        }
      }
    }
    let end = 0;
    for (let j = 1; j < m; j += 1) if (dp[size - 1][j] < dp[size - 1][end]) end = j;
    const order = [];
    let mask = size - 1;
    for (let j = end; j !== -1;) { order.push(j + 1); const p = prev[mask][j]; mask &= ~(1 << j); j = p; }
    return order.reverse();
  }
  const left = new Set(Array.from({ length: n - 1 }, (_, i) => i + 1));
  const order = [];
  let here = 0;
  while (left.size) {
    let pick = null;
    for (const c of left) if (pick === null || matrix[here][c] < matrix[here][pick]) pick = c;
    order.push(pick); left.delete(pick); here = pick;
  }
  const length = (seq) => seq.reduce((sum, node, i) => sum + matrix[i ? seq[i - 1] : 0][node], 0);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < order.length - 1; i += 1) {
      for (let j = i + 1; j < order.length; j += 1) {
        const flipped = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        if (length(flipped) < length(order)) { order.splice(0, order.length, ...flipped); improved = true; }
      }
    }
  }
  return order;
}

// "stops" is "stationId:systemId,..." from the finder's highest-order plan.
function handleSellRoute(params) {
  const fromId = intParam(params, 'from') ?? DEFAULT_LOCATION_ID;
  if (Number.isNaN(fromId) || !systems.has(fromId)) throw badRequest('unknown location');
  const stops = [];
  for (const part of (params.get('stops') || '').split(',').filter(Boolean)) {
    const [stationId, systemId] = part.split(':').map(Number);
    if (!Number.isInteger(stationId) || !Number.isInteger(systemId) || !systems.has(systemId)) {
      throw badRequest('bad stops');
    }
    stops.push({ stationId, systemId });
  }
  if (stops.length === 0 || stops.length > SELL_MAX_STOPS) throw badRequest(`stops must list 1 to ${SELL_MAX_STOPS} stations`);

  // Distinct systems; node 0 is where the player is.
  const nodes = [fromId];
  for (const stop of stops) if (!nodes.includes(stop.systemId)) nodes.push(stop.systemId);
  const maps = nodes.map((id) => jumpsFrom(id));
  const unreachable = nodes.slice(1).filter((id) => !maps[0].has(id));
  const live = nodes.filter((id, i) => i === 0 || maps[0].has(id));
  const liveMaps = live.map((id) => maps[nodes.indexOf(id)]);
  const matrix = live.map((_, i) => live.map((id) => liveMaps[i].get(id) ?? 0));
  const order = tourOrder(matrix, live.length);

  const legs = [];
  let total = 0;
  let at = 0;
  for (const node of order) {
    const jumps = matrix[at][node];
    total += jumps;
    const systemId = live[node];
    legs.push({
      systemId,
      systemName: systemName(systemId),
      jumps,
      cumulative: total,
      stationIds: stops.filter((s) => s.systemId === systemId).map((s) => s.stationId),
    });
    at = node;
  }
  // A stop in the player's own system is visited first, for free.
  const here = stops.filter((s) => s.systemId === fromId).map((s) => s.stationId);
  return {
    from: { systemId: fromId, name: systemName(fromId), stationIds: here },
    exact: live.length - 1 <= HELD_KARP_MAX,
    totalJumps: total,
    legs,
    unreachable: unreachable.map((id) => ({ systemId: id, name: systemName(id) })),
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

// ---- Stock the Living Universe made (the rule is in luMadeStock.js) ----
const LU_MADE_KEEP_MS = 60_000;
let luMade = { atMs: 0, pairs: new Set() };

function luMadeStock(nowMs = Date.now()) {
  if (luMade.atMs && nowMs - luMade.atMs < LU_MADE_KEEP_MS) return luMade.pairs;
  const rows = withDb((db) => db.prepare(
    "SELECT station_id AS s, type_id AS t, reason AS r, delta_quantity AS d, quantity_after AS qa, applied_at AS a " +
    "FROM seed_stock_adjustments WHERE reason LIKE 'living freight delivery%' OR reason LIKE 'living economy automatic%' " +
    "OR reason LIKE 'npc-restock%'").all());
  luMade = { atMs: nowMs, pairs: luMadeRule.pairsFrom(rows) };
  return luMade.pairs;
}

const unmarkLuMade = (answer, nowMs = Date.now()) => luMadeRule.unmark(answer, luMadeStock(nowMs));

module.exports = { fit: handleFitFinder, sell: handleSellFinder, route: handleSellRoute, luMadeStock, unmarkLuMade };
