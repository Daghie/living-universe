"use strict";

// Phantom bids: the durable half. Three small row groups in ONE gameStore table
// (phantomBidState), never the market rows themselves:
//   meta      one row: world salt, kill-switch and world-hold flags, last reconcile, last UTC day
//   stations  one record per NPC station: its cycle (number, id, start, next roll), budget and
//             spend, fingerprints (last 8), what sold this cycle (for price decay), halted flag
//   daily     one row: today's world/player/station/item counters
// The 100k+ market rows live in the market daemon (source = phantom). They are NOT copied here: a
// cycle is rebuilt exactly from salt + station + cycle number, so the table stays a few MB.
//
// `repo` is a tiny surface (read/writeRow/removeRow/writeGroup) so tests run on a memory double and
// production runs on the ownership-checked tableRepository (see tableAdapter in server.js).

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function emptyDaily(dayKey = 0) {
  return { dayKey, worldPaid: 0, rarePaid: 0, units: 0, sales: 0, playerPaid: {}, playerRarePaid: {}, playerRareSales: {}, stationPaid: {},
    itemPaid: {}, itemUnits: {}, refused: {} };
}

function createPhantomState({ repo }) {
  let meta = null;
  let daily = null;
  let stations = null;

  function loadMeta() {
    if (!meta) {
      const row = repo.read("meta").main;
      meta = row && typeof row === "object" ? clone(row) : { salt: null, worldHalted: false, killSwitchEngaged: false,
        lastReconcileAtMs: 0, lastReconcile: null, lastDay: null, startedAtMs: 0 };
    }
    return meta;
  }

  function loadDaily() {
    if (!daily) {
      const row = repo.read("daily").current;
      daily = row && typeof row === "object" ? clone(row) : emptyDaily();
    }
    return daily;
  }

  function loadStations() {
    if (!stations) {
      stations = new Map();
      for (const [key, value] of Object.entries(repo.read("stations"))) {
        if (value && typeof value === "object") stations.set(Number(key), clone(value));
      }
    }
    return stations;
  }

  return {
    getMeta: loadMeta,
    saveMeta() {
      return repo.writeRow("meta", "main", loadMeta());
    },
    getDaily: loadDaily,
    saveDaily() {
      return repo.writeRow("daily", "current", loadDaily());
    },
    resetDaily(dayKey) {
      daily = emptyDaily(dayKey);
      return repo.writeRow("daily", "current", daily);
    },
    getStation(stationID) {
      return loadStations().get(Number(stationID)) || null;
    },
    saveStation(record) {
      const id = Number(record.stationID);
      const stored = clone(record);
      loadStations().set(id, stored);
      return repo.writeRow("stations", String(id), stored);
    },
    // Bulk create (first start): one group write instead of 5,000 row writes.
    saveStations(records) {
      const map = loadStations();
      const group = {};
      for (const record of records) {
        const stored = clone(record);
        map.set(Number(record.stationID), stored);
        group[String(record.stationID)] = stored;
      }
      return repo.writeGroup("stations", Object.fromEntries([...map].map(([id, value]) => [String(id), value])));
    },
    listStations() {
      return [...loadStations().values()];
    },
    stationCount() {
      return loadStations().size;
    },
  };
}

module.exports = { createPhantomState, emptyDaily };
