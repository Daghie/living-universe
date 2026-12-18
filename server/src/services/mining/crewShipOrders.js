"use strict";

// Orders for one hull of a hired mining crew, given from LU Command's grid view:
// mine this rock, move here, approach or orbit that, stop, or dump the hold for the
// hauler. The crew's fleet tick reads a hull's order before choosing for it, so the
// order holds until the employer gives another, says resume, or the crew retreats.
// Orders live on the in-memory fleet record and die with it.
// docs/CLIENT-UI-DELIVERY.md#ship-orders

const SHIP_ORDER_KINDS = Object.freeze(["mine", "move", "approach", "orbit", "stop", "unload"]);
const KIND_SET = new Set(SHIP_ORDER_KINDS);
const TARGETED = new Set(["mine", "approach", "orbit"]);
const HAULER_KINDS = new Set(["move", "approach", "orbit", "stop", "resume"]);
const DEFAULT_RANGE_METERS = Object.freeze({ approach: 1500, orbit: 5000 });
const MAX_RANGE_METERS = 50000;
// A move that the scene refuses this often (a hull mid-warp, a point it cannot
// reach) is dropped, and the crew takes the hull back.
const MAX_ATTEMPTS = 5;
// A move order within this of its mark has arrived.
const ARRIVED_METERS = 2000;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function finitePoint(point) {
  if (!point || typeof point !== "object") return null;
  const x = Number(point.x);
  const y = Number(point.y);
  const z = Number(point.z);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

// { kind, targetID?, point?, rangeMeters? } -> a clean order, or { error }.
function normalizeShipOrder(order) {
  const kind = String(order && order.kind || "").toLowerCase();
  if (!KIND_SET.has(kind)) return { error: "UNKNOWN_SHIP_ORDER" };
  const normalized = { kind };
  if (TARGETED.has(kind)) {
    normalized.targetID = toPositiveInt(order.targetID, 0);
    if (!normalized.targetID) return { error: "SHIP_ORDER_NEEDS_TARGET" };
  }
  if (kind === "move") {
    normalized.point = finitePoint(order.point);
    if (!normalized.point) return { error: "SHIP_ORDER_NEEDS_POINT" };
  }
  if (kind === "approach" || kind === "orbit") {
    const range = Number(order.rangeMeters);
    normalized.rangeMeters = Number.isFinite(range) && range > 0
      ? Math.min(MAX_RANGE_METERS, range)
      : DEFAULT_RANGE_METERS[kind];
  }
  return normalized;
}

function orderBook(fleetRecord) {
  if (!fleetRecord.shipOrdersByEntityID || typeof fleetRecord.shipOrdersByEntityID !== "object") {
    fleetRecord.shipOrdersByEntityID = {};
  }
  return fleetRecord.shipOrdersByEntityID;
}

function hasShipOrders(fleetRecord) {
  const book = fleetRecord && fleetRecord.shipOrdersByEntityID;
  if (!book) return false;
  for (const key in book) {
    if (Object.prototype.hasOwnProperty.call(book, key)) return true;
  }
  return false;
}

function getShipOrder(fleetRecord, entityID) {
  const book = fleetRecord && fleetRecord.shipOrdersByEntityID;
  return book ? book[toPositiveInt(entityID, 0)] || null : null;
}

function dropShipOrder(fleetRecord, entityID) {
  const book = fleetRecord && fleetRecord.shipOrdersByEntityID;
  if (book) delete book[toPositiveInt(entityID, 0)];
}

function clearShipOrders(fleetRecord) {
  if (fleetRecord && hasShipOrders(fleetRecord)) fleetRecord.shipOrdersByEntityID = {};
}

// "resume" hands the hulls back to the crew; anything else replaces their orders.
// A selection is ordered as far as it can be: a mine order needs lasers, and a hauler
// only flies (move, approach, orbit, stop) and only while it works on grid, since an
// off-grid hauler exists only to deliver. Those hulls are skipped (and counted), and
// only an order that no selected hull can take is refused. A hull outside the crew
// refuses the whole order.
function setShipOrders(fleetRecord, entityIDs, order, nowMs = Date.now()) {
  if (!fleetRecord) return { success: false, errorMsg: "FLEET_NOT_FOUND" };
  const ids = [...new Set((Array.isArray(entityIDs) ? entityIDs : []).map((id) => toPositiveInt(id, 0)))]
    .filter(Boolean);
  if (ids.length === 0) return { success: false, errorMsg: "NO_SHIPS" };
  const crewHulls = new Set((fleetRecord.minerEntityIDs || []).map((id) => toPositiveInt(id, 0)));
  const workers = new Set((fleetRecord.miningWorkerEntityIDs || fleetRecord.minerEntityIDs || [])
    .map((id) => toPositiveInt(id, 0)));
  const haulers = new Set((fleetRecord.haulerEntityIDs || []).map((id) => toPositiveInt(id, 0)));
  const stranger = ids.find((id) => !crewHulls.has(id) && !haulers.has(id));
  if (stranger) return { success: false, errorMsg: "NOT_IN_CREW", entityID: stranger };
  const kind = String(order && order.kind || "").toLowerCase();
  const haulerFlies = fleetRecord.onGridSupport === true && HAULER_KINDS.has(kind);
  let ordered = haulerFlies ? ids : ids.filter((id) => !haulers.has(id));
  if (ordered.length === 0) return { success: false, errorMsg: "HAULER_RUNS_ITSELF", entityID: ids[0] };
  const book = orderBook(fleetRecord);
  if (kind === "resume") {
    for (const id of ordered) delete book[id];
    return { success: true, data: { kind, entityIDs: ordered, skippedIDs: ids.filter((id) => !ordered.includes(id)) } };
  }
  const normalized = normalizeShipOrder(order);
  if (normalized.error) return { success: false, errorMsg: normalized.error };
  if (normalized.kind === "mine") {
    ordered = ordered.filter((id) => workers.has(id));
    if (ordered.length === 0) return { success: false, errorMsg: "NO_MINING_LASERS", entityID: ids[0] };
  }
  if (normalized.targetID) ordered = ordered.filter((id) => id !== normalized.targetID);
  if (ordered.length === 0) return { success: false, errorMsg: "SHIP_ORDER_TARGETS_ITSELF" };
  for (const id of ordered) {
    book[id] = { ...normalized, issuedAtMs: nowMs, applied: false, attempts: 0 };
  }
  const kept = new Set(ordered);
  return {
    success: true,
    data: { kind: normalized.kind, entityIDs: ordered, skippedIDs: ids.filter((id) => !kept.has(id)) },
  };
}

// Whether the hull is still flying the order it was given. A move that arrived
// counts, so a hull at its mark is not sent there again.
function stillFlying(entity, order) {
  const mode = String(entity.mode || "").toUpperCase();
  if (order.kind === "stop") return mode === "STOP";
  if (order.kind === "move") {
    if (mode === "GOTO") return true;
    const position = finitePoint(entity.position);
    return Boolean(position && order.point) && Math.hypot(position.x - order.point.x,
      position.y - order.point.y, position.z - order.point.z) <= ARRIVED_METERS;
  }
  const wanted = order.kind === "approach" ? "FOLLOW" : "ORBIT";
  return mode === wanted && toPositiveInt(entity.targetEntityID, 0) === order.targetID;
}

// One hull's order on the fleet tick, for every kind but mine (the tick pins the
// rock itself). Returns true while the order drives the hull, so the tick leaves it
// alone; false hands it back to the crew for this tick. Movement is sent when the
// hull is not already flying it, not every think.
//   ops.stopLasers(entity)      turns off its mining modules
//   ops.unload(entity)          jettisons its hold for the hauler
//   ops.holdController(entity)  keeps the hull's NPC controller from thinking: the
//                               scene wakes it after any warp, and its idle think
//                               stops a hull that is going somewhere
function runShipOrder(scene, fleetRecord, entity, order, ops = {}) {
  if (!scene || !entity || !order) return false;
  const entityID = toPositiveInt(entity.itemID, 0);
  if (order.kind === "unload") {
    if (typeof ops.unload === "function") ops.unload(entity);
    dropShipOrder(fleetRecord, entityID);
    return false;
  }
  let target = null;
  if (order.kind === "approach" || order.kind === "orbit") {
    target = typeof scene.getEntityByID === "function" ? scene.getEntityByID(order.targetID) : null;
    if (!target) {
      dropShipOrder(fleetRecord, entityID);
      return false;
    }
  }
  if (typeof ops.holdController === "function") ops.holdController(entity);
  if (order.applied && stillFlying(entity, order)) return true;
  if (!order.applied && typeof ops.stopLasers === "function") ops.stopLasers(entity);
  let sent = false;
  if (order.kind === "stop") {
    sent = scene.stopShipEntity(entity) !== false;
  } else if (order.kind === "move") {
    sent = scene.gotoDynamicEntityPoint(entity, order.point, { commandSource: "luCommandShipOrder" }) === true;
  } else if (order.kind === "approach") {
    sent = scene.followShipEntity(entity, order.targetID, order.rangeMeters, {
      queueHistorySafeContract: true,
      suppressFreshAcquireReplay: true,
    }) === true;
  } else if (order.kind === "orbit") {
    sent = scene.orbitShipEntity(entity, order.targetID, order.rangeMeters, {
      queueHistorySafeContract: true,
      suppressFreshAcquireReplay: true,
    }) === true;
  }
  if (sent) {
    order.applied = true;
    return true;
  }
  order.attempts = (order.attempts || 0) + 1;
  if (order.attempts >= MAX_ATTEMPTS) {
    dropShipOrder(fleetRecord, entityID);
    return false;
  }
  return true;
}

// What the grid view shows for a hull: its order, or null while the crew drives it.
function describeShipOrder(fleetRecord, entityID) {
  const order = getShipOrder(fleetRecord, entityID);
  if (!order) return null;
  // sent: the movement went out; attempts: how often the scene refused it so far.
  const view = { kind: order.kind, sent: order.applied === true, attempts: order.attempts || 0 };
  if (order.targetID) view.targetID = order.targetID;
  if (order.point) view.point = { ...order.point };
  if (order.rangeMeters) view.rangeMeters = order.rangeMeters;
  return view;
}

module.exports = {
  SHIP_ORDER_KINDS,
  clearShipOrders,
  describeShipOrder,
  dropShipOrder,
  getShipOrder,
  hasShipOrders,
  normalizeShipOrder,
  runShipOrder,
  setShipOrders,
};
