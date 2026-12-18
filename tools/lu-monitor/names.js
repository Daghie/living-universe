"use strict";
// Place and hull name lookup for LU-Monitor.
//
// Reads the cache produced by build_names.js. The panel degrades to raw IDs
// when the cache is absent, so a missing cache is a cosmetic problem rather
// than a failure.

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_CACHE = path.join(__dirname, "names.json");

function asInt(value, fallback = 0) {
  const number = parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

// ID to name lookups, with graceful fallbacks.
class NameBook {
  constructor({
    systems = null,
    stations = null,
    belts = null,
    gates = null,
    hulls = null,
    generatedAtMs = 0,
    source = null,
  } = {}) {
    this._systems = systems || {};
    this._stations = stations || {};
    this._belts = belts || {};
    this._gates = gates || {};
    this._hulls = hulls || {};
    this.generatedAtMs = generatedAtMs;
    this.source = source;
    this.loaded =
      Object.keys(this._systems).length > 0 ||
      Object.keys(this._stations).length > 0;
    // Built on demand: only the bots tab searches by name, and it costs a pass
    // over 8,490 systems.
    this._systemSearchIndex = null;
    this._stationSearchIndex = null;
  }

  static load(cachePath = DEFAULT_CACHE) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {
      return new NameBook({ source: null });
    }
    return new NameBook({
      systems: payload.systems || {},
      stations: payload.stations || {},
      belts: payload.belts || {},
      gates: payload.gates || {},
      hulls: payload.hulls || {},
      generatedAtMs: payload.generatedAtMs || 0,
      source: cachePath,
    });
  }

  // False for a cache built before hulls, belts and gates were added.
  get hasHulls() {
    return Object.keys(this._hulls).length > 0;
  }

  // Return {id, name, region, security}; name falls back to the ID.
  system(systemID) {
    systemID = asInt(systemID);
    if (!systemID) return null;
    const record = this._systems[String(systemID)] || {};
    return {
      id: systemID,
      name: record.name || `System ${systemID}`,
      region: record.region !== undefined ? record.region : null,
      security: record.security !== undefined ? record.security : null,
      resolved: Boolean(record.name),
    };
  }

  // Return {id, name, systemID}; name falls back to the ID.
  station(stationID) {
    stationID = asInt(stationID);
    if (!stationID) return null;
    const record = this._stations[String(stationID)] || {};
    return {
      id: stationID,
      name: record.name || `Station ${stationID}`,
      systemID: record.systemID || 0,
      resolved: Boolean(record.name),
    };
  }

  // Asteroid belt name, e.g. "Sukirah IX - Asteroid Belt 2".
  belt(beltID) {
    return NameBook._flatName(this._belts, beltID, "Belt");
  }

  // Stargate name, e.g. "Stargate (Tama)".
  gate(gateID) {
    return NameBook._flatName(this._gates, gateID, "Gate");
  }

  // Ship type name, e.g. "Venture".
  hull(typeID) {
    return NameBook._flatName(this._hulls, typeID, "Type");
  }

  // Systems whose name matches `text`, or the one it names by ID.
  //
  // For the bots tab's system box, so it works with the game server down.
  // Exact matches sort first, then prefix, then substring; ties break on name
  // so the order is stable between polls.
  findSystems(text, limit = 20) {
    text = String(text == null ? "" : text).trim();
    if (!text) return [];
    if (/^\d+$/.test(text)) {
      const found = this.system(parseInt(text, 10));
      return found && found.resolved ? [found] : [];
    }

    const needle = text.toLowerCase();
    if (this._systemSearchIndex === null) {
      this._systemSearchIndex = [];
      for (const [systemID, record] of Object.entries(this._systems)) {
        const name = (record || {}).name;
        if (name) {
          this._systemSearchIndex.push([String(name).toLowerCase(), systemID]);
        }
      }
    }

    const matches = [];
    for (const [folded, systemID] of this._systemSearchIndex) {
      const position = folded.indexOf(needle);
      if (position < 0) continue;
      const rank = folded === needle ? 0 : position === 0 ? 1 : 2;
      matches.push([rank, folded, systemID]);
    }
    matches.sort((a, b) =>
      a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) ||
      (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)
    );
    return matches
      .slice(0, limit)
      .map(([, , systemID]) => this.system(parseInt(systemID, 10)));
  }

  // b26 L5: stations whose name matches `text`, or the one it names by ID, for the Market
  // tab's "Load station" box. Same ranking as findSystems; the index is built on first use.
  findStations(text, limit = 20) {
    text = String(text == null ? "" : text).trim();
    if (!text) return [];
    if (/^\d+$/.test(text)) {
      const found = this.station(parseInt(text, 10));
      return found && found.resolved ? [found] : [];
    }
    const needle = text.toLowerCase();
    if (this._stationSearchIndex === null) {
      this._stationSearchIndex = [];
      for (const [stationID, record] of Object.entries(this._stations)) {
        const name = (record || {}).name;
        if (name) this._stationSearchIndex.push([String(name).toLowerCase(), stationID]);
      }
    }
    const matches = [];
    for (const [folded, stationID] of this._stationSearchIndex) {
      const position = folded.indexOf(needle);
      if (position < 0) continue;
      matches.push([folded === needle ? 0 : position === 0 ? 1 : 2, folded, stationID]);
    }
    matches.sort((a, b) =>
      a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) ||
      (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)
    );
    return matches
      .slice(0, limit)
      .map(([, , stationID]) => this.station(parseInt(stationID, 10)));
  }

  static _flatName(table, itemID, fallbackLabel) {
    itemID = asInt(itemID);
    if (!itemID) return null;
    const name = table[String(itemID)];
    return {
      id: itemID,
      name: name || `${fallbackLabel} ${itemID}`,
      resolved: Boolean(name),
    };
  }
}

module.exports = { NameBook, DEFAULT_CACHE };
