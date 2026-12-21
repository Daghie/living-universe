"use strict";

// The Money > Market page's data (corp selling v2, V-11, plan 3.7), computed
// here so the window only draws it. Nothing is stored: it reads what the
// trader, the sale runs, the sale builds, the pressure book and the cost
// ledger already keep.
//
//   describe(corpID) -> {
//     kpis: [[caption, value, small, tone]],      the five figures on top
//     cards: [[title, rows, note]]   Selling now (outbox lines and sale runs),
//       Building for buy orders (jobs, then the top 5 skipped candidates with
//       a one-word reason), Price pressure (per type, per region), Trade
//       division no buyer, Recent sales
//   }
//
// Rows are [head, detail] text pairs; a KPI's tone is "good" or "warn".
// deps: { surplus (lib/jobs/surplusSales), runs (lib/market/
// saleRuns listRuns), costs (costLedger), pressure (pressureBook), board
// (industryWorker saleBoard), stationName(id), regionName(regionID,
// stationID), regionOf(stationID), hqOf(corpID), now() }.

const model = require("./pressureModel");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const OPEN_RUN_STAGES = new Set(["taking", "taken", "moved", "sold"]);
const DEAD_LINE_STAGES = new Set(["failed", "lost", "returned", "carrying", "handing"]);
const RUN_WORDS = { taking: "loading", taken: "on the way", moved: "at the station", sold: "being paid" };
// A bid pushed under this much is back to normal for the page.
const BACK_TO = 0.02;
const MAX_ROWS = 8;

const num = (value) => Number(value) || 0;

function isk(value) {
  const n = Math.abs(num(value));
  const sign = num(value) < 0 ? "-" : "";
  // The thresholds sit where the rounded figure would read 1000 of the unit below.
  if (n >= 999.95e6) return `${sign}${(n / 1e9).toFixed(1)}B`;
  if (n >= 999.5e3) return `${sign}${(n / 1e6).toFixed(1)}M`;
  if (n >= 999.5) return `${sign}${Math.round(n / 1e3)}K`;
  return `${sign}${Math.round(n)}`;
}

function ago(ms) {
  const minutes = Math.max(0, Math.round(num(ms) / 60000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}

const rowsOr = (rows, nothing) => (rows.length ? rows : [[nothing, ""]]);
const count = (value) => Math.round(num(value)).toLocaleString("en-US");

function createMarketPage(deps = {}) {
  const now = typeof deps.now === "function" ? deps.now : () => Date.now();
  const stationName = typeof deps.stationName === "function" ? deps.stationName : (id) => `station ${id}`;
  const regionName = typeof deps.regionName === "function" ? deps.regionName : (id) => `region ${id}`;
  const regionOf = typeof deps.regionOf === "function" ? deps.regionOf : () => 0;
  const hqOf = typeof deps.hqOf === "function" ? deps.hqOf : () => 0;
  const typeName = typeof deps.typeName === "function" ? deps.typeName : (id) => `type ${id}`;
  const params = model.PARAMS;
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch (_) {
      return fallback;
    }
  };

  // Lines waiting in the outbox, grouped by what, where and state, then the
  // sale runs under way.
  function sellingRows(corpID) {
    const groups = new Map();
    for (const line of safe(() => deps.surplus.outbox(corpID), [])) {
      const at = line.hubID || hqOf(corpID);
      let where = `at ${stationName(at)}`;
      let state = "waiting for the trader";
      if (line.stage === "planned" || line.stage === "sending") state = "selling now";
      else if (line.toStationID) {
        where = `to ${stationName(line.toStationID)}`;
        state = "waiting for a run";
      } else if (line.cooling) state = "paused after a miss";
      const key = `${line.typeID}|${where}|${state}`;
      const group = groups.get(key) || { name: line.name, where, state, quantity: 0, net: 0 };
      group.quantity += line.quantity;
      group.net += line.quantity * num(line.net);
      groups.set(key, group);
    }
    const rows = [...groups.values()].map((group) => [
      `${count(group.quantity)} x ${group.name}`,
      `${group.where}${group.net > 0 ? `, about ${isk(group.net)} net` : ""}, ${group.state}`,
    ]);
    const runs = safe(() => deps.runs.listRuns(corpID), []).filter((run) => OPEN_RUN_STAGES.has(run.stage));
    let runNet = 0;
    for (const run of runs) {
      // Lines that failed or were lost, or came back unsold, bring nothing.
      const net = run.proceeds !== undefined ? num(run.proceeds)
        : (run.lines || []).filter((line) => !DEAD_LINE_STAGES.has(line.stage)).reduce((sum, line) => sum + num(line.quantity) * num(line.net), 0);
      runNet += net;
      rows.push([
        `Run to ${stationName(run.stationID)}`,
        `${(run.lines || []).length} ${(run.lines || []).length === 1 ? "line" : "lines"}${net > 0 ? `, about ${isk(net)} net` : ""}, ${RUN_WORDS[run.stage] || run.stage}`,
      ]);
    }
    return { rows, runs: runs.length, runNet, lines: groups.size };
  }

  // Per type the corp sold: per region, how far its own selling pushed the
  // bid (1 - impact of the pressure there) and when it is back to BACK_TO.
  // LU: the book is shared by every corp; with pressure.ownLedger the figures
  // are this corp's own share (its regions and its own stations: never
  // another corp's sales); a book without it shows the shared one.
  function pressureRows(corpID) {
    const own = typeof deps.pressure.ownLedger === "function";
    const book = safe(() => (own ? deps.pressure.ownLedger(corpID) : deps.pressure.ledger()), null);
    if (!book) return [];
    const at = now();
    const byType = new Map();
    const slot = (typeID, regionID) => {
      if (!byType.has(typeID)) byType.set(typeID, new Map());
      const regions = byType.get(typeID);
      if (!regions.has(regionID)) regions.set(regionID, { region: 0, station: 0, stationID: 0 });
      return regions.get(regionID);
    };
    const live = (entry) => model.decay(num(entry && entry.p), at - num(entry && entry.atMs), params);
    for (const [key, entry] of Object.entries(book.regions || {})) {
      const [typeID, regionID] = key.split(":").map(Number);
      slot(typeID, regionID).region = live(entry);
    }
    for (const [key, entry] of Object.entries(book.stations || {})) {
      const [typeID, stationID] = key.split(":").map(Number);
      const regionID = regionOf(stationID);
      const there = slot(typeID, regionID);
      const pressure = live(entry);
      if (pressure > there.station) {
        there.station = pressure;
        there.stationID = stationID;
      }
    }
    const backAt = -Math.log((1 - BACK_TO - params.impactFloor) / (params.impactCeiling - params.impactFloor));
    const rows = [];
    for (const [typeID, regions] of byType) {
      const parts = [];
      let worst = 0;
      for (const [regionID, there] of regions) {
        const pressure = there.region + there.station;
        const down = 1 - model.impact(pressure, params);
        if (down < BACK_TO) continue;
        worst = Math.max(worst, down);
        const hours = params.halfLifeHours * Math.log2(pressure / backAt);
        parts.push(`${safe(() => regionName(regionID, there.stationID), `region ${regionID}`)}: ${Math.round(down * 100)}% down, back to ${Math.round(BACK_TO * 100)}% in about ${Math.max(1, Math.round(hours))} h`);
      }
      if (parts.length) rows.push({ worst, row: [typeName(typeID), parts.join("; ")] });
    }
    return rows.sort((a, b) => b.worst - a.worst).slice(0, MAX_ROWS).map((entry) => entry.row);
  }

  function describe(corporationID) {
    const corpID = Math.trunc(num(corporationID));
    const at = now();
    const sales = safe(() => deps.surplus.recentSales(corpID), []);
    const day = sales.filter((sale) => !sale.unpaid && at - num(sale.atMs) < DAY_MS);
    const selling = sellingRows(corpID);
    const sale = safe(() => deps.board(corpID), { building: [], skipped: [], pipeline: 0 });
    const costs = safe(() => deps.costs.totals(corpID), { other: 0, total: 0 });
    const buildProfit = sale.building.reduce((sum, job) => sum + (job.unitProfit > 0 ? job.unitProfit * job.units : 0), 0);
    const covered = num(sale.pipeline) >= num(costs.other);
    const blocked = safe(() => deps.surplus.blockedOf(corpID), []);
    return {
      kpis: [
        ["Sold 24 h", isk(day.reduce((sum, entry) => sum + num(entry.value), 0)), `${day.length} ${day.length === 1 ? "sale" : "sales"}`, null],
        ["Selling now", `${selling.lines} ${selling.lines === 1 ? "line" : "lines"}`, null, null],
        ["On runs", String(selling.runs), selling.runNet > 0 ? `${isk(selling.runNet)} net` : null, null],
        ["Building for sale", String(sale.building.length), buildProfit > 0 ? `${isk(buildProfit)} profit` : null, null],
        ["Profit / 7 d costs", `${isk(sale.pipeline)} / ${isk(costs.other)}`, null, covered ? "good" : "warn"],
      ],
      // [title, rows, note]: the window draws each as a card; an empty card says why.
      cards: [
        ["Selling now", rowsOr(selling.rows.slice(0, MAX_ROWS * 2), "Nothing is being sold."), null],
        ["Building for buy orders", rowsOr([
          ...sale.building.slice(0, MAX_ROWS).map((job) => [
            `${count(job.units)} x ${job.name}`,
            `${job.net > 0 ? `bid ${isk(job.net)} net each` : "bid not known"}${job.unitProfit === null ? "" : `, ${isk(job.unitProfit)} profit each`}, ${job.stage === "installed" ? "building" : "starting"}`,
          ]),
          ...sale.skipped.slice(0, 5).map((entry) => [`Skipped: ${entry.name}`, entry.why]),
        ], "No sale builds."), null],
        ["Price pressure", rowsOr(pressureRows(corpID), "The corp has not pushed any bid down."), "its own selling, per region"],
        ["Trade division, no buyer", rowsOr(blocked.slice(0, MAX_ROWS).map((line) => [
          `${count((line.items || []).reduce((sum, item) => sum + num(item.quantity), 0))} x ${line.name}`,
          line.reason === "NO_BUYER" ? "nobody buys it" : line.reason === "HELD" ? (line.resting ? "waits for the bid to recover" : line.minVolume ? "the bid takes only larger amounts" : line.atCost ? "bids are under its unit cost" : line.pressedOut ? "the corp's own selling pushed the bid down" : "bids are under the hold line") : String(line.text || "").slice(0, 120),
        ]), "Nothing waits for a buyer."), null],
        ["Recent sales", rowsOr(sales.slice(0, MAX_ROWS).map((entry) => [
          entry.unpaid ? String(entry.note || "unpaid") : `${isk(entry.value)} ISK`,
          `${(entry.lines || []).map((line) => `${count(line.quantity)} x ${line.name}`).join(", ")}${entry.where ? ` at ${entry.where}` : ""}, ${ago(at - num(entry.atMs))}`,
        ]), "No sales yet."), null],
      ],
    };
  }

  return Object.freeze({ describe });
}

// The running page's data, for lib/luCommandBridge.js (set by lib/wiring.js).
let active = null;
const setActiveMarketPage = (page) => {
  active = page || null;
};
const getActiveMarketPage = () => active;

module.exports = { createMarketPage, getActiveMarketPage, isk, setActiveMarketPage };
