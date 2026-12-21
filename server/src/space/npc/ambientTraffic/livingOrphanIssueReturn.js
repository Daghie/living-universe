"use strict";

// Fits issued to a pilot that no longer holds them go back into the faction pool
// at the station where they sit.
//
// A world rebuilt beside an old ledger reuses actor numbers, so the ledger kept
// `issued` custody under tokens whose pilot is a different person now (1,639 of
// them on the played world, each a complete hull and fit). They can never be
// returned by their pilot, flown by anyone, or counted as stock. This gives each
// back once, through the ordinary `returned` settlement, which credits the pool at
// the station named in the issue and writes one receipt.
//
// What counts as orphaned is deliberately narrow. The token must have the shape a
// pilot's draw produces (`<actorID>:<generation>:<doctrine>` for the actor the
// record names), be `issued`, and be held by nobody: not the actor's current
// `stockReservationID`, not an actor's fetch trip, not a retirement's held
// equipment, not a pending stock return. A living pilot's issued ship is never
// touched. Nothing is returned when the world has no pilots at all, because then
// every token would look orphaned.

const OPERATION_PREFIX = "orphan-return:";

function pilotToken(operation) {
  const actorID = String(operation && operation.actorID || "");
  const token = String(operation && operation.token || "");
  return actorID && token.startsWith(`${actorID}:`) && /^[^:]+:\d+:.+$/.test(token);
}

// A holder names a token and, when it knows it, the corporation. Matching the token
// alone let a new pilot that inherited an old pilot's number (same token, different
// corporation) hide that old pilot's issued fit from this sweep. A holder that does
// not record its corporation still protects the token for every corporation.
const ANY_CORPORATION = "*";

function heldTokens(state) {
  const held = new Map();
  const hold = (token, corporationID) => {
    const key = String(token || "");
    if (!key) return;
    if (!held.has(key)) held.set(key, new Set());
    const corporation = Number(corporationID) > 0 ? String(Number(corporationID)) : ANY_CORPORATION;
    held.get(key).add(corporation);
  };
  for (const actor of Object.values(state.actors || {})) {
    if (!actor) continue;
    if (actor.stockReservationID) hold(actor.stockReservationID, actor.corporationID);
    if (actor.fetch && actor.fetch.token) hold(actor.fetch.token, actor.fetch.corporationID || actor.corporationID);
    if (actor.haulerMoveupIntent) {
      hold(actor.haulerMoveupIntent.oldToken, actor.haulerMoveupIntent.corporationID);
      hold(actor.haulerMoveupIntent.newToken, actor.haulerMoveupIntent.corporationID);
    }
    if (actor.tacklerRefitIntent) {
      hold(actor.tacklerRefitIntent.oldToken, actor.tacklerRefitIntent.corporationID);
      hold(actor.tacklerRefitIntent.newToken, actor.tacklerRefitIntent.corporationID);
    }
  }
  // 101 MN1: a mining refit intent that could not replay still owns its old and new package tokens.
  for (const holder of [...Object.values(state.actors || {}), ...Object.values(state.flights || {})]) {
    for (const row of (holder && holder.miningRefitIntent && holder.miningRefitIntent.rows) || []) {
      hold(row.oldToken, row.corporationID);
      hold(row.newToken, row.corporationID);
    }
  }
  for (const record of Object.values(state.retirements || {})) {
    for (const row of (record && record.heldEquipment) || []) if (row && row.token) hold(row.token, row.corporationID);
  }
  for (const row of state.pendingStockReturns || []) if (row && row.token) hold(row.token, row.corporationID);
  return held;
}

function isHeld(held, operation) {
  const corporations = held.get(String(operation.token));
  return Boolean(corporations &&
    (corporations.has(ANY_CORPORATION) || corporations.has(String(Number(operation.corporationID)))));
}

function findOrphanedIssues(state, operations) {
  if (Object.keys(state.actors || {}).length === 0) return [];
  const held = heldTokens(state);
  return operations.filter(operation => operation && operation.status === "issued" &&
    Number(operation.shipTypeID) > 0 && Array.isArray(operation.items) && operation.items.length > 0 &&
    Number(operation.stationID) > 0 && pilotToken(operation) && !isHeld(held, operation))
    .sort((left, right) => String(left.token).localeCompare(String(right.token)));
}

// One transaction: a thousand returns must not be a thousand flushes.
function returnOrphanedIssues({ ledger, state, nowMs, limit = Infinity }) {
  const pool = ledger && ledger.factionResources;
  if (!pool || typeof pool.listCustody !== "function") return { found: 0, returned: 0, failed: 0 };
  const orphans = findOrphanedIssues(state, pool.listCustody()).slice(0, limit);
  if (orphans.length === 0) return { found: 0, returned: 0, failed: 0 };
  let returned = 0, failed = 0;
  pool.transaction(() => {
    for (const operation of orphans) {
      const result = ledger.deployments.returnFit({
        corporationID: Number(operation.corporationID),
        token: operation.token,
        actorID: operation.actorID,
        stationID: Number(operation.stationID),
        remainingItems: operation.items,
        operationID: `${OPERATION_PREFIX}${operation.token}`,
        allocationRevision: 0,
        flightID: "",
        nowMs,
      });
      if (result && result.success) returned += 1; else failed += 1;
    }
  });
  return { found: orphans.length, returned, failed };
}

module.exports = { OPERATION_PREFIX, findOrphanedIssues, returnOrphanedIssues };
