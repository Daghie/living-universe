"use strict";

const { isAmbientGas, respawnAt } = require("./gasSiteCatalog");
const TERMINAL = new Set(["completed", "failed", "despawned"]);
const BATCH_LIMIT = 64;
const RETRY_MS = 60_000;

// One scheduler lane, one transient retry time. Authoritative deadlines stay
// in the dungeon journal; the retry merely keeps a damaged site from parking
// the shared lifecycle scheduler. No retained instance/cloud snapshots.
function createLifecycle(d) {
  let retryAtMs = 0;
  function deadline(instance) {
    return TERMINAL.has(instance.lifecycleState) ? respawnAt(instance)
      : Number(instance.timers?.expiresAtMs || 0);
  }
  function boundary(instance, atMs) {
    return isAmbientGas(instance) ? Math.max(atMs, retryAtMs) : atMs;
  }
  function advance(instances, nowMs) {
    const result = { expiredCount: 0, rotatedCount: 0, removedCount: 0,
      retiredWithoutReplacementCount: 0, failedCount: 0, deferredCount: 0 };
    if (retryAtMs > nowMs) return { ...result, retryAtMs };
    const actions = [];
    let examined = 0;
    for (const instance of instances) {
      if (!isAmbientGas(instance) || !deadline(instance) || deadline(instance) > nowMs) continue;
      if (TERMINAL.has(instance.lifecycleState) && d.gridHeld(instance)) continue;
      if (examined >= BATCH_LIMIT) { result.deferredCount += 1; continue; }
      examined += 1;
      try {
        const recovery = d.recover(instance.instanceID, nowMs);
        if (!recovery?.success) throw new Error(recovery?.errorMsg || "GAS_RECOVERY_FAILED");
        actions.push({ instanceID: instance.instanceID,
          expire: !TERMINAL.has(instance.lifecycleState),
          nextDefinition: TERMINAL.has(instance.lifecycleState) ? d.replacement(instance, nowMs) : null });
      } catch (error) {
        result.failedCount += 1;
        d.report(instance.instanceID, error);
      }
    }
    if (actions.length) {
      try {
        const { failedCount = 0, ...applied } = d.apply(actions, nowMs);
        result.failedCount += failedCount;
        Object.assign(result, applied);
      }
      catch (error) {
        result.failedCount += actions.length;
        d.report(0, error);
      }
    }
    retryAtMs = result.failedCount ? nowMs + RETRY_MS
      : result.deferredCount ? nowMs + 1_000 : 0;
    return { ...result, retryAtMs };
  }
  return { advance, boundary, clear: () => { retryAtMs = 0; } };
}

module.exports = { createLifecycle, BATCH_LIMIT, RETRY_MS };
