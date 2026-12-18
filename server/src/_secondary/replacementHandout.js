"use strict";

const positive = value => Math.max(0, Math.trunc(Number(value) || 0));
const scope = (row, employer) => employer?.(row.corporationID)?.factionID
  ? `faction:${employer(row.corporationID).factionID}` : `corporation:${row.corporationID}`;
const stockKey = (row, stationID, typeID, employer) => `${scope(row, employer)}:${stationID}:${typeID}`;
const compare = (a, b) => positive(a.createdAtMs) - positive(b.createdAtMs) ||
  String(a.actorID).localeCompare(String(b.actorID)) || String(a.demandID).localeCompare(String(b.demandID));

// Older fulfilled rows may have had their bill archived. The retained staged
// quantities are the same complete bill; recover it without writing on a read.
function manifest(demand) {
  const items = demand.requirements;
  if (items?.length) return items;
  if (demand.status !== "fulfilled" || !(demand.stockCreditedAtMs > 0)) return [];
  return Object.entries(demand.fulfilledQuantities || {}).filter(([, quantity]) => positive(quantity))
    .map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity: positive(quantity),
      kind: Number(typeID) === Number(demand.shipTypeID) ? "hull" : "fitting" }));
}

// Derived request order only. The caller replaces this index when requests are
// added/removed; actor readiness and custody are always read live.
function indexRequests(requests, employer) {
  const latest = new Map();
  for (const demand of requests) {
    if (!demand?.actorID || demand.miningRefit || demand.replacementKind === "rearm" ||
        String(demand.encounterID || "").startsWith("rearm:") ||
        !manifest(demand).some(item => Number(item.typeID) === Number(demand.shipTypeID) && Number(item.quantity) === 1)) continue;
    const key = `${demand.actorID}:${demand.shipTypeID}`;
    if (!latest.has(key) || compare(latest.get(key), demand) < 0) latest.set(key, demand);
  }
  const ordered = [...latest.values()].sort(compare), groups = new Map();
  for (const demand of ordered) {
    const key = `${scope(demand, employer)}:${demand.shipTypeID}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(demand);
  }
  return { ordered, latest, groups };
}

function heldFit(actor, demand, ledger) {
  const tokens = new Set([actor.stockReservationID, actor.fetch?.token,
    `${actor.actorID}:${positive(actor.stockGeneration)}:${actor.doctrineID}`,
    actor.primaryDoctrineID && `${actor.actorID}:${positive(actor.stockGeneration)}:${actor.primaryDoctrineID}`].filter(Boolean));
  for (const token of tokens) {
    const op = ledger.deployments.getIssue(actor.corporationID, token);
    if (op && ["reserved", "issued"].includes(op.status) && String(op.actorID) === String(actor.actorID) &&
        Number(op.shipTypeID) === Number(demand.shipTypeID) &&
        (!(op.createdAtMs > 0) || op.createdAtMs >= demand.createdAtMs) &&
        (!demand.requiredStockGeneration || Number(String(token).slice(String(actor.actorID).length + 1).split(":")[0]) >= demand.requiredStockGeneration)) return { ...op, token };
  }
  return null;
}

function waiting(demand, actor) {
  if (!actor || actor.retiredAtMs || actor.retirementOperationID || demand.pilotIssuedToken ||
      !["pending", "fulfilled"].includes(demand.status)) return false;
  const primary = Number(actor.primaryShipTypeID || 0);
  const needed = Number(actor.awaitingStockShipTypeID || 0) ||
    (primary && primary !== Number(actor.shipTypeID) ? primary : actor.stockDrawn !== true ? Number(actor.shipTypeID) : 0);
  return needed === Number(demand.shipTypeID);
}

function available(ledger, row, stationID, typeID, employer) {
  const factionID = employer?.(row.corporationID)?.factionID;
  return factionID && ledger.factionResources
    ? positive(ledger.factionResources.available(factionID, typeID, stationID))
    : positive(ledger.deployments.get(row.corporationID).bases[stationID]?.[typeID]);
}

function mayDraw(index, candidate, details, { actor, ledger, employer }) {
  // A fetch reservation or an interrupted boarding already won its turn. Replay
  // must finish that same custody operation, even if another request arrived.
  const prior = ledger.deployments.getIssue(candidate.corporationID, details.token);
  if (prior && ["reserved", "issued"].includes(prior.status)) return true;
  const request = index.latest.get(`${candidate.actorID}:${details.shipTypeID}`);
  const own = request && waiting(request, candidate) ? request : null;
  const group = index.groups.get(`${scope(candidate, employer)}:${details.shipTypeID}`) || [];
  for (const demand of group) {
    if (demand === own) break;
    const pilot = actor(demand.actorID);
    if (!waiting(demand, pilot)) continue;
    const stationID = positive(pilot.fetch?.sourceStationID || demand.stationID);
    if (stationID !== Number(details.stationID) || heldFit(pilot, demand, ledger)) continue;
    if (manifest(demand).every(item => available(ledger, demand, stationID, item.typeID, employer) >= item.quantity)) return false;
  }
  return true;
}

// Count each complete fit once, oldest first, without reserving any inventory.
// Both boarding and industry still use the shared station pool. These counts
// prevent a younger factory request from staging/re-crediting an older fit.
function coverage(index, { actor, ledger, employer }) {
  const left = new Map(), all = new Map(), credited = new Map(), covered = new Set(), waitingRows = [], issued = [];
  for (const demand of index.ordered) {
    const pilot = actor(demand.actorID);
    if (!pilot || demand.pilotIssuedToken || !["pending", "fulfilled"].includes(demand.status)) continue;
    const held = heldFit(pilot, demand, ledger);
    if (held) { if (held.status === "issued") issued.push({ demand, token: held.token }); continue; }
    if (!waiting(demand, pilot)) continue;
    waitingRows.push(demand);
    const stationID = positive(pilot.fetch?.sourceStationID || demand.stationID);
    const entries = manifest(demand).map(item => {
      const key = stockKey(demand, stationID, item.typeID, employer);
      if (!left.has(key)) left.set(key, available(ledger, demand, stationID, item.typeID, employer));
      return { key, quantity: positive(item.quantity) };
    });
    if (!entries.every(item => left.get(item.key) >= item.quantity)) continue;
    covered.add(demand.demandID);
    for (const { key, quantity } of entries) {
      left.set(key, left.get(key) - quantity);
      all.set(key, (all.get(key) || 0) + quantity);
      if (demand.stockCreditedAtMs > 0) credited.set(key, (credited.get(key) || 0) + quantity);
    }
  }
  return { all, credited, covered, waitingRows, issued };
}

function reopenUncovered(plan, nowMs, changed = () => {}) {
  let reopened = 0;
  for (const demand of plan.waitingRows) {
    if (demand.status !== "fulfilled" || !(demand.stockCreditedAtMs > 0) || plan.covered.has(demand.demandID)) continue;
    demand.requirements = manifest(demand).map(item => ({ ...item }));
    // An archived fulfillment already counted its value, even if its old latch
    // was dropped with the bill. Reopening is another delivery, not another loss.
    demand.fulfillmentValueAccountingAtMs ||= demand.stockCreditedAtMs;
    demand.stockCreditRevision = positive(demand.stockCreditRevision) + 1;
    demand.adjustmentNamespaceVersion = Math.max(2, positive(demand.adjustmentNamespaceVersion));
    demand.lastStockCreditedAtMs = demand.stockCreditedAtMs;
    demand.stockCreditedAtMs = 0;
    demand.stockReopenedAtMs = nowMs;
    demand.fulfilledAtMs = 0;
    demand.fulfilledQuantities = {};
    demand.status = "pending";
    delete demand.archivedAtMs;
    demand.lastError = null;
    changed(demand);
    reopened++;
  }
  return reopened;
}

function stockReader(reader, claims, employer) {
  const wrap = read => (stockMap, stationID, typeID, corporationID) => {
    const row = read(stockMap, stationID, typeID, corporationID);
    const owner = corporationID || row.corporationID;
    const key = row.factionID ? `faction:${row.factionID}:${stationID}:${typeID}`
      : stockKey({ corporationID: owner }, stationID, typeID, employer);
    return { ...row, quantity: Math.max(0, Number(row.quantity || 0) - (claims.get(key) || 0)) };
  };
  const result = wrap(reader);
  result.planningSnapshot = () => wrap(reader.planningSnapshot?.() || reader);
  return result;
}

module.exports = { indexRequests, mayDraw, coverage, reopenUncovered, stockReader, waiting };
