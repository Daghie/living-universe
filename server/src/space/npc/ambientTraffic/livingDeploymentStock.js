"use strict";

const returnCredits = require("../../../_secondary/capsuleerRecovery/returnCredits");
const { simNow } = require("./livingSimClock");

// Location, custody and settlement live in the corporation's existing ledger.
// A corporation is one persisted row: a fit's debit and its replay token cannot
// be flushed separately. Receipts may be pruned; custody tokens must not be.
const copy = value => JSON.parse(JSON.stringify(value));
const positive = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;

function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) throw new Error("EMPTY_DEPLOYMENT_FIT");
  const totals = new Map();
  for (const item of items) {
    if (!positive(item.typeID) || !positive(item.quantity)) throw new Error("INVALID_DEPLOYMENT_ITEM");
    const typeID = Number(item.typeID);
    totals.set(typeID, (totals.get(typeID) || 0) + Number(item.quantity));
  }
  return [...totals].sort((a, b) => a[0] - b[0]).map(([typeID, quantity]) => ({ typeID, quantity }));
}

function createDeploymentStock({ read, write, flush = () => {}, now = simNow, faction = null }) {
  // ONE COMMIT PER BURST, NOT PER ROW.
  //
  // Every operation reads its corporation's row, mutates a private copy, writes
  // the whole row back and fences it to disk. That is right for a live draw and
  // quadratic for a bulk one, because the row grows: one `operations` entry per
  // token, forever, plus the receipt ring. A world grant is 5,000 pilots over 50
  // corporations, skewed so the largest holds 1,255 of them, and it cost 14,330
  // whole-table flushes -- 223 seconds of blocked main thread -- on top of two
  // deep clones of an ever-larger row per operation.
  //
  // Inside a batch the row stays in memory and is written and fenced once at the
  // end, so the burst is linear. The unit of atomicity becomes the batch rather
  // than the operation, which is STRONGER than what it replaces: a mid-genesis
  // throw used to leave every operation before it already flushed to disk, and
  // now leaves nothing. That is also what makes per-operation rollback
  // unnecessary here -- the working rows are simply discarded.
  //
  // It is opt-in. A caller that does not ask for a batch is unchanged, and still
  // gets a fence per operation, because a cached token must be durable before
  // another subsystem can settle against it.
  let batchDepth = 0;
  let batchPending = false;
  let batchRows = null;
  // Owner-felt hitch (24 Nov, lag diag): getIssue(..., { fence: true }) fenced on EVERY read of an existing operation (1.2 s on the game thread at 10k:
  // diff 743 ms + worker 463 ms). Only a row left in the cache by a FAILED flush needs it, so the flag is set where a flush throws and cleared by the
  // next flush that lands; an ordinary replay of a durable operation reads without the sync fence.
  const rowSizes = new Map();
  const topRows = (count = 5) => [...rowSizes].sort((a, b) => b[1] - a[1]).slice(0, count).map(([corporationID, operations]) => ({ corporationID, operations }));
  const rowBytes = corporationID => Buffer.byteLength(JSON.stringify(read(rowPath(corporationID), null) || {}));
  let flushLeftover = false;
  function flushTracked(options) {
    // R22: a flush that returns { deferred: true } (deferFences / staged scope) did NOT land; the real flush runs at scope end, outside this wrapper.
    try { const result = flush(options); flushLeftover = Boolean(result && result.deferred === true); return result; }
    catch (error) { flushLeftover = true; throw error; }
  }
  function fence() {
    if (batchDepth > 0) { batchPending = true; return; }
    flushTracked();
  }
  function batch(run, fenceOptions) {
    if (batchDepth > 0) {
      // A nested batch joins the outer one; only the outermost commits.
      batchDepth += 1;
      try { return run(); } finally { batchDepth -= 1; }
    }
    batchDepth = 1;
    batchRows = new Map();
    batchPending = false;
    let rows = batchRows;
    let commit = false;
    try {
      const result = run();
      for (const [corporationID, row] of rows) {
        if (!write(rowPath(corporationID), row)) throw new Error("DEPLOYMENT_STOCK_WRITE_FAILED");
      }
      commit = true;
      return result;
    } finally {
      const pending = batchPending;
      batchDepth = 0;
      batchRows = null;
      batchPending = false;
      rows = null;
      // Only a batch that committed has anything on disk worth fencing. One that
      // threw wrote nothing, so flushing would fence a table it never touched.
      if (commit && pending) flushTracked(fenceOptions);
    }
  }
  const rowPath = id => `/deploymentsByCorporationID/${id}`;
  function blankRow(corporationID) {
    return { corporationID, bases: {}, hulls: {}, operations: {}, issues: {}, receipts: [] };
  }
  function get(corporationID) {
    if (faction?.handles(corporationID)) return faction.get(corporationID);
    if (batchRows) {
      // By reference, deliberately: the caller mutates it and `save` keeps it.
      // Cloning here is the cost this batch exists to remove.
      const key = String(corporationID);
      let row = batchRows.get(key);
      if (!row) {
        row = copy(read(rowPath(corporationID), null) || blankRow(corporationID));
        batchRows.set(key, row);
      }
      return row;
    }
    return copy(read(rowPath(corporationID), null) || blankRow(corporationID));
  }
  function save(row, kind, token, atMs, overrides = {}) {
    rowSizes.set(Number(row.corporationID), Object.keys(row.operations).length); // telemetry only (deploymentRowTelemetry)
    const op = row.operations[token] || {};
    const serial = row.nextReceiptSerial = (row.nextReceiptSerial || 0) + 1;
    op.receiptID = `LDS-${row.corporationID}-${serial}`;
    const receipt = { kind, token, atMs, serial,
      receiptID: `LDS-${row.corporationID}-${serial}`,
      authority: op.authority || "living-universe",
      reason: op.reason || kind,
      corporationID: row.corporationID,
      actorID: op.actorID || "", shipTypeID: op.shipTypeID || 0,
      stationID: op.stationID || 0, items: op.items || [],
      ...copy(overrides),
    };
    row.receipts.push(receipt);
    if (row.receipts.length > 1000) row.receipts.shift();
    if (batchRows) {
      // Held, not written: the batch writes every touched row once at its end.
      batchRows.set(String(row.corporationID), row);
      fence();
      return copy(receipt);
    }
    if (!write(rowPath(row.corporationID), row)) throw new Error("DEPLOYMENT_STOCK_WRITE_FAILED");
    fence();
    return copy(receipt);
  }
  function change(row, stationID, items, sign) {
    const base = row.bases[stationID] ||= {};
    for (const item of items) {
      base[item.typeID] = (base[item.typeID] || 0) + sign * item.quantity;
      if (base[item.typeID] < 0) throw new Error("DEPLOYMENT_STOCK_UNDERFLOW");
    }
  }
  function enough(row, stationID, items) {
    return items.every(item => Number(row.bases[stationID]?.[item.typeID] || 0) >= item.quantity);
  }
  function identity(details) {
    if (!positive(details.corporationID) || !positive(details.stationID) || !details.token) {
      throw new Error("DEPLOYMENT_IDENTITY_REQUIRED");
    }
    return normalizeItems(details.items);
  }
  function replay(row, token, fingerprint) {
    const old = row.operations[token];
    if (old && old.fingerprint !== fingerprint) throw new Error("DEPLOYMENT_TOKEN_COLLISION");
    return old;
  }
  let replayCount = 0;
  function replayed(result) {
    replayCount += 1;
    // A previous flush may have failed after updating the cache. A cached token
    // cannot authorize another subsystem's settlement until this fence succeeds.
    fence();
    return { ...result, replayed: true };
  }
  function credit(details) {
    if (faction?.handles(details.corporationID)) return faction.credit(details);
    const items = identity(details);
    const row = get(details.corporationID);
    const fingerprint = JSON.stringify(["credit", details.stationID, items]);
    const old = replay(row, details.token, fingerprint);
    if (old) return replayed({ success: true, status: old.status, items: copy(old.items), receiptID: old.receiptID });
    change(row, details.stationID, items, 1);
    row.operations[details.token] = { fingerprint, status: "credited", stationID: details.stationID, items,
      actorID: details.actorID || "", shipTypeID: details.shipTypeID || 0,
      authority: details.authority, reason: details.reason,
    };
    const receipt = save(row, details.kind || "delivery", details.token, details.nowMs || now());
    return { success: true, status: "credited", items: copy(items), receiptID: receipt.receiptID };
  }
  function reserve(details) {
    if (faction?.handles(details.corporationID)) return faction.reserve(details);
    const items = identity(details);
    if (!details.actorID || !positive(details.shipTypeID) ||
        !items.some(item => item.typeID === details.shipTypeID && item.quantity === 1)) {
      throw new Error("DEPLOYMENT_HULL_REQUIRED");
    }
    const row = get(details.corporationID);
    const fingerprint = JSON.stringify(["reserve", details.stationID, details.actorID, details.shipTypeID, items]);
    const old = replay(row, details.token, fingerprint);
    if (old) return replayed({ success: ["reserved", "issued"].includes(old.status), status: old.status,
      items: copy(old.items), receiptID: old.receiptID });
    if (!enough(row, details.stationID, items)) return { success: false, errorMsg: "BASE_FIT_UNAVAILABLE" };
    change(row, details.stationID, items, -1);
    row.operations[details.token] = {
      fingerprint, status: "reserved", stationID: details.stationID,
      actorID: details.actorID, shipTypeID: details.shipTypeID, items,
      skillTier: details.skillTier || "",
    };
    const receipt = save(row, "reserve", details.token, details.nowMs || now());
    return { success: true, status: "reserved", items: copy(items), receiptID: receipt.receiptID };
  }
  function settle(details, status) {
    if (faction?.handles(details.corporationID)) return faction.settle(details, status);
    const row = get(details.corporationID);
    const op = row.operations[details.token];
    if (!op) return { success: false, errorMsg: "DEPLOYMENT_RESERVATION_NOT_FOUND" };
    if (op.status === status) {
      if (status === "returned" && op.returnSettlement) {
        const remainingItems = normalizeItems(details.remainingItems || op.returnSettlement.items);
        const fingerprint = JSON.stringify([
          String(details.operationID || ""),
          Number(details.stationID),
          remainingItems,
        ]);
        if (fingerprint !== op.returnSettlement.fingerprint) {
          throw new Error("DEPLOYMENT_RETURN_COLLISION");
        }
      }
      return replayed({ status: op.status, items: copy(op.items), receiptID: op.receiptID,
        ...(["returned", "lost"].includes(status)
        ? { success: true, receipt: copy(
          status === "returned" ? op.returnSettlement || null : op.lossSettlement || null,
        ) }
        : { success: true }) });
    }
    const allowed = status === "issued" || status === "cancelled" ? "reserved" : "issued";
    if (op.status !== allowed) return { success: false, errorMsg: "DEPLOYMENT_ALREADY_SETTLED" };
    const hull = row.hulls[op.shipTypeID] ||= { issued: 0, lost: 0, returned: 0, skillTier: op.skillTier };
    if (status === "issued") {
      hull.issued++;
      row.issues[op.actorID] = details.token;
    } else if (status === "cancelled") {
      change(row, op.stationID, op.items, 1);
    } else {
      hull.issued--;
      if (status === "lost") {
        hull.lost++;
        op.lossSettlement = {
          operationID: String(details.operationID || ""),
          allocationRevision: Number(details.allocationRevision) || 0,
          flightID: String(details.flightID || ""),
          actorID: String(details.actorID || op.actorID || ""),
          stationID: Number(op.stationID),
          items: copy(op.items),
        };
      }
      if (status === "returned") {
        if (!positive(details.stationID)) throw new Error("RETURN_BASE_REQUIRED");
        const returnedItems = normalizeItems(details.remainingItems || op.items);
        const issuedByType = new Map(op.items.map(item => [Number(item.typeID), Number(item.quantity)]));
        if (!returnedItems.every(item => issuedByType.has(item.typeID) &&
            item.quantity <= issuedByType.get(item.typeID))) {
          throw new Error("RETURN_ITEMS_EXCEED_ISSUE");
        }
        if (!returnedItems.some(item => item.typeID === Number(op.shipTypeID) && item.quantity === 1)) {
          throw new Error("RETURNED_HULL_REQUIRED");
        }
        const missingItems = op.items.map(item => ({
          typeID: Number(item.typeID),
          quantity: Number(item.quantity) -
            Number(returnedItems.find(returned => returned.typeID === Number(item.typeID))?.quantity || 0),
        })).filter(item => item.quantity > 0);
        const fingerprint = JSON.stringify([
          String(details.operationID || ""),
          Number(details.stationID),
          returnedItems,
        ]);
        change(row, details.stationID, returnedItems, 1);
        hull.returned++;
        op.returnSettlement = {
          operationID: String(details.operationID || ""),
          allocationRevision: Number(details.allocationRevision) || 0,
          flightID: String(details.flightID || ""),
          actorID: String(details.actorID || op.actorID || ""),
          stationID: Number(details.stationID),
          items: returnedItems,
          missingItems,
          fingerprint,
        };
      }
      if (row.issues[op.actorID] === details.token) delete row.issues[op.actorID];
    }
    op.status = status;
    if (status === "returned") {
      op.returnSettlement.receiptID =
        `LDS-${row.corporationID}-${Number(row.nextReceiptSerial || 0) + 1}`;
    }
    if (status === "lost") {
      op.lossSettlement.receiptID =
        `LDS-${row.corporationID}-${Number(row.nextReceiptSerial || 0) + 1}`;
    }
    const receipt = save(row, status, details.token, details.nowMs || now(),
      status === "returned" ? {
        operationID: op.returnSettlement.operationID,
        allocationRevision: op.returnSettlement.allocationRevision,
        flightID: op.returnSettlement.flightID,
        stationID: op.returnSettlement.stationID,
        items: op.returnSettlement.items,
        missingItems: op.returnSettlement.missingItems,
      } : status === "lost" ? op.lossSettlement : {});
    return { success: true, status, items: copy(op.items), receiptID: receipt.receiptID,
      ...(["returned", "lost"].includes(status) ? { receipt } : {}) };
  }
  function transfer(details) {
    if (faction?.handles(details.corporationID)) return faction.transfer(details);
    const items = identity(details);
    if (!positive(details.destinationStationID) || details.destinationStationID === details.stationID) {
      throw new Error("TRANSFER_DESTINATION_REQUIRED");
    }
    const row = get(details.corporationID);
    const fingerprint = JSON.stringify(["transfer", details.stationID, details.destinationStationID, items]);
    const old = replay(row, details.token, fingerprint);
    if (old) return replayed({ success: true, status: old.status });
    if (!enough(row, details.stationID, items)) return { success: false, errorMsg: "TRANSFER_STOCK_UNAVAILABLE" };
    change(row, details.stationID, items, -1);
    row.operations[details.token] = {
      fingerprint, status: "in-transit", stationID: details.stationID,
      destinationStationID: details.destinationStationID, items,
    };
    save(row, "transfer-departure", details.token, details.nowMs || now());
    return { success: true, status: "in-transit" };
  }
  function settleTransfer(details) {
    if (faction?.handles(details.corporationID)) return faction.settleTransfer(details);
    const row = get(details.corporationID);
    const op = row.operations[details.token];
    const status = details.delivered === true ? "delivered" : "lost";
    if (!op || !op.destinationStationID) return { success: false, errorMsg: "TRANSFER_NOT_FOUND" };
    if (op.status === status) return replayed({ success: true });
    if (op.status !== "in-transit") return { success: false, errorMsg: "TRANSFER_ALREADY_SETTLED" };
    if (status === "delivered") change(row, op.destinationStationID, op.items, 1);
    op.status = status;
    save(row, `transfer-${status}`, details.token, details.nowMs || now());
    return { success: true };
  }
  function genesis(buildPlan) {
    let plan = read("/deploymentGenesis", null);
    if (!plan) {
      plan = { grants: buildPlan(), atMs: now() };
      if (!write("/deploymentGenesis", plan)) throw new Error("DEPLOYMENT_GENESIS_WRITE_FAILED");
      fence();
    }
    for (const grant of plan.grants) credit({ ...grant, kind: "genesis", authority: "living-universe-genesis",
      reason: "initial local inventory grant or legacy inventory migration",
    });
    return copy(plan);
  }
  function rearm(details) {
    if (faction?.handles(details.corporationID)) return faction.rearm(details);
    const row = get(details.corporationID);
    const op = row.operations[details.token];
    if (!op || op.status !== "issued") return { success: false, errorMsg: "ISSUED_FIT_REQUIRED" };
    if (!details.snapshotID || !positive(details.stationID)) throw new Error("RECOVERY_IDENTITY_REQUIRED");
    const remaining = normalizeItems(details.remainingItems);
    const fingerprint = JSON.stringify([details.stationID, remaining]);
    const old = op.recoveries?.[details.snapshotID];
    if (old) {
      if (old !== fingerprint) throw new Error("RECOVERY_TOKEN_COLLISION");
      return replayed({ success: true });
    }
    const missing = op.items.map(item => ({ ...item,
      quantity: Math.max(0, item.quantity - (remaining.find(held => held.typeID === item.typeID)?.quantity || 0)),
    })).filter(item => item.quantity > 0);
    if (!enough(row, details.stationID, missing)) return { success: false, errorMsg: "REARM_STOCK_UNAVAILABLE", missing };
    change(row, details.stationID, missing, -1);
    (op.recoveries ||= {})[details.snapshotID] = fingerprint;
    save(row, "rearm", details.token, details.nowMs || now());
    return { success: true };
  }
  function safeReturnIssuedFit(details) {
    if (faction?.handles(details.corporationID)) return faction.safeReturnIssuedFit(details);
    if (!positive(details.corporationID) || !positive(details.stationID) || !details.operationID) {
      throw Error("SAFE_RETURN_IDENTITY_REQUIRED");
    }
    const row = get(details.corporationID), op = row.operations[details.issueToken];
    if (!op || op.actorID !== details.actorID ||
        Number(op.shipTypeID) !== Number(details.shipTypeID)) throw Error("SAFE_RETURN_ISSUED_FIT_REQUIRED");
    const credit = returnCredits.proof(details);
    if (returnCredits.credited(op, details, credit)) {
      return replayed({ success: true });
    }
    // Acknowledging old credit never reissues a lost/returned fit. New credit
    // still requires issued custody after identity and fingerprint validation.
    if (op.status !== "issued") throw Error("SAFE_RETURN_ISSUED_FIT_REQUIRED");
    if (details.freight?.factionLogistics) {
      if (!faction?.safeReturnFreight) throw Error("SAFE_RETURN_FREIGHT_LEDGER_REQUIRED");
      const freight = faction.safeReturnFreight(details);
      if (!freight.success) return freight;
    }
    // Legacy employers remain legacy employers. Their original issued fit and
    // its counters stay intact; the cargo and replay receipt share this row.
    const cargo = details.otherCargo || details.cargo || [];
    if (cargo.length) change(row, details.stationID, normalizeItems(cargo), 1);
    returnCredits.remember(op, credit);
    op.heldStationID = Number(details.stationID);
    op.safeReturn = { operationID: details.operationID, fingerprint: credit.fingerprint, entityID: details.entityID,
      projectionID: details.projectionID || "", stationID: Number(details.stationID), atMs: details.nowMs,
      items: copy(details.cargo || []), receiptID: `LDS-${row.corporationID}-${Number(row.nextReceiptSerial || 0) + 1}` };
    const receipt = save(row, "safe-return", details.issueToken, details.nowMs || now(), {
      operationID: details.operationID, stationID: Number(details.stationID), items: copy(details.cargo || []),
    });
    return { success: true, receipt };
  }
  return {
    // b22 A2: idempotent token replays seen since boot (the summary line's leiReplays).
    getReplayCount: () => replayCount,
    // A batch's uncommitted row is not on disk yet, and is still the truth about
    // custody while the batch runs.
    getIssue: (corporationID, token, options = {}) => {
      if (faction?.handles(corporationID)) return faction.getIssue(corporationID, token);
      const operation = copy(((batchRows && batchRows.get(String(corporationID))) ||
        read(rowPath(corporationID), null))?.operations[token] || null);
      // Grant replay may read a cached operation left by a failed flush. The
      // batch defers this fence to its commit; an ordinary read stays cheap.
      if (operation && options.fence === true && flushLeftover) fence();
      return operation;
    },
    available: (corporationID, typeID, stationID) => {
      if (faction?.handles(corporationID)) return faction.available(corporationID, typeID, stationID);
      const row = (batchRows && batchRows.get(String(corporationID))) || read(rowPath(corporationID), null);
      return Math.max(0, Number(row?.bases?.[stationID]?.[typeID]) || 0);
    },
    get, credit, reserve, transfer, settleTransfer, genesis, rearm, batch, safeReturnIssuedFit, topRows, rowBytes,
    issue: details => settle(details, "issued"),
    cancel: details => settle(details, "cancelled"),
    lose: details => settle(details, "lost"),
    returnFit: details => settle(details, "returned"),
  };
}

module.exports = { createDeploymentStock, normalizeItems };
