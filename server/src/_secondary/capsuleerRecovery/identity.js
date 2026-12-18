"use strict";

const copy = value => JSON.parse(JSON.stringify(value));

// The actor and epoch identify the person. A repaired presentation character
// must not become another recovery, loss, hold, journey or finite-fit draw.
// Both addresses stay fenced: the old address becomes a durable forwarding
// tombstone before any work is allowed through the canonical address.
function rekeyRecovery({ storage, save, source, targetID, nowMs }) {
  const collection = "pilots";
  const fence = source.identityRekey || { sourceID: source.id, targetID, startedAtMs: nowMs };
  if (fence.targetID !== targetID) throw Error("CAPSULEER_IDENTITY_REKEY_COLLISION");
  let target = storage.get?.(collection, targetID);
  if (target && (target.lossID !== source.lossID || target.ownerPilotID !== source.ownerPilotID)) {
    throw Error("CAPSULEER_IDENTITY_REKEY_COLLISION");
  }
  if (!target) {
    source = save(collection, { ...source, identityRekey: { ...fence, phase: "prepared" } });
    target = { ...copy(source), id: targetID, identityRekey: { ...fence, phase: "copied" } };
    if (target.mover) {
      target.mover.flightID = `capsuleer:${targetID}`;
      target.mover.capsuleerRecoveryID = targetID;
      if (target.mover.missionJourney?.ownerID === source.id) target.mover.missionJourney.ownerID = targetID;
    }
  }
  target = save(collection, target);
  save(collection, { id: fence.sourceID, version: 1, phase: "rekeyed", redirectID: targetID,
    ownerKind: source.ownerKind, ownerPilotID: source.ownerPilotID, lossID: source.lossID,
    identityRekey: { ...fence, phase: "complete" }, completedAtMs: nowMs, nextWakeAtMs: 0 });
  return save(collection, { ...target, identityRekey: { ...fence, phase: "complete" } });
}

module.exports = { rekeyRecovery };
