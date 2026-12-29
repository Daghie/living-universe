"use strict";

const api = require("../modApi");
const catalog = require("./gasSiteCatalog");
const { createExtraction } = require("./gasSiteExtraction");
const TERMINAL = new Set(["completed", "failed", "despawned"]);
const RETRY_MS = 60_000;

function createGasSites(engine = api, options = {}) {
  let npcCustody = options.npcCustody || null;
  // A second recipient: hired gas crews (services/industrialHirelings/
  // industrialHirelingGasCustody). Its custody records carry kind "crew"; a
  // record with no kind is an LU gas pilot's, as every record saved before
  // crews could mine gas is.
  let crewCustody = options.crewCustody || null;
  const custodyFor = custody => custody?.kind === "crew" ? crewCustody : npcCustody;
  const extraction = createExtraction({
    read: id => engine.dungeonRuntime.getInstance(id),
    save: (id, patch, nowMs) => engine.dungeonRuntime.mergeSpawnState(id, patch, { nowMs, durable: true }),
    source: (instance, cloudID, input) => {
      if (!catalog.isAmbientGas(instance) || TERMINAL.has(instance.lifecycleState)) return null;
      if (Number(instance.timers?.expiresAtMs) > 0 && Number(input.nowMs) >= Number(instance.timers.expiresAtMs)) return null;
      const hints = instance.spawnState?.populationHints ||
        engine.dungeonAuthority.getTemplateByID(instance.templateID)?.populationHints || {};
      return engine.dungeonUniverseSiteService.listGasCloudDescriptors(instance, hints)
        .find(cloud => String(cloud.cloudID) === String(cloudID)) || null;
    },
    retire: (key, custody) => custody ? custodyFor(custody)?.retire(key, custody) ||
      { success: false, errorMsg: "GAS_NPC_CUSTODY_UNAVAILABLE" }
      : engine.itemStore.pruneIdempotentGrantReceipts(receipt => receipt.receiptKey === key,
        { receiptKeys: [key], requireDurable: true }),
    grant: (pending, context) => pending.custody ? custodyFor(pending.custody)?.grant(pending, context) ||
      { success: false, errorMsg: "GAS_NPC_CUSTODY_UNAVAILABLE" }
      : engine.itemStore.grantItemToOwnerLocationIdempotent(
      pending.ownerID, pending.shipID, pending.flagID, pending.typeID, pending.quantity,
      { receiptKey: pending.receiptKey, grantedAtMs: pending.atMs, requireDurable: true }),
  });
  function describe(instance) {
    const template = engine.dungeonAuthority.getTemplateByID(instance.templateID);
    if (!template) return null;
    const hints = instance.spawnState?.populationHints || template.populationHints || {};
    const clouds = engine.dungeonUniverseSiteService.listGasCloudDescriptors(instance, hints).map(cloud => {
      const gas = catalog.BY_TYPE.get(cloud.typeID);
      return { ...cloud, name: gas?.name || `Gas type ${cloud.typeID}`, unitVolumeM3: gas?.volume || 0 };
    });
    return { instanceID: instance.instanceID, siteID: instance.metadata.siteID,
      systemID: instance.solarSystemID, templateID: instance.templateID,
      generation: Number(instance.metadata.rotationIndex || 0),
      name: template.resolvedName || instance.metadata.label,
      siteKind: instance.siteKind, position: { ...instance.position },
      valueBand: catalog.siteRow(instance.templateID)?.valueBand || null, finiteValueISK: catalog.finiteValue(instance.templateID),
      risk: catalog.risk({ populationHints: hints }),
      defendersPresent: hints.safeFromNpc !== true &&
        (engine.dungeonUniverseSiteService.hasActiveMiningDefenders?.(instance, hints) ?? true),
      legacy: instance.metadata.gasLegacy === true, lifecycleState: instance.lifecycleState,
      expiresAtMs: instance.timers.expiresAtMs,
      // LU's own site: when the group's next one opens. Stock decides for stock's.
      respawnAtMs: instance.runtimeFlags?.luOwnedSite === true && TERMINAL.has(instance.lifecycleState) ? catalog.respawnAt(instance) : null,
      clouds, totalRemainingQuantity: clouds.reduce((sum, cloud) => sum + cloud.remainingQuantity, 0),
      remainingVolumeM3: clouds.reduce((sum, cloud) => sum + cloud.remainingQuantity * cloud.unitVolumeM3, 0) };
  }
  function findGasSites(systemID) {
    if (!Number.isSafeInteger(Number(systemID)) || Number(systemID) <= 0) return [];
    return engine.dungeonRuntime.listActiveInstancesBySystem(Number(systemID), { full: true })
      .filter(catalog.isAmbientGas).map(describe).filter(Boolean);
  }
  function inspectGasSites(systemID) {
    if (!Number.isSafeInteger(Number(systemID)) || Number(systemID) <= 0) return [];
    return engine.dungeonRuntime.listInstancesBySystem(Number(systemID), { full: true })
      .filter(catalog.isAmbientGas).map(describe).filter(Boolean);
  }
  // Every ambient gas site in the world, live or awaiting respawn, from the
  // family index. Read-only: it never seeds or materializes a site.
  function listGasSites() {
    return engine.dungeonRuntime.listInstancesByFamily("gas", { full: true })
      .filter(catalog.isAmbientGas).map(describe).filter(Boolean);
  }
  // A site leaves the world only when its last gas load is in a hold (stock's dungeonRuntime asks here
  // before it removes or replaces a site).
  const retries = new Map(); // instanceID -> when to ask again
  function settleBeforeRemoval(instance, nowMs = Date.now()) {
    if (!instance?.spawnState?.gasExtraction) return true;
    try {
      const result = extraction.recover(instance.instanceID, nowMs);
      if (!result.success) throw new Error(result.errorMsg);
      retries.delete(Number(instance.instanceID));
      return true;
    } catch (error) {
      // Times already past say nothing any more (paid elsewhere, site gone): the map holds one minute's sites.
      for (const [id, atMs] of retries) if (atMs <= nowMs) retries.delete(id);
      retries.set(Number(instance.instanceID), nowMs + RETRY_MS);
      require("../utils/logger").warn(`[GasSites] site ${instance.instanceID} kept, gas load pending: ${error.message}`);
      return false;
    }
  }
  // Stock renews all sites of the universe in one row, the earliest first. A site kept for its load steps
  // back one minute, else the whole row waits behind it.
  function retryBoundary(instance, atMs) {
    return atMs > 0 ? Math.max(atMs, retries.get(Number(instance?.instanceID)) || 0) : atMs;
  }
  // Server start: finish the loads a stop cut off between the cloud and the hold.
  function recoverPending(nowMs = Date.now()) {
    let settled = 0;
    for (const row of engine.dungeonRuntime.listInstancesByFamily("gas", { full: true })) {
      if (row.spawnState?.gasExtraction && settleBeforeRemoval(row, nowMs)) settled += 1;
    }
    return settled;
  }
  return { ...extraction, settleBeforeRemoval, retryBoundary, recoverPending, findGasSites, inspectGasSites, listGasSites,
    // LU pilots first; a hull no LU pilot flies may be a hired gas crew's.
    npcRecipient: (entity, typeID, nowMs) => npcCustody?.recipient?.(entity, typeID, nowMs) ||
      crewCustody?.recipient?.(entity, typeID, nowMs) || null,
    bindNpcCustody: adapter => { npcCustody = adapter; },
    bindCrewCustody: adapter => { crewCustody = adapter; } };
}

let singleton;
module.exports = { createGasSites,
  findGasSites: systemID => (singleton ||= createGasSites()).findGasSites(systemID),
  inspectGasSites: systemID => (singleton ||= createGasSites()).inspectGasSites(systemID),
  listGasSites: () => (singleton ||= createGasSites()).listGasSites(),
  transfer: input => (singleton ||= createGasSites()).transfer(input),
  recover: (id, nowMs, context) => (singleton ||= createGasSites()).recover(id, nowMs, context) };
let settledMs = 0; // time spent paying loads before a site goes, for the site scheduler's log line
module.exports.settleBeforeRemoval = (instance, nowMs) => {
  if (!instance?.spawnState?.gasExtraction) return true;
  const from = performance.now();
  try { return (singleton ||= createGasSites()).settleBeforeRemoval(instance, nowMs); }
  finally { settledMs += performance.now() - from; }
};
module.exports.settledMs = () => settledMs;
module.exports.retryBoundary = (instance, atMs) => singleton ? singleton.retryBoundary(instance, atMs) : atMs;
module.exports.recoverPending = nowMs => (singleton ||= createGasSites()).recoverPending(nowMs);
module.exports.bindNpcCustody = adapter => (singleton ||= createGasSites()).bindNpcCustody(adapter);
module.exports.bindCrewCustody = adapter => (singleton ||= createGasSites()).bindCrewCustody(adapter);
module.exports.npcRecipient = (entity, typeID, nowMs) => (singleton ||= createGasSites()).npcRecipient(entity, typeID, nowMs);
