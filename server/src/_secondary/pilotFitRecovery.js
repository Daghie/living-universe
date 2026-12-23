"use strict";

// #257 S1, owner decision 3 Oct 2026: correct our rebuild/address error once
// per actor slot across every world and employer; personal continuity is not
// required. Empty faction shelves
// are not evidence: losses and histories without a positive entitlement or
// intact displacement receipt stay with ordinary manufacturing and freight.
const engine = require("../modApi");
const normalizeItems = items => engine.capsuleerFleet.normalizeItems(items);
const REVISION = 1;
const AUTHORITY = "living-universe-fit-recovery";
// One rule for genesis and recovery (101 IND-M3): the pilot's issue plus the
// configured number of complete spare fits.
const copiesPerPilot = reserveDepth => 1 + Number(reserveDepth);
const grantActor = token => /^(?:pilot-)?genesis:(.+)$/.exec(String(token || ""))?.[1];
const same = (left, right) => JSON.stringify(normalizeItems(left)) === JSON.stringify(normalizeItems(right));
const atHome = (row, actor) => Number(row.corporationID) === Number(actor.corporationID) &&
  Number(row.stationID) === Number(actor.homeStationID);

// One index per synchronous initialization/reconciliation, never per pilot or
// tick. Retained custody is authoritative even after detailed receipts age out.
function indexHistory(state, frozenPlan, custody) {
  const history = new Map();
  const entry = id => {
    if (!history.has(String(id))) history.set(String(id), {
      worldCreatedAtMs: Number(state.createdAtMs || 0), grants: [], operations: [], losses: [],
    });
    return history.get(String(id));
  };
  for (const grant of frozenPlan?.grants || []) {
    const id = grantActor(grant.token);
    if (id) entry(id).grants.push(grant);
  }
  for (const operation of custody) {
    const id = String(operation.actorID || grantActor(operation.token) || "");
    if (!id) continue;
    entry(id).operations.push(operation);
    if (operation.authority === "living-universe-genesis" && operation.status === "credited" &&
        !entry(id).grants.some(grant => grant.token === operation.token &&
          Number(grant.corporationID) === Number(operation.corporationID))) {
      entry(id).grants.push(operation);
    }
  }
  for (const loss of state.shipLossLog || []) if (loss.actorID) entry(loss.actorID).losses.push(loss);
  return history;
}

function classifyPilot(actor, history = { grants: [], operations: [], losses: [] }) {
  const { grants, operations, losses } = history;
  const evidence = [];
  const result = (classification, reason, extra = {}) => ({ classification, reason, evidence, ...extra });
  const lost = operations.filter(op => op.status === "lost" || op.status === "consumed" ||
    (op.returnSettlement?.missingItems || []).length > 0);
  const epoch = Number(history.worldCreatedAtMs || 0);
  const currentLoss = lost.some(op => epoch > 0 && Number(op.updatedAtMs || 0) >= epoch) ||
    losses.some(loss => epoch > 0 && Number(loss.lostAtMs || 0) >= epoch);
  if (Number(actor.losses || 0) > 0 || Number(actor.replacementCount || 0) > 0 || currentLoss) {
    evidence.push(...lost.map(op => ({ token: op.token, status: op.status,
      receiptID: op.lossSettlement?.receiptID || op.returnSettlement?.receiptID || "" })),
    ...losses.map(loss => ({ actorID: loss.actorID, lostAtMs: loss.lostAtMs, cause: loss.cause })),
    { losses: Number(actor.losses || 0), replacementCount: Number(actor.replacementCount || 0) });
    return result("real-loss", "recorded destruction or consumption");
  }
  if (lost.length || losses.length) {
    evidence.push(...lost.map(op => ({ token: op.token, status: op.status, updatedAtMs: op.updatedAtMs,
      worldCreatedAtMs: epoch, receiptID: op.lossSettlement?.receiptID || op.returnSettlement?.receiptID || "" })));
    return result("unclear", "loss belongs to an earlier or unknown world identity; no current pilot loss evidence");
  }
  if (!actor.actorID || !(Number(actor.corporationID) > 0) || !(Number(actor.homeStationID) > 0) ||
      actor.retirementOperationID || actor.retirementReplacementOperationID || actor.pendingIceDestruction ||
      actor.fetch || Number(actor.liveEntityID || 0) > 0) {
    return result("unclear", "identity, retirement, physical or pending custody needs reconciliation");
  }
  const employer = engine.factionProductionOwners.getEmployer(actor.corporationID);
  if (Number(actor.factionID) > 0 && (!employer || Number(employer.factionID) !== Number(actor.factionID))) {
    return result("unclear", "current employer does not match the pilot's faction identity");
  }
  const active = operations.filter(op => ["issued", "reserved"].includes(op.status));
  const held = active.filter(op => atHome(op, actor) && op.token === actor.stockReservationID &&
    String(op.actorID) === String(actor.actorID));
  if (active.some(op => !held.includes(op))) {
    return result("unclear", "unsettled or away-from-home custody");
  }
  if ((actor.stockDrawn === true || actor.stockReservationID) && held.length !== 1) {
    return result("unclear", "pilot departure flags do not match current-home custody");
  }
  const oldGrants = grants.filter(grant => !atHome(grant, actor));
  const localGrants = grants.filter(grant => atHome(grant, actor));
  const displaced = operations.filter(op => op.status === "returned" && !atHome(op, actor) &&
    Number(op.factionID) === Number(actor.factionID) && String(op.actorID) === String(actor.actorID) &&
    op.token?.startsWith(`${actor.actorID}:`) && op.returnSettlement?.receiptID &&
    op.returnSettlement.operationID === `orphan-return:${op.token}` &&
    String(op.returnSettlement.actorID) === String(actor.actorID) &&
    Number(op.returnSettlement.stationID) === Number(op.stationID) &&
    !(op.returnSettlement.missingItems || []).length && same(op.items, op.returnSettlement.items) &&
    oldGrants.some(grant => Number(grant.corporationID) === Number(op.corporationID) &&
      Number(grant.stationID) === Number(op.stationID)));
  if (oldGrants.length && !localGrants.length && displaced.length) {
    evidence.push(...oldGrants.map(grant => ({ token: grant.token, corporationID: grant.corporationID,
      stationID: grant.stationID })), ...displaced.map(op => ({ token: op.token,
      receiptID: op.returnSettlement.receiptID, corporationID: op.corporationID, stationID: op.stationID })));
    return result("our-error-rebuild-or-displacement", "slot's old-home genesis and intact orphan return; current entitlement missing, no loss evidence", {
      heldItems: held.flatMap(op => op.items), oldStockReceipts: displaced.map(op => op.returnSettlement),
    });
  }
  // A durable growth entitlement is positive evidence of a missed genesis
  // grant. Unflagged old identities with missing history never qualify by absence.
  if (!grants.length && actor.stockGrantEligible === true && operations.every(op => held.includes(op))) {
    evidence.push({ stockGrantEligible: true });
    return result("our-error-genesis", "recorded initial entitlement was never granted", { heldItems: held.flatMap(op => op.items) });
  }
  return result("unclear", "no positive proof of a missing genesis grant or displaced fits");
}

function grantItems(fit, heldItems, copies) {
  const held = new Map(heldItems?.length ? normalizeItems(heldItems).map(item => [item.typeID, item.quantity]) : []);
  return normalizeItems(fit.items).map(item => ({ typeID: item.typeID,
    quantity: Math.max(0, item.quantity * copies - Number(held.get(item.typeID) || 0)) }))
    .filter(item => item.quantity > 0);
}

function recoveryToken(state, actor) {
  if (!Number.isSafeInteger(Number(state.createdAtMs)) || Number(state.createdAtMs) <= 0) {
    throw new Error("FIT_RECOVERY_WORLD_IDENTITY_REQUIRED");
  }
  return `fit-recovery:${REVISION}:${actor.actorID}`;
}

function createPilotFitRecovery({ getLedger, resolveFit, markActorDirty, getReserveDepth }) {
  function readHistory(state, frozenPlan) {
    return indexHistory(state, frozenPlan, getLedger().factionResources?.listCustody() || []);
  }
  function reconcile(state, nowMs, frozenPlan, preparedHistory) {
    const ledger = getLedger();
    if (!ledger.factionResources || !Number.isSafeInteger(Number(state.createdAtMs)) || Number(state.createdAtMs) <= 0) {
      return { recovered: 0, itemsGranted: 0 };
    }
    const history = preparedHistory || readHistory(state, frozenPlan);
    let recovered = 0, itemsGranted = 0;
    const actors = Object.values(state.actors || {}).sort((a, b) =>
      Number(b.role === "escort") - Number(a.role === "escort") || String(a.actorID).localeCompare(String(b.actorID)));
    for (const actor of actors) {
      const token = recoveryToken(state, actor);
      const record = history.get(String(actor.actorID));
      const initial = (record?.operations || []).find(op => op.token === `pilot-genesis:${actor.actorID}` &&
        op.authority === "living-universe-genesis" && op.fitRecovery?.classification === "our-error-genesis");
      // Custody retains consumed claims after the activity receipts age out.
      // Both correction families consume the slot across epochs and employers.
      // An ordinary genesis without correction metadata leaves that allowance
      // intact. Current-epoch/home replay eligibility is decided separately below.
      const previous = (record?.operations || []).find(op => op.authority === AUTHORITY || op.token === token) || initial;
      if (previous) {
        if (previous.authority !== (previous === initial ? "living-universe-genesis" : AUTHORITY) || previous.status !== "credited" ||
            !(Number(previous.fitRecovery?.worldCreatedAtMs) > 0) ||
            String(previous.actorID) !== String(actor.actorID)) throw new Error("FIT_RECOVERY_TOKEN_COLLISION");
        // Fences a cached receipt after a failed flush before it can authorize
        // issue replay. A later home change needs freight/review, never a second grant.
        ledger.deployments.getIssue(previous.corporationID, previous.token, { fence: true });
        const status = atHome(previous, actor) && Number(previous.fitRecovery.worldCreatedAtMs) === Number(state.createdAtMs)
          ? "corrected" : "requires-freight-or-review";
        const flag = { status, token: previous.token, corporationID: previous.corporationID, stationID: previous.stationID };
        const restoreHome = status === "corrected" && actor.stockDrawn !== true && !actor.fetch &&
          !actor.pendingIceDestruction && !actor.retirementOperationID && !(Number(actor.liveEntityID || 0) > 0) &&
          Number(actor.stockLocationStationID) !== Number(actor.homeStationID);
        if (restoreHome) actor.stockLocationStationID = Number(actor.homeStationID);
        if (restoreHome || JSON.stringify(actor.stockFitRecovery) !== JSON.stringify(flag)) {
          actor.stockFitRecovery = flag; markActorDirty(actor);
        }
        continue;
      }
      const moved = (record?.grants || []).some(grant => !atHome(grant, actor));
      if (actor.stockDrawn === true && !actor.awaitingStockShipTypeID) {
        if (moved && !(record?.grants || []).some(grant => atHome(grant, actor))) {
          actor.stockFitRecovery = { status: "requires-freight-or-review", reason: "genesis home differs from current home" };
          markActorDirty(actor);
        }
        continue;
      }
      const assessment = classifyPilot(actor, record);
      if (!["our-error-genesis", "our-error-rebuild-or-displacement"].includes(assessment.classification)) continue;
      if (assessment.classification === "our-error-genesis") {
        // Ordinary growth/genesis may have staged this credit in the same
        // transaction. The history index predates that credit; the keyed custody
        // read includes pending rows, so it cannot become a second grant.
        const initial = ledger.deployments.getIssue(actor.corporationID, `pilot-genesis:${actor.actorID}`);
        if (initial) continue;
      }
      const fit = resolveFit(actor);
      if (!fit || !(Number(actor.shipTypeID) > 0)) continue;
      const held = (record?.operations || []).filter(op => ["issued", "reserved"].includes(op.status));
      if (held.some(op => Number(op.shipTypeID) !== Number(actor.shipTypeID) || !same(op.items, fit.items))) continue;
      const copies = copiesPerPilot(getReserveDepth());
      const items = grantItems(fit, assessment.heldItems, copies);
      if (!items.length) continue;
      const result = ledger.deployments.credit({ corporationID: Number(actor.corporationID),
        stationID: Number(actor.homeStationID), token, actorID: actor.actorID, shipTypeID: Number(actor.shipTypeID),
        items, nowMs, kind: "fit-recovery", authority: AUTHORITY, reason: assessment.reason,
        fitRecovery: { revision: REVISION, worldCreatedAtMs: Number(state.createdAtMs),
          classification: assessment.classification, doctrineID: actor.doctrineID, copies,
          entitlementItems: fit.items.map(item => ({ ...item, quantity: item.quantity * copies })),
          heldItems: assessment.heldItems, evidence: assessment.evidence } });
      if (!result.success) throw new Error(result.errorMsg || "FIT_RECOVERY_GRANT_FAILED");
      actor.stockLocationStationID = Number(actor.homeStationID);
      actor.stockFitRecovery = { status: "corrected", token,
        corporationID: Number(actor.corporationID), stationID: Number(actor.homeStationID) };
      markActorDirty(actor);
      if (!result.replayed) { recovered++; itemsGranted += items.reduce((sum, item) => sum + item.quantity, 0); }
    }
    return { recovered, itemsGranted };
  }
  return { readHistory, classifyPilot, reconcile };
}

module.exports = { REVISION, AUTHORITY, copiesPerPilot, indexHistory, classifyPilot, grantItems, recoveryToken, createPilotFitRecovery };
