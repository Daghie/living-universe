"use strict";

const { accrueLane } = require("./accrual");

// Planet lanes and their virtual stock, inside the faction stock owner's own
// transaction (`livingFactionResources`). A lane row holds its clock and the
// finite goods made there; nothing here touches station balances except
// through the owner's custody operation that a real hauler's pickup creates.
//
// Rows (livingCorporationStock table, one row per entity):
//   /factionPlanetaryLanesByID/<factionID>:<planetID>:<lane>
//   /factionPlanetaryReceiptsByID/<factionID>:<serial % 256>
//   /factionPlanetaryReceiptSerial/<factionID>
const LANES = "/factionPlanetaryLanesByID";
const RECEIPT_RING = 256;
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
const laneKey = (factionID, planetID, lane) => `${Number(factionID)}:${Number(planetID)}:${Number(lane)}`;

function createPlanetaryHoldings({ read, readRow, put, transaction, receipt, normalize, operationPath,
  identity, authorizeTransport, fence, pendingRows = () => null, observeLaneChanges = () => {}, now = Date.now }) {
  const lanePath = id => `${LANES}/${id}`;
  // The stock owner maintains only lane IDs, never stock or clocks. Its put
  // and rollback paths notify every affected row. A replacement ledger owns a
  // new index, so no derived membership survives a world reset.
  const factionByID = new Map(), byFaction = new Map(), listeners = new Set();
  const activeFactionByID = new Map(), activeByFaction = new Map();
  // Source order also controls saved-operator priority. Reactivation keeps a
  // retained row's position; only an actual deletion releases its ordinal.
  const orderByID = new Map();
  const ownerKey = {};
  let indexed = false, nextOrder = 0;
  function membership(byID, factions, laneID, factionID) {
    const before = byID.get(laneID);
    if (before === factionID) return;
    const previous = factions.get(before);
    previous?.delete(laneID);
    if (previous?.size === 0) factions.delete(before);
    byID.delete(laneID);
    if (factionID !== undefined) {
      let ids = factions.get(factionID);
      if (!ids) factions.set(factionID, ids = new Set());
      ids.add(laneID); byID.set(laneID, factionID);
    }
  }
  function changed(laneID, row) {
    if (indexed) {
      if (row && !orderByID.has(laneID)) orderByID.set(laneID, nextOrder++);
      membership(factionByID, byFaction, laneID, row ? Number(row.factionID) : undefined);
      membership(activeFactionByID, activeByFaction, laneID, row && !row.retired ? Number(row.factionID) : undefined);
      // A staged removal may roll back while the original row still exists.
      if (!row && !pendingRows()) orderByID.delete(laneID);
    }
    for (const listener of listeners) listener(laneID, clone(row));
  }
  observeLaneChanges(changed);
  function ensureIndex() {
    if (indexed) return;
    const rows = new Map(Object.entries(read(LANES, {}) || {}));
    const sourceOrder = [...rows].filter(([, row]) => row).map(([id]) => id);
    for (const [id, row] of pendingRows() || []) if (id.startsWith(LANES + "/")) {
      if (row) rows.set(id.slice(LANES.length + 1), row);
      else rows.delete(id.slice(LANES.length + 1));
    }
    indexed = true;
    for (const id of sourceOrder) orderByID.set(id, nextOrder++);
    for (const [id, row] of rows) if (row) changed(id, row);
  }
  const ordered = ids => [...ids].sort((left, right) => orderByID.get(left) - orderByID.get(right));
  function planetaryReceipt(lane, kind, atMs, extra) {
    const serialPath = `/factionPlanetaryReceiptSerial/${lane.factionID}`;
    const serial = Number(readRow(serialPath) || 0) + 1;
    put(serialPath, serial);
    const row = { receiptID: `LPI-${lane.factionID}-${serial}`, serial, atMs, kind, factionID: lane.factionID,
      planetID: lane.planetID, lane: lane.lane, laneID: lane.laneID, typeID: lane.typeID, ...extra };
    put(`/factionPlanetaryReceiptsByID/${lane.factionID}:${serial % RECEIPT_RING}`, row);
    return clone(row);
  }
  function listLanes(factionID) {
    fence();
    ensureIndex();
    const ids = factionID === undefined ? factionByID.keys() : byFaction.get(Number(factionID)) || [];
    return ordered(ids).map(id => getLane(id)).filter(Boolean);
  }
  function subscribeLanes(listener) { listeners.add(listener); return () => listeners.delete(listener); }
  function listActiveLanes(factionID) {
    fence(); ensureIndex();
    return ordered(activeByFaction.get(Number(factionID)) || []).map(id => getLane(id)).filter(Boolean);
  }
  function getLane(laneID) {
    fence();
    return clone(readRow(lanePath(laneID)));
  }
  function collectionSnapshot() {
    return require("./collectionAccess").createCollectionAccess({
      lanes: listLanes().map(row => readRow(lanePath(row.laneID))).filter(Boolean),
      products: require("./catalog").defaultCatalog().products.values() });
  }
  // Create or re-point a lane. A new clock starts at activation (nothing is
  // owed for time before a lane existed). A lane holding stock keeps its
  // product until a hauler empties it: reassignment never deletes goods.
  function upsertLane(spec, nowMs) {
    return transaction(() => {
      const laneID = laneKey(spec.factionID, spec.planetID, spec.lane);
      const old = readRow(lanePath(laneID));
      const fixed = { laneID, factionID: Number(spec.factionID), planetID: Number(spec.planetID),
        lane: Number(spec.lane), planetTypeID: Number(spec.planetTypeID), systemID: Number(spec.systemID),
        berthStationID: Number(spec.berthStationID), outsideTerritory: Boolean(spec.outsideTerritory),
        operatorKey: String(spec.operatorKey || ""),
        // The planned P5 cap travels with the lane, so an offline credit on
        // restart is bounded before any faction has been re-planned.
        capUnits: Math.max(0, Math.trunc(Number(spec.capUnits) || 0)) };
      if (!old) {
        const row = { ...fixed, typeID: Number(spec.typeID), available: 0, accruedThroughMs: Math.trunc(nowMs),
          msCarry: 0, p0Carry: 0, sequence: 0, staffed: Boolean(spec.staffed), epoch: 1, activatedAtMs: Math.trunc(nowMs),
          produced: 0, picked: 0, inTransit: 0, retired: false };
        put(lanePath(laneID), row);
        planetaryReceipt(row, "planetary-lane-activated", nowMs, { epoch: 1 });
        return { success: true, created: true, laneID };
      }
      const row = { ...old, ...fixed, retired: false, pendingTypeID: null };
      if (Number(spec.typeID) !== Number(old.typeID)) {
        if (Number(old.available) > 0 || Number(old.inTransit) > 0) {
          row.pendingTypeID = Number(spec.typeID);
          row.capUnits = old.capUnits;
        } else {
          // New product, new epoch; unused carry belonged to the old recipe.
          Object.assign(row, { typeID: Number(spec.typeID), msCarry: 0, p0Carry: 0, epoch: Number(old.epoch || 1) + 1,
            accruedThroughMs: Math.max(Number(old.accruedThroughMs) || 0, Math.trunc(nowMs)), pendingTypeID: null });
          planetaryReceipt(row, "planetary-lane-repointed", nowMs, { epoch: row.epoch, previousTypeID: old.typeID });
        }
      }
      put(lanePath(laneID), row);
      return { success: true, created: false, laneID };
    });
  }
  // A retired lane stops accruing. Its row stays while it holds goods, so a
  // pickup can still empty it; an empty retired lane is removed.
  function retireLane(laneID, nowMs) {
    return transaction(() => {
      const old = readRow(lanePath(laneID));
      if (!old) return { success: true, missing: true };
      if (Number(old.available) > 0 || Number(old.inTransit) > 0) {
        put(lanePath(laneID), { ...old, retired: true, staffed: false, accruedThroughMs: Math.max(Number(old.accruedThroughMs) || 0, Math.trunc(nowMs)) });
        return { success: true, retained: true };
      }
      put(lanePath(laneID), null);
      return { success: true, removed: true };
    });
  }
  // One lane's production up to `toMs`. Time since the lane's last pass is
  // produced under the staffing that held then (`lane.staffed`), so an
  // offline gap is credited exactly as the world was left. The clock and the
  // goods commit together: a replay of the same instant credits nothing.
  // `p0Cost` may be a function of the stored lane (its product can change
  // between passes); `capUnits` defaults to the lane's planned cap.
  function accrue(laneID, toMs, { unitsPerHour, p0Cost: costOf, capUnits: capOverride, maxWindowMs, staffed, bootAtMs = 0 }) {
    return transaction(() => {
      const old = readRow(lanePath(laneID));
      if (!old) return { success: false, errorMsg: "PI_LANE_NOT_FOUND" };
      if (!(Math.trunc(toMs) > Number(old.accruedThroughMs))) return { success: true, replayed: true, produced: 0 };
      const p0Cost = typeof costOf === "function" ? costOf(old) : costOf;
      const capUnits = capOverride === undefined ? Number(old.capUnits) || 0 : capOverride;
      const offline = Number(old.accruedThroughMs) < Number(bootAtMs);
      let result;
      if (old.retired || old.pendingTypeID || !old.staffed) {
        result = { produced: 0, discardedMs: Math.trunc(toMs) - Number(old.accruedThroughMs),
          lane: { ...old, accruedThroughMs: Math.trunc(toMs), msCarry: 0, p0Carry: 0 } };
      } else {
        result = accrueLane(old, toMs, { unitsPerHour, p0Cost, capUnits, maxWindowMs });
      }
      const row = { ...result.lane, staffed: Boolean(staffed) && !old.retired, sequence: Number(old.sequence || 0) + 1,
        produced: Number(old.produced || 0) + result.produced, lastAccrualAtMs: Math.trunc(toMs),
        lastBlocker: old.retired ? "PI_LANE_RETIRED" : old.pendingTypeID ? "PI_LANE_REPOINT_PENDING" : old.staffed ? (result.produced === 0 && Number(old.available) >= capUnits ? "PI_LANE_FULL" : null) : "PI_OPERATOR_UNSTAFFED" };
      let issued = null;
      if (result.produced > 0 || offline) {
        issued = planetaryReceipt(row, offline ? "planetary-offline-accrual" : "planetary-accrual", Math.trunc(toMs), {
          sequence: row.sequence, epoch: row.epoch, fromMs: Number(old.accruedThroughMs), toMs: Math.trunc(toMs),
          produced: result.produced, discardedMs: result.discardedMs || 0, availableAfter: row.available });
        row.lastReceiptID = issued.receiptID;
      }
      put(lanePath(laneID), row);
      return { success: true, produced: result.produced, offline, receipt: issued, available: row.available };
    });
  }
  // Aggregated pickup sources: one row per faction, planet and product.
  function listHoldings() {
    const rows = new Map();
    for (const lane of listLanes()) {
      if (!(Number(lane.available) > 0)) continue;
      const id = `${lane.factionID}:${lane.planetID}:${lane.typeID}`;
      const row = rows.get(id) || { factionID: lane.factionID, planetID: lane.planetID, typeID: lane.typeID,
        systemID: lane.systemID, berthStationID: lane.berthStationID, outsideTerritory: lane.outsideTerritory,
        available: 0, laneIDs: [] };
      row.available += Number(lane.available);
      row.laneIDs.push(lane.laneID);
      rows.set(id, row);
    }
    return [...rows.values()].sort((a, b) => a.factionID - b.factionID || a.planetID - b.planetID || a.typeID - b.typeID);
  }
  // A real hauler, docked at the planet's berth, takes finite goods off the
  // planet. The debit and the in-transit custody commit together; the
  // destination is credited only by the existing freight settlement.
  function haul(details) {
    const employer = identity(details, false);
    const items = normalize(details.items);
    if (items.length !== 1) throw Error("PI_PICKUP_ONE_PRODUCT");
    if (!authorizeTransport(employer, Number(details.destinationStationID))) throw Error("FACTION_BASE_UNAUTHORIZED");
    const planetID = Number(details.planetID);
    const fingerprint = JSON.stringify(["planetary-haul", planetID, Number(details.stationID),
      Number(details.destinationStationID), items]);
    return transaction(() => {
      const id = operationPath(employer.corporationID, details.token), old = readRow(id);
      if (old) {
        if (old.fingerprint !== fingerprint) throw Error("FACTION_TOKEN_COLLISION");
        return { success: true, replayed: true, status: old.status };
      }
      const [{ typeID, quantity }] = items;
      const lanes = Object.values(read(LANES, {}) || {}).map(row => readRow(lanePath(row.laneID)) || row)
        .filter(row => row.factionID === employer.factionID && row.planetID === planetID && row.typeID === typeID &&
          Number(row.berthStationID) === Number(details.stationID) && Number(row.available) > 0)
        .sort((a, b) => a.lane - b.lane);
      let left = quantity;
      const debits = [];
      for (const lane of lanes) {
        if (!left) break;
        const take = Math.min(left, Number(lane.available));
        debits.push({ laneID: lane.laneID, quantity: take });
        left -= take;
      }
      if (left > 0) throw Error("FACTION_STOCK_UNAVAILABLE");
      for (const debit of debits) {
        const lane = readRow(lanePath(debit.laneID));
        const row = { ...lane, available: Number(lane.available) - debit.quantity, picked: Number(lane.picked || 0) + debit.quantity,
          inTransit: Number(lane.inTransit || 0) + debit.quantity };
        put(lanePath(debit.laneID), row);
        planetaryReceipt(lane, "planetary-pickup", details.nowMs || now(), { token: details.token, quantity: debit.quantity,
          destinationStationID: Number(details.destinationStationID), availableAfter: row.available });
      }
      const op = { ...clone(details), items, factionID: employer.factionID, corporationID: employer.corporationID,
        fingerprint, status: "in-transit", createdAtMs: details.nowMs || now(),
        authority: "planetary-operator-pickup", reason: "planetary-pickup",
        planetary: { planetID, factionID: employer.factionID, debits,
          lanes: debits.map(debit => clone(lanes.find(lane => lane.laneID === debit.laneID))) } };
      put(id, op);
      receipt(op, "in-transit", op.createdAtMs);
      return { success: true, status: "in-transit" };
    });
  }
  // Close the lanes' custody of settled cargo. Runs inside the owner's
  // transaction; `items` defaults to the whole pickup.
  //
  // Owner decision (4 Oct 2026): nothing goes back onto the planet. Cargo a
  // hauler could not deliver (a cancelled pickup, or a carrier's portion
  // handed back at the berth) is `undelivered`: the lane only records it, and
  // the caller unloads it as ordinary faction stock at the pickup station.
  // So a lane's stock can never exceed its cap through a return.
  function settleCargo(op, nowMs, items = op.items, undelivered = false) {
    let left = normalize(items).reduce((sum, item) => sum + (item.typeID === op.items[0].typeID ? item.quantity : 0), 0);
    if (left !== normalize(items).reduce((sum, item) => sum + item.quantity, 0)) throw Error("PI_RESTORE_ITEM_MISMATCH");
    // Carrier portions may settle separately. Consume each original lane's
    // debit once across the whole pickup, including losses and deliveries.
    const settled = op.planetary.settledByLane ||= {};
    for (const debit of op.planetary.debits) {
      if (!left) break;
      const quantity = Math.min(left, debit.quantity - Number(settled[debit.laneID] || 0));
      if (!quantity) continue;
      left -= quantity;
      const current = readRow(lanePath(debit.laneID));
      if (!current || Number(current.typeID) !== Number(op.items[0].typeID)) throw Error("PI_PICKUP_LANE_CHANGED");
      const inTransit = Number(current.inTransit || 0) - quantity;
      if (!Number.isSafeInteger(inTransit) || inTransit < 0) throw Error("PI_PICKUP_IN_TRANSIT_MISMATCH");
      const row = { ...current, inTransit,
        ...(undelivered ? { undelivered: Number(current.undelivered || 0) + quantity } : {}) };
      put(lanePath(debit.laneID), row.retired && Number(row.available) === 0 && inTransit === 0 ? null : row);
      settled[debit.laneID] = Number(settled[debit.laneID] || 0) + quantity;
      if (undelivered) planetaryReceipt(row, "planetary-pickup-unloaded-at-berth", nowMs, { token: op.token, quantity,
        stationID: Number(op.stationID), availableAfter: Number(row.available) });
    }
    if (left > 0) throw Error("PI_RESTORE_EXCEEDS_PICKUP");
  }
  function listReceipts(factionID) {
    fence();
    return clone(Object.entries(read("/factionPlanetaryReceiptsByID", {}) || {})
      .filter(([key]) => factionID === undefined || key.startsWith(`${factionID}:`)).map(([, row]) => row)
      .sort((a, b) => a.factionID - b.factionID || a.serial - b.serial));
  }
  return { upsertLane, retireLane, accrue, listLanes, getLane, listHoldings, haul, settleCargo, listReceipts, laneKey, collectionSnapshot,
    ownerKey, subscribeLanes, listActiveLanes };
}

module.exports = { createPlanetaryHoldings, laneKey, LANES };
