"use strict";

const owners = require("./factionProductionOwners");

// A read-only view for shortage planning. Keep balances local: a sibling
// corporation can share custody at this station, but a remote base must send a
// hauler or receive the pilot before any of its items can be issued here.
function auditDeploymentSupply({ actors, pool, resolveFit, catalog, reserveDepth = 2 }) {
  const balances = pool.listBalances();
  const local = new Map(), remote = new Map();
  for (const row of balances) {
    const id = `${row.factionID}:${row.stationID}:${row.typeID}`;
    local.set(id, Number(row.available) || 0);
    const typeKey = `${row.factionID}:${row.typeID}`;
    if (!remote.has(typeKey)) remote.set(typeKey, []);
    if (row.available > 0) remote.get(typeKey).push({ stationID: Number(row.stationID), quantity: Number(row.available) });
  }
  const remaining = new Map(local), stations = new Map();
  const getStation = (factionID, stationID) => {
    const id = `${factionID}:${stationID}`;
    if (!stations.has(id)) stations.set(id, { factionID, stationID, pilots: 0, targets: new Map(),
      pendingCompleteFits: [], sourceBlockers: [] });
    return stations.get(id);
  };
  for (const actor of Object.values(actors || {}).sort((a, b) => String(a.actorID).localeCompare(String(b.actorID)))) {
    const owner = owners.getEmployer(actor.corporationID);
    const stationID = Number(actor.homeStationID);
    if (!owner || !(stationID > 0)) continue;
    const station = getStation(owner.factionID, stationID);
    station.pilots++;
    const fit = resolveFit(actor);
    if (!fit?.items?.length) {
      station.sourceBlockers.push({ actorID: actor.actorID, code: "INVALID_COMPLETE_FIT" });
      continue;
    }
    const packages = actor.miningFits
      ? require("../../../_secondary/multiRoleMiningFits").reservePackages(actor, resolveFit, reserveDepth)
      : Array.from({ length: reserveDepth + Number(actor.stockDrawn !== true) }, (_, index) => ({
        items: fit.items, kind: actor.stockDrawn !== true && index === 0 ? "initial-issue" : "spare" }));
    for (const pack of packages) for (const item of pack.items) station.targets.set(item.typeID,
      (station.targets.get(item.typeID) || 0) + item.quantity);
    for (const [copy, pack] of packages.entries()) {
      const missing = pack.items.map(item => ({ typeID: item.typeID,
        quantity: Math.max(0, item.quantity - (remaining.get(`${owner.factionID}:${stationID}:${item.typeID}`) || 0)) }))
        .filter(item => item.quantity > 0);
      if (!missing.length) {
        for (const item of pack.items) {
          const id = `${owner.factionID}:${stationID}:${item.typeID}`;
          remaining.set(id, remaining.get(id) - item.quantity);
        }
        continue;
      }
      station.pendingCompleteFits.push({ actorID: actor.actorID, corporationID: Number(actor.corporationID),
        shipTypeID: Number(actor.shipTypeID), kind: pack.kind,
        copy: copy + 1, items: pack.items, missing });
    }
  }
  return [...stations.values()].sort((a, b) => a.factionID - b.factionID || a.stationID - b.stationID).map(station => {
    const targets = [...station.targets].sort(([a], [b]) => a - b).map(([typeID, quantity]) => {
      const available = local.get(`${station.factionID}:${station.stationID}:${typeID}`) || 0;
      return { typeID, quantity, available, shortfall: Math.max(0, quantity - available) };
    });
    for (const target of targets.filter(row => row.shortfall > 0)) {
      const otherStations = (remote.get(`${station.factionID}:${target.typeID}`) || [])
        .filter(row => row.stationID !== station.stationID);
      station.sourceBlockers.push({ typeID: target.typeID, missingQuantity: target.shortfall,
        code: !catalog.getGood(target.typeID) ? "UNMODELED_SUPPLY_ITEM"
          : otherStations.length ? "REMOTE_STOCK_REQUIRES_TRAVEL_OR_HAULER" : "NO_CONFIRMED_SUPPLIER",
        otherStations });
    }
    return { factionID: station.factionID, stationID: station.stationID, pilots: station.pilots,
      targets, pendingCompleteFits: station.pendingCompleteFits, sourceBlockers: station.sourceBlockers };
  });
}

module.exports = { auditDeploymentSupply };
