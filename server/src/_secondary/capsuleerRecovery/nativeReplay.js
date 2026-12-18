"use strict";

// Resume before allocating an ID, reading the fit or rolling any drops. Only
// prepared custody may materialize the frozen inventory. Confirmed/completed
// callbacks observe the surviving wreck; they never restore looted contents.
function replayNativeDestruction(d, intake, source, entity, options = {}) {
  const nowMs = options.scene?.getCurrentSimTimeMs() ?? Date.now();
  let row = source;
  try { row = intake.confirm(row.id, true, nowMs); }
  catch (error) { return { success: false, errorMsg: `CAPSULEER_DESTRUCTION_CONFIRM:${error.message}` }; }
  const wreckID = Number(row.evidence.wreckID);
  const wreck = d.store.getNativeWreck(wreckID);
  if (wreck?.capsuleerOutcomeID && wreck.capsuleerOutcomeID !== row.id) {
    return { success: false, errorMsg: "CAPSULEER_WRECK_OWNER_COLLISION" };
  }
  if (row.phase !== "complete") d.recordIce?.(entity, row, nowMs);
  if (wreck && nowMs < Number(wreck.expiresAtMs)) {
    const spawned = d.spawn(Number(wreck.systemID), wreckID, options);
    if (!spawned.success) return spawned;
  }
  return { success: true, replayed: true, data: {
    wreck: wreck || { wreckID, sourceEntityID: row.sourceEntityID, systemID: row.systemID },
    shipID: row.sourceEntityID, destroyedFighterCount: row.evidence.destroyedFighterCount || 0,
    lootOutcome: { items: row.evidence.killmailItems || [] },
    wreckItems: wreck ? d.store.listNativeWreckItemsForWreck(wreckID) : [],
    rolledLootEntries: row.evidence.rolledLootEntries || [],
  } };
}

module.exports = { replayNativeDestruction };
