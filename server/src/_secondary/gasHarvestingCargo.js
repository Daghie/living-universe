"use strict";

// The dungeon's one pending extraction owns the transfer until the pilot's
// hold and receipt are durable. Only that source may retire the receipt.
function createGasHarvestingCargo(d) {
  const fail = errorMsg => ({ success: false, errorMsg });
  function actorFor(custody) {
    const state = d.state();
    return state && Number(state.createdAtMs) === Number(custody?.worldCreatedAtMs)
      ? state.actors[custody.actorID] : null;
  }
  function grant(pending, context) {
    const custody = pending.custody, actor = actorFor(custody);
    const checkpointAt = Math.ceil(Number(pending.atMs));
    if (!Number.isSafeInteger(checkpointAt) || checkpointAt < 0) return fail("GAS_CARGO_CLOCK_INVALID");
    if (!actor) return fail("GAS_CARGO_PILOT_OWNER_CHANGED");
    const receipt = actor.gasCargoReceipt;
    if (receipt && receipt.receiptKey !== pending.receiptKey) return fail("GAS_CARGO_RECEIPT_BUSY");
    if (actor.flightID !== custody.flightID || actor.stockReservationID !== custody.issueToken ||
        Number(actor.stockGeneration) !== Number(custody.generation) ||
        d.state().flights[custody.flightID]?.gasExpedition?.ownerID !== custody.ownerID)
      return fail("GAS_CARGO_LIFE_CHANGED");
    if (!receipt) {
      const flight = d.state().flights[custody.flightID];
      if (actor.flightID !== custody.flightID || actor.stockReservationID !== custody.issueToken ||
          Number(actor.stockGeneration) !== Number(custody.generation) ||
          flight?.gasExpedition?.ownerID !== custody.ownerID ||
          !["outbound", "mining"].includes(flight.gasExpedition.status)) return fail("GAS_CARGO_LIFE_CHANGED");
      const before = d.hold(actor).map(row => ({ ...row }));
      const after = before.map(row => ({ ...row }));
      const row = after.find(item => Number(item.typeID) === Number(pending.typeID));
      const gas = d.gas(pending.typeID);
      if (!gas) return fail("GAS_CARGO_TYPE_UNKNOWN");
      if (row) row.quantity += pending.quantity;
      else if (pending.quantity > 0) after.push({ typeID: pending.typeID, quantity: pending.quantity, volume: gas.volume, typeName: gas.name });
      actor.gasCargoReceipt = { receiptKey: pending.receiptKey, typeID: pending.typeID,
        quantity: pending.quantity, custody: { ...custody }, before, after };
      if (Number(custody.elapsedMs) >= 0) {
        flight.gasExpedition.gasMiningCursor ||= {};
        flight.gasExpedition.gasMiningCursor[actor.actorID] = Math.max(
          Number(flight.gasExpedition.gasMiningCursor[actor.actorID]) || 0, custody.elapsedMs);
        d.markFlight?.(flight);
      }
      d.setHold(actor, after);
      d.mark(actor);
    } else if (receipt.typeID !== pending.typeID || receipt.quantity !== pending.quantity ||
        JSON.stringify(receipt.custody) !== JSON.stringify(custody)) return fail("GAS_CARGO_RECEIPT_CONFLICT");
    // Save the frozen after-image before touching another owner (native cargo).
    // A crash after that owner's write must replay this image, never append to
    // a newly observed native hold and count the same source transfer twice.
    if (d.checkpoint(checkpointAt) !== true) return fail("GAS_CARGO_NOT_DURABLE");
    const saved = actor.gasCargoReceipt;
    if (context?.actorID === actor.actorID && context.removalConfirmed === true &&
        Number(context.entityID) === Number(custody.entityID) && Array.isArray(context.cargo)) {
      const quantity = rows => rows.filter(row => !row.moduleID && Number(row.typeID) === pending.typeID)
        .reduce((sum, row) => sum + Number(row.quantity || 0), 0);
      const actual = quantity(context.cargo);
      if (actual === quantity(saved.before) && pending.quantity > 0) {
        d.setHold(actor, saved.before); d.mark(actor);
        if (d.checkpoint(checkpointAt) !== true) return fail("GAS_CARGO_NOT_DURABLE");
        return { success: true, durable: true, cancelled: true };
      }
      if (actual !== quantity(saved.after)) return fail("GAS_CARGO_DESTRUCTION_UNVERIFIED");
    } else if (d.mirror?.(actor, saved.after, custody) === false) return fail("GAS_NATIVE_CARGO_NOT_DURABLE");
    return { success: true, durable: true };
  }
  function retire(receiptKey, custody) {
    const actor = actorFor(custody);
    // A source keeps only its last completed transfer marker. That pilot may
    // now be on another site or retired; targeted pruning must not touch a
    // newer receipt or block an already-settled source on an absent pilot.
    if (!actor || !actor.gasCargoReceipt || actor.gasCargoReceipt.receiptKey !== receiptKey)
      return { success: true, durable: true };
    const saved = actor.gasCargoReceipt;
    delete actor.gasCargoReceipt; d.mark(actor);
    if (d.checkpoint(Date.now()) !== true) {
      actor.gasCargoReceipt = saved; d.mark(actor);
      return fail("GAS_CARGO_RECEIPT_RETIRE_PENDING");
    }
    return { success: true, durable: true };
  }
  return { grant, retire };
}

module.exports = { createGasHarvestingCargo };
