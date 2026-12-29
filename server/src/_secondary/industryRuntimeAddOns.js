"use strict";

// LU's own entry points on stock's industry runtime (services/industry/industryRuntimeState.js), which
// hands over the functions of its module that these need and exports what they return.

function createIndustryAddOns(industry) {
  const {
    DEFAULT_SCC_TAX_MODIFIER,
    DEFAULT_TAX_RATE,
    INDUSTRY_ACTIVITY,
    INDUSTRY_JOBS_TABLE,
    INDUSTRY_STATUS,
    ITEM_FLAGS,
    ITEM_FLAG_CORP_HANGAR_1,
    currentFileTime,
    database,
    ensureBlueprintStateTable,
    ensureJobsTable,
    getBlueprintDefinitionByTypeID,
    getFacilityPayloadByID,
    getIdempotentGrantReceipt,
    getIndustryActivity,
    getIndustryJobOutputInventoryFlagID,
    getIndustryJobOutputInventoryLocationID,
    getIndustryOutputReceiptKey,
    grantItemsToOwnerLocationIdempotent,
    log,
    normalizeIndustryFileTime,
    normalizeIndustryJobRecord,
    notifyIndustryJob,
    persistBlueprintStateTable,
    persistJobsTable,
    queueDurableIndustryJobReconciliation,
    resolveActivitySccSurcharge,
    resolveActivityUnroundedBaseCost,
    resolveFacilityCostModifier,
    resolveFacilityTaxRate,
    resolveSystemCostIndex,
    toInt,
    worldData,
  } = industry;

  // A project's source proof comes from native committed job/output records,
  // never a reservation estimate or today's blueprint recipe.
  function getManufacturingDeliveryEvidence(jobID) {
    const id = Number(jobID);
    const failure = errorMsg => ({ success: false, durable: false, errorMsg, data: null });
    const pending = errorMsg => ({ success: true, found: true, durable: false, pending: true, errorMsg, data: null });
    if (!Number.isSafeInteger(id) || id <= 0) return failure("INVALID_JOB_ID");
    const selected = database.readPersisted(INDUSTRY_JOBS_TABLE, "/jobs/" + id);
    if (!selected || selected.success !== true) {
      return selected && selected.errorMsg === "ENTRY_NOT_FOUND"
        ? { success: true, found: false, durable: false, data: null }
        : failure(selected && selected.errorMsg || "READ_ERROR");
    }
    const job = selected.data;
    if (!job || job.jobID !== id || job.activityID !== INDUSTRY_ACTIVITY.MANUFACTURING) return failure("INVALID_MANUFACTURING_SOURCE");
    if (job.status !== INDUSTRY_STATUS.DELIVERED) return pending("MANUFACTURING_JOB_NOT_DURABLE_DELIVERED");
    if (![job.ownerID, job.installerID, job.productTypeID].every(v => Number.isSafeInteger(v) && v > 0) ||
        typeof job.deliveryReceiptID !== "string" || !job.deliveryReceiptID.trim()) return failure("MANUFACTURING_SOURCE_IDENTITY_UNKNOWN");
    const key = getIndustryOutputReceiptKey(job);
    const output = getIdempotentGrantReceipt(key, { persistedOnly: true });
    if (!output || output.success !== true) return failure(output && output.errorMsg || "OUTPUT_RECEIPT_READ_ERROR");
    if (output.found !== true || output.durable !== true) return pending("MANUFACTURING_OUTPUT_RECEIPT_MISSING");
    const receipt = output.data;
    if (!receipt || receipt.schemaVersion !== 2 || receipt.state !== "completed" || receipt.ownerID !== job.ownerID ||
        receipt.locationID !== getIndustryJobOutputInventoryLocationID(job) || receipt.flagID !== getIndustryJobOutputInventoryFlagID(job) ||
        receipt.metadata?.domain !== "industry" || receipt.metadata?.jobID !== id || receipt.metadata?.activityID !== INDUSTRY_ACTIVITY.MANUFACTURING ||
        !Array.isArray(receipt.manifest) || !receipt.manifest.length) return failure("MANUFACTURING_OUTPUT_IDENTITY_MISMATCH");
    let quantity = 0;
    const types = new Set();
    for (const row of receipt.manifest) {
      if (!row || !Number.isSafeInteger(row.typeID) || row.typeID <= 0 || !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || types.has(row.typeID)) {
        return failure("MANUFACTURING_OUTPUT_MANIFEST_INVALID");
      }
      types.add(row.typeID);
      if (row.typeID === job.productTypeID) quantity += row.quantity;
    }
    if (!Number.isSafeInteger(quantity) || quantity <= 0) return failure("MANUFACTURING_OUTPUT_MANIFEST_INVALID");
    return { success: true, found: true, durable: true, data: { jobID: id, ownerID: job.ownerID, installerID: job.installerID,
      productTypeID: job.productTypeID, quantity, deliveryReceiptID: job.deliveryReceiptID } };
  }

  // X-EVE #529: a live change of industryJobSpeedMultiplier re-times jobs already running.
  // Each installed or paused job's time left is scaled by `timeFactor` (old speed / new speed),
  // the same way the structure resume above moves endDate. startDate is never changed: the v1
  // output receipt key reads it. Pending installs, due and finished jobs are left alone.
  // options.startedFrom / startedBefore (filetime) limit it to jobs installed in that window (MON-F3 retry).
  function retimeInstalledIndustryJobs(timeFactor, options = {}) {
    const factor = typeof timeFactor === "number" ? timeFactor : Number.NaN;
    if (!Number.isFinite(factor) || factor <= 0 || Math.abs(factor - 1) <= 1e-12) {
      return { success: true, data: { changedJobIDs: [] } };
    }
    const now = normalizeIndustryFileTime(options.nowFiletime, currentFileTime());
    const startedFrom = options.startedFrom === undefined ? null : BigInt(options.startedFrom);
    const startedBefore = options.startedBefore === undefined ? null : BigInt(options.startedBefore);
    const jobsTable = ensureJobsTable();
    const changedJobs = [];
    for (const [jobID, job] of Object.entries(jobsTable.jobs || {})) {
      const normalizedJob = normalizeIndustryJobRecord(job);
      const status = toInt(normalizedJob && normalizedJob.status, 0);
      const startDate = normalizedJob ? normalizeIndustryFileTime(normalizedJob.startDate, 0n) : 0n;
      if (!normalizedJob || normalizedJob.installationPending === true ||
          (startedFrom !== null && startDate < startedFrom) || (startedBefore !== null && startDate >= startedBefore) ||
          (status !== INDUSTRY_STATUS.INSTALLED && status !== INDUSTRY_STATUS.PAUSED)) {
        continue;
      }
      const from = status === INDUSTRY_STATUS.PAUSED
        ? normalizeIndustryFileTime(normalizedJob.pauseDate, now)
        : now;
      const endDate = normalizeIndustryFileTime(normalizedJob.endDate, 0n);
      if (endDate <= from) {
        continue;
      }
      const remainingTicks = BigInt(Math.max(1, Math.round(Number(endDate - from) * factor)));
      const updatedJob = { ...job, endDate: (from + remainingTicks).toString() };
      jobsTable.jobs[jobID] = updatedJob;
      changedJobs.push(normalizeIndustryJobRecord(updatedJob));
    }

    if (changedJobs.length === 0) {
      return { success: true, data: { changedJobIDs: [] } };
    }
    if (!persistJobsTable(jobsTable)) {
      return { success: false, errorMsg: "WRITE_ERROR", data: { changedJobIDs: [] } };
    }
    // The new end times are saved: a throw from here on must not read as a failed re-time, or a retry scales them twice.
    for (const job of changedJobs) {
      for (const tell of [() => queueDurableIndustryJobReconciliation(job.jobID), () => notifyIndustryJob(job)]) {
        try {
          tell();
        } catch (error) {
          log.warn(`[IndustryRuntime] re-timed job ${job.jobID} is saved, telling about it failed: ${error && error.message}`);
        }
      }
    }
    return {
      success: true,
      data: { changedJobIDs: changedJobs.map((job) => toInt(job.jobID, 0)) },
    };
  }

  // Faction copying uses the same native installation price as a player job:
  // one copy, licensedRuns runs, at the actual station. LU faction factories
  // already permit copying even without native laboratory services; pricing that
  // existing permission must not change player facility access. Quoting is read-only.
  function quoteCopyInstallationCost({ blueprintTypeID, stationID, copyRuns }) {
    const definition = getBlueprintDefinitionByTypeID(blueprintTypeID);
    const station = worldData.getStationByID(stationID);
    const facility = getFacilityPayloadByID(stationID);
    const activityID = INDUSTRY_ACTIVITY.COPYING;
    if (!definition || !getIndustryActivity(definition, activityID) ||
        !station) throw Error("COPY_INSTALLATION_FACILITY_UNAVAILABLE");
    const licensedRuns = toInt(copyRuns, 0);
    if (licensedRuns < 1 || licensedRuns > Math.max(1, toInt(definition.maxProductionLimit, 1))) {
      throw Error("COPY_INSTALLATION_RUNS_INVALID");
    }
    // EveJS 261018.1 multiplies the cost from the unrounded base and takes tax and
    // the SCC surcharge of the rounded one, as quoteIndustryJob does.
    const unroundedBaseCost = resolveActivityUnroundedBaseCost(definition, blueprintTypeID, activityID, 1, licensedRuns);
    const baseCost = Math.round(unroundedBaseCost);
    const productTypeID = toInt(blueprintTypeID, 0);
    const systemCostIndex = resolveSystemCostIndex(station.solarSystemID, activityID);
    const nativeLaboratory = Boolean(facility?.activities?.[activityID]);
    // No native laboratory means no laboratory discount. Apply the native copying
    // system index and default NPC tax/SCC rates, not a manufacturing modifier.
    const costModifier = nativeLaboratory
      ? resolveFacilityCostModifier(facility, activityID, productTypeID) : systemCostIndex;
    const cost = Math.round(unroundedBaseCost * costModifier);
    const pricingFacility = facility || { tax: DEFAULT_TAX_RATE, sccTaxModifier: DEFAULT_SCC_TAX_MODIFIER };
    const tax = Math.round(baseCost * resolveFacilityTaxRate(pricingFacility, activityID, productTypeID));
    const sccSurcharge = resolveActivitySccSurcharge(baseCost, activityID, pricingFacility);
    return { blueprintTypeID: productTypeID, stationID: toInt(stationID, 0), activityID,
      runs: 1, licensedRuns, baseCost, cost, tax, sccSurcharge, totalCost: cost + tax + sccSurcharge,
      systemCostIndex, nativeLaboratory };
  }

  // The batch sibling of seedBlueprintForOwner, for callers granting a whole
  // library at once rather than one blueprint at a time. Two differences earn it:
  // the grant is keyed on a caller-supplied receipt so a second run finds the
  // receipt and mints nothing, and the whole batch shares one blueprint-state
  // write instead of one per blueprint. Seeding 1,445 originals through the
  // singular function would cost 1,445 item writes and 1,445 state writes; this
  // costs one of each.
  function seedBlueprintsForOwner(ownerID, locationID, blueprints = [], options = {}) {
    const receiptKey = String(options.receiptKey || "").trim();
    if (!receiptKey) {
      return { success: false, errorMsg: "INVALID_IDEMPOTENCY_KEY" };
    }
    const rows = (Array.isArray(blueprints) ? blueprints : [])
      .map((entry) => ({
        blueprintTypeID: toInt(entry && entry.blueprintTypeID, 0),
        itemName: (entry && entry.blueprintName) || null,
        materialEfficiency: Math.max(0, toInt(entry && entry.materialEfficiency, 0)),
        timeEfficiency: Math.max(0, toInt(entry && entry.timeEfficiency, 0)),
      }))
      .filter((entry) => entry.blueprintTypeID > 0);
    if (rows.length === 0) {
      return { success: false, errorMsg: "BLUEPRINT_MANIFEST_EMPTY" };
    }

    const corporationOwned = options.isCorporation === true || options.ownerMode === "corp";
    const flagID = toInt(
      options.flagID,
      corporationOwned ? ITEM_FLAG_CORP_HANGAR_1 : ITEM_FLAGS.HANGAR,
    );
    const grantResult = grantItemsToOwnerLocationIdempotent(
      ownerID,
      locationID,
      flagID,
      rows.map((row) => ({
        itemType: row.blueprintTypeID,
        quantity: 1,
        // Singleton 1 is what makes the item an original rather than a stack of
        // copies, and getBlueprintState refuses to adopt anything else.
        options: { singleton: 1, itemName: row.itemName },
      })),
      {
        receiptKey,
        receiptMetadata: options.receiptMetadata || null,
      },
    );
    if (!grantResult.success) {
      return {
        success: false,
        duplicate: false,
        errorMsg: grantResult.errorMsg || "BLUEPRINT_GRANT_FAILED",
        receipt: grantResult.receipt || null,
      };
    }

    const materialEfficiencyByTypeID = new Map(
      rows.map((row) => [row.blueprintTypeID, row.materialEfficiency]),
    );
    const timeEfficiencyByTypeID = new Map(
      rows.map((row) => [row.blueprintTypeID, row.timeEfficiency]),
    );
    const grantedItems = (grantResult.data && grantResult.data.items) || [];
    const payload = ensureBlueprintStateTable();
    const nowMs = Date.now();
    const stateItemIDs = [];
    let statesWritten = 0;
    for (const item of grantedItems) {
      const itemID = toInt(item && item.itemID, 0);
      const typeID = toInt(item && item.typeID, 0);
      if (itemID <= 0 || typeID <= 0) {
        continue;
      }
      stateItemIDs.push(itemID);
      // A duplicate run re-reads the receipt's items and finds their state
      // already recorded. Leave it alone: rewriting would reset research a later
      // feature may have moved.
      if (payload.records[String(itemID)]) {
        continue;
      }
      payload.records[String(itemID)] = {
        itemID,
        typeID,
        materialEfficiency: materialEfficiencyByTypeID.get(typeID) || 0,
        timeEfficiency: timeEfficiencyByTypeID.get(typeID) || 0,
        original: true,
        runsRemaining: -1,
        jobID: null,
        updatedAt: nowMs,
      };
      statesWritten += 1;
    }
    if (statesWritten > 0 && !persistBlueprintStateTable(payload)) {
      return {
        success: false,
        duplicate: false,
        errorMsg: "BLUEPRINT_STATE_PERSIST_FAILED",
      };
    }

    return {
      success: true,
      duplicate: grantResult.duplicate === true,
      data: {
        requested: rows.length,
        granted: grantedItems.length,
        statesWritten,
        itemIDs: stateItemIDs,
        receipt: grantResult.receipt || null,
      },
      errorMsg: null,
    };
  }

  return {
    getManufacturingDeliveryEvidence,
    retimeInstalledIndustryJobs,
    quoteCopyInstallationCost,
    seedBlueprintsForOwner,
  };
}

// Stock's start-up sweep (sweepFinishedJobDeliveryReceipts) retires the receipts of every finished job.
// getManufacturingDeliveryEvidence reads the output receipt of a DELIVERED job from disk, and a corp
// project credits it on the corp worker's next turn, which can be after a restart: without it the project
// is never credited. The receipts of corp manufacturing jobs delivered in the last 30 days stay; a pilot's
// own jobs follow stock.
const KEEP_MS = 30 * 24 * 3600 * 1000;
const FILETIME_EPOCH_MS = 11644473600000;

function keepsDeliveryReceipts(job, nowMs = Date.now()) {
  // A corp member's delivered manufacturing job: the corporation owns it, the member installed it.
  if (Number(job.activityID) !== 1 || Number(job.status) !== 101) return false;
  if (Number(job.ownerID) === Number(job.installerID)) return false;
  const deliveredMs = Number(job.deliveredAt) / 10000 - FILETIME_EPOCH_MS;
  // No readable date: the receipt stays.
  return !(deliveredMs < nowMs - KEEP_MS);
}

module.exports = { createIndustryAddOns, keepsDeliveryReceipts };
