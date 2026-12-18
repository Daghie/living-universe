"use strict";
const { isAmbientGas, respawnAt } = require("./gasSiteCatalog");
const TERMINAL = new Set(["completed", "failed", "despawned"]);

// Called by the dungeon owner inside ONE durable table mutation. Deletion and
// successor creation commit together; replaying an old instance ID does nothing.
function applyTransitions(table, actions, nowMs, d) {
  const changes = [];
  const result = { expiredCount: 0, rotatedCount: 0, removedCount: 0,
    retiredWithoutReplacementCount: 0, failedCount: 0, changes };
  const instances = table.instancesByID || {};
  // Never enumerate the table's values here. It is copy-on-write, so reading a row copies it: one gas
  // change used to copy every saved site in the universe (seconds on the game thread). The owner answers
  // "is this key taken" from its index; this batch's own removals and additions are laid over that answer.
  const inUse = d.siteKeyInUse || (key => Object.values(instances).some(row => row.siteKey === key));
  const added = new Set(), removed = new Set();
  const taken = key => added.has(key) || (!removed.has(key) && inUse(key));
  let sequence = Number(table.nextInstanceSequence || 1);
  for (const action of actions) {
    const row = instances[String(action.instanceID)];
    if (!row) continue;
    if (!isAmbientGas(row) || row.spawnState?.gasExtraction) { result.failedCount += 1; continue; }
    const before = d.clone(row);
    if (action.expire) {
      if (TERMINAL.has(row.lifecycleState) || Number(row.timers?.expiresAtMs || 0) > nowMs) continue;
      row.lifecycleState = "despawned";
      row.lifecycleReason = "expired";
      row.timers = { ...row.timers, despawnAtMs: nowMs, lastUpdatedAtMs: nowMs };
      result.expiredCount += 1;
      changes.push({ kind: "updated", before, after: d.clone(row) });
      continue;
    }
    if (!TERMINAL.has(row.lifecycleState) || respawnAt(row) > nowMs) continue;
    const definition = action.nextDefinition;
    if (definition && taken(definition.siteKey) && definition.siteKey !== row.siteKey) {
      result.failedCount += 1;
      continue;
    }
    // Construct first: a corrupt successor must never delete its predecessor.
    const created = definition ? d.build(sequence, definition, nowMs) : null;
    if (created && !isAmbientGas(created)) throw new Error("GAS_SUCCESSOR_INVALID");
    delete instances[String(row.instanceID)];
    removed.add(row.siteKey);
    added.delete(row.siteKey);
    changes.push({ kind: "removed", before, after: null });
    result.removedCount += 1;
    if (created) {
      instances[String(sequence)] = created;
      added.add(created.siteKey);
      sequence += 1;
      result.rotatedCount += 1;
      changes.push({ kind: "created", before: null, after: d.clone(created) });
    } else result.retiredWithoutReplacementCount += 1;
  }
  table.nextInstanceSequence = sequence;
  return result;
}
module.exports = { applyTransitions };
