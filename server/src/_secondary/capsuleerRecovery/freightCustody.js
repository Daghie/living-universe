"use strict";
const crypto = require("node:crypto");
const { HOUR_MS } = require("./index");
const copy = value => value == null ? value : JSON.parse(JSON.stringify(value));
const portionKey = id => crypto.createHash("sha256").update(id).digest("hex");

// A portion is a frozen hull manifest within the ORIGINAL source debit. Lost
// cargo remains lost; returning survivors move only their own held quantities.
function createFreightCustody(d) {
  function operation(details) {
    const employer = d.identity(details), address = d.address(employer.corporationID, details.token);
    const op = copy(d.read(address));
    if (!op || op.actorID || op.shipTypeID || Number(op.stationID) !== Number(details.stationID) ||
        Number(op.destinationStationID) !== Number(details.destinationStationID) ||
        JSON.stringify(d.normalize(op.items)) !== JSON.stringify(d.normalize(details.originalItems))) {
      throw Error("FREIGHT_ORIGINAL_CUSTODY_REQUIRED");
    }
    return { employer, address, op };
  }
  function terminal(op) {
    const accounted = new Map();
    for (const portion of Object.values(op.transferPortions || {})) for (const item of portion.items) {
      accounted.set(item.typeID, (accounted.get(item.typeID) || 0) + item.quantity);
    }
    if (op.items.every(item => accounted.get(item.typeID) === item.quantity)) {
      const portions = Object.values(op.transferPortions);
      op.status = portions.some(p => p.status === "held-at-origin") ? "returned-held"
        : portions.every(p => p.disposition === "lost") ? "lost"
          : portions.every(p => p.disposition === "delivered") ? "delivered" : "settled-by-portions";
    }
  }
  function settle(details) {
    if (!String(details.portionID || "") || !["lost", "delivered", "returned"].includes(details.disposition)) {
      throw Error("FREIGHT_PORTION_IDENTITY_REQUIRED");
    }
    const items = d.normalize(details.items), id = portionKey(details.portionID);
    return d.transaction(() => {
      const { employer, address, op } = operation(details);
      const arrival = Number(details.arrivedStationID) || 0;
      if (details.disposition !== "lost" && arrival !== Number(details.disposition === "delivered"
        ? op.destinationStationID : op.stationID)) throw Error("FREIGHT_PORTION_ARRIVAL_REQUIRED");
      const fingerprint = JSON.stringify([details.portionID, details.disposition, items, arrival]);
      const old = op.transferPortions?.[id];
      if (old) {
        if (old.fingerprint !== fingerprint) throw Error("FREIGHT_PORTION_COLLISION");
        return { success: true, replayed: true, portion: copy(old) };
      }
      if (op.status !== "in-transit") throw Error("FREIGHT_ORIGINAL_CUSTODY_ALREADY_SETTLED");
      const remaining = new Map(op.items.map(item => [item.typeID, item.quantity]));
      for (const portion of Object.values(op.transferPortions || {})) for (const item of portion.items) {
        remaining.set(item.typeID, (remaining.get(item.typeID) || 0) - item.quantity);
      }
      if (!items.every(item => item.quantity <= (remaining.get(item.typeID) || 0))) {
        throw Error("FREIGHT_PORTIONS_EXCEED_ORIGINAL_DEBIT");
      }
      if (details.disposition === "delivered") {
        if (!d.authorizeDestination(employer, op.destinationStationID)) throw Error("FACTION_BASE_UNAUTHORIZED");
        d.credit(op, items, op.destinationStationID);
      }
      d.onSettle?.(op, items, details.disposition, details.nowMs);
      const portion = { portionID: details.portionID, fingerprint, items, disposition: details.disposition,
        arrivedStationID: arrival, atMs: details.nowMs, status: details.disposition === "returned" ? "held-at-origin" : details.disposition,
        ...(details.disposition === "returned" ? { holdUntilMs: details.nowMs + HOUR_MS } : {}) };
      portion.receipt = d.receipt({ ...op, items }, `freight-portion-${portion.status}`, details.nowMs);
      (op.transferPortions ||= {})[id] = portion;
      terminal(op); d.put(address, op);
      return { success: true, portion: copy(portion) };
    });
  }
  function release(details) {
    return d.transaction(() => {
      const { address, op } = operation(details), id = portionKey(String(details.portionID || ""));
      const portion = op.transferPortions?.[id];
      if (!portion || portion.disposition !== "returned") throw Error("FREIGHT_RETURN_HOLD_REQUIRED");
      if (portion.status === "released-at-origin") return { success: true, replayed: true, portion: copy(portion) };
      if (details.nowMs < portion.holdUntilMs) return { success: false, errorMsg: "FREIGHT_RETURN_ONE_HOUR_HOLD" };
      d.credit(op, portion.items, op.stationID);
      portion.status = "released-at-origin"; portion.releasedAtMs = details.nowMs;
      portion.releaseReceipt = d.receipt({ ...op, items: portion.items }, "freight-portion-released", details.nowMs);
      terminal(op); d.put(address, op);
      return { success: true, portion: copy(portion) };
    });
  }
  function safeReturn(details) {
    const items = d.normalize(details.items), id = portionKey(details.portionID);
    return d.transaction(() => {
      const { employer, address, op } = operation(details);
      const stationID = Number(details.arrivedStationID);
      if (!d.authorizeDestination(employer, stationID)) throw Error("FACTION_BASE_UNAUTHORIZED");
      const fingerprint = JSON.stringify([details.portionID, "safe-return", items, stationID]);
      const old = op.transferPortions?.[id];
      if (old) {
        if (old.fingerprint !== fingerprint) throw Error("FREIGHT_PORTION_COLLISION");
        return { success: true, replayed: true, portion: copy(old) };
      }
      if (op.status !== "in-transit") throw Error("FREIGHT_ORIGINAL_CUSTODY_ALREADY_SETTLED");
      const remaining = new Map(op.items.map(item => [item.typeID, item.quantity]));
      for (const portion of Object.values(op.transferPortions || {})) for (const item of portion.items)
        remaining.set(item.typeID, (remaining.get(item.typeID) || 0) - item.quantity);
      if (!items.every(item => item.quantity <= (remaining.get(item.typeID) || 0))) throw Error("FREIGHT_PORTIONS_EXCEED_ORIGINAL_DEBIT");
      d.credit(op, items, stationID);
      const portion = { portionID: details.portionID, fingerprint, items, disposition: "returned",
        status: "safe-returned", arrivedStationID: stationID, atMs: details.nowMs };
      portion.receipt = d.receipt({ ...op, stationID, items }, "freight-safe-return", details.nowMs);
      (op.transferPortions ||= {})[id] = portion;
      terminal(op); d.put(address, op);
      return { success: true, portion: copy(portion) };
    });
  }
  return { settleTransferPortion: settle, releaseTransferPortion: release, safeReturnTransferPortion: safeReturn };
}

function freezeCargo(job, flight, actors, hullCount) {
  if (job.carrierCargoByActorID) return job.carrierCargoByActorID;
  const ids = job.cargoActorIDs || (flight.actorIDs || []).filter(id => actors[id]?.role === "hauler");
  const loaded = ids.slice(0, job.cargoBays ? 1 : job.cargoBaysByHull?.length || Math.max(1, hullCount));
  if (!loaded.length) throw Error("FREIGHT_CARGO_CARRIERS_REQUIRED");
  if (job.cargoBays || job.cargoBaysByHull) {
    const bays = job.cargoBays ? [job.cargoBays] : job.cargoBaysByHull;
    if (bays.length !== loaded.length || bays.flat().some(row => Number(row.typeID) !== Number(job.typeID) ||
        !Number.isSafeInteger(row.quantity) || row.quantity <= 0) ||
        bays.flat().reduce((sum, row) => sum + row.quantity, 0) !== job.quantity) {
      throw Error("FREIGHT_BAY_MANIFEST_MISMATCH");
    }
  }
  job.cargoActorIDs ||= ids;
  job.carrierCargoByActorID = Object.fromEntries(loaded.map((id, index) => [id, {
    actorID: id, issueToken: actors[id]?.stockReservationID || "", generation: Number(actors[id]?.stockGeneration) || 0,
    status: "carrying", items: copy(job.cargoBays || job.cargoBaysByHull?.[index]) ||
      [{ typeID: Number(job.typeID), quantity: Math.floor(job.quantity / loaded.length) +
        (index < job.quantity % loaded.length ? 1 : 0) }].filter(item => item.quantity > 0),
  }]));
  job.cargoCustodyVersion = 1;
  return job.carrierCargoByActorID;
}
function remainingCargo(job) {
  return Object.values(job.carrierCargoByActorID || {}).filter(row => row.status === "carrying")
    .reduce((sum, row) => sum + row.items.reduce((units, item) => units + item.quantity, 0), 0);
}
function loseCargo(job, actorIDs, nowMs) {
  let lost = 0;
  for (const actorID of actorIDs) {
    const row = job.carrierCargoByActorID?.[actorID];
    if (!row || row.status !== "carrying") continue;
    row.status = "lost"; row.lostAtMs = nowMs;
    lost += row.items.reduce((sum, item) => sum + item.quantity, 0);
  }
  job.survivingQuantity = remainingCargo(job);
  return lost;
}

function stripReturnedCargo(saved, items, jobID) {
  const remaining = new Map();
  for (const item of items) {
    const typeID = Number(item.typeID);
    remaining.set(typeID, (remaining.get(typeID) || 0) + Number(item.quantity));
  }
  saved.cargo = (saved.cargo || []).flatMap(row => {
    if (row.moduleID) return [row];
    if (row.freightJobID && row.freightJobID !== jobID || row.cargoPurpose &&
        row.cargoPurpose !== "living_economy_manifest") return [row];
    const quantity = Number(row.quantity) || 0, typeID = Number(row.typeID);
    const removed = Math.min(quantity, remaining.get(typeID) || 0);
    remaining.set(typeID, Math.max(0, (remaining.get(typeID) || 0) - removed));
    const after = quantity - removed;
    if (row.freightJobID === jobID || row.cargoPurpose === "living_economy_manifest") return after > 0 ? [{ ...row, quantity: after,
      cargoPurpose: null, freightJobID: null }] : [];
    return after > 0 ? [{ ...row, quantity: after }] : [];
  });
}

module.exports = { createFreightCustody, freezeCargo, remainingCargo, loseCargo, stripReturnedCargo };
