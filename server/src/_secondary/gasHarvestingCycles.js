"use strict";

function createGasHarvestingCycles(d) {
  function mine(flight, now, durationMs) {
    const operation = flight.gasExpedition;
    d.accrualPause?.settleShift(flight, now);   // hidden time earns no gas
    const recovered = d.sites.recover(operation.instanceID, now);
    if (!recovered.success) { operation.lastError = recovered.errorMsg; return false; }
    for (const actor of d.actors(flight)) {
      if (actor.role !== "miner" || actor.capsuleerRecovery || actor.pendingIceDestruction) continue;
      const elapsed = (Number(operation.gasMiningElapsedBaseMs) || 0) +
        Math.min(durationMs, Math.max(0, now - operation.miningStartedAtMs));
      const cursor = Number(operation.gasMiningCursor?.[actor.actorID] || 0);
      const origin = Number(operation.gasMiningCycleOrigin?.[actor.actorID]) || 0;
      if (elapsed <= cursor) continue;
      const site = d.sites.findGasSites(operation.systemID).find(row => row.instanceID === operation.instanceID);
      const cloud = site?.clouds.find(row => row.typeID === operation.typeID && row.remainingQuantity > 0);
      if (!cloud) break;
      const hold = d.hold(actor), used = hold.reduce((sum, row) => sum + row.quantity * row.volume, 0);
      const remainingWanted = d.remainingUnits ? d.remainingUnits(flight, actor, cloud) :
        Math.max(0, operation.requestedUnits - d.holdUnits(flight));
      if (!remainingWanted) break;
      const capacity = d.capacity(actor);
      if (!(capacity > 0)) { operation.lastError = "GAS_HOLD_CAPACITY_UNKNOWN"; return false; }
      const result = d.offGrid.mineOffGrid({ ...d.fit(actor), resourceFamily: "gas", holdVolumeM3: used,
        capacityM3: Math.min(capacity, used + remainingWanted * cloud.unitVolumeM3),
        elapsedMs: Math.max(0, elapsed - origin), startElapsedMs: Math.max(0, cursor - origin),
        maxCycles: 64, efficiency: 1,
        mineables: [{ entityID: Number(cloud.cloudID), yieldTypeID: cloud.typeID, yieldKind: "gas",
          unitVolume: cloud.unitVolumeM3, remainingQuantity: cloud.remainingQuantity }] });
      const allocation = result.allocations[0];
      if (!allocation) continue;
      const transferred = d.sites.transfer({ instanceID: operation.instanceID, cloudID: cloud.cloudID,
        typeID: cloud.typeID, before: cloud.remainingQuantity, debit: allocation.requestedQuantity,
        quantity: allocation.transferredQuantity, nowMs: now,
        custody: { worldCreatedAtMs: d.state().createdAtMs, actorID: actor.actorID, flightID: flight.flightID,
          issueToken: actor.stockReservationID, generation: actor.stockGeneration, ownerID: operation.ownerID,
          elapsedMs: elapsed } });
      if (!transferred.success || transferred.replayed) {
        operation.lastError = transferred.errorMsg || "GAS_PRIOR_CYCLE_RECOVERED"; return false;
      }
      d.depleted?.(operation, now);
    }
    return true;
  }
  return { mine };
}

module.exports = { createGasHarvestingCycles };
