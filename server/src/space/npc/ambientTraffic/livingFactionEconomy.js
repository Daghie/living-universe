"use strict";
const path = require("path");
const employers = require(path.join(__dirname, "./factionProductionOwners"));
const { isPending } = require("../../../_secondary/persistencePending");
const { getSyncWaitMs } = require("../../../_secondary/persistenceSyncBudget");

// An economy caller chooses this port explicitly. Market pricing, player orders
// and public-market freight continue using the physical market port.
function createFactionEconomy({ ledger, catalog, getStockRow, adjustStock, adjustStocks, commitFactionSource = () => {}, pilotProductionUsage = null, mineralPolicy = null }) {
  const pool = ledger.factionResources, access = ledger.factionAccess;
  function operator(stationID, corporationID, reader = access) {
    const employer = employers.getEmployer(corporationID);
    return Number(corporationID) > 0 ? employer : reader.atStation(stationID, "industry");
  }
  function stock(stockMap, stationID, typeID, corporationID, reader = access) {
    const row = getStockRow(stockMap, stationID, typeID), employer = operator(stationID, corporationID, reader);
    if (!employer) return row;
    return { ...row, quantity: reader.authorize(employer, Number(stationID)) ? pool.available(employer.factionID, typeID, Number(stationID)) : 0,
      factionID: employer.factionID, shared: true };
  }
  stock.planningSnapshot = () => {
    const reader = access.planningSnapshot?.() || access;
    return (stockMap, stationID, typeID, corporationID) => stock(stockMap, stationID, typeID, corporationID, reader);
  };
  const adoptedTokens = new Set();
  function adoptCommittedCredit(employer, details, error) {
    const token = String(details.adjustmentID || "");
    let stored = null;
    try { stored = pool.getOperation(employer.corporationID, token); } catch (_lookupError) { return null; }
    if (!stored || stored.status !== "credited" || !stored.receiptID || Number(stored.corporationID) !== Number(employer.corporationID) ||
        !Array.isArray(stored.items) || !stored.items.some(row => Number(row.typeID) === Number(details.good.typeID))) return null;
    // R21 A' (ID reuse): the stored receipt must belong to THIS operation. It does when it was written at or after the mining CYCLE's own
    // completion (details.cycleCompletedAtMs = manifest.completedAtMs; both on the living sim clock; the deposit row's createdAtMs is NOT used: a
    // pruned deposit is re-created later for an open manifest). A receipt that PREDATES the cycle's completion is an older cycle's: not adopted, and the caller salts the token (existing collision-epoch path). No usable time = unchanged failure.
    const cycleDoneMs = Number(details.cycleCompletedAtMs), storedAtMs = Number(stored.createdAtMs);
    if (!(cycleDoneMs > 0) || !(storedAtMs > 0)) {
      // Legacy rows (created before cycleCompletedAtMs existed) and custody deposits have no cycle time: a COMMITTED receipt conflicts and cannot be
      // dated. Never guess (a salt could double-credit, an adoption could drop real ore): tell the caller, which quarantines the deposit once.
      return { unproven: true, storedQuantity: Number(stored.items.find(row => Number(row.typeID) === Number(details.good.typeID))?.quantity || 0),
        newQuantity: Math.abs(Number(details.deltaQuantity)), receiptID: stored.receiptID };
    }
    if (storedAtMs < cycleDoneMs) return { stale: true };
    if (!adoptedTokens.has(token)) {
      adoptedTokens.add(token);
      try {
        const detail = error.collisionDetail || {};
        const storedQuantity = Number(stored.items.find(row => Number(row.typeID) === Number(details.good.typeID))?.quantity || 0);
        const shortfall = Math.max(0, Math.abs(Number(details.deltaQuantity)) - storedQuantity);
        const excess = Math.max(0, storedQuantity - Math.abs(Number(details.deltaQuantity)));
        require("../../../utils/logger").warn(`[LivingEconomy] token collision adopted from the stored receipt token=${token} receiptID=${stored.receiptID} ` +
          `${shortfall > 0 ? `shortfall=${shortfall} (new ${Math.abs(Number(details.deltaQuantity))} > stored ${storedQuantity}, the difference is not credited) ` : ""}` +
          `${excess > 0 ? `excess=${excess} (stored ${storedQuantity} > new ${Math.abs(Number(details.deltaQuantity))}, the stored receipt is kept) ` : ""}storedInputs=${String(detail.stored ?? "").slice(0, 300)} newInputs=${String(detail.next ?? "").slice(0, 300)}`);
      } catch (_logError) { /* a diagnostic never changes the outcome */ }
    }
    const item = stored.items[0];
    return { success: true, replayed: true, collisionAdopted: true, storedItems: stored.items.map(row => ({ typeID: row.typeID, quantity: row.quantity })),
      response: { station_id: Number(details.station.stationID), type_id: Number(item.typeID),
        quantity: pool.available(employer.factionID, Number(item.typeID), Number(details.station.stationID)), price: details.good.priceAnchor || 0 } };
  }
  function adjust(details, checkpointed = false) {
    const employer = operator(details.station.stationID, details.corporationID);
    if (!employer) return adjustStock(details);
    try {
      if (!checkpointed) commitFactionSource(details);
      if (details.newQuantity !== undefined) throw new Error("FACTION_ABSOLUTE_STOCK_FORBIDDEN");
      const quantity = Math.abs(Number(details.deltaQuantity));
      const request = { corporationID: employer.corporationID, stationID: Number(details.station.stationID),
        token: String(details.adjustmentID || ""), items: [{ typeID: Number(details.good.typeID), quantity }],
        authority: "living-economy", reason: details.reason, nowMs: details.nowMs };
      const run = () => pool.transaction(() => {
        if (details.deltaQuantity > 0) return pool.credit(request);
        pool.reserve(request); return pool.consume(request);
      }, { syncWaitMs: getSyncWaitMs(), caller: "stock.economy" });
      // b31 P3c caller #1 (opt-in, R19 order): a caller that sets boundedStock stages its fence and leaves the owed mark
      // instead of waiting for the save. Refused at start while a mark is owed (retryable, nothing staged). The result says
      // when its fence is still owed (`stockOwed`) so the caller does not record the credit as durable yet.
      const bounded = details.boundedStock === true && typeof ledger.boundedStage === "function";
      const result = bounded ? ledger.boundedStage("stock.faction", run) : run();
      return { ...result, response: { station_id: request.stationID, type_id: request.items[0].typeID,
        quantity: pool.available(employer.factionID, request.items[0].typeID, request.stationID), price: details.good.priceAnchor || 0 },
      ...(bounded && ledger.stockOwedMark?.() ? { stockOwed: true } : {}) };
    } catch (error) {
      // b31 token-collision receipt-lookup (R20/R21 ruling): the pool already holds an operation under this token with another
      // fingerprint. Only an explicitly COMMITTED credit (status 'credited' AND receiptID, set by move() at
      // livingFactionResources.js:200/204, same corporation) is adopted: the deposit settles from what really entered stock, one
      // WARN with both fingerprints, NO new credit. Anything else (half row, other status, no row) stays the unchanged failure.
      const adopted = error.message === "FACTION_TOKEN_COLLISION" && details.deltaQuantity > 0 ? adoptCommittedCredit(employer, details, error) : null;
      if (adopted && adopted.stale) return { success: false, error, retryable: false, staleReceipt: true };
      if (adopted && adopted.unproven) return { success: false, error, retryable: false, unprovenReceipt: true, storedQuantity: adopted.storedQuantity, newQuantity: adopted.newQuantity, receiptID: adopted.receiptID };
      if (adopted) return adopted;
      return { success: false, error, retryable: error.message !== "FACTION_TOKEN_COLLISION",
        ...(isPending(error) ? { pending: true, busy: true, timedOut: error.timedOut === true } : {}) };
    }
  }
  async function adjustMany(details) {
    const pooled = details.filter(d => operator(d.station.stationID, d.corporationID));
    let checkpointed = false;
    if (pooled.length) {
      try { commitFactionSource({ adjustmentIDs: pooled.map(d => d.adjustmentID || ""),
        sourceRecords: pooled.flatMap(d => d.sourceRecords || []) }); checkpointed = true; }
      catch (error) {
        const pooledSet = isPending(error) ? new Set(pooled) : null;
        if (pooledSet) return Promise.all(details.map(entry => pooledSet.has(entry)
          ? { success: false, pending: true, busy: true, timedOut: error.timedOut === true, retryable: true, error }
          : adjust(entry)));
        /* Isolate real source failures below, using the same receipts. */
      }
    }
    const results = [];
    for (const entry of details) results.push(await adjust(entry, checkpointed));
    return results;
  }
  function stations(original) {
    const originals = original || catalog.STATIONS;
    const regions = original && new Set(originals.map(s => Number(s.regionID)));
    const bases = access.materialStations ? access.materialStations()
      : access.productionStations ? access.productionStations() : access.stations("industry");
    const factionIDs = new Set(access.active() ? employers.EMPLOYERS.map(e => e.factionID) : []);
    const excluded = originals.filter(s => !factionIDs.has(Number(s.factionID)));
    return [...excluded, ...bases.map(b => catalog.getFactionIndustryStation
      ? b.pirateReserveDock && !b.pirateFacility
        ? catalog.getFactionReserveStation(b) : catalog.getFactionIndustryStation(b)
      : { ...catalog.getStation(b.stationID), ...b, factionResourceAccess: true })
      .filter(s => s && (!regions || regions.has(Number(s.regionID))))
      .map(s => pilotProductionUsage ? { ...s, pilotProductionUsage } : s)]
      .map(station => require("../../../_secondary/mineralReservePolicy").stationView(station, mineralPolicy));
  }
  function projectionCatalog() {
    const views = new Map(stations().filter(s => s.factionResourceAccess).map(s => [Number(s.stationID), s]));
    const inspection = access.inspectPirateStations?.() || [];
    for (const row of inspection) {
      const physical = catalog.getStation(row.stationID);
      if (!physical) continue;
      views.set(row.stationID, { ...physical, production: {}, demand: {}, ...views.get(row.stationID), ...row });
    }
    const result = [...catalog.STATIONS.filter(s => !views.has(Number(s.stationID))), ...views.values()];
    return Object.create(catalog, { STATIONS: { value: result } });
  }
  // A bare getOperation waits up to 5 s for an owed save, per call. These reads stage nothing and share the stage's budget.
  const custodyRead = read => pool.transaction(read, { syncWaitMs: getSyncWaitMs(), caller: "stock.economy" });
  return { getStockRow: stock, adjustStock: adjust, adjustStocks: adjustMany, stations, projectionCatalog,
    getReprocessingCorrection: (run, output, token) => employers.getEmployer(run.corporationID) ? custodyRead(() =>
      require("../../../_secondary/refineryIdentity").correctionID(run, output, pool.getOperation, token)) : null,
    // Null for a corporation that is no faction employer (the public-market lane): never released.
    getReprocessingVerdicts: run => employers.getEmployer(run.corporationID) ? custodyRead(() => ({
      outputs: require("../../../_secondary/refineryIdentity").verdicts(run, pool.getOperation),
      dockUsable: pool.stationAuthorized(run.corporationID, run.stationID) })) : null,
    authorizeWorkplace: (corporationID, stationID) =>
      access.atStation(stationID, "industry")?.corporationID === Number(corporationID),
    getCommittedQuantity(token, corporationID, typeID) {
      if (!employers.getEmployer(corporationID)) return 0;
      const op = pool.getOperation(corporationID, token);
      return op?.status === "consumed" ? Number(op.items.find(i => i.typeID === Number(typeID))?.quantity || 0) : 0;
    },
  };
}
function outputStationID(workflow, attempt, fallback) {
  return employers.getEmployer(workflow.corporationID) ? Number(attempt.manufacturing?.context?.facilityID || 0) : fallback;
}
module.exports = { createFactionEconomy, outputStationID };
